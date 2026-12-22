import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  buildAssistantMessageExcerpt,
  buildUserMessageExcerpt,
  copyExcerptText,
  extractUserExcerptText,
  formatForwardedExcerpt,
  formatQuotedExcerpt,
} from '../packages/react/src/flow/message-excerpt.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { editorRawValue } from './fixtures/editor.ts';

interface RecordedSend {
  nativeId: string;
  text: string;
}

function makeMessage(partial: Partial<Message> & Pick<Message, 'id' | 'role' | 'text'>): Message {
  return {
    at: '2026-12-22T10:00:00.000Z',
    ...partial,
  };
}

test('message-excerpt pure helpers strip envelopes, format quotes/forwards, and guard clipboard', async () => {
  const envelopedUser = makeMessage({
    id: 'u1',
    role: 'user',
    text:
      '<pier-peer-message from="peer-1" title="Peer">\n跨会话消息。\n</pier-peer-message>\n' +
      '请核对最新构建结果\n\n' +
      '<pier-mentions>\n- @Alpha | id=s-alpha | agent=codex\n</pier-mentions>',
  });
  const legacyUser = makeMessage({
    id: 'u2',
    role: 'user',
    text: '补充说明行\n\n<pier-session-mentions>\n- @Legacy | id=s-legacy\n</pier-session-mentions>',
  });

  const cleanUserText = extractUserExcerptText([envelopedUser, legacyUser]);
  assert.equal(cleanUserText, '请核对最新构建结果\n补充说明行');
  assert.ok(!cleanUserText.includes('<pier-mentions>'));
  assert.ok(!cleanUserText.includes('<pier-session-mentions>'));
  assert.ok(!cleanUserText.includes('<pier-peer-message'));

  const userExcerpt = buildUserMessageExcerpt('sess-src', [envelopedUser, legacyUser]);
  assert.ok(userExcerpt);
  assert.deepEqual(userExcerpt.messageIds, ['u1', 'u2']);
  assert.equal(userExcerpt.role, 'user');

  const toolMsg = makeMessage({
    id: 't1',
    role: 'assistant',
    text: 'raw tool text',
    presentation: { kind: 'tool', name: 'read_file', status: 'completed' },
  });
  assert.equal(buildAssistantMessageExcerpt('sess-src', toolMsg), null);

  const emptyUser = makeMessage({ id: 'u-empty', role: 'user', text: '   \n  ' });
  assert.equal(buildUserMessageExcerpt('sess-src', [emptyUser]), null);

  const assistantMsg = makeMessage({
    id: 'a1',
    role: 'assistant',
    text: '第一行结论\n\n第二行细节',
  });
  const assistantExcerpt = buildAssistantMessageExcerpt('sess-src', assistantMsg);
  assert.ok(assistantExcerpt);

  const quoted = formatQuotedExcerpt(assistantExcerpt, { isEn: false });
  assert.equal(quoted, '> 第一行结论\n>\n> 第二行细节\n\n');

  const forwardedZh = formatForwardedExcerpt(assistantExcerpt, {
    sourceTitle: '源会话 Alpha',
    note: '请确认这条结论',
    isEn: false,
  });
  assert.equal(
    forwardedZh,
    '转发自「源会话 Alpha」（助手）：\n> 第一行结论\n>\n> 第二行细节\n\n请确认这条结论',
  );

  const forwardedEn = formatForwardedExcerpt(userExcerpt, {
    sourceTitle: 'Source Alpha',
    note: 'Please review',
    isEn: true,
  });
  assert.ok(forwardedEn.startsWith('Forwarded from "Source Alpha" (User):\n> 请核对最新构建结果'));
  assert.ok(forwardedEn.endsWith('\n\nPlease review'));

  const hugeExcerpt = {
    ...assistantExcerpt,
    text: 'A'.repeat(500),
  };
  const clipped = formatForwardedExcerpt(hugeExcerpt, {
    sourceTitle: 'Long',
    isEn: false,
    maxChars: 120,
  });
  assert.ok(clipped.includes('…（已截断）'));
  assert.ok(clipped.length < 220);

  const noClipboard = await copyExcerptText('hello');
  assert.equal(noClipboard.ok, false);
  const emptyCopy = await copyExcerptText('');
  assert.equal(emptyCopy.ok, false);
});

