import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession, Session } from '../packages/core/src/index.ts';
import type {
  MessageActionProvider,
  PierPlugin,
  PierWebPluginHost,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  formatMergedCopyText,
  formatMergedForwardedExcerpts,
  formatMergedQuotedExcerpts,
} from '../packages/react/src/flow/message-excerpt-batch.ts';
import type { MessageExcerpt } from '../packages/react/src/flow/message-excerpt.ts';
import {
  messageExcerptKey,
  sortExcerptsByTimeline,
} from '../packages/react/src/flow/message-multiselect.ts';
import { computeSelectionPopoverPosition } from '../packages/react/src/flow/selection-excerpt.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  matterMemoryKeyPattern,
  type MatterWorkspaceSnapshot,
} from '../plugins/matters/src/model.ts';
import {
  createSaveMemoryController,
  deriveMemoryContentFromExcerpts,
  deriveMemoryKeyFromExcerpts,
  deriveMemoryTitleFromExcerpts,
} from '../plugins/matters/src/web/message-memory-action.ts';
import { editorRawValue } from './fixtures/editor.ts';

interface RecordedSend {
  nativeId: string;
  text: string;
}

function makeMessage(partial: Partial<Message> & Pick<Message, 'id' | 'role' | 'text'>): Message {
  return {
    at: '2026-12-23T01:00:00.000Z',
    ...partial,
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.innerWidth})`,
  );
}

test('batch excerpt formatting, timeline sorting, popover geometry, and memory key derivation', () => {
  const m1 = makeMessage({ id: 'm1', role: 'user', text: 'First question' });
  const m2 = makeMessage({ id: 'm2', role: 'assistant', text: 'First answer' });
  const m3 = makeMessage({ id: 'm3', role: 'assistant', text: 'Second answer' });
  const e1: MessageExcerpt = {
    sessionId: 's1',
    messageIds: ['m1'],
    role: 'user',
    text: 'First question',
  };
  const e3: MessageExcerpt = {
    sessionId: 's1',
    messageIds: ['m3'],
    role: 'assistant',
    text: 'Second answer',
  };

  assert.equal(messageExcerptKey(e1), 'user:m1');
  assert.equal(messageExcerptKey(e3), 'assistant:m3');

  // Deliberately pass reverse selection order -> must sort into timeline order [e1, e3]
  const ordered = sortExcerptsByTimeline([e3, e1], [m1, m2, m3]);
  assert.deepEqual(
    ordered.map((item) => item.messageIds[0]),
    ['m1', 'm3'],
  );

  const quotedMulti = formatMergedQuotedExcerpts(ordered, { isEn: false });
  assert.ok(quotedMulti.includes('> [用户]\n> First question'));
  assert.ok(quotedMulti.includes('> [助手]\n> Second answer'));
  assert.ok(quotedMulti.indexOf('First question') < quotedMulti.indexOf('Second answer'));
  assert.ok(quotedMulti.endsWith('\n\n'));

  const forwardedMulti = formatMergedForwardedExcerpts(ordered, {
    sourceTitle: 'Perf Sprint',
    note: 'Please verify both points',
    isEn: false,
  });
  assert.ok(forwardedMulti.startsWith('转发自「Perf Sprint」（共 2 条消息）：\n> [用户]'));
  assert.ok(forwardedMulti.includes('First question'));
  assert.ok(forwardedMulti.includes('Second answer'));
  assert.ok(forwardedMulti.endsWith('\n\nPlease verify both points'));

  const forwardedMultiEn = formatMergedForwardedExcerpts(ordered, {
    sourceTitle: 'Perf Sprint',
    isEn: true,
  });
  assert.ok(forwardedMultiEn.startsWith('Forwarded from "Perf Sprint" (2 messages):\n> [User]'));

  const partialExcerpt: MessageExcerpt = {
    sessionId: 's1',
    messageIds: ['m2'],
    role: 'assistant',
    text: 'only selected snippet',
    isPartialSelection: true,
  };
  const partialForward = formatMergedForwardedExcerpts([partialExcerpt], {
    sourceTitle: 'Perf Sprint',
    isEn: false,
  });
  assert.equal(partialForward, '转发自「Perf Sprint」（助手 · 选区）：\n> only selected snippet');

  const clipped = formatMergedForwardedExcerpts(
    [
      { ...e1, text: 'X'.repeat(300) },
      { ...e3, text: 'Y'.repeat(300) },
    ],
    { sourceTitle: 'Huge', isEn: false, maxChars: 140 },
  );
  assert.ok(clipped.includes('…（已截断）'));
  assert.ok(clipped.length < 260);

  assert.equal(formatMergedCopyText([partialExcerpt], { isEn: false }), 'only selected snippet');
  assert.ok(formatMergedCopyText(ordered, { isEn: false }).includes('[用户]\nFirst question'));

  // Popover geometry: desktop prefers above, flips below near top edge
  const desktopNormal = computeSelectionPopoverPosition(
    { top: 200, bottom: 224, left: 300, right: 420, width: 120, height: 24 },
    { width: 220, height: 40 },
    { width: 1440, height: 900 },
  );
  assert.equal(desktopNormal.placement, 'above');
  assert.ok(desktopNormal.top < 200);

  const desktopNearTop = computeSelectionPopoverPosition(
    { top: 12, bottom: 36, left: 4, right: 80, width: 76, height: 24 },
    { width: 240, height: 40 },
    { width: 1440, height: 900 },
  );
  assert.equal(desktopNearTop.placement, 'below');
  assert.ok(desktopNearTop.left >= 10);

  // Mobile prefers below to avoid OS text toolbar above selection, stays clamped
  const mobileNormal = computeSelectionPopoverPosition(
    { top: 220, bottom: 244, left: 260, right: 380, width: 120, height: 24 },
    { width: 260, height: 44 },
    { width: 390, height: 844 },
  );
  assert.equal(mobileNormal.placement, 'below');
  assert.ok(mobileNormal.left >= 10 && mobileNormal.left + 260 <= 380);

  // Memory key / title / content derivation
  const derivedKey = deriveMemoryKeyFromExcerpts([partialExcerpt], 1_700_000_000_000);
  assert.ok(matterMemoryKeyPattern.test(derivedKey), `invalid derived key: ${derivedKey}`);
  const derivedCnKey = deriveMemoryKeyFromExcerpts(
    [{ ...e1, text: '中文标题验证' }],
    1_700_000_000_000,
  );
  assert.ok(matterMemoryKeyPattern.test(derivedCnKey), `invalid cn key: ${derivedCnKey}`);
  assert.ok(deriveMemoryTitleFromExcerpts([{ ...e1, text: 'A'.repeat(120) }], false).length <= 80);
  const derivedContent = deriveMemoryContentFromExcerpts(ordered, false);
  assert.ok(derivedContent.includes('[用户]\nFirst question'));
  assert.ok(derivedContent.includes('[助手]\nSecond answer'));
});

test('createSaveMemoryController hides action for archived matters, unbound sessions, and empty excerpts', () => {
  let provider: MessageActionProvider | undefined;
  const fakeHost = {
    registerMessageActionProvider(fn: MessageActionProvider) {
      provider = fn;
      return () => {
        provider = undefined;
      };
    },
  } as unknown as PierWebPluginHost;

  const workspace: MatterWorkspaceSnapshot = {
    enabled: true,
    revision: 1,
    matters: [
      {
        id: 'm-active',
        parentId: null,
        title: 'Active Matter',
        summary: '',
        status: 'active',
        policy: { defaultMaxAutoRounds: 20, autoWakeSupervisors: true },
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
      {
        id: 'm-archived',
        parentId: null,
        title: 'Archived Matter',
        summary: '',
        status: 'archived',
        policy: { defaultMaxAutoRounds: 20, autoWakeSupervisors: true },
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    bindings: [
      {
        sessionId: 'sess-active',
        matterId: 'm-active',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
      {
        sessionId: 'sess-archived',
        matterId: 'm-archived',
        role: 'member',
        contextMode: 'organize',
        workState: 'archived',
        joinedAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    delegations: [],
    memoryCounts: {},
  };

  const ctrl = createSaveMemoryController({
    host: fakeHost,
    getWorkspace: () => workspace,
    onInvalidate: () => {},
  });
  assert.ok(provider);

  const mkSession = (id: string): Session => ({
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp',
    updatedAt: '2026-12-23T00:00:00.000Z',
    activity: { state: 'idle' },
  });
  const sampleExcerpt: MessageExcerpt = {
    sessionId: 'sess-active',
    messageIds: ['m1'],
    role: 'assistant',
    text: 'Key architectural conclusion',
  };

  const activeItems = provider!({
    session: mkSession('sess-active'),
    excerpts: [sampleExcerpt],
    selectionKind: 'single',
    isEn: false,
    close: () => {},
  });
  assert.equal(activeItems?.length, 1);
  assert.equal(activeItems?.[0]?.id, 'matters-save-memory');

  const archivedItems = provider!({
    session: mkSession('sess-archived'),
    excerpts: [{ ...sampleExcerpt, sessionId: 'sess-archived' }],
    selectionKind: 'single',
    isEn: false,
    close: () => {},
  });
  assert.deepEqual(archivedItems, []);

  const unboundItems = provider!({
    session: mkSession('sess-unbound'),
    excerpts: [{ ...sampleExcerpt, sessionId: 'sess-unbound' }],
    selectionKind: 'single',
    isEn: false,
    close: () => {},
  });
  assert.deepEqual(unboundItems, []);

  const emptyItems = provider!({
    session: mkSession('sess-active'),
    excerpts: [],
    selectionKind: 'multi',
    isEn: false,
    close: () => {},
  });
  assert.deepEqual(emptyItems, []);

  ctrl.dispose();
  assert.equal(provider, undefined);
});

async function createMultiSelectFixture(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), 'pier-msel-plugin-'));
  const projectDir = join(state, 'repo-main');
  mkdirSync(projectDir, { recursive: true });

  const entries: NativeSession[] = [
    {
      nativeId: 'bound-src',
      title: 'Perf Analysis Thread',
      cwd: projectDir,
      updatedAt: '2026-12-23T01:10:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'target-chat',
      title: 'Release Sync Target',
      cwd: projectDir,
      updatedAt: '2026-12-23T01:08:00.000Z',
      activity: { state: 'idle' },
    },
    {
      nativeId: 'standalone-chat',
      title: 'Standalone Scratchpad',
      cwd: projectDir,
      updatedAt: '2026-12-23T01:06:00.000Z',
      activity: { state: 'idle' },
    },
  ];

  const sendCalls: RecordedSend[] = [];
  const lookup = async (id: string) => {
    const found = entries.find((item) => item.nativeId === id);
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
      if (id === 'bound-src') {
        return {
          session,
          messages: [
            makeMessage({
              id: 'm-u1',
              role: 'user',
              text: '第一条需求：核对冷启动基线与内存占用',
              at: '2026-12-23T01:01:00.000Z',
            }),
            makeMessage({
              id: 'm-a1',
              role: 'assistant',
              text:
                '第一条回复：实测冷启动耗时降至 180ms，内存峰值下降 22%。\n\n' +
                '```ts\nconst bootMs = 180;\n```',
              at: '2026-12-23T01:02:00.000Z',
            }),
            makeMessage({
              id: 'm-u2',
              role: 'user',
              text: '第二条需求：确认回滚方案与发布窗口',
              at: '2026-12-23T01:03:00.000Z',
            }),
            makeMessage({
              id: 'm-a2',
              role: 'assistant',
              text: '第二条回复：灰度窗口定在明早十点，支持秒级回滚。',
              at: '2026-12-23T01:04:00.000Z',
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
            text: `Question in ${session.title}`,
          }),
          makeMessage({
            id: `${id}-a1`,
            role: 'assistant',
            text: `Standalone answer payload in ${session.title} for selection check.`,
          }),
        ],
        access: { mode: 'reply' },
      };
    },
    async send(id, text) {
      sendCalls.push({ nativeId: id, text });
      return { nativeId: id };
    },
  };

  const faultyPluginEntry = join(state, 'faulty-action-probe.mjs');
  await writeFile(
    faultyPluginEntry,
    `
