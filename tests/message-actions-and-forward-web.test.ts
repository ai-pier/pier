import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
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
import { createLongPressController } from '../packages/react/src/flow/useLongPress.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { MAX_CONTEXT_TEXT_LENGTH } from '../apps/web/src/draft-events.ts';
import {
  buildForwardPayloadKey,
  isAmbiguousForwardError,
  resolveForwardRequestId,
  shouldRotateForwardRequestId,
  validateForwardTextLength,
} from '../apps/web/src/workspace/forward-send.ts';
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

test('createLongPressController fires at 450ms and cancels on move >10px, multi-touch, and text selection', () => {
  const scheduled: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let seq = 0;
  let fired = 0;
  let selected = false;
  let externalCancel: (() => void) | null = null;

  const controller = createLongPressController({
    delayMs: 450,
    moveThresholdPx: 10,
    onLongPress: () => {
      fired += 1;
    },
    hasTextSelection: () => selected,
    attachExternalListeners: (cancel) => {
      externalCancel = cancel;
      return () => {
        externalCancel = null;
      };
    },
    setTimer: (fn, ms) => {
      const entry = { id: ++seq, fn, ms, cleared: false };
      scheduled.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle) => {
      const target = scheduled.find((item) => item.id === (handle as unknown as number));
      if (target) target.cleared = true;
    },
  });

  // 1. Touch down within threshold fires after 450ms
  controller.pointerDown({
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 100,
    clientY: 200,
  });
  assert.equal(controller.isPending(), true);
  assert.equal(scheduled.at(-1)?.ms, 450);
  controller.pointerMove({ pointerId: 1, clientX: 106, clientY: 206 }); // ~8.5px <= 10px
  assert.equal(controller.isPending(), true);
  scheduled.at(-1)?.fn();
  assert.equal(fired, 1);
  assert.equal(controller.isPending(), false);

  // 2. Movement > 10px cancels immediately (scrolling / dragging)
  controller.pointerDown({
    pointerId: 2,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 100,
    clientY: 200,
  });
  controller.pointerMove({ pointerId: 2, clientX: 100, clientY: 212 });
  assert.equal(controller.isPending(), false);
  assert.equal(scheduled.at(-1)?.cleared, true);

  // 3. Second finger down (non-primary pointer) cancels active timer immediately
  controller.pointerDown({
    pointerId: 3,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 100,
    clientY: 200,
  });
  assert.equal(controller.isPending(), true);
  controller.pointerDown({
    pointerId: 4,
    pointerType: 'touch',
    isPrimary: false,
    clientX: 160,
    clientY: 220,
  });
  assert.equal(controller.isPending(), false);
  assert.equal(scheduled.at(-1)?.cleared, true);

  // 4. Text selection active blocks firing and external selection/scroll listener cancels
  controller.pointerDown({
    pointerId: 5,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 100,
    clientY: 200,
  });
  selected = true;
  scheduled.at(-1)?.fn();
  assert.equal(fired, 1);
  selected = false;

  controller.pointerDown({
    pointerId: 6,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 100,
    clientY: 200,
  });
  assert.ok(externalCancel);
  (externalCancel as () => void)();
  assert.equal(controller.isPending(), false);

  // 5. Mouse pointers and interactive targets are ignored
  controller.pointerDown({
    pointerId: 7,
    pointerType: 'mouse',
    isPrimary: true,
    clientX: 10,
    clientY: 10,
  });
  controller.pointerDown({
    pointerId: 8,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 10,
    clientY: 10,
    isInteractiveTarget: true,
  });
  assert.equal(controller.isPending(), false);
  assert.equal(fired, 1);
});