async function createWebFixture(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'pier-msg-actions-'));
  const pluginEntry = join(state, 'ranker-probe.mjs');

  const entries: NativeSession[] = [
    {
      nativeId: 'src-session',
      title: 'Origin Analysis',
      cwd: join(state, 'repo-main'),
      updatedAt: '2026-12-22T10:05:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'review-session',
      title: 'Review Target',
      cwd: join(state, 'repo-main'),
      updatedAt: '2026-12-22T10:04:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'deploy-session',
      title: 'Deploy Target',
      cwd: join(state, 'repo-ops'),
      updatedAt: '2026-12-22T10:03:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'solo-session',
      title: 'Solo Notes',
      cwd: join(state, 'repo-solo'),
      updatedAt: '2026-12-22T10:02:00.000Z',
      activity: { state: 'idle' },
    },
  ];

  const sendCalls: RecordedSend[] = [];
  let failNextSend = false;

  const lookup = async (id: string) => {
    const found = entries.find((s) => s.nativeId === id);
    assert.ok(found, `Unknown native session ${id}`);
    return found;
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return entries;
    },
    lookup,
    async read(id) {
      const session = await lookup(id);
      if (id === 'src-session') {
        return {
          session,
          messages: [
            makeMessage({
              id: 'm-user-1',
              role: 'user',
              text: '请总结本次性能基线变化\n\n<pier-mentions>\n- @Review Target | id=placeholder | agent=codex\n</pier-mentions>',
            }),
            makeMessage({
              id: 'm-ans-1',
              role: 'assistant',
              text: '核心结论：冷启动耗时从 420ms 降至 180ms。\n建议直接合入主干。',
            }),
          ],
          access: { mode: 'reply' },
        };
      }
      return {
        session,
        messages: [
          makeMessage({
            id: `${id}-u1`,
            role: 'user',
            text: `Hello from ${session.title}`,
          }),
          makeMessage({
            id: `${id}-a1`,
            role: 'assistant',
            text: `Ready in ${session.title}.`,
          }),
        ],
        access: { mode: 'reply' },
      };
    },
    async send(id, text) {
      if (failNextSend) {
        failNextSend = false;
        throw new Error('Simulated forward delivery failure');
      }
      sendCalls.push({ nativeId: id, text });
      return { nativeId: id };
    },
  };

  const service = new PierService([{ adapter, source: 'fwdtest' }], () => true);
  const journal = new SendJournal(state);

  const sessions = await service.list();
  const idByNative = new Map(sessions.sessions.map((s) => [s.nativeId, s.id]));
  const srcId = idByNative.get('src-session')!;
  const reviewId = idByNative.get('review-session')!;
  const deployId = idByNative.get('deploy-session')!;
  const soloId = idByNative.get('solo-session')!;

  await writeFile(
    pluginEntry,
    `
export function register(host) {
  host.registerMentionRanker(({ excludeSessionId, isEn }) => {
    const map = new Map();
    const group = {
      id: 'priority-team',
      label: isEn ? 'Priority Squad' : '重点协作组',
      badge: excludeSessionId === ${JSON.stringify(srcId)} ? (isEn ? 'Active group' : '当前分组') : undefined,
      order: 0,
    };
    map.set(${JSON.stringify(reviewId)}, {
      score: 120,
      label: isEn ? 'Lead' : '主力',
      highlight: true,
      group,
    });
    map.set(${JSON.stringify(deployId)}, {
      score: 80,
      label: isEn ? 'Ops' : '发布',
      group,
    });
    return map;
  });
}
`,
    'utf8',
  );

  const rankerPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'ranker-probe',
    name: 'Ranker Probe',
    version: '0.1.0',
    description: 'Registers a custom mention ranker for E2E verification.',
    web: { entryFile: pluginEntry },
  };

  const server = buildServer({
    service,
    journal,
    plugins: [rankerPlugin],
    webRoot: resolve('apps/web/dist'),
  });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const listed = await client.list();
  assert.equal(listed.sessions.length, 4);

  return {
    base,
    token: journal.token,
    ids: { srcId, reviewId, deployId, soloId },
    sendCalls,
    setFailNextSend(next: boolean) {
      failNextSend = next;
    },
  };
}

