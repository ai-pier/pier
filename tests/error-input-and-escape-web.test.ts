import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/client.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { MattersClient } from '../plugins/matters/src/client.ts';
import { editorValue } from './fixtures/editor.ts';

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

interface ErrorEscapeFixture {
  browser: Awaited<ReturnType<typeof chromium.launch>>;
  base: string;
  token: string;
  runningCoordSessionId: string;
  rateLimitedSessionId: string;
  codexSystemErrorSessionId: string;
  unrecoverableReadOnlySessionId: string;
  setSendMode: (mode: 'ok' | 'rate-limit-429') => void;
  sendCalls: Array<{ nativeId: string; text: string; settings?: ReplySettings }>;
  forkCalls: Array<{ nativeId: string; text?: string; settings?: ReplySettings }>;
}

async function createFixture(t: TestContext): Promise<ErrorEscapeFixture> {
  const root = await mkdtemp(join(tmpdir(), 'pier-error-input-escape-web-'));
  const runningCoordNativeId = '11111111-1111-4111-8111-111111111111';
  const rateLimitedNativeId = '22222222-2222-4222-8222-222222222222';
  const codexErrorNativeId = '33333333-3333-4333-8333-333333333333';
  const unrecoverableNativeId = '44444444-4444-4444-8444-444444444444';

  const sendCalls: ErrorEscapeFixture['sendCalls'] = [];
  const forkCalls: ErrorEscapeFixture['forkCalls'] = [];
  let sendMode: 'ok' | 'rate-limit-429' = 'ok';

  const relaySessions = new Map<string, NativeSession>([
    [
      runningCoordNativeId,
      {
        nativeId: runningCoordNativeId,
        title: '活跃主控首轮执行中',
        activity: { state: 'running', since: '2026-12-24T12:00:00.000Z' },
        cwd: root,
        updatedAt: '2026-12-24T12:00:00.000Z',
      },
    ],
  ]);

  const codexSessions = new Map<string, NativeSession>([
    [
      rateLimitedNativeId,
      {
        nativeId: rateLimitedNativeId,
        title: '429 限流可重试会话',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-24T12:01:00.000Z',
      },
    ],
    [
      codexErrorNativeId,
      {
        nativeId: codexErrorNativeId,
        title: 'Codex 运行报错只读可 Fork 会话',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-24T12:02:00.000Z',
      },
    ],
    [
      unrecoverableNativeId,
      {
        nativeId: unrecoverableNativeId,
        title: '不可恢复只读会话',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-24T12:03:00.000Z',
      },
    ],
  ]);

  const codexHistories = new Map<string, Message[]>([
    [
      rateLimitedNativeId,
      [
        {
          id: 'rl-u1',
          turnId: 'rl-t1',
          role: 'user',
          text: '请继续排查线上 429 问题',
          at: '2026-12-24T12:00:30.000Z',
        },
        {
          id: 'rl-f1',
          turnId: 'rl-t1',
          role: 'system',
          nativeType: 'turn/failed',
          text: '本轮执行失败',
          at: '2026-12-24T12:01:00.000Z',
          presentation: {
            kind: 'notice',
            title: '本轮执行失败',
            status: 'failed',
            detail: {
              code: 'rate_limit_exceeded',
              status: 429,
              message: '429 Too Many Requests: rate limit exceeded, please retry shortly.',
            },
          },
        },
      ],
    ],
    [
      codexErrorNativeId,
      [
        {
          id: 'ce-u1',
          turnId: 'ce-t1',
          role: 'user',
          text: '帮我修复构建脚本并跑单测',
          at: '2026-12-24T12:01:30.000Z',
        },
        {
          id: 'ce-f1',
          turnId: 'ce-t1',
          role: 'system',
          nativeType: 'turn/failed',
          text: '本轮执行失败',
          at: '2026-12-24T12:02:00.000Z',
          presentation: {
            kind: 'notice',
            title: '本轮执行失败',
            status: 'failed',
            detail: {
              code: 'rate_limit_exceeded',
              status: 429,
              message: '429 Too Many Requests: upstream transient rate limit.',
            },
          },
        },
      ],
    ],
    [
      unrecoverableNativeId,
      [
        {
          id: 'ur-u1',
          turnId: 'ur-t1',
          role: 'user',
          text: '读取已删除目录中的文件',
          at: '2026-12-24T12:02:30.000Z',
        },
      ],
    ],
  ]);

  const relayAdapter: Adapter = {
    agent: 'relay',
    async list() {
      return [...relaySessions.values()];
    },
    async lookup(nativeId) {
      const s = relaySessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = relaySessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return {
        session: s,
        messages: [
          {
            id: 'rc-u1',
            turnId: 'rc-t1',
            role: 'user',
            text: '开始执行全仓检查',
            at: '2026-12-24T12:00:00.000Z',
          },
        ],
        turns: [{ id: 'rc-t1', status: 'running', startedAt: '2026-12-24T12:00:00.000Z' }],
        access: {
          mode: 'read-only',
          reasonCode: 'session_in_use',
          reason: '会话正在执行，请等待当前轮次结束。',
        },
        canFork: true,
      };
    },
    async createModels() {
      return {
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: [] },
        ],
      };
    },
    async send(nativeId) {
      return { nativeId };
    },
  };

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...codexSessions.values()];
    },
    async lookup(nativeId) {
      const s = codexSessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = codexSessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'not found', 404);
      const messages = codexHistories.get(nativeId) ?? [];
      if (nativeId === rateLimitedNativeId) {
        return {
          session: s,
          messages,
          turns:
            s.activity?.state === 'failed'
              ? [{ id: 'rl-t1', status: 'failed' }]
              : [
                  { id: 'rl-t1', status: 'failed' },
                  { id: 'rl-t2', status: 'completed' },
                ],
          access: { mode: 'reply' },
          canConfigureReply: true,
          canFork: true,
        };
      }
      if (nativeId === codexErrorNativeId) {
        return {
          session: s,
          messages,
          turns: [{ id: 'ce-t1', status: 'failed' }],
          access: { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' },
          canFork: true,
        };
      }
      if (nativeId === unrecoverableNativeId) {
        return {
          session: s,
          messages,
          turns: [{ id: 'ur-t1', status: 'failed' }],
          access: { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史。' },
          canFork: false,
        };
      }
      return {
        session: s,
        messages,
        turns: [{ id: 'fork-t1', status: 'completed' }],
        access: { mode: 'reply' },
        canConfigureReply: true,
        canFork: true,
      };
    },
    async createModels() {
      return {
        models: [
          {
            id: 'gpt-5.3-codex',
            name: 'GPT-5.3 Codex',
            isDefault: true,
            efforts: [
              { id: 'medium', label: 'Medium', description: 'Balanced reasoning' },
              { id: 'high', label: 'High', description: 'Deep reasoning' },
            ],
          },
          {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            isDefault: false,
            efforts: [
              { id: 'medium', label: 'Medium', description: 'Balanced reasoning' },
              { id: 'high', label: 'High', description: 'Deep reasoning' },
            ],
          },
        ],
      };
    },
    async replyModels() {
      return {
        models: [
          {
            id: 'gpt-5.3-codex',
            name: 'GPT-5.3 Codex',
            isDefault: true,
            efforts: [
              { id: 'medium', label: 'Medium', description: 'Balanced reasoning' },
              { id: 'high', label: 'High', description: 'Deep reasoning' },
            ],
          },
          {
            id: 'gpt-5.4',
            name: 'GPT-5.4',
            isDefault: false,
            efforts: [
              { id: 'medium', label: 'Medium', description: 'Balanced reasoning' },
              { id: 'high', label: 'High', description: 'Deep reasoning' },
            ],
          },
        ],
      };
    },
    async send(nativeId, text, _images, settings, context) {
      if (sendMode === 'rate-limit-429') {
        throw new PierError('rate_limited', '请求触发限流（429），请稍后重试。', 429);
      }
      sendCalls.push({ nativeId, text, settings });
      const list = codexHistories.get(nativeId) ?? [];
      list.push({
        id: 'u-' + Date.now(),
        turnId: 'rl-t2',
        role: 'user',
        text,
        sourceMessageId: context?.requestId,
        at: new Date().toISOString(),
      });
      codexHistories.set(nativeId, list);
      const current = codexSessions.get(nativeId);
      if (current) {
        codexSessions.set(nativeId, { ...current, activity: { state: 'idle' } });
      }
      return { nativeId, clientMessageId: context?.requestId };
    },
    async fork(nativeId, opts) {
      forkCalls.push({ nativeId, text: opts.text, settings: opts.settings });
      const forkedId = 'codex-forked-' + Math.random().toString(36).slice(2, 10);
      codexSessions.set(forkedId, {
        nativeId: forkedId,
        title: 'Fork 续跑新会话',
        activity: { state: 'idle' },
        cwd: root,
        updatedAt: new Date().toISOString(),
      });
      codexHistories.set(forkedId, [
        {
          id: 'fm-1',
          turnId: 'fork-t1',
          role: 'user',
          text: opts.text ?? '',
          at: new Date().toISOString(),
        },
        {
          id: 'fm-2',
          turnId: 'fork-t1',
          role: 'assistant',
          text: '已通过 Fork 恢复执行',
          at: new Date().toISOString(),
        },
      ]);
      return { nativeId: forkedId };
    },
  };

  const providers = new ProviderStore(join(root, 'providers'), {});
  const service = new PierService(
    [
      { adapter: relayAdapter, source: 'relay-src' },
      { adapter: codexAdapter, source: 'codex-src' },
    ],
    () => true,
  );
  const all = (await service.list()).sessions;
  const runningCoordSessionId = all.find((s) => s.nativeId === runningCoordNativeId)!.id;
  const rateLimitedSessionId = all.find((s) => s.nativeId === rateLimitedNativeId)!.id;
  const codexSystemErrorSessionId = all.find((s) => s.nativeId === codexErrorNativeId)!.id;
  const unrecoverableReadOnlySessionId = all.find((s) => s.nativeId === unrecoverableNativeId)!.id;

  const journal = new SendJournal(join(root, 'journal'));
  const server = buildServer({
    service,
    journal,
    providers,
    plugins: [createMattersPlugin({ coalesceMs: 60_000 })],
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const sdkClient = new PierClient({ baseUrl: base, token: journal.token });
  const mattersClient = new MattersClient(sdkClient);
  const matter = await mattersClient.createMatter({
    title: '首轮运行不误报逃生条事项',
    summary: '验证正常 session_in_use 不触发换新主控逃生条',
  });
  await mattersClient.assignSessionMatter(matter.id, {
    sessionId: runningCoordSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox'],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    browser,
    base,
    token: journal.token,
    runningCoordSessionId,
    rateLimitedSessionId,
    codexSystemErrorSessionId,
    unrecoverableReadOnlySessionId,
    setSendMode: (mode) => {
      sendMode = mode;
    },
    sendCalls,
    forkCalls,
  };
}

async function openSessionPage(
  env: ErrorEscapeFixture,
  sessionId: string,
  opts: { width: number; height: number; theme: 'light' | 'dark' },
): Promise<{ page: Page; errors: string[] }> {
  const page = await env.browser.newPage({
    viewport: { width: opts.width, height: opts.height },
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), opts.theme);
  await page.goto(
    `${env.base}/#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(sessionId)}`,
  );
  await page.locator(`html[data-theme="${opts.theme}"]`).waitFor();
  return { page, errors };
}

test(
  'normal running active coordinator with session_in_use never renders false escape or handover strip while preserving send mutual exclusion',
  { timeout: 120_000 },
  async (t) => {
    const env = await createFixture(t);
    const views = [
      { ...DESKTOP, theme: 'light' as const },
      { ...DESKTOP, theme: 'dark' as const },
      { ...PHONE, theme: 'light' as const },
      { ...PHONE, theme: 'dark' as const },
    ];
    for (const view of views) {
      const { page, errors } = await openSessionPage(env, env.runningCoordSessionId, view);
      const input = page.getByTestId('reply-input');
      await input.waitFor();
      // Give plugin slot / workspace queries a moment to settle so a false escape would show if broken.
      await page.waitForTimeout(300);

      assert.equal(await page.getByTestId('composer-escape-strip').count(), 0);
      assert.equal(await page.getByTestId('matter-coordinator-handover-escape-btn').count(), 0);
      assert.equal(await page.getByTestId('matter-coordinator-plain-continue-btn').count(), 0);

      // User can draft, while Send stays disabled to protect running-turn mutual exclusion.
      await input.fill('首轮运行中预写的下一条草稿');
      assert.equal(await editorValue(input), '首轮运行中预写的下一条草稿');
      assert.equal(await page.getByTestId('send').isDisabled(), true);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(
        overflow <= 1,
        `overflow ${overflow}px at ${view.width}x${view.height} ${view.theme}`,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'rate-limited 429 session keeps composer editable, prefills retry, never locks on 429 rejection, and recovers cleanly',
  { timeout: 120_000 },
  async (t) => {
    const env = await createFixture(t);
    const { page, errors } = await openSessionPage(env, env.rateLimitedSessionId, {
      ...DESKTOP,
      theme: 'light',
    });

    const input = page.getByTestId('reply-input');
    await input.waitFor();
    await page.getByTestId('composer-escape-failure-summary').waitFor();

    // 1-click Retry-in-input button prefills the last failed user prompt into the unlocked composer.
    const prefillBtn = page.getByTestId('composer-escape-prefill-retry');
    await prefillBtn.waitFor();
    await prefillBtn.click();
    assert.equal(await editorValue(input), '请继续排查线上 429 问题');

    // Sending into a 429 rate-limit rejection surfaces FailedSendBanner without locking input or ExecutionPanel.
    env.setSendMode('rate-limit-429');
    await page.getByTestId('send').click();
    await page.getByTestId('failed-send-banner').waitFor();
    assert.equal(await page.getByTestId('recovery-alert').count(), 0);
    assert.equal(await page.getByTestId('composer-exec-trigger').isDisabled(), false);

    // User can edit their draft immediately and retry successfully.
    await input.fill('请继续排查线上 429 问题（已补充日志）');
    assert.equal(await editorValue(input), '请继续排查线上 429 问题（已补充日志）');
    env.setSendMode('ok');
    await page.getByTestId('send').click();
    await page
      .getByTestId('transcript')
      .getByText('请继续排查线上 429 问题（已补充日志）', { exact: true })
      .waitFor();
    assert.equal(env.sendCalls.length, 1);
    assert.equal(await editorValue(input), '');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'errored forkable read-only session keeps composer open for Fork-and-Send across desktop & 390px mobile Light/Dark, while unrecoverable read-only stays read-only',
  { timeout: 180_000 },
  async (t) => {
    const env = await createFixture(t);
    const views = [
      { ...DESKTOP, theme: 'light' as const },
      { ...DESKTOP, theme: 'dark' as const },
      { ...PHONE, theme: 'light' as const },
      { ...PHONE, theme: 'dark' as const },
    ];

    for (const view of views) {
      const { page, errors } = await openSessionPage(env, env.codexSystemErrorSessionId, view);
      const input = page.getByTestId('reply-input');
      await input.waitFor();
      assert.equal(await page.getByTestId('read-only').count(), 0);
      assert.equal(await page.getByTestId('composer-exec-trigger').isDisabled(), false);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.ok(
        overflow <= 1,
        `overflow ${overflow}px at ${view.width}x${view.height} ${view.theme}`,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Submitting in Fork-continue mode calls fork() (never send()) and navigates to the new session.
    {
      const { page, errors } = await openSessionPage(env, env.codexSystemErrorSessionId, {
        ...PHONE,
        theme: 'dark',
      });
      const input = page.getByTestId('reply-input');
      await input.waitFor();
      await page.getByTestId('composer-escape-prefill-retry').click();
      assert.equal(await editorValue(input), '帮我修复构建脚本并跑单测');
      const sendBtn = page.getByTestId('send');
      assert.equal(await sendBtn.isDisabled(), false);
      await sendBtn.click();
      await page.waitForFunction(
        (oldId) =>
          window.location.hash.includes('session=') && !window.location.hash.includes(oldId),
        env.codexSystemErrorSessionId,
      );
      await page.getByTestId('transcript').getByText('已通过 Fork 恢复执行').waitFor();
      assert.equal(env.forkCalls.length, 1);
      assert.equal(env.forkCalls[0]!.text, '帮我修复构建脚本并跑单测');
      assert.equal(env.sendCalls.length, 0);
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Truly unrecoverable read-only (canFork: false) MUST keep ReadOnlyComposer and never fake writability.
    {
      const { page, errors } = await openSessionPage(env, env.unrecoverableReadOnlySessionId, {
        ...DESKTOP,
        theme: 'light',
      });
      await page.getByTestId('read-only').waitFor();
      assert.equal(await page.getByTestId('reply-input').count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);
