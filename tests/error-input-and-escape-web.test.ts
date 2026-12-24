import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  workbenchReadOnlySessionId: string;
  staleApprovalSessionId: string;
  setSendMode: (mode: 'ok' | 'rate-limit-429' | 'delivery-unknown-502') => void;
  setForkConflictOnce: (enabled: boolean) => void;
  sendCalls: Array<{ nativeId: string; text: string; settings?: ReplySettings }>;
  forkCalls: Array<{
    nativeId: string;
    text?: string;
    requestId?: string;
    settings?: ReplySettings;
  }>;
  getStaleApprovalReadCount: () => number;
}

async function createFixture(t: TestContext): Promise<ErrorEscapeFixture> {
  const root = await mkdtemp(join(tmpdir(), 'pier-error-input-escape-web-'));
  const runningCoordNativeId = '11111111-1111-4111-8111-111111111111';
  const rateLimitedNativeId = '22222222-2222-4222-8222-222222222222';
  const codexErrorNativeId = '33333333-3333-4333-8333-333333333333';
  const workbenchReadOnlyNativeId = '44444444-4444-4444-8444-444444444444';
  const staleApprovalNativeId = '55555555-5555-4555-8555-555555555555';

  const sendCalls: ErrorEscapeFixture['sendCalls'] = [];
  const forkCalls: ErrorEscapeFixture['forkCalls'] = [];
  let sendMode: 'ok' | 'rate-limit-429' | 'delivery-unknown-502' = 'ok';
  let forkConflictOnce = false;
  let staleApprovalCleared = false;
  let staleApprovalReadCount = 0;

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
      workbenchReadOnlyNativeId,
      {
        nativeId: workbenchReadOnlyNativeId,
        title: '工作台只读投影会话',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-24T12:03:00.000Z',
      },
    ],
    [
      staleApprovalNativeId,
      {
        nativeId: staleApprovalNativeId,
        title: '空审批自愈会话',
        activity: { state: 'waiting-approval' },
        cwd: root,
        updatedAt: '2026-12-24T12:04:00.000Z',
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
              code: 'usage_limit_exceeded',
              message: 'You hit your usage limit.',
            },
          },
        },
      ],
    ],
    [
      workbenchReadOnlyNativeId,
      [
        {
          id: 'ur-u1',
          turnId: 'ur-t1',
          role: 'user',
          text: '查看工作台常驻输入框',
          at: '2026-12-24T12:02:30.000Z',
        },
      ],
    ],
    [
      staleApprovalNativeId,
      [
        {
          id: 'sa-u1',
          turnId: 'sa-t1',
          role: 'user',
          text: '执行命令并等待审批',
          at: '2026-12-24T12:03:30.000Z',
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
      if (nativeId === workbenchReadOnlyNativeId) {
        return {
          session: s,
          messages,
          turns: [{ id: 'ur-t1', status: 'failed' }],
          access: { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史。' },
          canFork: false,
        };
      }
      if (nativeId === staleApprovalNativeId) {
        staleApprovalReadCount += 1;
        return {
          session: {
            ...s,
            activity: { state: staleApprovalCleared ? 'idle' : 'waiting-approval' },
          },
          messages,
          turns: [{ id: 'sa-t1', status: staleApprovalCleared ? 'completed' : 'running' }],
          access: staleApprovalCleared
            ? { mode: 'reply' }
            : { mode: 'read-only', reason: '正在等待原生审批。' },
          canReview: !staleApprovalCleared,
          canFork: true,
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
    async inspectApprovals(nativeId) {
      if (nativeId === staleApprovalNativeId) {
        staleApprovalCleared = true;
        return [];
      }
      return [];
    },
    async permissionModes() {
      return [
        { id: 'read-only', label: '只读', description: '仅读取文件' },
        { id: 'ask', label: '请求批准', description: '需要审批', isDefault: true },
        {
          id: 'full-access',
          label: '完全访问',
          description: '直接执行',
          requiresConfirmation: true,
        },
      ];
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
      if (sendMode === 'delivery-unknown-502') {
        throw new PierError('delivery_unknown', '未收到原生回执，请核对原会话。', 502);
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
      if (forkConflictOnce) {
        forkConflictOnce = false;
        throw new PierError('request_conflict', '这个请求标识已用于另一次操作', 409);
      }
      forkCalls.push({
        nativeId,
        text: opts.text,
        requestId: opts.requestId,
        settings: opts.settings,
      });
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
  const workbenchReadOnlySessionId = all.find((s) => s.nativeId === workbenchReadOnlyNativeId)!.id;
  const staleApprovalSessionId = all.find((s) => s.nativeId === staleApprovalNativeId)!.id;

  const journalDir = join(root, 'journal');
  const journal = new SendJournal(journalDir);
  journal.lockSessionPermissionMode(codexSystemErrorSessionId, 'read-only');
  await writeFile(
    join(journalDir, 'workspace-settings.json'),
    JSON.stringify({ version: 1, diagnosticPromptPrefix: '/support-triage' }),
    'utf8',
  );

  const server = buildServer({
    service,
    journal,
    providers,
    runtimeBroker: {
      async status() {
        return {
          running: true,
          hosted: true,
          brokerVersion: '0.16.23',
          hostVersion: '0.16.24',
          agents: ['codex', 'relay'],
          activeOperations: 1,
          unsettledReceipts: 0,
          activeSessions: 1,
          unknownRuntimes: 0,
          unackedDurableEvents: 0,
          pendingBindings: 0,
          pendingApprovals: 0,
          pendingQuestions: 0,
          pendingUpgrade: true,
          reloadRecommended: false,
          blockingRuntimes: [{ agent: 'relay', reason: 'active-session', activeSessions: 1 }],
          blockingSessions: [
            { sessionId: runningCoordSessionId, agent: 'relay', state: 'running' as const },
          ],
        };
      },
      async reload() {
        throw new PierError('runtime_busy', 'busy', 409);
      },
    },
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
    workbenchReadOnlySessionId,
    staleApprovalSessionId,
    setSendMode: (mode) => {
      sendMode = mode;
    },
    setForkConflictOnce: (enabled) => {
      forkConflictOnce = enabled;
    },
    sendCalls,
    forkCalls,
    getStaleApprovalReadCount: () => staleApprovalReadCount,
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
  await page.addInitScript((theme) => {
    localStorage.setItem('ai-pier.theme', theme);
    const writes: string[] = [];
    (window as unknown as Record<string, unknown>).__clipboardWrites = writes;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
    });
  }, opts.theme);
  await page.goto(
    `${env.base}/#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(sessionId)}`,
  );
  await page.locator(`html[data-theme="${opts.theme}"]`).waitFor();
  return { page, errors };
}

test(
  'normal running active coordinator with session_in_use never renders false escape, handover, or diagnostic buttons while keeping composer live and sendable',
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
      const page = await env.browser.newPage({
        viewport: { width: view.width, height: view.height },
        locale: 'zh-CN',
        serviceWorkers: 'block',
      });
      const errors: string[] = [];
      page.on('pageerror', (err) => errors.push(err.message));
      await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), view.theme);
      const mattersLoaded = page.waitForResponse(
        (res) => res.url().includes('/api/matters') && res.status() === 200,
      );
      await page.goto(
        `${env.base}/#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(env.runningCoordSessionId)}`,
      );
      await page.locator(`html[data-theme="${view.theme}"]`).waitFor();
      await mattersLoaded;
      const input = page.getByTestId('reply-input');
      await input.waitFor();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );

      assert.equal(await page.getByTestId('composer-escape-strip').count(), 0);
      assert.equal(await page.getByTestId('matter-coordinator-handover-escape-btn').count(), 0);
      assert.equal(await page.getByTestId('matter-coordinator-plain-continue-btn').count(), 0);
      assert.equal(await page.locator('.composer .diagnostic-actions').count(), 0);

      await input.fill('首轮运行中预写的下一条草稿');
      assert.equal(await editorValue(input), '首轮运行中预写的下一条草稿');
      assert.equal(await page.getByTestId('send').isDisabled(), false);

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
  'error strip renders only 2 clean buttons, copies self-service prompt with configured prefix & broker summary, handles 429 & delivery_unknown force-resend',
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

    // Minimal 2-button escape strip: ONLY "Continue in New Chat" + "Copy diagnostic info" (zero fork/quick-fork/prefill/download clutter).
    await page.getByTestId('composer-escape-continue-new-chat').waitFor();
    const copyDiagBtn = page.getByTestId('composer-escape-diagnostic-copy');
    await copyDiagBtn.waitFor();
    assert.equal(await page.getByTestId('composer-escape-quick-fork-backup').count(), 0);
    assert.equal(await page.getByTestId('composer-escape-fork-escape').count(), 0);
    assert.equal(await page.getByTestId('composer-escape-prefill-retry').count(), 0);
    assert.equal(await page.getByTestId('composer-escape-diagnostic-download').count(), 0);

    // Copying diagnostic clues produces a ready-to-paste self-service prompt with workspace prefix & Runtime Broker status.
    await copyDiagBtn.click();
    await page.waitForFunction(
      () => ((window as unknown as Record<string, string[]>).__clipboardWrites?.length ?? 0) >= 1,
    );
    const copiedPrompt = await page.evaluate(
      () => (window as unknown as Record<string, string[]>).__clipboardWrites[0],
    );
    assert.ok(copiedPrompt.startsWith('/support-triage 请根据以下 AI Pier 自动采集的脱敏诊断线索'));
    assert.match(
      copiedPrompt,
      /Runtime Broker.*broker=`0\.16\.23` vs host=`0\.16\.24` \(mismatch\)/,
    );
    assert.match(copiedPrompt, /pendingUpgrade=true/);
    assert.match(copiedPrompt, /blockingSessions=1/);

    // Sending into a 429 rejection shows FailedSendBanner with copy-only diagnostic button and keeps input + ExecutionPanel enabled.
    await input.fill('请继续排查线上 429 问题（重试）');
    env.setSendMode('rate-limit-429');
    await page.getByTestId('send').click();
    await page.getByTestId('failed-send-banner').waitFor();
    assert.equal(await page.getByTestId('recovery-alert').count(), 0);
    assert.equal(await page.getByTestId('failed-send-diagnostic-copy').count(), 1);
    assert.equal(await page.getByTestId('failed-send-diagnostic-download').count(), 0);
    assert.equal(await page.getByTestId('composer-exec-trigger').isDisabled(), false);

    // P0-1: delivery_unknown keeps recovery alert, keeps input editable & offers force-resend.
    env.setSendMode('delivery-unknown-502');
    await page.getByTestId('send').click();
    await page.getByTestId('recovery-alert').waitFor();
    assert.equal(await page.getByTestId('composer-exec-trigger').isDisabled(), false);
    const forceResendBtn = page.getByTestId('recovery-force-resend');
    await forceResendBtn.waitFor();

    env.setSendMode('ok');
    await forceResendBtn.click();
    await page
      .getByTestId('transcript')
      .getByText('请继续排查线上 429 问题（重试）', { exact: true })
      .waitFor();
    assert.equal(env.sendCalls.length, 1);
    assert.equal(await editorValue(input), '');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'errored forkable read-only preserves session permission ceiling, rotates 409 forkRequestId, always keeps workbench composer open, and self-heals empty approvals',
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

    // P1-3 & P1-4a: ExecutionPanel queries session permission-modes (respecting maxPermissionMode)
    // and 409 rotates forkRequestId cleanly on retry!
    {
      const { page, errors } = await openSessionPage(env, env.codexSystemErrorSessionId, {
        ...PHONE,
        theme: 'dark',
      });
      const permReqPromise = page.waitForRequest((req) =>
        req
          .url()
          .includes(
            `/api/sessions/${encodeURIComponent(env.codexSystemErrorSessionId)}/permission-modes`,
          ),
      );
      await page.getByTestId('composer-exec-trigger').click();
      await permReqPromise;
      await page.keyboard.press('Escape');

      const input = page.getByTestId('reply-input');
      await input.fill('帮我修复构建脚本并跑单测');

      env.setForkConflictOnce(true);
      await page.getByTestId('send').click();
      await page.getByTestId('composer-error').waitFor();
      assert.equal(await page.getByTestId('composer-diagnostic-download').count(), 0);

      await page.getByTestId('send').click();
      await page.waitForFunction(
        (oldId) =>
          window.location.hash.includes('session=') && !window.location.hash.includes(oldId),
        env.codexSystemErrorSessionId,
      );
      await page.getByTestId('transcript').getByText('已通过 Fork 恢复执行').waitFor();
      assert.equal(env.forkCalls.length, 1);
      assert.equal(env.forkCalls[0]!.text, '帮我修复构建脚本并跑单测');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Item 8: Non-forkable personal workbench read-only still renders live editable composer + subtle notice.
    {
      const { page, errors } = await openSessionPage(env, env.workbenchReadOnlySessionId, {
        ...DESKTOP,
        theme: 'dark',
      });
      const input = page.getByTestId('reply-input');
      await input.waitFor();
      assert.equal(await page.getByTestId('read-only').count(), 0);
      await page.getByTestId('composer-access-notice').waitFor();
      await input.fill('仍然允许本人打字');
      assert.equal(await editorValue(input), '仍然允许本人打字');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Item 10: Clicking "查看待确认操作" returning [] invalidates session detail and exits stuck waiting-approval.
    {
      const { page, errors } = await openSessionPage(env, env.staleApprovalSessionId, {
        ...DESKTOP,
        theme: 'light',
      });
      await page.getByTestId('inspect-approvals').waitFor();
      assert.equal(await page.locator('.approvals .diagnostic-actions').count(), 0);
      assert.equal(await page.getByTestId('composer-escape-diagnostic-copy').count(), 0);
      const readsBefore = env.getStaleApprovalReadCount();
      await page.getByTestId('inspect-approvals').click();
      await page.getByTestId('approvals-section').waitFor({ state: 'detached' });
      assert.ok(env.getStaleApprovalReadCount() > readsBefore);
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);