test(
  'Playwright desktop (1440x900 light & dark): copy, quote, forward draft, forward direct send & error recovery',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createWebFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      t.diagnostic(`desktop ${theme}`);
      fixture.sendCalls.length = 0;

      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(8000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      page.on('request', (req) => {
        if (
          req.method() === 'POST' &&
          req.url().includes('/api/sessions/') &&
          req.url().endsWith('/messages')
        ) {
          try {
            capturedRequests.push({
              url: req.url(),
              body: JSON.parse(req.postData() || '{}') as Record<string, unknown>,
            });
          } catch {
            // ignore non-json
          }
        }
      });

      await page.addInitScript(
        ({ themeMode }) => {
          localStorage.setItem('ai-pier.theme', themeMode);
          localStorage.setItem('ai-pier.editor-markdown', 'false');
          const copied: string[] = [];
          (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = copied;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (value: string) => {
                copied.push(value);
              },
            },
          });
        },
        { themeMode: theme },
      );

      const sessionUrl = (id: string) =>
        `${fixture.base}/?lang=zh#token=${encodeURIComponent(fixture.token)}&session=${encodeURIComponent(id)}`;

      await page.goto(sessionUrl(fixture.ids.srcId));
      const assistantMsg = page.locator('[data-message-id="m-ans-1"]');
      const userMsg = page.locator('[data-message-id="m-user-1"]');
      await assistantMsg.waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), theme);

      // Zero layout shift on hover
      const boxBefore = await assistantMsg.boundingBox();
      assert.ok(boxBefore);
      await assistantMsg.hover();
      const copyBtn = assistantMsg.getByTestId('message-action-copy');
      await copyBtn.waitFor({ state: 'visible' });
      const boxAfter = await assistantMsg.boundingBox();
      assert.ok(boxAfter);
      assert.ok(
        Math.abs(boxAfter.height - boxBefore.height) < 1,
        'no vertical layout shift on hover',
      );
      assert.ok(Math.abs(boxAfter.y - boxBefore.y) < 1, 'no y shift on hover');

      // Copy assistant message & verify feedback
      await copyBtn.click();
      await page.waitForFunction(
        () =>
          ((window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.length ?? 0) === 1,
      );
      assert.equal(await copyBtn.innerText(), '已复制');
      const copied1 = await page.evaluate(
        () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.[0],
      );
      assert.equal(copied1, '核心结论：冷启动耗时从 420ms 降至 180ms。\n建议直接合入主干。');

      // Copy user message: must strip <pier-mentions> envelope
      await userMsg.hover();
      await userMsg.getByTestId('message-action-copy').click();
      await page.waitForFunction(
        () =>
          ((window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.length ?? 0) === 2,
      );
      const copied2 = await page.evaluate(
        () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.[1],
      );
      assert.equal(copied2, '请总结本次性能基线变化');
      assert.ok(!copied2?.includes('<pier-mentions>'));

      // Quote assistant message into current composer without auto-sending
      await assistantMsg.hover();
      await assistantMsg.getByTestId('message-action-quote').click();
      const composerInput = page.getByTestId('reply-input');
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]');
        return Boolean(el && el.value.includes('> 核心结论：冷启动耗时从 420ms 降至 180ms。'));
      });
      const quotedDraft = await editorRawValue(composerInput);
      assert.ok(quotedDraft.startsWith('> 核心结论：冷启动耗时从 420ms 降至 180ms。'));
      assert.equal(fixture.sendCalls.length, 0);

      // Forward -> verify custom mentionRanker groups, search filter, and draft handoff
      await assistantMsg.hover();
      await assistantMsg.getByTestId('message-action-forward').click();
      const modal = page.getByTestId('forward-message-modal');
      await modal.waitFor({ state: 'visible' });

      // Custom ranker group should be active
      const groupLabels = await modal
        .locator('[data-testid="forward-group"] .mention-group-label')
        .allTextContents();
      assert.deepEqual(groupLabels, ['重点协作组', '独立会话']);
      assert.equal(
        await modal
          .locator('[data-testid="forward-group"]')
          .first()
          .locator('.mention-group-badge')
          .innerText(),
        '当前分组',
      );
      const firstOption = modal.getByTestId('forward-session-option').first();
      assert.equal(await firstOption.getAttribute('data-session-id'), fixture.ids.reviewId);
      assert.equal(await firstOption.locator('.mention-plugin-badge').innerText(), '主力');

      // Current session appears last with current-session badge
      const lastOption = modal.getByTestId('forward-session-option').last();
      assert.equal(await lastOption.getAttribute('data-session-id'), fixture.ids.srcId);
      assert.equal(await lastOption.locator('.fwd-current-badge').innerText(), '当前会话');

      // Search filtering works
      const searchInput = modal.getByTestId('forward-search-input');
      await searchInput.fill('Deploy');
      assert.equal(await modal.getByTestId('forward-session-option').count(), 1);
      assert.equal(
        await modal.getByTestId('forward-session-option').first().getAttribute('data-session-id'),
        fixture.ids.deployId,
      );
      await searchInput.fill('');

      // Draft handoff to Review Target (no send!)
      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.reviewId}"]`,
        )
        .click();
      await modal.getByTestId('forward-note-input').fill('请复核基线指标');
      await modal.getByTestId('forward-draft-btn').click();
      await modal.waitFor({ state: 'hidden' });

      await page.waitForFunction(
        (targetId) => location.hash.includes(encodeURIComponent(targetId)),
        fixture.ids.reviewId,
      );
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]');
        return Boolean(el && el.value.includes('转发自「Origin Analysis」（助手）：'));
      });
      const targetDraft = await editorRawValue(page.getByTestId('reply-input'));
      assert.ok(targetDraft.includes('转发自「Origin Analysis」（助手）：'));
      assert.ok(targetDraft.includes('> 核心结论：冷启动耗时从 420ms 降至 180ms。'));
      assert.ok(targetDraft.includes('请复核基线指标'));
      assert.equal(
        await page.getByTestId('draft-mention-chip').first().getAttribute('data-session-id'),
        fixture.ids.srcId,
      );
      assert.equal(fixture.sendCalls.length, 0);

      // Navigate back to source session and test Direct Send (POST /api/sessions/:id/messages)
      await page.goto(sessionUrl(fixture.ids.srcId));
      await userMsg.waitFor();
      await userMsg.hover();
      await userMsg.getByTestId('message-action-forward').click();
      await modal.waitFor({ state: 'visible' });

      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.deployId}"]`,
        )
        .click();
      await modal.getByTestId('forward-note-input').fill('立即同步给发布通道');
      await modal.getByTestId('forward-send-btn').click();
      await modal.waitFor({ state: 'hidden' });

      const toast = page.getByTestId('forward-toast');
      await toast.waitFor({ state: 'visible' });
      assert.equal(fixture.sendCalls.length, 1);
      assert.equal(fixture.sendCalls[0].nativeId, 'deploy-session');
      assert.ok(fixture.sendCalls[0].text.includes('转发自「Origin Analysis」（用户）：'));
      assert.ok(fixture.sendCalls[0].text.includes('> 请总结本次性能基线变化'));
      assert.ok(fixture.sendCalls[0].text.includes('立即同步给发布通道'));
      assert.ok(!fixture.sendCalls[0].text.includes('id=placeholder'));

      const postReq = capturedRequests.at(-1);
      assert.ok(postReq);
      assert.ok(postReq.url.includes(encodeURIComponent(fixture.ids.deployId)));
      assert.equal(typeof postReq.body.text, 'string');
      assert.ok(!(postReq.body.text as string).includes('<pier-mentions>'));
      const sentMentions = postReq.body.mentions as Array<{ sessionId?: string }> | undefined;
      assert.ok(
        Array.isArray(sentMentions) && sentMentions.some((m) => m.sessionId === fixture.ids.srcId),
      );

      // Click toast CTA to jump to target session
      await toast.getByTestId('forward-toast-open').click();
      await page.waitForFunction(
        (targetId) => location.hash.includes(encodeURIComponent(targetId)),
        fixture.ids.deployId,
      );

      // Test send failure keeps modal open, displays visible error, and preserves note
      await page.goto(sessionUrl(fixture.ids.srcId));
      await assistantMsg.waitFor();
      await assistantMsg.hover();
      await assistantMsg.getByTestId('message-action-forward').click();
      await modal.waitFor({ state: 'visible' });
      fixture.setFailNextSend(true);
      await modal
        .locator(`[data-testid="forward-session-option"][data-session-id="${fixture.ids.soloId}"]`)
        .click();
      await modal.getByTestId('forward-note-input').fill('失败时不能丢失的附言');
      await modal.getByTestId('forward-send-btn').click();

      const errorBanner = modal.getByTestId('forward-error');
      await errorBanner.waitFor({ state: 'visible' });
      assert.ok((await errorBanner.innerText()).trim().length > 0);
      assert.equal(await modal.isVisible(), true);
      assert.equal(
        await modal.getByTestId('forward-note-input').inputValue(),
        '失败时不能丢失的附言',
      );

      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  },
);