export function register(host) {
  host.registerMessageActionProvider((ctx) => {
    if (ctx.selectionKind !== 'single') return [];
    return [
      {
        id: 'faulty-reject-action',
        label: ctx.isEn ? 'Faulty Probe' : '故障探针',
        onSelect: () => Promise.reject(new Error('Simulated plugin boom')),
      },
    ];
  });
}
`,
    'utf8',
  );
  const faultyPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'faulty-action-probe',
    name: 'Faulty Action Probe',
    version: '0.1.0',
    description: 'Verifies plugin message action rejection isolation.',
    web: { entryFile: faultyPluginEntry },
  };

  const service = new PierService([{ adapter, source: 'mseltest' }], () => true);
  const journal = new SendJournal(state);
  const server = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin(), faultyPlugin],
    webRoot: resolve('apps/web/dist'),
  });
  t.after(async () => {
    await server.close();
    await rm(state, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl: base, token: journal.token });
  const matters = new MattersClient({ requestJson: client.requestJson.bind(client) });

  const listed = await client.list();
  const byNative = new Map(listed.sessions.map((s) => [s.nativeId, s.id]));
  const boundSrcId = byNative.get('bound-src')!;
  const targetId = byNative.get('target-chat')!;
  const standaloneId = byNative.get('standalone-chat')!;

  const created = await matters.createMatter({
    title: 'Perf Release Track',
    summary: 'Track performance metrics and release decisions',
  });
  await matters.assignSessionMatter(created.id, {
    sessionId: boundSrcId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  return {
    base,
    token: journal.token,
    matterId: created.id,
    matters,
    ids: { boundSrcId, targetId, standaloneId },
    sendCalls,
  };
}

async function selectSubstringInMessage(page: Page, messageId: string, needle: string) {
  const ok = await page.evaluate(
    ({ msgId, text }) => {
      const root = document.querySelector(`[data-message-id="${msgId}"]`);
      if (!root) return false;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const value = node.textContent ?? '';
        const idx = value.indexOf(text);
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + text.length);
          const sel = window.getSelection();
          if (!sel) return false;
          sel.removeAllRanges();
          sel.addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
          return true;
        }
      }
      return false;
    },
    { msgId: messageId, text: needle },
  );
  assert.equal(ok, true, `Failed to select "${needle}" inside ${messageId}`);
}

test(
  'Playwright desktop (1440x900 light & dark): multi-select batch forward, partial selection popover, plugin isolation & Matters save memory',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createMultiSelectFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    const sessionUrl = (id: string) =>
      `${fixture.base}/?lang=zh#token=${encodeURIComponent(fixture.token)}&session=${encodeURIComponent(id)}`;

    for (const theme of ['light', 'dark'] as const) {
      t.diagnostic(`desktop ${theme}`);
      fixture.sendCalls.length = 0;
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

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

      // 1. Unbound standalone session MUST NOT expose Matters "Save to Memory" action
      await page.goto(sessionUrl(fixture.ids.standaloneId));
      const soloAnswer = page.locator('[data-message-id="standalone-chat-a1"]');
      await soloAnswer.waitFor();
      await page.waitForTimeout(300);
      await soloAnswer.hover();
      await soloAnswer.getByTestId('message-action-select').waitFor({ state: 'visible' });
      assert.equal(
        await soloAnswer.getByTestId('message-action-plugin-matters-save-memory').count(),
        0,
        'standalone session must not show Save to Memory in desktop bar',
      );
      await selectSubstringInMessage(page, 'standalone-chat-a1', 'Standalone answer payload');
      const popover = page.getByTestId('text-selection-popover');
      await popover.waitFor({ state: 'visible' });
      assert.equal(
        await popover.getByTestId('selection-plugin-action-matters-save-memory').count(),
        0,
        'standalone session must not show Save to Memory in selection popover',
      );
      await page.keyboard.press('Escape');
      await popover.waitFor({ state: 'hidden' });

      // 2. Bound active matter session: multi-select reverse order -> batch forward in timeline order
      await page.goto(sessionUrl(fixture.ids.boundSrcId));
      const msgU1 = page.locator('[data-message-id="m-u1"]');
      const msgA1 = page.locator('[data-message-id="m-a1"]');
      const msgA2 = page.locator('[data-message-id="m-a2"]');
      await msgA2.waitFor();

      // Wait until Matters workspace snapshot is loaded and plugin action appears
      await msgA1.hover();
      await msgA1.getByTestId('message-action-plugin-matters-save-memory').waitFor({
        state: 'visible',
      });

      // P2-3(b): Plugin action onSelect rejection surfaces visible error toast without crashing
      await msgA1.getByTestId('message-action-plugin-faulty-reject-action').click();
      const errToast = page.locator('[data-testid="forward-toast"].is-error');
      await errToast.waitFor({ state: 'visible' });
      assert.ok((await errToast.innerText()).includes('Simulated plugin boom'));
      assert.deepEqual(pageErrors, []);

      // Enter multi-select from m-a2 (later message), then toggle m-u1 (earlier message)
      await msgA2.hover();
      await msgA2.getByTestId('message-action-select').click();
      const thumbBar = page.getByTestId('multi-select-action-bar');
      await thumbBar.waitFor({ state: 'visible' });
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 1 条');
      assert.equal(await msgA2.getByTestId('message-action-bar').count(), 0);

      // P1-1 regression: clicking nested "复制代码" button inside m-a1 MUST NOT flip m-a1 selection
      assert.equal(await msgA1.getAttribute('data-selected'), null);
      const copyCodeBtn = msgA1.locator('.flow-code button', { hasText: '复制代码' });
      await copyCodeBtn.click();
      await msgA1.locator('.flow-code small', { hasText: '已复制' }).waitFor({ state: 'visible' });
      assert.equal(
        await msgA1.getAttribute('data-selected'),
        null,
        'clicking nested copy-code button must not toggle row selection',
      );
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 1 条');

      await msgU1.getByTestId('message-select-checkbox').click();
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 2 条');
      await thumbBar.getByTestId('multi-select-plugin-matters-save-memory').waitFor({
        state: 'visible',
      });

      // Merge & Forward -> verify timeline order (m-u1 before m-a2) + source mention anchor
      await thumbBar.getByTestId('multi-select-forward').click();
      const modal = page.getByTestId('forward-message-modal');
      await modal.waitFor({ state: 'visible' });
      assert.ok((await modal.locator('.fwd-modal-title').innerText()).includes('合并转发（2 条）'));
      assert.ok(
        (await modal.getByTestId('forward-excerpt-preview').innerText()).includes('共 2 条片段'),
      );

      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.targetId}"]`,
        )
        .click();
      await modal.getByTestId('forward-note-input').fill('请核对两条合并结论');
      await modal.getByTestId('forward-send-btn').click();
      await modal.waitFor({ state: 'hidden' });
      await thumbBar.waitFor({ state: 'hidden' });

      assert.equal(fixture.sendCalls.length, 1);
      const sentText = fixture.sendCalls[0]!.text;
      assert.ok(sentText.includes('转发自「Perf Analysis Thread」（共 2 条消息）：'));
      const posFirst = sentText.indexOf('第一条需求：核对冷启动基线与内存占用');
      const posSecond = sentText.indexOf('第二条回复：灰度窗口定在明早十点，支持秒级回滚。');
      assert.ok(posFirst > 0 && posSecond > posFirst, 'merged forward must keep timeline order');
      assert.ok(sentText.includes('请核对两条合并结论'));

      // 3. Multi-select zero-count disable + Escape exit + session switch exit
      await msgU1.hover();
      await msgU1.getByTestId('message-action-select').click();
      await thumbBar.waitFor({ state: 'visible' });
      await msgU1.getByTestId('message-select-checkbox').click();
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 0 条');
      assert.equal(await thumbBar.getByTestId('multi-select-copy').isDisabled(), true);
      assert.equal(await thumbBar.getByTestId('multi-select-quote').isDisabled(), true);
      assert.equal(await thumbBar.getByTestId('multi-select-forward').isDisabled(), true);
      assert.equal(await thumbBar.getByTestId('multi-select-cancel').isDisabled(), false);

      await page.keyboard.press('Escape');
      await thumbBar.waitFor({ state: 'hidden' });

      // Session switch also cleanly exits multi-select
      await msgU1.hover();
      await msgU1.getByTestId('message-action-select').click();
      await thumbBar.waitFor({ state: 'visible' });
      await page.goto(sessionUrl(fixture.ids.targetId));
      await page.locator('[data-message-id="target-chat-a1"]').waitFor();
      assert.equal(await thumbBar.count(), 0);

      // 4. Partial text selection popover: quote selection + forward selection + save to memory
      await page.goto(sessionUrl(fixture.ids.boundSrcId));
      await msgA1.waitFor();
      await selectSubstringInMessage(page, 'm-a1', '冷启动耗时降至 180ms');
      await popover.waitFor({ state: 'visible' });
      const popBox = await popover.boundingBox();
      assert.ok(popBox);
      assert.ok(popBox.x >= 0 && popBox.y >= 0 && popBox.x + popBox.width <= 1440);
      await popover.getByTestId('selection-plugin-action-matters-save-memory').waitFor({
        state: 'visible',
      });

      // Quote selection -> only selected substring enters composer, no auto-send
      await popover.getByTestId('selection-action-quote').click();
      await popover.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => {
        const el = document.querySelector<HTMLTextAreaElement>('[data-testid="reply-input"]');
        return Boolean(el && el.value.includes('> 冷启动耗时降至 180ms'));
      });
      const quotedVal = await editorRawValue(page.getByTestId('reply-input'));
      assert.ok(quotedVal.includes('> 冷启动耗时降至 180ms'));
      assert.ok(
        !quotedVal.includes('内存峰值下降 22%'),
        'quote selection must only include selection',
      );
      assert.equal(fixture.sendCalls.length, 1);

      // Forward selection -> preview contains only selected substring
      await selectSubstringInMessage(page, 'm-a2', '支持秒级回滚');
      await popover.waitFor({ state: 'visible' });
      await popover.getByTestId('selection-action-forward').click();
      await modal.waitFor({ state: 'visible' });
      assert.equal(await modal.locator('.fwd-modal-title').innerText(), '转发选区');
      assert.equal(await modal.locator('.fwd-preview-text').innerText(), '支持秒级回滚');

      // Persisted recovery lock reflects in real time when switching targets back & forth
      await page.evaluate(
        ({ srcId, lockedId }) => {
          let prefix = 'ai-pier.draft.default.';
          for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i);
            if (key && key.startsWith('ai-pier.draft.') && key.endsWith(`.${srcId}`)) {
              prefix = key.slice(0, key.length - srcId.length);
              break;
            }
          }
          localStorage.setItem(
            `${prefix}${lockedId}`,
            JSON.stringify({
              text: 'pending send',
              requestId: 'req-locked-test',
              failedSend: {
                code: 'delivery_unknown',
                message: 'unconfirmed',
                requestId: 'req-locked-test',
              },
            }),
          );
        },
        { srcId: fixture.ids.boundSrcId, lockedId: fixture.ids.targetId },
      );
      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.targetId}"]`,
        )
        .click();
      assert.equal(await modal.getByTestId('forward-send-btn').isDisabled(), true);
      await modal.getByTestId('forward-error').waitFor({ state: 'visible' });
      // Switch to unlocked standalone target -> enabled
      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.standaloneId}"]`,
        )
        .click();
      assert.equal(await modal.getByTestId('forward-send-btn').isDisabled(), false);
      // Switch BACK to locked target -> disabled again immediately!
      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.targetId}"]`,
        )
        .click();
      assert.equal(await modal.getByTestId('forward-send-btn').isDisabled(), true);
      await modal.getByTestId('forward-modal-close').click();
      await modal.waitFor({ state: 'hidden' });

      // 5. Save partial selection to Matters shared memory -> persists to real backend + Toast CTA
      const memoryKey = `perf-note-${theme}`;
      const memoryTitle = `冷启动结论 (${theme})`;
      await selectSubstringInMessage(page, 'm-a1', '冷启动耗时降至 180ms');
      await popover.waitFor({ state: 'visible' });
      await popover.getByTestId('selection-plugin-action-matters-save-memory').click();
      const memModal = page.getByTestId('save-memory-modal');
      await memModal.waitFor({ state: 'visible' });
      assert.equal(
        await memModal.getByTestId('save-memory-content-input').inputValue(),
        '冷启动耗时降至 180ms',
      );
      await memModal.getByTestId('save-memory-key-input').fill(memoryKey);
      await memModal.getByTestId('save-memory-title-input').fill(memoryTitle);
      await memModal.getByTestId('save-memory-submit').click();
      await memModal.waitFor({ state: 'hidden' });

      const savedToast = page.getByTestId('matter-saved-memory-toast');
      await savedToast.waitFor({ state: 'visible' });
      const matterSnapshot = await fixture.matters.getMatter(fixture.matterId);
      const persisted = matterSnapshot.memory.own.find((entry) => entry.key === memoryKey);
      assert.ok(persisted, `Expected persisted memory key ${memoryKey}`);
      assert.equal(persisted.title, memoryTitle);
      assert.equal(persisted.content, '冷启动耗时降至 180ms');

      // Click "View Memory" CTA -> opens Matter drawer directly on Memory tab
      await savedToast.getByTestId('matter-saved-memory-open').click();
      await page
        .locator('.matter-memory-key', { hasText: memoryKey })
        .waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');

      // P2-2: Manual duplicate key warns & blocks silent overwrite until explicit checkbox confirm
      await msgA1.hover();
      await msgA1.getByTestId('message-action-plugin-matters-save-memory').click();
      await memModal.waitFor({ state: 'visible' });
      await memModal.getByTestId('save-memory-key-input').fill(memoryKey);
      await memModal.getByTestId('save-memory-overwrite-warning').waitFor({ state: 'visible' });
      assert.equal(
        await memModal.getByTestId('save-memory-submit').isDisabled(),
        true,
        'submit must be disabled until overwrite checkbox is confirmed',
      );
      const beforeOverwrite = await fixture.matters.getMatter(fixture.matterId);
      assert.equal(
        beforeOverwrite.memory.own.find((entry) => entry.key === memoryKey)?.title,
        memoryTitle,
      );
      const updatedTitle = `冷启动结论-已确认覆盖 (${theme})`;
      await memModal.getByTestId('save-memory-title-input').fill(updatedTitle);
      await memModal.getByTestId('save-memory-overwrite-checkbox').check();
      assert.equal(await memModal.getByTestId('save-memory-submit').isDisabled(), false);
      await memModal.getByTestId('save-memory-submit').click();
      await memModal.waitFor({ state: 'hidden' });
      const afterOverwrite = await fixture.matters.getMatter(fixture.matterId);
      assert.equal(
        afterOverwrite.memory.own.find((entry) => entry.key === memoryKey)?.title,
        updatedTitle,
      );

      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  },
);

