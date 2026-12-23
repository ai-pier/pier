import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  formatMentionEnvelope,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { editorValue, waitForEditorValue } from './fixtures/editor.ts';

function createFixtureHarness(options: { supportsImageInput?: boolean } = {}) {
  const { supportsImageInput = true } = options;
  const now = new Date().toISOString();
  const mainId = '11111111-1111-4111-8111-111111111111';
  const peerId = '22222222-2222-4222-8222-222222222222';
  const sent: string[] = [];
  const mainMessages: Message[] = [
    { id: 'm1', role: 'user', text: '初始化会话', at: now },
    { id: 'm2', role: 'assistant', text: '准备就绪。', at: now },
  ];
  const peerMessages: Message[] = [
    { id: 'p1', role: 'user', text: '排查目标会话', at: now },
    { id: 'p2', role: 'assistant', text: '旁路目标内容：已确认配置正常。', at: now },
  ];
  const mainSession: NativeSession = {
    nativeId: mainId,
    title: '编辑器验证主会话',
    cwd: '/tmp/pier-md-project',
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const peerSession: NativeSession = {
    nativeId: peerId,
    title: '旁路目标会话',
    cwd: '/tmp/pier-md-project',
    updatedAt: now,
    activity: { state: 'idle' },
  };

  let publish: ((change: NativeChange) => void) | undefined;

  const adapter: Adapter = {
    agent: 'codex',
    supportsImageInput,
    async list() {
      return [mainSession, peerSession];
    },
    async lookup(nativeId) {
      if (nativeId === mainId) return mainSession;
      if (nativeId === peerId) return peerSession;
      throw new Error('not found: ' + nativeId);
    },
    async read(nativeId) {
      const isMain = nativeId === mainId;
      return {
        session: isMain ? mainSession : peerSession,
        messages: [...(isMain ? mainMessages : peerMessages)],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId, text, _images, _settings, context) {
      sent.push(text);
      const list = nativeId === mainId ? mainMessages : peerMessages;
      list.push({
        id: `u-${list.length + 1}`,
        role: 'user',
        text,
        at: new Date().toISOString(),
        sourceMessageId: context?.requestId,
      });
      publish?.({ nativeId, scope: 'messages' });
      return { nativeId };
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };

  return { adapter, sent, mainMessages, mainSession, peerSession };
}

test(
  'editor Markdown live preview, smart Enter, shortcuts, settings toggle, and UserBubble rendering',
  { timeout: 60_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-editor-md-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const fixture = createFixtureHarness();
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'editor-md-fixture' }],
      () => true,
    );
    const listed = (await service.list()).sessions;
    const mainPublicId = listed.find((s) => s.nativeId === fixture.mainSession.nativeId)!.id;
    const peerPublicId = listed.find((s) => s.nativeId === fixture.peerSession.nativeId)!.id;
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(8000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      class MockSpeechRecognition {
        lang = '';
        continuous = false;
        interimResults = false;
        onresult = (_event: { results: Array<Array<{ transcript: string }>> }) => {};
        onerror = (_event: { error: string }) => {};
        onend = () => {};
        start() {
          Reflect.set(window, '__speech', this);
        }
        stop() {
          queueMicrotask(() => this.onend());
        }
        abort() {
          queueMicrotask(() => this.onend());
        }
      }
      Reflect.set(window, 'SpeechRecognition', MockSpeechRecognition);
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    });

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(mainPublicId)}`,
    );

    const input = page.getByTestId('reply-input');
    await input.waitFor();

    // 1. Default enabled: CM6 editor active in Composer
    assert.equal(await page.locator('[data-markdown-editor="true"]').count(), 1);
    assert.equal(await input.getAttribute('role'), 'textbox');
    assert.equal(await input.getAttribute('aria-multiline'), 'true');

    // 2. Hybrid live preview: non-active lines hide syntax markers; clicking/moving caret into line reveals faded markers
    await input.click();
    await input.fill(
      '## 二级标题\n普通段落 **重点内容** 和 `inline_fn()` 以及 [示例](https://example.com)\n> 引用行\n- 列表项\n1. 有序项\n```ts\nconst n = 1;\n```\n末尾段落',
    );

    // Caret is at end of last line; verify earlier lines hide markers and apply live-preview classes
    await page.locator('.cm-md-h2').waitFor();
    await page.locator('.cm-md-strong').waitFor();
    await page.locator('.cm-md-inline-code').waitFor();
    await page.locator('.cm-md-link').waitFor();
    await page.locator('.cm-md-quote').waitFor();
    await page.locator('.cm-md-bullet').waitFor();
    await page.locator('.cm-md-ol-mark').waitFor();
    await page.locator('.cm-md-code-lang', { hasText: 'ts' }).waitFor();

    const headingInactiveText = await page.locator('.cm-md-h2').innerText();
    assert.equal(headingInactiveText.trim(), '二级标题', 'inactive heading hides ## marker');
    assert.equal(
      (await page.locator('.cm-md-strong').first().innerText()).includes('**'),
      false,
      'inactive bold hides ** markers',
    );
    assert.equal(
      (await page.locator('.cm-md-inline-code').first().innerText()).includes('`'),
      false,
      'inactive inline code hides backticks',
    );

    // Click into the heading line -> ## marker reveals inline with .cm-md-syntax
    await page.locator('.cm-md-h2').click();
    await page.locator('.cm-md-h2 .cm-md-syntax', { hasText: '##' }).waitFor();

    // Click into the bold phrase -> ** markers reveal inline
    await page.locator('.cm-md-strong').first().click();
    assert.ok((await page.locator('.cm-md-strong .cm-md-syntax').count()) >= 2);

    // Regression guard: array indexing like matrix[0][1] is NOT collapsed as a reference link
    await input.fill('请检查 matrix[0][1] 的值\n下一行');
    assert.equal(
      await page.locator('.cm-line').first().innerText(),
      '请检查 matrix[0][1] 的值',
      'plain array brackets must not collapse as undefined reference links',
    );

    // Regression guard: Ctrl+K and Ctrl+Shift+K global search shortcuts must NOT delete draft text
    await input.fill('回复草稿不要删');
    await input.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Control+k');
    assert.equal(
      await editorValue(input),
      '回复草稿不要删',
      'Ctrl+K opens unified search without truncating the draft',
    );
    await page.keyboard.press('Escape');
    await input.click();
    await page.keyboard.press('ControlOrMeta+Shift+k');
    assert.equal(
      await editorValue(input),
      '回复草稿不要删',
      'Mod+Shift+K must not delete the draft line',
    );

    // Regression guard: pasting a URL over selected text replaces it verbatim instead of wrapping as [old](url)
    await input.click();
    await input.fill('执行部署命令');
    await page.keyboard.press('ControlOrMeta+a');
    await input.evaluate((el) => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'https://example.com/memo\n请解释这份纪要');
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    });
    await waitForEditorValue(page, '#reply', 'https://example.com/memo\n请解释这份纪要');
    assert.equal(
      (await editorValue(input)).includes('执行部署命令'),
      false,
      'pasting a URL over selected text must replace old draft without wrapping into a Markdown link',
    );

    // Regression guard: fenced code block indented inside a list item uses smart Enter without sending
    const sentBeforeNestedCode = fixture.sent.length;
    await input.fill('1. 示例\n    ```ts\n    const x = 1;');
    await input.click();
    await page.keyboard.press('Control+End');
    await input.press('Enter');
    assert.equal(
      fixture.sent.length,
      sentBeforeNestedCode,
      'Enter inside list-indented fenced code block inserts newline instead of sending',
    );
    await input.pressSequentially('const y = 2;');
    assert.ok((await editorValue(input)).includes('const y = 2;'));

    // Regression guard: storage QuotaExceededError gracefully falls back to memory without losing user typing
    await input.fill('短草稿A');
    await page.evaluate(() => {
      const orig = Storage.prototype.setItem;
      Reflect.set(window, '__origSetItem', orig);
      Storage.prototype.setItem = function (key: string, val: string) {
        if (key.includes('draft') && val.length > 80) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        return orig.call(this, key, val);
      };
    });
    const largeDraft = '超大文本'.repeat(40);
    await input.fill(largeDraft);
    assert.equal(
      await editorValue(input),
      largeDraft,
      'QuotaExceededError gracefully preserves large draft in memory instead of wiping user input',
    );
    assert.equal(await page.locator('.composer [role="alert"]').count(), 0);
    await page.evaluate(() => {
      const orig = Reflect.get(window, '__origSetItem') as typeof Storage.prototype.setItem;
      if (orig) Storage.prototype.setItem = orig;
    });

    // 3. Formatting shortcuts (Mod-b / Mod-i / Mod-e)
    await input.fill('');
    await input.click();
    await input.pressSequentially('测试词');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+b');
    await waitForEditorValue(page, '#reply', '**测试词**');
    await page.keyboard.press('Control+b');
    await waitForEditorValue(page, '#reply', '测试词');
    await page.keyboard.press('Control+i');
    await waitForEditorValue(page, '#reply', '*测试词*');
    await page.keyboard.press('Control+i');
    await waitForEditorValue(page, '#reply', '测试词');
    await page.keyboard.press('Control+e');
    await waitForEditorValue(page, '#reply', '`测试词`');
    await page.keyboard.press('Control+e');
    await waitForEditorValue(page, '#reply', '测试词');

    // 4. Smart Enter: fenced code block, unordered/ordered list continuation + empty-item exit, blockquote, Tab indent, IME guard
    await input.fill('');
    await input.click();
    await input.pressSequentially('```ts');
    await input.press('Enter');
    assert.equal(
      fixture.sent.length,
      0,
      'Enter after opening fence enters code block instead of sending',
    );
    await input.pressSequentially('const x = 1;');
    await input.press('Enter');
    assert.equal(
      fixture.sent.length,
      0,
      'Enter inside code block inserts newline instead of sending',
    );
    await input.pressSequentially('```');

    // Unordered list continuation + Tab/Shift-Tab + empty-item exit
    await input.fill('');
    await input.click();
    await input.pressSequentially('- 第一项');
    await input.press('Enter');
    assert.equal(fixture.sent.length, 0, 'Enter in list continues list instead of sending');
    assert.equal(await editorValue(input), '• 第一项\n- ');
    await input.press('Tab');
    assert.equal(await editorValue(input), '• 第一项\n  - ');
    await input.press('Shift+Tab');
    assert.equal(await editorValue(input), '• 第一项\n- ');
    await input.press('Enter');
    assert.equal(fixture.sent.length, 0, 'Enter on empty list item exits list without sending');
    assert.equal(await editorValue(input), '• 第一项\n');

    // Ordered list auto-increment + empty-item exit
    await input.fill('');
    await input.click();
    await input.pressSequentially('1. 步骤一');
    await input.press('Enter');
    assert.equal(await editorValue(input), '1. 步骤一\n2. ');
    await input.press('Enter');
    assert.equal(await editorValue(input), '1. 步骤一\n');

    // Blockquote continuation + empty-item exit
    await input.fill('');
    await input.click();
    await input.pressSequentially('> 引用');
    await input.press('Enter');
    assert.equal(await editorValue(input), '引用\n> ');
    await input.press('Enter');
    assert.equal(await editorValue(input), '引用\n');

    // Tab on a plain paragraph does NOT trap keyboard focus
    await input.fill('普通段落');
    await input.click();
    await page.keyboard.press('Tab');
    assert.equal(
      await input.evaluate((el) => el === document.activeElement),
      false,
      'Tab on plain paragraph moves focus out of the editor',
    );

    // Chinese IME composing Enter must NOT send
    await input.click();
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    assert.equal(fixture.sent.length, 0, 'composing Enter never sends');

    // Normal paragraph Enter sends on desktop fine pointer
    await input.press('Enter');
    await page.getByTestId('transcript').getByText('普通段落', { exact: true }).waitFor();
    assert.equal(fixture.sent.at(-1), '普通段落');

    // Ctrl+Enter sends even from inside a list item
    await input.click();
    await input.pressSequentially('- 强制发送列表');
    await input.press('Control+Enter');
    await page.getByTestId('transcript').getByText('强制发送列表', { exact: true }).waitFor();
    assert.equal(fixture.sent.at(-1), '- 强制发送列表');

    // 5. @mention popover + inline .cm-md-mention highlight in CM6 + UserBubble Markdown & mention invariants
    await input.click();
    await input.fill(
      '# 排查结论\n请看 **加粗** *斜体* ~~旧方案~~ `check()` [官网](https://example.com) [危险](javascript:alert(1)) <script>window.__xss=1</script> ',
    );
    await input.pressSequentially('@');
    const popover = page.getByTestId('mention-popover');
    await popover.waitFor();
    await input.press('Enter');
    await popover.waitFor({ state: 'hidden' });
    await page.locator('.cm-md-mention', { hasText: '@旁路目标会话' }).waitFor();

    // Append blockquote, list, and fenced code block mentioning @旁路目标会话 inside code (must not trigger mention inside code)
    await input.press('Shift+Enter');
    await input.pressSequentially('> 关键引用');
    await input.press('Shift+Enter');
    await input.pressSequentially('- 列表一');
    await input.press('Enter');
    await input.pressSequentially('列表二');
    await input.press('Enter');
    await input.press('Enter');
    await input.pressSequentially('```ts');
    await input.press('Enter');
    await input.pressSequentially('const ref = "@旁路目标会话";');
    await input.press('Enter');
    await input.pressSequentially('```');
    await input.press('Control+Enter');

    const richBubble = page
      .getByTestId('transcript')
      .locator('.flow-user:not([data-message-id^="submission:"])')
      .filter({ hasText: '排查结论' })
      .last();
    await richBubble.locator('.flow-user-words.is-markdown h1', { hasText: '排查结论' }).waitFor();
    await page.getByTestId('submission-preview').waitFor({ state: 'detached' });
    assert.equal(
      await richBubble.locator('.flow-user-words strong', { hasText: '加粗' }).count(),
      1,
    );
    assert.equal(await richBubble.locator('.flow-user-words em', { hasText: '斜体' }).count(), 1);
    assert.equal(
      await richBubble.locator('.flow-user-words del', { hasText: '旧方案' }).count(),
      1,
    );
    assert.equal(
      await richBubble.locator('.flow-user-words code', { hasText: 'check()' }).count(),
      1,
    );
    assert.equal(
      await richBubble.locator('.flow-user-words blockquote', { hasText: '关键引用' }).count(),
      1,
    );
    assert.equal(await richBubble.locator('.flow-user-words ul li').count(), 2);
    assert.equal(
      await richBubble.locator('.flow-user-code .flow-user-code-lang', { hasText: 'ts' }).count(),
      1,
    );
    assert.equal(
      await richBubble.locator('a[href="https://example.com/"]').count(),
      1,
      'safe https link renders as anchor',
    );
    assert.equal(
      await richBubble.locator('a[href^="javascript:"]').count(),
      0,
      'unsafe javascript: link is blocked',
    );
    assert.equal(
      await richBubble.locator('script').count(),
      0,
      'raw HTML script is never injected',
    );
    assert.equal(await page.evaluate(() => Reflect.get(window, '__xss')), undefined);
    assert.equal((await richBubble.innerText()).includes('<pier-mentions>'), false);

    // Inline @mention chip exists in prose, does NOT exist inside code block, and does NOT duplicate in trailing bar
    const inlineChip = richBubble.locator(
      'button.flow-mention-inline[data-testid="message-mention"]',
    );
    assert.equal(await inlineChip.count(), 1);
    assert.equal(
      await richBubble.locator('.flow-user-code [data-testid="message-mention"]').count(),
      0,
      'code block never turns @title into mention chip',
    );
    assert.equal(
      await richBubble.locator('.flow-mention-bar').count(),
      0,
      'inline matched mention does not duplicate in trailing bar',
    );

    // Clicking the inline mention chip opens side pane, whose Composer also uses Markdown editor
    await inlineChip.click();
    const sidePane = page.getByTestId('pier-side-pane');
    await sidePane.waitFor();
    await sidePane.getByText('旁路目标内容：已确认配置正常。').waitFor();
    assert.equal(
      await sidePane.locator('[data-markdown-editor="true"]').count(),
      1,
      'side pane Composer also renders Markdown live editor',
    );
    await sidePane.getByTestId('side-pane-close').click();
    await sidePane.waitFor({ state: 'detached' });

    // 6. Code-only @mention with envelope MUST NOT match inline and MUST appear in trailing .flow-mention-bar
    const codeOnlyMessage = formatMentionEnvelope('只出现在代码里：`@旁路目标会话`', [
      {
        sessionId: peerPublicId,
        title: fixture.peerSession.title,
        agent: 'codex',
        deviceName: '本机',
        hasSummary: false,
      },
    ]);
    await fixture.adapter.send!(
      fixture.mainSession.nativeId,
      codeOnlyMessage,
      undefined,
      undefined,
      { requestId: 'req-code-only' },
    );
    const codeOnlyBubble = page
      .getByTestId('transcript')
      .locator('.flow-user')
      .filter({ hasText: '只出现在代码里' })
      .last();
    await codeOnlyBubble.waitFor();
    assert.equal(
      await codeOnlyBubble.locator('.flow-user-words [data-testid="message-mention"]').count(),
      0,
      'inline code @mention is not treated as clickable inline mention',
    );
    assert.equal(
      await codeOnlyBubble
        .locator('.flow-mention-bar button.flow-mention-chip[data-testid="message-mention"]')
        .count(),
      1,
      'unmatched code-only mention still appears in trailing bar',
    );

    // Regression guard: mention whose title contains Markdown syntax (`修复 **登录**`) is split by remark,
    // so it MUST NOT vanish from both inline prose and trailing bar
    const mdTitleMessage = formatMentionEnvelope('请看 @修复 **登录** 的记录', [
      {
        sessionId: peerPublicId,
        title: '修复 **登录**',
        agent: 'codex',
        deviceName: '本机',
        hasSummary: false,
      },
    ]);
    await fixture.adapter.send!(
      fixture.mainSession.nativeId,
      mdTitleMessage,
      undefined,
      undefined,
      { requestId: 'req-md-title' },
    );
    const mdTitleBubble = page
      .getByTestId('transcript')
      .locator('.flow-user')
      .filter({ hasText: '的记录' })
      .last();
    await mdTitleBubble.waitFor();
    assert.equal(
      await mdTitleBubble
        .locator('.flow-mention-bar button.flow-mention-chip[data-testid="message-mention"]')
        .count(),
      1,
      'mention split by Markdown emphasis remains clickable in trailing bar',
    );

    // 7. Long Markdown message folds at 14.5 lines and toggles expand/collapse
    const longMd = Array.from({ length: 20 }, (_, i) => `- 第 ${i + 1} 条检查项 **详细说明**`).join(
      '\n',
    );
    await fixture.adapter.send!(fixture.mainSession.nativeId, longMd, undefined, undefined, {
      requestId: 'req-long-md',
    });
    const longBubble = page
      .getByTestId('transcript')
      .locator('.flow-user')
      .filter({ hasText: '第 20 条检查项' })
      .last();
    await longBubble.locator('.flow-user-words[data-folded]').waitFor();
    await longBubble.getByRole('button', { name: '展开' }).click();
    assert.equal(await longBubble.locator('.flow-user-words[data-folded]').count(), 0);
    await longBubble.getByRole('button', { name: '收起' }).click();
    await longBubble.locator('.flow-user-words[data-folded]').waitFor();

    // 8. Image paste into CM6 must NOT be swallowed
    await input.click();
    await input.evaluate((el) => {
      const bytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
        ),
        (c) => c.charCodeAt(0),
      );
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'pasted-shot.png', { type: 'image/png' }));
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    });
    await page.getByAltText('pasted-shot.png', { exact: true }).waitFor();
    await page.getByRole('button', { name: '移除 pasted-shot.png' }).click();
    await page.getByAltText('pasted-shot.png', { exact: true }).waitFor({ state: 'detached' });

    // 9. Voice dictation compatibility in CM6 mode (cancel does NOT enter undo history; commit preserves text)
    const mic = page.getByRole('button', { name: '语音输入', exact: true });
    await input.fill('');
    await mic.click();
    await page.waitForFunction(() => Boolean(Reflect.get(window, '__speech')));
    await page.evaluate(() => {
      const speech = Reflect.get(window, '__speech') as {
        onresult(e: { results: Array<Array<{ transcript: string }>> }): void;
      };
      speech.onresult({ results: [[{ transcript: '已取消的临时听写' }]] });
    });
    await waitForEditorValue(page, '#reply', '已取消的临时听写');
    await page.keyboard.press('Escape');
    await waitForEditorValue(page, '#reply', '');
    await input.click();
    await page.keyboard.press('Control+z');
    assert.equal(
      await editorValue(input),
      '',
      'cancelled dictation preview cannot be resurrected by undo',
    );

    await mic.click();
    await page.waitForFunction(() => Boolean(Reflect.get(window, '__speech')));
    await page.evaluate(() => {
      const speech = Reflect.get(window, '__speech') as {
        onresult(e: { results: Array<Array<{ transcript: string }>> }): void;
      };
      speech.onresult({ results: [[{ transcript: '语音听写结果' }]] });
    });
    await waitForEditorValue(page, '#reply', '语音听写结果');
    assert.equal(await input.isEditable(), false, 'editor is read-only during dictation');
    await page.getByRole('button', { name: '停止语音输入' }).click();
    await page.waitForFunction(
      () => document.querySelector('#reply')?.getAttribute('aria-readonly') !== 'true',
    );
    assert.equal(await input.isEditable(), true);
    assert.equal(await editorValue(input), '语音听写结果');

    // 10. Auto-height grows and scrolls internally when content exceeds max-height
    const tallDraft = Array.from({ length: 18 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
    await input.fill(tallDraft);
    const scrollerMetrics = await page
      .locator('.md-editor-shell.is-composer .cm-scroller')
      .evaluate((el) => ({
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }));
    assert.ok(scrollerMetrics.clientHeight <= 222, 'composer scroller respects max-height');
    assert.ok(
      scrollerMetrics.scrollHeight > scrollerMetrics.clientHeight,
      'tall content scrolls internally',
    );

    // 11. Settings toggle OFF -> lossless draft fallback to <textarea>, NewSession fallback, UserBubble plain text, reload persistence
    const rawDraft = '## 保留草稿\n含 **加粗** 与 `code`';
    await input.fill(rawDraft);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const settings = page.getByRole('main', { name: '设置' });
    const mdSwitch = settings.getByRole('switch', { name: /Markdown/ });
    await mdSwitch.waitFor();
    assert.equal(await mdSwitch.getAttribute('aria-checked'), 'true');
    await mdSwitch.click();
    assert.equal(await mdSwitch.getAttribute('aria-checked'), 'false');
    await page.getByRole('button', { name: '返回应用' }).click();

    // Composer immediately falls back to native <textarea> with lossless raw draft
    await page.locator('textarea[data-testid="reply-input"]').waitFor();
    assert.equal(await page.locator('[data-markdown-editor="true"]').count(), 0);
    assert.equal(await editorValue(input), rawDraft);

    // UserBubble immediately falls back to plain text (pre-wrap, raw # 排查结论, inline mention still works)
    assert.equal(await richBubble.locator('.flow-user-words.is-markdown').count(), 0);
    assert.ok((await richBubble.locator('.flow-user-words').innerText()).includes('# 排查结论'));
    assert.equal(
      await richBubble.locator('button.flow-mention-inline[data-testid="message-mention"]').count(),
      2,
      'plain-text fallback matches both prose and fenced-block @mentions verbatim',
    );

    // Home Composer (NewSession) also falls back to native <textarea> when switch is OFF
    await page.getByTestId('sidebar-new-chat').click();
    const home = page.getByTestId('home-composer');
    await home.locator('textarea#new-session-prompt').waitFor();
    await page.getByTestId('session-row').filter({ hasText: '编辑器验证主会话' }).click();
    await page.locator('textarea[data-testid="reply-input"]').waitFor();

    // Reload persists OFF state
    await page.reload();
    await page.locator('textarea[data-testid="reply-input"]').waitFor();
    assert.equal(await editorValue(input), rawDraft);

    // Toggle back ON + switch to Dark theme -> verify NewSession uses CM6 live preview and mobile 390x844 has zero horizontal overflow
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await mdSwitch.waitFor();
    assert.equal(await mdSwitch.getAttribute('aria-checked'), 'false');
    await mdSwitch.click();
    assert.equal(await mdSwitch.getAttribute('aria-checked'), 'true');
    await settings.getByRole('button', { name: '外观', exact: true }).click();
    await settings.getByRole('radio', { name: /深色/ }).check();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');

    // Mobile 390x844 checks in dark theme
    await page.setViewportSize({ width: 390, height: 844 });
    await settings.getByRole('button', { name: '常规', exact: true }).click();
    await mdSwitch.waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'settings page has zero horizontal overflow on 390px mobile',
    );
    await page.getByRole('button', { name: '返回应用' }).click();
    await page.locator('[data-markdown-editor="true"]').waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'thread with Markdown editor and bubbles has zero horizontal overflow on 390px mobile',
    );

    // Verify Home Composer (NewSession) in CM6 mode with smart list Enter and mobile zero overflow
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.getByTestId('sidebar-new-chat').click();
    await home.locator('[data-markdown-editor="true"]').waitFor();
    const homeInput = home.getByLabel('首条消息');
    await homeInput.click();
    await homeInput.pressSequentially('- 任务一');
    await homeInput.press('Enter');
    assert.equal(await editorValue(homeInput), '• 任务一\n- ');
    await page.setViewportSize({ width: 390, height: 844 });
    // The mobile root is the session list; enter the compose layer by URL so the draft stays mounted.
    await page.evaluate(() => {
      location.hash = 'compose=1';
    });
    await home.locator('[data-markdown-editor="true"]').waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'home composer with Markdown editor has zero horizontal overflow on 390px mobile',
    );

    assert.deepEqual(pageErrors, [], 'zero uncaught page errors');
  },
);