test(
  'Playwright mobile (390x844 light & 390x667 dark): trigger Bottom Sheet, 44px hit targets, scroll lock, zero overflow & forward sheet',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createWebFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    const viewports = [
      { width: 390, height: 844, theme: 'light' as const },
      { width: 390, height: 667, theme: 'dark' as const },
    ];

    for (const vp of viewports) {
      t.diagnostic(`mobile ${vp.width}x${vp.height} ${vp.theme}`);
      const page = await browser.newPage({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: true,
        isMobile: true,
      });
      page.setDefaultTimeout(8000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.addInitScript(
        ({ themeMode }) => {
          localStorage.setItem('ai-pier.theme', themeMode);
          localStorage.setItem('ai-pier.editor-markdown', 'false');
        },
        { themeMode: vp.theme },
      );

      await page.goto(
        `${fixture.base}/?lang=zh#token=${encodeURIComponent(fixture.token)}&session=${encodeURIComponent(fixture.ids.srcId)}`,
      );
      const assistantMsg = page.locator('[data-message-id="m-ans-1"]');
      await assistantMsg.waitFor();
      assert.equal(await page.locator('html').getAttribute('data-theme'), vp.theme);

      // Mobile trigger is visible and desktop floating bar is hidden
      const trigger = assistantMsg.getByTestId('message-action-trigger');
      await trigger.waitFor({ state: 'visible' });
      assert.equal(await assistantMsg.getByTestId('message-action-bar').isVisible(), false);

      // Open Bottom Sheet via trigger tap
      await trigger.tap();
      const sheet = page.getByTestId('message-action-sheet');
      await sheet.waitFor({ state: 'visible' });
      assert.equal(await sheet.getAttribute('role'), 'dialog');
      assert.equal(await sheet.getAttribute('aria-modal'), 'true');

      // Scroll lock active while sheet is open
      assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');

      // Verify >= 44px hit targets and zero horizontal overflow
      const sheetMetrics = await sheet.evaluate((el) => {
        const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button'));
        const minHeight = Math.min(...buttons.map((b) => b.getBoundingClientRect().height));
        return {
          minHeight,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          sheetOverflow: el.scrollWidth - el.clientWidth,
          fitsWidth: el.getBoundingClientRect().right <= window.innerWidth + 1,
        };
      });
      assert.ok(
        sheetMetrics.minHeight >= 44,
        `Expected >= 44px hit target, got ${sheetMetrics.minHeight}`,
      );
      assert.equal(sheetMetrics.docOverflow, 0);
      assert.equal(sheetMetrics.sheetOverflow, 0);
      assert.equal(sheetMetrics.fitsWidth, true);

      // Dismiss via backdrop click and verify scroll lock restored
      const backdrop = page.getByTestId('message-action-sheet-backdrop');
      await backdrop.click({ position: { x: 20, y: 20 } });
      await sheet.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => document.body.style.overflow), '');

      // Quote from mobile Bottom Sheet must NOT auto-focus soft keyboard
      await trigger.tap();
      await sheet.waitFor({ state: 'visible' });
      await sheet.getByTestId('message-sheet-quote').tap();
      await sheet.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]');
        return Boolean(el && el.value.includes('> 核心结论：冷启动耗时从 420ms 降至 180ms。'));
      });
      const focusedTestId = await page.evaluate(() =>
        document.activeElement?.getAttribute('data-testid'),
      );
      assert.notEqual(focusedTestId, 'reply-input', 'mobile quote must not auto-focus composer');

      // Open Forward Bottom Sheet from message sheet
      await trigger.tap();
      await sheet.waitFor({ state: 'visible' });
      await sheet.getByTestId('message-sheet-forward').tap();
      const fwdModal = page.getByTestId('forward-message-modal');
      await fwdModal.waitFor({ state: 'visible' });

      // Mobile forward sheet must NOT auto-focus search input
      const focusedAfterFwd = await page.evaluate(() =>
        document.activeElement?.getAttribute('data-testid'),
      );
      assert.notEqual(
        focusedAfterFwd,
        'forward-search-input',
        'mobile forward sheet must not auto-focus search input',
      );

      // Verify >= 44px session rows, zero horizontal overflow, and body scroll lock
      assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');
      const fwdMetrics = await fwdModal.evaluate((el) => {
        const options = Array.from(
          el.querySelectorAll<HTMLButtonElement>('[data-testid="forward-session-option"]'),
        );
        const minRowHeight = Math.min(...options.map((o) => o.getBoundingClientRect().height));
        const rect = el.getBoundingClientRect();
        return {
          optionCount: options.length,
          minRowHeight,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          modalOverflow: el.scrollWidth - el.clientWidth,
          fitsWidth: rect.left >= -1 && rect.right <= window.innerWidth + 1,
          withinHeightCap: rect.height <= Math.ceil(window.innerHeight * 0.86),
        };
      });
      assert.ok(fwdMetrics.optionCount >= 3);
      assert.ok(
        fwdMetrics.minRowHeight >= 44,
        `Expected >= 44px row height, got ${fwdMetrics.minRowHeight}`,
      );
      assert.equal(fwdMetrics.docOverflow, 0);
      assert.equal(fwdMetrics.modalOverflow, 0);
      assert.equal(fwdMetrics.fitsWidth, true);
      assert.equal(fwdMetrics.withinHeightCap, true);

      // Close modal and verify scroll lock restored
      await fwdModal.getByTestId('forward-modal-close').tap();
      await fwdModal.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => document.body.style.overflow), '');

      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  },
);