test(
  'Playwright mobile (390x844 & 390x667 light & dark): sheet select, >=44px checkboxes & thumb bar, zero overflow, partial selection & mobile save memory',
  { timeout: 120_000 },
  async (t) => {
    const fixture = await createMultiSelectFixture(t);
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    const sessionUrl = (id: string) =>
      `${fixture.base}/?lang=zh#token=${encodeURIComponent(fixture.token)}&session=${encodeURIComponent(id)}`;

    const matrix = [
      { width: 390, height: 844, theme: 'light' as const },
      { width: 390, height: 667, theme: 'dark' as const },
    ];

    for (const { width, height, theme } of matrix) {
      t.diagnostic(`mobile ${width}x${height} ${theme}`);
      const page = await browser.newPage({
        viewport: { width, height },
        hasTouch: true,
        isMobile: true,
      });
      page.setDefaultTimeout(10_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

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

      await page.goto(sessionUrl(fixture.ids.boundSrcId));
      const msgU1 = page.locator('[data-message-id="m-u1"]');
      const msgA1 = page.locator('[data-message-id="m-a1"]');
      await msgA1.waitFor();
      await page.waitForTimeout(300);

      // Open mobile Bottom Sheet from message trigger
      await msgA1.getByTestId('message-action-trigger').click();
      const sheet = page.getByTestId('message-action-sheet');
      await sheet.waitFor({ state: 'visible' });
      const selectSheetBtn = sheet.getByTestId('message-sheet-select');
      const saveSheetBtn = sheet.getByTestId('message-sheet-plugin-matters-save-memory');
      await selectSheetBtn.waitFor({ state: 'visible' });
      await saveSheetBtn.waitFor({ state: 'visible' });

      const selectSheetBox = await selectSheetBtn.boundingBox();
      const saveSheetBox = await saveSheetBtn.boundingBox();
      assert.ok(selectSheetBox && selectSheetBox.height >= 44, 'sheet select row >= 44px');
      assert.ok(saveSheetBox && saveSheetBox.height >= 44, 'sheet plugin row >= 44px');
      await assertNoHorizontalOverflow(page, `mobile sheet ${width}x${height}`);

      // Enter multi-select mode from Bottom Sheet
      await selectSheetBtn.click();
      await sheet.waitFor({ state: 'hidden' });

      const thumbBar = page.getByTestId('multi-select-action-bar');
      await thumbBar.waitFor({ state: 'visible' });
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 1 条');

      // Check >= 44x44 touch target on mobile checkboxes
      const checkboxBox = await msgU1.getByTestId('message-select-checkbox').boundingBox();
      assert.ok(
        checkboxBox && checkboxBox.width >= 44 && checkboxBox.height >= 44,
        `checkbox touch target must be >=44x44, got ${JSON.stringify(checkboxBox)}`,
      );

      await msgU1.getByTestId('message-select-checkbox').click();
      assert.equal(await thumbBar.getByTestId('multi-select-count').innerText(), '已选 2 条');

      // Check >= 44px buttons & zero horizontal overflow on mobile thumb bar
      for (const id of [
        'multi-select-copy',
        'multi-select-quote',
        'multi-select-forward',
        'multi-select-plugin-matters-save-memory',
        'multi-select-cancel',
      ]) {
        const btnBox = await thumbBar.getByTestId(id).boundingBox();
        assert.ok(btnBox && btnBox.height >= 44, `thumb bar ${id} height >= 44px`);
      }
      await assertNoHorizontalOverflow(page, `mobile thumb bar ${width}x${height}`);

      // Save multi-selected messages via Matters plugin action on mobile Bottom Sheet
      await thumbBar.getByTestId('multi-select-plugin-matters-save-memory').click();
      const memModal = page.getByTestId('save-memory-modal');
      await memModal.waitFor({ state: 'visible' });
      await assertNoHorizontalOverflow(page, `mobile save memory modal ${width}x${height}`);
      const submitBox = await memModal.getByTestId('save-memory-submit').boundingBox();
      assert.ok(submitBox && submitBox.height >= 44, 'mobile save memory submit >= 44px');

      const multiKey = `mobile-batch-${width}x${height}`;
      await memModal.getByTestId('save-memory-key-input').fill(multiKey);
      await memModal.getByTestId('save-memory-submit').click();
      await memModal.waitFor({ state: 'hidden' });
      await thumbBar.waitFor({ state: 'hidden' });
      await page.getByTestId('matter-saved-memory-toast').waitFor({ state: 'visible' });

      const matterSnapshot = await fixture.matters.getMatter(fixture.matterId);
      const savedEntry = matterSnapshot.memory.own.find((item) => item.key === multiKey);
      assert.ok(savedEntry, `Expected mobile batch memory ${multiKey}`);
      assert.ok(savedEntry.content.includes('第一条需求：核对冷启动基线与内存占用'));
      assert.ok(savedEntry.content.includes('第一条回复：实测冷启动耗时降至 180ms'));

      // Partial selection popover on mobile stays strictly inside viewport with >= 44px touch targets
      await selectSubstringInMessage(page, 'm-a1', '内存峰值下降 22%');
      const popover = page.getByTestId('text-selection-popover');
      await popover.waitFor({ state: 'visible' });
      for (const id of [
        'selection-action-quote',
        'selection-action-forward',
        'selection-plugin-action-matters-save-memory',
      ]) {
        const btnBox = await popover.getByTestId(id).boundingBox();
        assert.ok(btnBox && btnBox.height >= 44, `mobile selection popover ${id} height >= 44px`);
      }
      const popBox = await popover.boundingBox();
      assert.ok(popBox);
      assert.ok(
        popBox.x >= 0 &&
          popBox.y >= 0 &&
          popBox.x + popBox.width <= width + 1 &&
          popBox.y + popBox.height <= height + 1,
        `mobile popover out of bounds: ${JSON.stringify(popBox)}`,
      );
      await assertNoHorizontalOverflow(page, `mobile selection popover ${width}x${height}`);

      assert.deepEqual(pageErrors, []);
      await page.close();
    }
  },
);
