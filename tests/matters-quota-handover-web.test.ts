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
import type { Adapter, Message, NativeSession, ReplySettings } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/client.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { MattersClient } from '../plugins/matters/src/client.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

interface HandoverFixture {
  browser: Awaited<ReturnType<typeof chromium.launch>>;
  base: string;
  token: string;
  matterId: string;
  matterTitle: string;
  coordSessionId: string;
  childSessionId: string;
  ordinaryFailedSessionId: string;
  delegationId: string;
  mattersClient: MattersClient;
  createCalls: Array<{ agent: string; cwd: string; text: string; settings?: ReplySettings }>;
  claudeSendCalls: Array<{ nativeId: string; text: string }>;
  codexSendCalls: Array<{ nativeId: string; text: string }>;
}

async function createFixture(t: TestContext): Promise<HandoverFixture> {
  const root = await mkdtemp(join(tmpdir(), 'pier-matters-quota-handover-web-'));
  const coordNativeId = '11111111-1111-4111-8111-111111111111';
  const childNativeId = '22222222-2222-4222-8222-222222222222';
  const ordinaryNativeId = '33333333-3333-4333-8333-333333333333';

  const codexSessions = new Map<string, NativeSession>([
    [
      coordNativeId,
      {
        nativeId: coordNativeId,
        title: '主控会话（额度耗尽）',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
    ],
    [
      childNativeId,
      {
        nativeId: childNativeId,
        title: '执行子会话 A',
        activity: { state: 'running' },
        cwd: root,
        updatedAt: '2026-12-22T09:58:00.000Z',
      },
    ],
    [
      ordinaryNativeId,
      {
        nativeId: ordinaryNativeId,
        title: '普通失败会话',
        activity: { state: 'failed' },
        cwd: root,
        updatedAt: '2026-12-22T09:57:00.000Z',
      },
    ],
  ]);
  const claudeSessions = new Map<string, NativeSession>();
  const createCalls: HandoverFixture['createCalls'] = [];
  const claudeSendCalls: HandoverFixture['claudeSendCalls'] = [];
  const codexSendCalls: HandoverFixture['codexSendCalls'] = [];

  const failedMessages = (userText: string): Message[] => [
    {
      id: 'm1',
      turnId: 'turn-1',
      role: 'user',
      text: userText,
      at: '2026-12-22T09:59:00.000Z',
    },
    {
      id: 'm2',
      turnId: 'turn-1',
      role: 'system',
      nativeType: 'turn/failed',
      text: '本轮执行失败',
      at: '2026-12-22T10:00:00.000Z',
      presentation: {
        kind: 'notice',
        title: '本轮执行失败',
        status: 'failed',
        detail: {
          code: 'usage_limit_exceeded',
          message:
            'You’ve hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 11:47 AM.',
        },
      },
    },
  ];

  const codexAdapter: Adapter = {
    agent: 'codex',
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...codexSessions.values()];
    },
    async lookup(nativeId) {
      const s = codexSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(nativeId) {
      const s = codexSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      if (nativeId === coordNativeId) {
        return {
          session: s,
          messages: failedMessages('请验收子会话 A 的代码并收口发布'),
          turns: [{ id: 'turn-1', status: 'failed' }],
          access: { mode: 'reply' },
          canFork: true,
        };
      }
      if (nativeId === ordinaryNativeId) {
        return {
          session: s,
          messages: failedMessages('普通会话的失败指令'),
          turns: [{ id: 'turn-1', status: 'failed' }],
          access: { mode: 'reply' },
          canFork: true,
        };
      }
      return {
        session: s,
        messages: [{ id: 'cm1', role: 'assistant', text: '正在执行子任务', at: s.updatedAt }],
        turns: [{ id: 'ct-1', status: 'running' }],
        access: { mode: 'reply' },
      };
    },
    async createModels() {
      return {
        models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', isDefault: true, efforts: [] }],
      };
    },
    async observe() {
      return () => undefined;
    },
    async create(cwd, text, _images, settings) {
      createCalls.push({ agent: 'codex', cwd, text, settings });
      const nativeId = 'codex-new-' + Math.random().toString(36).slice(2, 10);
      codexSessions.set(nativeId, {
        nativeId,
        title: 'Codex 接棒主控',
        activity: { state: 'idle' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async send(nativeId, text) {
      codexSendCalls.push({ nativeId, text });
      return { nativeId };
    },
  };

  const claudeAdapter: Adapter = {
    agent: 'claude',
    async list() {
      return [...claudeSessions.values()];
    },
    async lookup(nativeId) {
      const s = claudeSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return s;
    },
    async read(nativeId) {
      const s = claudeSessions.get(nativeId);
      if (!s) throw new Error('not_found');
      return {
        session: s,
        messages: [{ id: 'c1', role: 'user', text: '已接棒新主控', at: s.updatedAt }],
        turns: [{ id: 'ct1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async createModels() {
      return {
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: [] },
        ],
      };
    },
    async create(cwd, text, _images, settings) {
      createCalls.push({ agent: 'claude', cwd, text, settings });
      const nativeId = 'claude-lead-' + Math.random().toString(36).slice(2, 10);
      claudeSessions.set(nativeId, {
        nativeId,
        title: 'Claude 新主控会话',
        activity: { state: 'idle' },
        cwd,
        updatedAt: new Date().toISOString(),
      });
      return { nativeId };
    },
    async send(nativeId, text) {
      claudeSendCalls.push({ nativeId, text });
      return { nativeId };
    },
  };

  const providers = new ProviderStore(join(root, 'providers'), {});
  const service = new PierService(
    [
      { adapter: codexAdapter, source: 'codex-src' },
      { adapter: claudeAdapter, source: 'claude-src' },
    ],
    () => true,
  );
  const allSessions = (await service.list()).sessions;
  const coordSessionId = allSessions.find((s) => s.nativeId === coordNativeId)!.id;
  const childSessionId = allSessions.find((s) => s.nativeId === childNativeId)!.id;
  const ordinaryFailedSessionId = allSessions.find((s) => s.nativeId === ordinaryNativeId)!.id;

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
    title: '核心发布事项',
    summary: '完成额度续跑闭环与验收',
  });
  await mattersClient.upsertMatterMemory(matter.id, {
    key: 'preferences',
    title: '协作约定',
    content: '所有核心改动必须保持零宿主耦合且通过串行验证',
    updatedBy: 'test',
  });
  await mattersClient.assignSessionMatter(matter.id, {
    sessionId: coordSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await mattersClient.assignSessionMatter(matter.id, {
    sessionId: childSessionId,
    role: 'member',
    contextMode: 'collaborate',
  });
  const delegation = await mattersClient.createDelegation({
    matterId: matter.id,
    supervisorSessionId: coordSessionId,
    childSessionId,
    goal: '补齐插件端到端测试',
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
    matterId: matter.id,
    matterTitle: matter.title,
    coordSessionId,
    childSessionId,
    ordinaryFailedSessionId,
    delegationId: delegation.id,
    mattersClient,
    createCalls,
    claudeSendCalls,
    codexSendCalls,
  };
}

async function openSessionPage(
  env: HandoverFixture,
  sessionId: string,
  opts: {
    width: number;
    height: number;
    theme: 'light' | 'dark';
    beforeGoto?: (page: Page) => Promise<void>;
  },
): Promise<{ page: Page; errors: string[] }> {
  const page = await env.browser.newPage({
    viewport: { width: opts.width, height: opts.height },
    locale: 'zh-CN',
    serviceWorkers: 'block',
  });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript((theme) => localStorage.setItem('ai-pier.theme', theme), opts.theme);
  if (opts.beforeGoto) await opts.beforeGoto(page);
  await page.goto(
    `${env.base}/#token=${encodeURIComponent(env.token)}&session=${encodeURIComponent(sessionId)}`,
  );
  await page.locator(`html[data-theme="${opts.theme}"]`).waitFor();
  return { page, errors };
}

test(
  'active coordinator quota_exhausted shows one-click handover escape across light/dark/390x844 while leaving ordinary sessions untouched',
  { timeout: 180_000 },
  async (t) => {
    const env = await createFixture(t);

    // 1. Ordinary failed session MUST keep default Core escape actions and render zero coordinator handover controls.
    {
      const { page, errors } = await openSessionPage(env, env.ordinaryFailedSessionId, {
        width: DESKTOP.width,
        height: DESKTOP.height,
        theme: 'light',
      });
      await page.getByTestId('composer-escape-failure-summary').waitFor();
      await page.getByTestId('composer-escape-continue-new-chat').waitFor();
      assert.equal(await page.getByTestId('matter-coordinator-handover-escape-btn').count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }

    // 2. Active coordinator session in light, dark, and 390x844 mobile viewports:
    //    custom picker shows exhausted channel, healthy pre-selection, zero <select>/<datalist>, zero overflow.
    const views: Array<{ width: number; height: number; theme: 'light' | 'dark' }> = [
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'light' },
      { width: DESKTOP.width, height: DESKTOP.height, theme: 'dark' },
      { width: PHONE.width, height: PHONE.height, theme: 'light' },
      { width: PHONE.width, height: PHONE.height, theme: 'dark' },
    ];
    for (const view of views) {
      const { page, errors } = await openSessionPage(env, env.coordSessionId, view);
      const handoverBtn = page.getByTestId('matter-coordinator-handover-escape-btn');
      await handoverBtn.waitFor();
      assert.match((await handoverBtn.textContent()) ?? '', /换新主控接棒/);
      // Minimal 2-button coordinator failure bar: ONLY "Hand Over to New Lead" + "Copy diagnostic info".
      assert.equal(await page.getByTestId('matter-coordinator-plain-continue-btn').count(), 0);
      assert.equal(await page.getByTestId('composer-escape-continue-new-chat').count(), 0);
      await page.getByTestId('composer-escape-diagnostic-copy').waitFor();
      assert.equal(await page.getByTestId('composer-escape-diagnostic-download').count(), 0);

      await handoverBtn.click();
      const dialog = page.getByTestId('matter-handover-escape-dialog');
      await dialog.waitFor();

      assert.equal(await dialog.locator('select, datalist').count(), 0);

      // Exhausted codex/native is visibly annotated; healthy claude/native is auto-selected.
      const exhaustedCard = dialog.getByTestId('matter-handover-channel-codex-native');
      await exhaustedCard.waitFor();
      assert.match((await exhaustedCard.textContent()) ?? '', /额度已耗尽/);
      const claudeCard = dialog.getByTestId('matter-handover-channel-claude-native');
      await claudeCard.waitFor();
      assert.equal(await claudeCard.getAttribute('aria-checked'), 'true');

      // Last failed user request is pre-checked & prefilled.
      const includeCheck = dialog.getByTestId('matter-handover-escape-include-instruction');
      assert.equal(await includeCheck.isChecked(), true);
      const instructionBox = dialog.getByTestId('matter-handover-escape-instruction');
      assert.equal(await instructionBox.inputValue(), '请验收子会话 A 的代码并收口发布');

      // Zero horizontal overflow & dialog stays inside viewport.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      assert.equal(
        overflow,
        0,
        `horizontal overflow at ${view.width}x${view.height} ${view.theme}`,
      );
      const rect = await dialog.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right };
      });
      assert.ok(
        rect.left >= 0 && rect.right <= view.width,
        `dialog rect ${JSON.stringify(rect)} exceeds ${view.width}`,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'coordinator handover submit executes create(switch-runtime + @oldCoord) -> handover(notify:false), surfaces handover errors with retry, and navigates to new lead',
  { timeout: 180_000 },
  async (t) => {
    const env = await createFixture(t);
    const timeline: string[] = [];
    let handoverAttempts = 0;
    let handoverPayload: Record<string, unknown> | undefined;

    const { page, errors } = await openSessionPage(env, env.coordSessionId, {
      width: PHONE.width,
      height: PHONE.height,
      theme: 'dark',
      async beforeGoto(p) {
        await p.route('**/api/sessions', async (route) => {
          if (route.request().method() === 'POST') {
            timeline.push('create');
          }
          await route.continue();
        });
        await p.route(`**/api/matters/${env.matterId}/handover`, async (route) => {
          if (route.request().method() === 'POST') {
            handoverAttempts += 1;
            timeline.push(`handover-${handoverAttempts}`);
            handoverPayload = route.request().postDataJSON() as Record<string, unknown>;
            if (handoverAttempts === 1) {
              await route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({
                  error: {
                    code: 'internal_error',
                    message: 'simulated transient handover failure',
                  },
                }),
              });
              return;
            }
          }
          await route.continue();
        });
      },
    });

    await page.getByTestId('matter-coordinator-handover-escape-btn').click();
    const dialog = page.getByTestId('matter-handover-escape-dialog');
    await dialog.waitFor();
    await dialog.getByTestId('matter-handover-escape-confirm-btn').click();

    // First handover attempt fails -> error is surfaced loudly with a retry button (no silent swallow, no navigation).
    const errorBox = dialog.getByTestId('matter-handover-escape-error');
    await errorBox.waitFor();
    assert.match((await errorBox.textContent()) ?? '', /simulated transient handover failure/);
    const retryBtn = dialog.getByTestId('matter-handover-escape-retry-btn');
    await retryBtn.waitFor();
    assert.equal(env.createCalls.length, 1);

    // Retry ONLY executes Step 2 handover without creating a duplicate session, then navigates to the new coordinator.
    await retryBtn.click();
    await page.waitForFunction(
      (oldId) => window.location.hash.includes('session=') && !window.location.hash.includes(oldId),
      env.coordSessionId,
    );

    assert.equal(env.createCalls.length, 1, 'retry must never create a duplicate session');
    assert.deepEqual(timeline, ['create', 'handover-1', 'handover-2']);
    assert.equal(handoverPayload?.fromSessionId, env.coordSessionId);
    assert.equal(handoverPayload?.notify, false);
    assert.ok(typeof handoverPayload?.toSessionId === 'string' && handoverPayload.toSessionId);
    const newCoordId = handoverPayload!.toSessionId as string;

    // Verify Step 1 prompt carried native @oldCoord mention, matter info, memory highlight, open delegation, and failed user request.
    const createdCall = env.createCalls[0]!;
    assert.equal(createdCall.agent, 'claude');
    assert.match(createdCall.text, /@主控会话（额度耗尽）/);
    assert.match(createdCall.text, /<pier-mentions>/);
    assert.ok(createdCall.text.includes(`id=${env.coordSessionId}`));
    assert.match(createdCall.text, /核心发布事项/);
    assert.match(createdCall.text, /preferences/);
    assert.match(createdCall.text, /补齐插件端到端测试/);
    assert.match(createdCall.text, /请验收子会话 A 的代码并收口发布/);

    // Verify zero system messages poked the dead old coordinator or raced the new coordinator's first turn.
    assert.equal(env.codexSendCalls.length, 0);
    assert.equal(env.claudeSendCalls.length, 0);

    // Verify atomic coordinator ownership swap and open delegation rebinding in Matters backend.
    const snapshot = await env.mattersClient.getMatter(env.matterId);
    const oldMember = snapshot.members.find((m) => m.sessionId === env.coordSessionId);
    const newMember = snapshot.members.find((m) => m.sessionId === newCoordId);
    assert.equal(oldMember?.role, 'member');
    assert.equal(oldMember?.workState, 'done');
    assert.equal(newMember?.role, 'coordinator');
    const reboundDelegation = snapshot.delegations.find((d) => d.id === env.delegationId);
    assert.equal(reboundDelegation?.supervisorSessionId, newCoordId);

    assert.deepEqual(errors, []);
    await page.close();
  },
);