test(
  'macOS Ctrl+K does not truncate draft and non-image session preserves plain text on mixed paste',
  { timeout: 30_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), 'pier-editor-md-mac-'));
    t.after(() => rm(state, { recursive: true, force: true }));
    const fixture = createFixtureHarness({ supportsImageInput: false });
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'editor-md-mac-fixture' }],
      () => true,
    );
    const mainPublicId = (await service.list()).sessions.find(
      (s) => s.nativeId === fixture.mainSession.nativeId,
    )!.id;
    const journal = new SendJournal(state);
    const server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => server.close());
    const base = await server.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1280, height: 860 },
    });
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    });

    await page.goto(
      `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(mainPublicId)}`,
    );
    const input = page.getByTestId('reply-input');
    await input.waitFor();
    await input.click();
    await input.fill('回复草稿不要删');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Control+k');
    assert.equal(
      await editorValue(input),
      '回复草稿不要删',
      'macOS Ctrl+K must not run CM6 deleteToLineEnd',
    );
    assert.equal(
      await page.evaluate(
        () => (document.activeElement as HTMLInputElement | null)?.type === 'search',
      ),
      true,
      'Ctrl+K focuses the unified search input',
    );
    await page.keyboard.press('Escape');

    // Non-image session must NOT swallow mixed (text/plain + image file) paste
    await input.click();
    await input.fill('');
    await input.evaluate((el) => {
      const bytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC',
        ),
        (c) => c.charCodeAt(0),
      );
      const dt = new DataTransfer();
      dt.setData('text/plain', '仅保留这段纯文本');
      dt.items.add(new File([bytes], 'ignored.png', { type: 'image/png' }));
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    });
    await waitForEditorValue(page, '#reply', '仅保留这段纯文本');
    assert.equal(await page.locator('.draft-photos').count(), 0);
  },
);