test('forward-send helpers preserve stable requestId per payload, classify errors, and validate length', () => {
  let n = 0;
  const nextId = () => `req-${++n}`;
  const keyA = buildForwardPayloadKey('s-target', 'hello', 's-src');
  const keyB = buildForwardPayloadKey('s-target', 'hello edited', 's-src');

  const first = resolveForwardRequestId(null, keyA, nextId);
  assert.equal(first.requestId, 'req-1');
  const retrySame = resolveForwardRequestId(first, keyA, nextId);
  assert.equal(retrySame.requestId, 'req-1');
  const changedPayload = resolveForwardRequestId(first, keyB, nextId);
  assert.equal(changedPayload.requestId, 'req-2');

  const ambiguous = new PierClientError('delivery_unknown', 'unknown', 502, 'req-1');
  const retryable503 = new PierClientError('service_busy', 'busy', 503, 'req-1');
  const conflict409 = new PierClientError('request_conflict', 'conflict', 409, 'req-1');
  assert.equal(isAmbiguousForwardError(ambiguous), true);
  assert.equal(shouldRotateForwardRequestId(ambiguous), false);
  assert.equal(isAmbiguousForwardError(retryable503), false);
  assert.equal(shouldRotateForwardRequestId(retryable503), false);
  assert.equal(isAmbiguousForwardError(conflict409), false);
  assert.equal(shouldRotateForwardRequestId(conflict409), true);

  assert.equal(validateForwardTextLength('ok', 'note', false), null);
  assert.ok(validateForwardTextLength('x'.repeat(MAX_CONTEXT_TEXT_LENGTH + 1), '', false));
  assert.ok(validateForwardTextLength('short', 'y'.repeat(MAX_CONTEXT_TEXT_LENGTH + 1), true));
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
  let nextSendError: 'none' | 'delivery_unknown' = 'none';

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
      if (nextSendError === 'delivery_unknown') {
        nextSendError = 'none';
        throw new PierError('delivery_unknown', 'Simulated delivery unknown receipt', 502);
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
    setNextSendError(mode: 'none' | 'delivery_unknown') {
      nextSendError = mode;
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

      // P2-10: verify source session draft was NOT polluted by forwarding to Review Target
      const sourceDraftAfterForward = await page.evaluate((srcId) => {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('ai-pier.draft.') && key.endsWith(`.${srcId}`)) {
            return localStorage.getItem(key);
          }
        }
        return null;
      }, fixture.ids.srcId);
      assert.ok(sourceDraftAfterForward);
      assert.ok(
        !sourceDraftAfterForward.includes('转发自「Origin Analysis」'),
        'source session draft must not be polluted by cross-session forward',
      );
      assert.ok(
        !sourceDraftAfterForward.includes('请复核基线指标'),
        'source session draft must not contain target forward note',
      );

      // Navigate back to source session and test Direct Send (POST /api/sessions/:id/messages)
      await page.goto(sessionUrl(fixture.ids.srcId));
      await userMsg.waitFor();
      await userMsg.hover();
      await userMsg.getByTestId('message-action-forward').click();
      await modal.waitFor({ state: 'visible' });

      // P2-7: client-side length guard rejects oversized note without hitting server
      const reqCountBeforeOversize = capturedRequests.length;
      await modal
        .locator(
          `[data-testid="forward-session-option"][data-session-id="${fixture.ids.deployId}"]`,
        )
        .click();
      await modal.getByTestId('forward-note-input').fill('N'.repeat(MAX_CONTEXT_TEXT_LENGTH + 5));
      await modal.getByTestId('forward-send-btn').click();
      await modal.getByTestId('forward-error').waitFor({ state: 'visible' });
      assert.equal(capturedRequests.length, reqCountBeforeOversize);

      // P1-1: transient 503 failure -> retry reuses exact same requestId and succeeds
      let failOnceWith503 = true;
      await page.route('**/api/sessions/*/messages', async (route) => {
        if (route.request().method() === 'POST' && failOnceWith503) {
          failOnceWith503 = false;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              error: { code: 'service_busy', message: 'Temporarily busy, retry safe' },
            }),
          });
          return;
        }
        await route.continue();
      });

      await modal.getByTestId('forward-note-input').fill('立即同步给发布通道');
      const reqStartIndex = capturedRequests.length;
      await modal.getByTestId('forward-send-btn').click();
      await modal.getByTestId('forward-error').waitFor({ state: 'visible' });
      assert.equal(await modal.isVisible(), true);
      assert.equal(
        await modal.getByTestId('forward-note-input').inputValue(),
        '立即同步给发布通道',
      );

      // Retry same logical payload -> MUST reuse identical requestId
      await modal.getByTestId('forward-send-btn').click();
      await modal.waitFor({ state: 'hidden' });
      await page.unroute('**/api/sessions/*/messages');

      const retryPair = capturedRequests.slice(reqStartIndex);
      assert.equal(retryPair.length, 2);
      assert.ok(
        typeof retryPair[0].body.requestId === 'string' && retryPair[0].body.requestId.length > 0,
      );
      assert.equal(
        retryPair[1].body.requestId,
        retryPair[0].body.requestId,
        'retrying failed forward must reuse the exact same requestId',
      );

      const toast = page.getByTestId('forward-toast');
      await toast.waitFor({ state: 'visible' });
      assert.equal(fixture.sendCalls.length, 1);
      assert.equal(fixture.sendCalls[0].nativeId, 'deploy-session');
      assert.ok(fixture.sendCalls[0].text.includes('转发自「Origin Analysis」（用户）：'));
      assert.ok(fixture.sendCalls[0].text.includes('> 请总结本次性能基线变化'));
      assert.ok(fixture.sendCalls[0].text.includes('立即同步给发布通道'));
      assert.ok(!fixture.sendCalls[0].text.includes('id=placeholder'));

      const postReq = retryPair[1];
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

      // P1-1: delivery_unknown locks target draft recovery anchor, blocks blind resend, and offers jump to review
      await page.goto(sessionUrl(fixture.ids.srcId));
      await assistantMsg.waitFor();
      await assistantMsg.hover();
      await assistantMsg.getByTestId('message-action-forward').click();
      await modal.waitFor({ state: 'visible' });
      fixture.setNextSendError('delivery_unknown');
      await modal
        .locator(`[data-testid="forward-session-option"][data-session-id="${fixture.ids.soloId}"]`)
        .click();
      await modal.getByTestId('forward-note-input').fill('歧义失败时保留并锁定核对锚点');
      const reqBeforeUnknown = capturedRequests.length;
      await modal.getByTestId('forward-send-btn').click();

      const errorBanner = modal.getByTestId('forward-error');
      await errorBanner.waitFor({ state: 'visible' });
      assert.ok((await errorBanner.innerText()).includes('投递结果未确认'));
      assert.equal(await modal.isVisible(), true);
      assert.equal(
        await modal.getByTestId('forward-note-input').inputValue(),
        '歧义失败时保留并锁定核对锚点',
      );
      assert.equal(
        await modal.getByTestId('forward-send-btn').isDisabled(),
        true,
        'send button must be locked after delivery_unknown to prevent duplicate resend',
      );
      assert.equal(capturedRequests.length, reqBeforeUnknown + 1);
      const lockedRequestId = capturedRequests.at(-1)?.body.requestId;
      assert.ok(typeof lockedRequestId === 'string' && lockedRequestId.length > 0);

      // Verify target session draft persisted recovery lock (requestId + failedSend.code === delivery_unknown)
      const lockedDraft = await page.evaluate((soloId) => {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('ai-pier.draft.') && key.endsWith(`.${soloId}`)) {
            const raw = localStorage.getItem(key);
            return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
          }
        }
        return null;
      }, fixture.ids.soloId);
      assert.ok(lockedDraft);
      assert.equal(lockedDraft.requestId, lockedRequestId);
      assert.equal(
        (lockedDraft.failedSend as { code?: string; requestId?: string } | undefined)?.code,
        'delivery_unknown',
      );
      assert.equal(
        (lockedDraft.failedSend as { code?: string; requestId?: string } | undefined)?.requestId,
        lockedRequestId,
      );

      // Click one-click review button -> navigates to target session (Solo Notes)
      await modal.getByTestId('forward-review-target-btn').click();
      await modal.waitFor({ state: 'hidden' });
      await page.waitForFunction(
        (targetId) => location.hash.includes(encodeURIComponent(targetId)),
        fixture.ids.soloId,
      );

      // P1-2: Quote must NOT clear or overwrite an existing unconfirmed send recovery lock
      const soloAssistantMsg = page.locator('[data-message-id="solo-session-a1"]');
      await soloAssistantMsg.waitFor();
      await soloAssistantMsg.hover();
      await soloAssistantMsg.getByTestId('message-action-quote').click();
      const quoteGuardToast = page.getByTestId('forward-toast');
      await quoteGuardToast.waitFor({ state: 'visible' });
      assert.ok((await quoteGuardToast.innerText()).includes('待核对'));

      const draftAfterBlockedQuote = await page.evaluate((soloId) => {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('ai-pier.draft.') && key.endsWith(`.${soloId}`)) {
            const raw = localStorage.getItem(key);
            return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
          }
        }
        return null;
      }, fixture.ids.soloId);
      assert.ok(draftAfterBlockedQuote);
      assert.equal(draftAfterBlockedQuote.requestId, lockedRequestId);
      assert.equal(
        (draftAfterBlockedQuote.failedSend as { code?: string } | undefined)?.code,
        'delivery_unknown',
      );
      assert.ok(!String(draftAfterBlockedQuote.text ?? '').includes('> Ready in Solo Notes.'));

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

      // Mobile trigger is visible, has >= 44x44px hit target via ::after, and desktop bar is hidden
      const trigger = assistantMsg.getByTestId('message-action-trigger');
      await trigger.waitFor({ state: 'visible' });
      assert.equal(await assistantMsg.getByTestId('message-action-bar').isVisible(), false);
      const triggerHit = await trigger.evaluate((el) => {
        const after = getComputedStyle(el, '::after');
        return {
          width: parseFloat(after.width),
          height: parseFloat(after.height),
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      assert.ok(
        triggerHit.width >= 44,
        `Expected >= 44px trigger hit width, got ${triggerHit.width}`,
      );
      assert.ok(
        triggerHit.height >= 44,
        `Expected >= 44px trigger hit height, got ${triggerHit.height}`,
      );
      assert.equal(triggerHit.docOverflow, 0);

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
