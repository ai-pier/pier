import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../../../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../../matters/src/index.ts';
import { createWorldPlugin } from '../src/index.ts';

const webDistDir = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url));

function createHighDensityWorkspace(cwdBase: string) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const cooldownIso = new Date(now + 19 * 60_000).toISOString();
  const sentMessages: Array<{ nativeId: string; text: string }> = [];

  type ActivityState = NonNullable<NativeSession['activity']>['state'];
  const defs: Array<{
    nativeId: string;
    title: string;
    cwd: string;
    state: ActivityState;
    unread?: boolean;
    quotaFail?: boolean;
    model: string;
    focus?: string;
  }> = [
    {
      nativeId: 'lead-core',
      title: 'AI-Pier 核心研发总控',
      cwd: join(cwdBase, 'core'),
      state: 'idle',
      unread: true,
      model: 'claude-opus-4',
      focus: 'Completed v0.16.40 pre-release review',
    },
    {
      nativeId: 'lead-world',
      title: '像素世界产品主控',
      cwd: join(cwdBase, 'world'),
      state: 'running',
      model: 'gemini-2.5-pro',
      focus: 'Redesigning Lead-Only view and chat layout',
    },
    {
      nativeId: 'lead-promo',
      title: '宣传推广主控',
      cwd: join(cwdBase, 'promo'),
      state: 'waiting-approval',
      model: 'gpt-5-codex',
      focus: 'Awaiting confirmation before posting release notes',
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      nativeId: `sub-core-${i}`,
      title: `核心子任务 #${i + 1} · 端到端回归测试`,
      cwd: join(cwdBase, 'core'),
      state: (i < 2 ? 'running' : i === 2 ? 'failed' : 'idle') as ActivityState,
      quotaFail: i === 2,
      model: i % 2 === 0 ? 'gpt-5-codex' : 'claude-sonnet-4',
      focus: `Executing shard #${i + 1} verification`,
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      nativeId: `sub-world-${i}`,
      title: `画布渲染子任务 #${i + 1}`,
      cwd: join(cwdBase, 'world'),
      state: (i === 0 ? 'running' : 'idle') as ActivityState,
      model: 'gemini-2.5-flash',
      focus: `Optimizing canvas layout #${i + 1}`,
    })),
    // Standalone non-lead workspace sessions (must vanish completely in Lead-Only mode!)
    {
      nativeId: 'standalone-1',
      title: '临时脚本调试（非主控）',
      cwd: join(cwdBase, 'scratch-scripts'),
      state: 'running',
      model: 'gpt-5-mini',
      focus: 'Running one-off migration script',
    },
  ];

  const sessions: NativeSession[] = defs.map((d) => ({
    nativeId: d.nativeId,
    title: d.title,
    cwd: d.cwd,
    updatedAt: nowIso,
    ...(d.unread && { lastCompletedAt: nowIso }),
    activity: { state: d.state, ...(d.focus && { focus: { text: d.focus } }) },
    ...(d.quotaFail && {
      lastFailure: {
        kind: 'quota_exhausted' as const,
        resetsAt: cooldownIso,
        detail: 'Weekly quota exhausted on worker account',
      },
    }),
  }));
  const byId = new Map(sessions.map((s) => [s.nativeId, s]));
  const defById = new Map(defs.map((d) => [d.nativeId, d]));

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return sessions;
    },
    async lookup(nativeId) {
      const s = byId.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      const def = defById.get(nativeId);
      return {
        session: s,
        replySelection: { model: def?.model ?? 'gpt-5-codex', effort: 'high' },
        messages: [
          {
            id: 'm1',
            turnId: 't1',
            role: 'user',
            text: '请核对 v0.16.40 的全部变更清单，包括已读同步、仅看主控过滤和移动端排版。',
            at: nowIso,
          },
          {
            id: 'm-tool',
            turnId: 't1',
            role: 'tool',
            text: '',
            at: nowIso,
            presentation: {
              kind: 'tool',
              name: 'run_command',
              status: 'completed',
              durationMs: 920,
              input: { command: 'pnpm typecheck && node --test --test-concurrency=1' },
            },
          },
          {
            id: 'm2',
            turnId: 't1',
            role: 'assistant',
            text: [
              '已完成全链路核对，核心结论如下：',
              '',
              '### 1. 仅看主控过滤',
              '- 开启「仅主控」后画布、顶栏计数与抽屉列表全部 100% 剔除非主控。',
              '',
              '```ts',
              'const subWorkers = leadsOnly ? [] : building.workers.filter((w) => w.role !== "lead");',
              '```',
              '',
              '| 模块 | 状态 | 备注 |',
              '| --- | --- | --- |',
              '| 仅看主控过滤 | 已根修 | 画布与抽屉零非主控残留 |',
              '| 对话与子任务切换 | 已重构 | 居中阅读列 + 一键展开子任务 |',
              '| 额度与冷却面板 | 已重构 | 3列KPI + 2列窗口网格 |',
            ].join('\n'),
            at: nowIso,
          },
        ],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      sentMessages.push({ nativeId, text });
      return { nativeId, turnId: `t-sent-${sentMessages.length}` };
    },
  };

  return { adapter, sentMessages, nowIso, cooldownIso };
}

test('Pier World Real-User UX Walkthrough E2E: strict Lead-Only filtering, clean chat + subtasks switcher, structured 4-window quota & cooldown across desktop/390px light/dark', async (t) => {
  const captureDir = process.env.WORLD_UX_CAPTURE_DIR;
  if (captureDir) await mkdir(captureDir, { recursive: true });

  const stateDir = await mkdtemp(join(tmpdir(), 'pier-world-ux-walkthrough-'));
  const fixture = createHighDensityWorkspace(stateDir);
  const service = new PierService([{ adapter: fixture.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);

  const resetWeek = new Date(Date.now() + 4 * 86_400_000).toISOString();
  const reset5h = new Date(Date.now() + 2 * 3600_000 + 18 * 60_000).toISOString();
  const capPlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'ux-demo-caps',
    name: 'UX Demo Caps',
    version: '1.0.0',
    server(host: PierPluginServerHost) {
      host.registerScheduleOverviewProvider?.(() => [
        {
          id: 's1',
          name: '每日早报巡检',
          scheduleExpr: '0 9 * * *',
          enabled: true,
          status: 'idle',
          nextRunAt: reset5h,
        },
      ]);
      host.registerUsageOverviewProvider?.(() => ({
        today: {
          totalTokens: 2_340_000,
          inputTokens: 1_400_000,
          outputTokens: 940_000,
          activeSessions: 6,
          completedTurns: 31,
        },
        trailing7dTokens: 12_800_000,
        byAgent: [{ agent: 'codex', totalTokens: 1_500_000, turns: 20 }],
      }));
    },
  };

  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createWorldPlugin({ snapshotCacheMs: 200 }),
      capPlugin,
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const byNative = new Map(listed.map((s) => [s.nativeId, s.id]));

  const mCore = await matters.createMatter({
    title: 'AI-Pier 核心主线',
    summary: '推进 v0.16.40 质量与体验收口',
  });
  await matters.assignSessionMatter(mCore.id, {
    sessionId: byNative.get('lead-core')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  for (let i = 0; i < 8; i += 1) {
    await matters.assignSessionMatter(mCore.id, {
      sessionId: byNative.get(`sub-core-${i}`)!,
      role: 'member',
      contextMode: 'collaborate',
    });
  }

  const mWorld = await matters.createMatter({
    title: '像素世界体验打磨',
    summary: '根治仅看主控、对话排版与额度布局问题',
  });
  await matters.assignSessionMatter(mWorld.id, {
    sessionId: byNative.get('lead-world')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  for (let i = 0; i < 5; i += 1) {
    await matters.assignSessionMatter(mWorld.id, {
      sessionId: byNative.get(`sub-world-${i}`)!,
      role: 'member',
      contextMode: 'collaborate',
    });
  }

  const mPromo = await matters.createMatter({
    title: '宣传发布筹备',
    summary: '等待拍板确认发布节奏',
  });
  await matters.assignSessionMatter(mPromo.id, {
    sessionId: byNative.get('lead-promo')!,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const quotaPayload = {
    available: true,
    hasProvider: true,
    supportedChannelCount: 2,
    items: [
      {
        deviceId: 'dev-local',
        deviceName: 'MacBook Pro',
        online: true,
        views: [
          {
            target: {
              deviceId: 'dev-local',
              sourceBindingId: 'agy-app.local',
              owner: { kind: 'runtime', agent: 'agy-app' },
              quotaScopeId: 'scope-agy',
            },
            capabilities: { passive: false, active: 'supported' },
            current: {
              kind: 'available',
              snapshot: {
                version: 1,
                target: {
                  deviceId: 'dev-local',
                  sourceBindingId: 'agy-app.local',
                  owner: { kind: 'runtime', agent: 'agy-app' },
                  quotaScopeId: 'scope-agy',
                },
                label: 'Agy App',
                plan: 'Pro',
                observedAt: fixture.nowIso,
                completeness: 'complete',
                windows: [
                  {
                    id: 'g-w',
                    label: 'Gemini Models · Weekly',
                    metric: { kind: 'percent', usedPercent: 20.4, remainingPercent: 79.6 },
                    resetsAt: resetWeek,
                  },
                  {
                    id: 'g-5h',
                    label: 'Gemini Models · 5h',
                    metric: { kind: 'percent', usedPercent: 18, remainingPercent: 82 },
                    resetsAt: reset5h,
                  },
                  {
                    id: 'c-w',
                    label: 'Claude & GPT · Weekly',
                    metric: { kind: 'percent', usedPercent: 52, remainingPercent: 48 },
                    resetsAt: resetWeek,
                  },
                  {
                    id: 'c-5h',
                    label: 'Claude & GPT · 5h',
                    metric: { kind: 'percent', usedPercent: 85, remainingPercent: 15 },
                    resetsAt: reset5h,
                  },
                ],
              },
            },
            freshness: 'fresh',
            connectivity: 'online',
            fetchedAt: fixture.nowIso,
          },
          {
            target: {
              deviceId: 'dev-local',
              sourceBindingId: 'codex.local',
              owner: { kind: 'runtime', agent: 'codex' },
              quotaScopeId: 'scope-codex',
            },
            capabilities: { passive: false, active: 'supported' },
            current: {
              kind: 'available',
              snapshot: {
                version: 1,
                target: {
                  deviceId: 'dev-local',
                  sourceBindingId: 'codex.local',
                  owner: { kind: 'runtime', agent: 'codex' },
                  quotaScopeId: 'scope-codex',
                },
                label: 'Codex',
                plan: 'Plus',
                observedAt: fixture.nowIso,
                completeness: 'complete',
                windows: [
                  {
                    id: 'cx-w',
                    label: 'Weekly Limit Remaining',
                    metric: { kind: 'percent', usedPercent: 100, remainingPercent: 0 },
                    resetsAt: fixture.cooldownIso,
                  },
                  {
                    id: 'cx-5h',
                    label: 'Five Hour Limit Remaining',
                    metric: { kind: 'percent', usedPercent: 40, remainingPercent: 60 },
                    resetsAt: reset5h,
                  },
                ],
              },
            },
            freshness: 'fresh',
            connectivity: 'online',
            fetchedAt: fixture.nowIso,
          },
        ],
      },
    ],
  };

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  for (const vp of [
    { name: 'desktop-dark', viewport: { width: 1280, height: 800 }, theme: 'dark' as const },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, theme: 'light' as const },
    { name: 'mobile-dark', viewport: { width: 390, height: 844 }, theme: 'dark' as const },
  ]) {
    const context = await browser.newContext({
      viewport: vp.viewport,
      colorScheme: vp.theme,
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(`[${vp.name}] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${vp.name}] ${err.message}`));
    await page.addInitScript((themeMode) => {
      localStorage.setItem('pier.theme', themeMode);
      localStorage.setItem('pier.locale', 'zh');
      localStorage.removeItem('pier.world.scope.v1');
    }, vp.theme);
    await page.route('**/api/quota/overview*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(quotaPayload),
      }),
    );

    // 1) Initial Overview in Lead-Only mode
    await page.goto(`${baseUrl}/?view=world:world#token=${encodeURIComponent(journal.token)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page
      .locator('[data-testid="world-leads-toggle"]')
      .waitFor({ state: 'visible', timeout: 12_000 });
    await page.waitForTimeout(450);

    const scopeBtn = page.locator('[data-testid="world-scope-toggle"]');
    assert.match(await scopeBtn.innerText(), /仅主控 \(3\)/);
    const overflow1 = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflow1 <= 2, `${vp.name} initial overflowed by ${overflow1}px`);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${vp.name}-1-leads-only-map.png`) });
    }

    // 2) Toggle Lead-Only -> All (4 buildings including standalone) -> back to Lead-Only (3)
    await scopeBtn.click();
    await page.waitForTimeout(250);
    assert.match(await scopeBtn.innerText(), /全部 \(4\)/);
    if (captureDir && vp.name === 'desktop-dark') {
      await page.screenshot({ path: join(captureDir, `${vp.name}-2-all-map.png`) });
    }
    await scopeBtn.click();
    await page.waitForTimeout(250);
    assert.match(await scopeBtn.innerText(), /仅主控 \(3\)/);

    // 3) Open Lead Commander Drawer -> verify 0 non-leads in Ready/Attention tabs while Leads-Only is ON
    await page.locator('[data-testid="world-leads-toggle"]').click();
    const readyDrawer = page.locator('[data-testid="world-ready-drawer"]');
    await readyDrawer.waitFor({ state: 'visible' });
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${vp.name}-3-leads-drawer.png`) });
    }
    await readyDrawer.locator('[data-testid="world-ready-tab-ready"]').click();
    const readyItemsRoles = await readyDrawer
      .locator('.pw-session-item')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-role')));
    assert.ok(readyItemsRoles.length >= 1);
    assert.equal(
      readyItemsRoles.every((role) => role === 'lead'),
      true,
      `expected only lead sessions in Ready tab during Lead-Only mode, got: ${readyItemsRoles.join(',')}`,
    );

    // 4) Click AI-Pier 核心研发总控 -> Open Chat Overlay, inspect layout, send message, & expand Subtasks!
    await readyDrawer.locator('[data-testid="world-ready-tab-leads"]').click();
    await readyDrawer
      .locator(`[data-testid="world-ready-item-${byNative.get('lead-core')!}"]`)
      .click();
    const chatPanel = page.locator('[data-testid="world-session-panel"]');
    await chatPanel.waitFor({ state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(600);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${vp.name}-4-chat-lead.png`) });
    }

    // Send a real message directly from the in-world chat composer (once on desktop-dark)
    if (vp.name === 'desktop-dark') {
      const textarea = chatPanel.locator('textarea').first();
      await textarea.waitFor({ state: 'visible' });
      await textarea.fill('请汇报当前 8 个子任务的进展');
      await chatPanel.locator('[data-testid="pier-embed-send-btn"]').click();
      await page.waitForTimeout(350);
      assert.ok(
        fixture.sentMessages.some((m) => m.text.includes('8 个子任务')),
        'expected message sent directly from Pier World chat overlay to reach adapter',
      );
    }

    // Toggle "子任务 8" inside chat header -> verify hierarchical Lead + Subtasks list & switch to a subtask
    const subtasksBtn = chatPanel.locator('[data-testid="world-session-subtasks-toggle"]');
    await subtasksBtn.waitFor({ state: 'visible' });
    await subtasksBtn.click();
    const subtasksPane = chatPanel.locator('[data-testid="world-session-subtasks-pane"]');
    await subtasksPane.waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    assert.match(await subtasksPane.innerText(), /核心子任务 #1/);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${vp.name}-5-chat-subtasks.png`) });
    }
    await subtasksPane
      .locator(`[data-testid="world-subtask-item-${byNative.get('sub-core-0')!}"]`)
      .click();
    await page.waitForTimeout(300);
    assert.match(await chatPanel.locator('.pw-sp-title').innerText(), /核心子任务 #1/);
    await chatPanel.locator('[data-testid="world-session-close"]').click();

    // 5) Open Quota & Cooldown Panel -> verify structured KPI + 2-column window grid + cooldown list
    await page.locator('[data-testid="world-quota-toggle"]').click();
    const quotaPanel = page.locator('[data-testid="world-quota-panel"]');
    await quotaPanel.waitFor({ state: 'visible' });
    await quotaPanel.locator('[data-testid="world-quota-summary"]').waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    assert.equal(await quotaPanel.locator('[data-testid="world-quota-card"]').count(), 2);
    assert.match(await quotaPanel.innerText(), /79\.6%/);
    await quotaPanel.locator('[data-testid="world-quota-cooldowns"]').waitFor({ state: 'visible' });
    const overflowQuota = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(overflowQuota <= 2, `${vp.name} quota panel overflowed by ${overflowQuota}px`);
    if (captureDir) {
      await page.screenshot({ path: join(captureDir, `${vp.name}-6-quota-cooldown.png`) });
    }

    await context.close();
  }

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
});
