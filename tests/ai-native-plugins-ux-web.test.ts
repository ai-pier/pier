import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createNotifyPlugin } from '../plugins/notify/src/index.ts';
import { createSyncPlugin } from '../plugins/sync/src/index.ts';

const webDistDir = resolve('apps/web/dist');
const qaDir = process.env.PIER_WAVE_B_QA_DIR || '/tmp/wave-b-ai-native-qa';

function createFixtureAdapter(initialSessions: readonly NativeSession[]): {
  adapter: Adapter;
  sent: Array<{ nativeId: string; text: string }>;
  sessions: Map<string, NativeSession>;
} {
  const sessions = new Map<string, NativeSession>(
    initialSessions.map((session) => [session.nativeId, { ...session }]),
  );
  const sent: Array<{ nativeId: string; text: string }> = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error(`missing session ${id}`);
      return rec;
    },
    async read(id) {
      const rec = sessions.get(id);
      if (!rec) throw new Error(`missing session ${id}`);
      return {
        session: rec,
        access: { mode: 'reply' as const },
        messages: [
          { id: 'u1', turnId: 't1', role: 'user' as const, text: rec.title },
          { id: 'a1', turnId: 't1', role: 'assistant' as const, text: '已就绪，随时可以代配。' },
        ],
        turns: [{ id: 't1', status: 'completed' as const }],
      };
    },
    async send(id, text) {
      const rec = sessions.get(id);
      if (!rec) throw new Error(`missing session ${id}`);
      sent.push({ nativeId: id, text });
      return { nativeId: id };
    },
    async create(cwd, text) {
      const nativeId = `created-${randomUUID().slice(0, 8)}`;
      sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 60),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      sent.push({ nativeId, text });
      return { nativeId };
    },
    async permissionModes() {
      return [
        { id: 'ask-user', label: 'Ask', description: 'Ask before running' },
        { id: 'full-access', label: 'Full Access', description: 'Unrestricted' },
      ];
    },
  };

  return { adapter, sent, sessions };
}

async function assertCleanViewport(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    selectCount: document.querySelectorAll('select').length,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`,
  );
  assert.equal(metrics.selectCount, 0, `${label}: DOM must contain zero native <select>`);
}

async function readEditorText(page: Page, testId: string): Promise<string> {
  return page.locator(`[data-testid="${testId}"]`).evaluate((el) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      return el.value;
    }
    const content = el.querySelector('.cm-content');
    return (content?.textContent ?? el.textContent ?? '').trim();
  });
}

async function isEditorFocused(page: Page, testId: string): Promise<boolean> {
  return page.locator(`[data-testid="${testId}"]`).evaluate((el) => {
    const active = document.activeElement;
    return Boolean(active && (active === el || el.contains(active)));
  });
}

test(
  'AI-native official plugins & Core UX E2E: security guards, matters scope, Cron/Notify/Sync/Settings/Providers, light/dark 1280/390 & 4 QA screenshots',
  { timeout: 150_000 },
  async (t: TestContext) => {
    await mkdir(qaDir, { recursive: true });
    const root = await mkdtemp(join(tmpdir(), 'pier-wave-b-ux-'));
    const workDir = join(root, 'workspace');
    const syncHome = join(root, 'sync-home');
    await Promise.all([mkdir(workDir, { recursive: true }), mkdir(syncHome, { recursive: true })]);

    const fixture = createFixtureAdapter([
      {
        nativeId: 'matter-lead',
        title: '架构升级主控',
        cwd: workDir,
        updatedAt: '2026-12-20T09:00:00.000Z',
        activity: { state: 'idle' },
      },
      {
        nativeId: 'matter-b-lead',
        title: '专项 B 主控',
        cwd: workDir,
        updatedAt: '2026-12-20T08:00:00.000Z',
        activity: { state: 'idle' },
      },
      {
        nativeId: 'newer-other-rw',
        title: '更晚更新的其他读写会话',
        cwd: workDir,
        updatedAt: '2026-12-21T12:00:00.000Z',
        activity: { state: 'idle' },
      },
      {
        nativeId: 'standalone-plain',
        title: '普通独立会话',
        cwd: workDir,
        updatedAt: '2026-12-21T11:00:00.000Z',
        activity: { state: 'idle' },
      },
    ]);

    const hub = await createPierHub({
      stateDir: join(root, 'state'),
      name: 'Local Dev Hub',
      webRoot: webDistDir,
      bindings: [{ source: workDir, adapter: fixture.adapter, label: 'Codex' }],
      plugins: [
        createMattersPlugin({ coalesceMs: 40 }),
        createCronPlugin(),
        createNotifyPlugin(),
        createSyncPlugin({ homeDir: syncHome, os: 'linux', deviceTags: ['workstation'] }),
      ],
    });
    t.after(async () => {
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const baseUrl = await hub.listen();
    const client = new PierClient({ baseUrl, token: hub.masterToken });
    const matters = new MattersClient(client);

    const listed = (await client.list()).sessions;
    const matterLeadId = listed.find((s) => s.nativeId === 'matter-lead')!.id;
    const matterBLeadId = listed.find((s) => s.nativeId === 'matter-b-lead')!.id;
    const standaloneId = listed.find((s) => s.nativeId === 'standalone-plain')!.id;

    // Bind `matter-lead` to Matter A and `matter-b-lead` to Matter B.
    const seededMatter = await matters.createMatter({
      title: 'Q1 架构升级',
      summary: '推进 AI 原生体验升级',
    });
    await matters.assignSessionMatter(seededMatter.id, {
      sessionId: matterLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const seededMatterB = await matters.createMatter({
      title: '专项 B 交付',
      summary: '独立专项',
    });
    await matters.assignSessionMatter(seededMatterB.id, {
      sessionId: matterBLeadId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: 'zh-CN',
      colorScheme: 'light',
    });
    t.after(() => context.close());

    const page = await context.newPage();
    const errors: string[] = [];
    const nativeDialogs: string[] = [];
    const unexpectedHttpErrors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('response', (res) => {
      if (res.status() < 400) return;
      const pathname = new URL(res.url()).pathname;
      if (
        res.status() === 404 &&
        (pathname === '/api/plugin-management' || pathname === '/api/runtime-management')
      ) {
        return;
      }
      unexpectedHttpErrors.push(`http ${res.status()}: ${pathname}`);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (text.includes('404 (Not Found)')) return;
      errors.push(`console.error: ${text}`);
    });
    page.on('dialog', (dialog) => {
      nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
      void dialog.dismiss();
    });

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterLeadId)}`,
    );
    await page.evaluate(() => {
      localStorage.setItem('ai-pier.theme', 'light');
      document.documentElement.dataset.theme = 'light';
    });
    await page.waitForSelector('[data-testid="matter-focus-head"]', { timeout: 15_000 });
    await page
      .locator('[data-testid="matter-focus-head"]', { hasText: 'Q1 架构升级' })
      .waitFor({ timeout: 10_000 });

    // 1. Matters one-line quick create -> opens a standalone new setup session with explicit selected
    // sessionId in context, closes drawer, and NEVER pollutes the active matter coordinator.
    await page.getByTestId('create-matter-btn').click();
    const drawer = page.getByTestId('matter-drawer');
    await drawer.waitFor({ state: 'visible' });
    const matterQuickAssist = drawer.getByTestId('matter-quick-assist');
    await matterQuickAssist.waitFor({ state: 'visible' });
    await assertCleanViewport(page, 'matters-create-desktop-light');
    const sentBeforeMatter = fixture.sent.length;
    await matterQuickAssist
      .locator('.pier-assist-input')
      .fill('帮我推进 Q1 性能优化，拆解目标并挂上当前会话');
    await matterQuickAssist.getByRole('button', { name: '让 Agent 帮我建' }).click();
    await drawer.waitFor({ state: 'detached', timeout: 8_000 });
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('coordinator-assist-toast').textContent()) ?? '',
      /独立配置会话/,
    );
    assert.equal(fixture.sent.length, sentBeforeMatter);
    const matterDraft = await readEditorText(page, 'home-prompt');
    assert.match(matterDraft, /帮我推进 Q1 性能优化/);
    assert.ok(
      matterDraft.includes(matterLeadId),
      'Matter quick-create assist should include selected sessionId in standalone draft context',
    );
    const hubDraftKey = (id: string) =>
      `ai-pier.draft.acct:${encodeURIComponent(`${hub.hubId}/admin:admin`)}:${id}`;
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // 2. Cron view: Desktop 1280x860 Light + Mobile 390x844 Dark screenshots, visual layout assertions,
    // secret hard-block, unconfirmed draft protection, and preset routing.
    const automationsTab = page.locator('[data-workspace-view-tab="automations"]');
    await automationsTab.waitFor({ state: 'visible', timeout: 10_000 });
    await automationsTab.click();
    await page.getByTestId('pier-cron-view').waitFor({ state: 'visible', timeout: 10_000 });
    const cronBar = page.getByTestId('cron-assist-bar');
    await cronBar.waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('cron-assist-bar-summary').textContent()) ?? '',
      /还没有定时任务/,
    );
    assert.equal(await page.getByTestId('cron-editor-modal').count(), 0);
    const prevToastClose = page.locator('.coordinator-assist-toast-close');
    if ((await prevToastClose.count()) > 0) {
      await prevToastClose.click();
    }
    await assertCleanViewport(page, 'cron-desktop-light');
    await page.screenshot({
      path: join(qaDir, 'cron-desktop-light.png'),
      animations: 'disabled',
    });

    // Switch to Dark theme via real app toggle & Mobile 390x844, verify bottom button fully visible above tab bar!
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(180);
    await assertCleanViewport(page, 'cron-mobile-dark');

    const mobileCronGeometry = await page.evaluate(() => {
      const emptyBtn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('手动新建任务'),
      );
      const tabBar = document.querySelector(
        '.mobile-tabbar, nav[aria-label="主导航"], .mobile-nav',
      );
      const presets = document.querySelector(
        '[data-testid="cron-assist-bar"] .pier-assist-presets',
      );
      const head = document.querySelector('[data-testid="cron-assist-bar"] .pier-assist-head');
      const titleRow = document.querySelector(
        '[data-testid="cron-assist-bar"] .pier-assist-title-row',
      );
      const manual = document.querySelector('[data-testid="cron-assist-bar"] .pier-assist-manual');
      const emptyBox = emptyBtn?.getBoundingClientRect();
      const tabBox = tabBar?.getBoundingClientRect();
      const titleBox = titleRow?.getBoundingClientRect();
      const manualBox = manual?.getBoundingClientRect();
      return {
        viewportHeight: window.innerHeight,
        emptyBtnBottom: emptyBox ? emptyBox.bottom : null,
        tabBarTop: tabBox ? tabBox.top : window.innerHeight,
        presetsHeight: presets ? presets.getBoundingClientRect().height : null,
        headDirection: head ? getComputedStyle(head).flexDirection : null,
        manualSameRow: titleBox && manualBox ? Math.abs(manualBox.top - titleBox.top) < 16 : false,
      };
    });
    assert.ok(
      mobileCronGeometry.emptyBtnBottom !== null &&
        mobileCronGeometry.emptyBtnBottom <= mobileCronGeometry.tabBarTop,
      `cron-mobile-dark: 手动新建任务 button must sit completely above mobile tab bar (${JSON.stringify(mobileCronGeometry)})`,
    );
    assert.ok(
      mobileCronGeometry.presetsHeight !== null && mobileCronGeometry.presetsHeight <= 52,
      `cron-mobile-dark: presets must stay on a single horizontal strip (height=${mobileCronGeometry.presetsHeight})`,
    );
    assert.equal(mobileCronGeometry.headDirection, 'row');
    assert.equal(mobileCronGeometry.manualSameRow, true);

    await page.screenshot({
      path: join(qaDir, 'cron-mobile-dark.png'),
      animations: 'disabled',
    });

    // P1-03: Secrets (both vendor keys and plain `token=<secret>` assignments) pasted into PierAssistBar
    // are hard-blocked inline, preserve input, and never open a session or write home draft.
    const sentBeforeSecret = fixture.sent.length;
    for (const secretPrompt of [
      '帮我配置定时任务 token=sk-ant-api03-1234567890abcdef',
      '帮我配置定时任务 token=abc12345678',
      '帮我配置定时任务 token: mySecretToken99',
    ]) {
      await cronBar.locator('.pier-assist-input').fill(secretPrompt);
      await cronBar.locator('.pier-assist-submit').click();
      const secretAlert = cronBar.locator('[role="alert"]');
      await secretAlert.waitFor({ state: 'visible' });
      assert.match((await secretAlert.textContent()) ?? '', /疑似密钥/);
      assert.equal(await cronBar.locator('.pier-assist-input').inputValue(), secretPrompt);
      assert.equal(fixture.sent.length, sentBeforeSecret);
      const blockedHomeDraft = await page.evaluate(
        (key) => localStorage.getItem(key),
        hubDraftKey('home-composer'),
      );
      assert.equal(blockedHomeDraft, null);
      await cronBar.locator('.pier-assist-input').fill('');
    }

    // P1-06: Existing unconfirmed draft (failedSend) on home-composer is protected fail-closed!
    const existingReqId = 'req-unconfirmed-protected-1234';
    await page.evaluate(
      ({ key, reqId }) => {
        localStorage.setItem(
          key,
          JSON.stringify({
            text: '待核对的新建会话消息',
            requestId: reqId,
            failedSend: {
              message: '投递结果未确认',
              code: 'delivery_unknown',
              at: Date.now(),
              requestId: reqId,
            },
          }),
        );
      },
      { key: hubDraftKey('home-composer'), reqId: existingReqId },
    );
    await cronBar.locator('.pier-assist-input').fill('每天晚上 8 点检查构建');
    await cronBar.locator('.pier-assist-submit').click();
    await page.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('coordinator-assist-toast').textContent()) ?? '',
      /未确认的发送记录/,
    );
    // Input must remain intact and home-composer's unconfirmed requestId must NOT be wiped!
    assert.equal(await cronBar.locator('.pier-assist-input').inputValue(), '每天晚上 8 点检查构建');
    const preservedDraft = await page.evaluate((key) => {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    }, hubDraftKey('home-composer'));
    assert.equal(preservedDraft?.requestId, existingReqId);
    assert.equal(preservedDraft?.failedSend?.code, 'delivery_unknown');
    assert.equal(preservedDraft?.text, '待核对的新建会话消息');

    // Clear the seeded unconfirmed draft before testing standalone Hub-local preset routing.
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // Clicking a Cron preset opens a standalone Hub-local setup session without touching matterLeadId or matterBLeadId.
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterBLeadId)}`,
    );
    await page.waitForSelector('[data-testid="reply-input"]', { timeout: 10_000 });
    await page.locator('[data-workspace-view-tab="automations"]').click();
    await page.getByTestId('cron-assist-bar').waitFor({ state: 'visible', timeout: 10_000 });
    const sentBeforeCron = fixture.sent.length;
    await page
      .getByTestId('cron-assist-bar')
      .getByRole('button', { name: '每天早 9 点汇总进展' })
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(120);
    assert.equal(fixture.sent.length, sentBeforeCron);
    const cronDraft = await readEditorText(page, 'home-prompt');
    assert.match(cronDraft, /每天早上 9 点汇总项目进展/);
    assert.match(cronDraft, /当前状态：/);
    assert.match(
      (await page.getByTestId('coordinator-assist-toast').textContent()) ?? '',
      /默认预选 Hub 本机设备/,
    );
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // P1-01: When Matters Pilot Mode (experimental.enabled + autoGroupEnabled) is enabled,
    // default "Ask Agent" setup MUST force `pluginData.matters = { mode: 'standalone' }` (NOT 'auto'),
    // while manually opening New Chat restores default Pilot Mode (`mode: 'auto'`).
    await matters.updateExperimentalSettings({ enabled: true, autoGroupEnabled: true });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`${baseUrl}/?pilot=1#token=${encodeURIComponent(hub.masterToken)}`);
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('new-session-matter-row').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'bound',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(
      await page.getByTestId('new-session-auto-group-hint').isVisible(),
      true,
      'Manual home composer should default to Pilot Mode when autoGroupEnabled is on',
    );

    // Trigger Cron setup assist -> opens standalone setup session with `mode: 'standalone'`, never 'auto'.
    await page.locator('[data-workspace-view-tab="automations"]').click();
    await page.getByTestId('cron-assist-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await page
      .getByTestId('cron-assist-bar')
      .getByRole('button', { name: '每天早 9 点汇总进展' })
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('new-session-matter-row').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'standalone',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(
      await page.getByTestId('new-session-auto-group-hint').count(),
      0,
      'Standalone setup session must NOT render Pilot Mode auto-group hint',
    );

    // Without sending, clicking "+ New chat" resets standalone back to default Pilot Mode.
    await page.getByTestId('home-env-summary').click();
    await page
      .getByRole('button', { name: /新对话|新建会话/ })
      .first()
      .click();
    await page.getByTestId('home-env-summary').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'bound',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(await page.getByTestId('new-session-auto-group-hint').isVisible(), true);
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // Trigger Cron setup assist again, RELOAD the page, and submit to verify persisted standalone + MCP
    // intent survives reload and POST /api/sessions carries `{ mode: 'standalone' }` + `pierMcp: 'read-write'`.
    const capturedCreates: Array<Record<string, unknown>> = [];
    const onRequest = (req: import('playwright').Request) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/sessions') {
        const body = req.postDataJSON() as Record<string, unknown>;
        capturedCreates.push(body);
      }
    };
    page.on('request', onRequest);
    await page.locator('[data-workspace-view-tab="automations"]').click();
    await page.getByTestId('cron-assist-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await page
      .getByTestId('cron-assist-bar')
      .getByRole('button', { name: '每天早 9 点汇总进展' })
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.reload();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('new-session-matter-row').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'standalone',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(
      await page.getByTestId('home-mcp-toggle').getAttribute('aria-checked'),
      'true',
      'Reloaded standalone setup session must preserve Pier MCP enabled',
    );
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('home-send').click();
    await page.waitForFunction(() => window.location.hash.includes('session='), undefined, {
      timeout: 10_000,
    });
    assert.equal(capturedCreates.length, 1);
    assert.deepEqual(
      (capturedCreates[0]?.pluginData as Record<string, unknown> | undefined)?.matters,
      { mode: 'standalone' },
    );
    assert.equal(
      capturedCreates[0]?.pierMcp,
      'read-write',
      'Reloaded standalone setup session must submit pierMcp="read-write"',
    );
    assert.equal(
      (fixture.sent.at(-1)?.text ?? '').includes('startIntake'),
      false,
      'Backend must not inject automatic grouping intake into standalone setup session',
    );

    // After sending, manually opening a new chat must cleanly restore Pilot Mode (`mode: 'auto'`).
    await page
      .getByRole('button', { name: /新对话|新建会话/ })
      .first()
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('new-session-matter-row').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'bound',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(await page.getByTestId('new-session-auto-group-hint').isVisible(), true);
    await page.getByTestId('home-env-summary').click();

    // Manual override persistence across view switch: trigger setup assist -> manually switch back
    // to Pilot Mode -> visit Settings/Plugins view and return -> Pilot Mode stays selected and submits `auto`.
    await page.locator('[data-workspace-view-tab="automations"]').click();
    await page.getByTestId('cron-assist-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await page
      .getByTestId('cron-assist-bar')
      .getByRole('button', { name: '每天早 9 点汇总进展' })
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page
      .getByTestId('new-session-matter-select')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'standalone',
      undefined,
      { timeout: 10_000 },
    );
    await page.getByTestId('new-session-matter-select').click();
    await page.getByRole('option', { name: /领航模式/ }).click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'bound',
      undefined,
      { timeout: 10_000 },
    );
    await page.getByTestId('home-env-summary').click();
    // Navigate away to Settings view, then return to app console.
    await page.getByRole('button', { name: '设置' }).first().click();
    await page.waitForSelector('.settings-page', { timeout: 10_000 });
    await page.getByRole('button', { name: '返回应用' }).click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('home-env-summary').click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="new-session-matter-row"]')
          ?.getAttribute('data-pier-env-tone') === 'bound',
      undefined,
      { timeout: 10_000 },
    );
    assert.equal(await page.getByTestId('new-session-auto-group-hint').isVisible(), true);
    await page.getByTestId('home-env-summary').click();
    await page.getByTestId('home-send').click();
    await page.waitForFunction(() => window.location.hash.includes('session='), undefined, {
      timeout: 10_000,
    });
    page.off('request', onRequest);
    assert.equal(capturedCreates.length, 2);
    assert.deepEqual(
      (capturedCreates[1]?.pluginData as Record<string, unknown> | undefined)?.matters,
      { mode: 'auto' },
    );

    await matters.updateExperimentalSettings({ enabled: false, autoGroupEnabled: false });
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // 3. Settings page at Mobile 390x844 Light -> verify compact PierAssistBar + honest P2-06 preset + capture screenshot
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
      localStorage.setItem('ai-pier.theme', 'light');
    });
    await page.goto(
      `${baseUrl}/?view=settings#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterLeadId)}`,
    );
    await page.waitForSelector('.settings-page', { timeout: 10_000 });
    const settingsBar = page.getByTestId('settings-assist-bar');
    await settingsBar.waitFor({ state: 'visible' });
    await settingsBar.getByRole('button', { name: '检查模型通道连通性与可用模型' }).waitFor({
      state: 'visible',
    });
    await assertCleanViewport(page, 'settings-mobile-light');
    await page.screenshot({
      path: join(qaDir, 'settings-mobile-light.png'),
      animations: 'disabled',
    });

    // 4. Notify settings panel -> status overview + 0600 wording + PierAssistBar + collapsed unconfigured Feishu manual form
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(
      `${baseUrl}/?view=plugins#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterLeadId)}`,
    );
    const notifyRow = page.getByTestId('plugin-notify');
    await notifyRow.waitFor({ state: 'visible', timeout: 10_000 });
    await notifyRow.getByRole('button', { name: '配置' }).click();
    await page.getByTestId('notify-settings-panel').waitFor({ state: 'visible', timeout: 10_000 });
    const notifyBar = page.getByTestId('notify-assist-bar');
    await notifyBar.waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('notify-assist-bar-summary').textContent()) ?? '',
      /总开关已开启.*飞书通知未配置/,
    );
    const securityNoteText =
      (await page.getByTestId('notify-feishu-security-note').textContent()) ?? '';
    assert.match(securityNoteText, /0600 权限文件/);
    assert.equal(securityNoteText.includes('本地加密'), false);
    assert.equal(
      await page.getByTestId('notify-feishu-manual-fold').getAttribute('open'),
      null,
      'Unconfigured Feishu credential form should start collapsed',
    );
    await assertCleanViewport(page, 'notify-desktop-light');

    // Click Notify preset -> opens a standalone Hub-local setup session with prefilled draft
    await notifyBar.getByRole('button', { name: '只提醒审批和提问' }).click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    const notifyDraft = await readEditorText(page, 'home-prompt');
    assert.match(notifyDraft, /pier notify config set/);
    await page.evaluate((key) => localStorage.removeItem(key), hubDraftKey('home-composer'));

    // 5. Sync settings panel at Desktop 1280x860 Dark -> screenshot, P2-08 collapse preserves editor draft,
    // and P1-09 pausing device clears active plan!
    await page.evaluate(() => {
      localStorage.setItem('ai-pier.theme', 'dark');
      document.documentElement.dataset.theme = 'dark';
    });
    await page.goto(
      `${baseUrl}/?view=plugins#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterLeadId)}`,
    );
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    const syncRow = page.getByTestId('plugin-sync');
    await syncRow.waitFor({ state: 'visible', timeout: 10_000 });
    await syncRow.getByRole('button', { name: '配置' }).click();
    await page.getByTestId('sync-panel').waitFor({ state: 'visible', timeout: 10_000 });
    const syncBar = page.getByTestId('sync-assist-bar');
    await syncBar.waitFor({ state: 'visible' });
    assert.match(
      (await page.getByTestId('sync-assist-bar-summary').textContent()) ?? '',
      /已纳管 0 项资产.*设备 1\/1 台在线/,
    );
    assert.equal(
      await page.getByTestId('sync-manual-editor').count(),
      0,
      'Sync manual asset form must start collapsed',
    );
    await page.waitForTimeout(180);
    await assertCleanViewport(page, 'sync-desktop-dark');
    await page.screenshot({
      path: join(qaDir, 'sync-desktop-dark.png'),
      animations: 'disabled',
    });

    // P2-08: Collapsing Sync manual editor preserves unsaved draft; explicit reset button clears it.
    await page.getByTestId('sync-manual-add-btn').click();
    const syncEditor = page.getByTestId('sync-manual-editor');
    await syncEditor.waitFor({ state: 'visible' });
    const keyInput = syncEditor.locator('input[placeholder="coding-style"]');
    await keyInput.fill('my-unsaved-rule');
    await page.getByTestId('sync-manual-add-btn').click();
    await syncEditor.waitFor({ state: 'detached' });
    await page.getByTestId('sync-manual-add-btn').click();
    await syncEditor.waitFor({ state: 'visible' });
    assert.equal(await keyInput.inputValue(), 'my-unsaved-rule');
    await page.getByTestId('sync-editor-reset-btn').click();
    assert.equal(await keyInput.inputValue(), '');

    // P1-09: Generate dry-run plan -> pause device -> cached plan is invalidated immediately in UI!
    await page.getByRole('button', { name: '生成 Dry-run 同步计划' }).click();
    await page.getByRole('button', { name: '确认并应用计划' }).waitFor({
      state: 'visible',
      timeout: 8_000,
    });
    await page.getByRole('tab', { name: '设备矩阵' }).click();
    const firstDeviceToggle = page.locator('[data-testid^="sync-device-toggle-"]').first();
    await firstDeviceToggle.waitFor({ state: 'visible' });
    assert.match((await firstDeviceToggle.textContent()) ?? '', /暂停同步/);
    await firstDeviceToggle.click();
    await page.waitForFunction(
      () =>
        /恢复同步/.test(
          document.querySelector('[data-testid^="sync-device-toggle-"]')?.textContent ?? '',
        ),
      undefined,
      { timeout: 8_000 },
    );
    await page.getByRole('tab', { name: '差异计划' }).click();
    assert.equal(
      await page.getByRole('button', { name: '确认并应用计划' }).count(),
      0,
      'Stale sync plan must be cleared in UI immediately after toggling device sync state',
    );

    // 6. Providers dialog -> compact PierAssistBar with API key security hint & auto-close on assist
    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(standaloneId)}`,
    );
    await page.getByTestId('nav-providers-btn').waitFor({ state: 'visible', timeout: 10_000 });
    await page.getByTestId('nav-providers-btn').click();
    const providersDialog = page.getByTestId('providers-dialog');
    await providersDialog.waitFor({ state: 'visible' });
    const providersBar = providersDialog.getByTestId('providers-assist-bar');
    await providersBar.waitFor({ state: 'visible' });
    assert.match(
      (await providersDialog.getByTestId('providers-assist-bar-summary').textContent()) ?? '',
      /API Key.*绝不贴进聊天框/,
    );
    await assertCleanViewport(page, 'providers-desktop-dark');
    await providersBar.getByRole('button', { name: '配好双协议模型网关' }).click();
    await providersDialog.waitFor({ state: 'detached', timeout: 8_000 });
    await page.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });

    // 7. P1-01: Non-admin user hides admin-only assist bars on Settings & Providers.
    const nonAdminContext = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: 'zh-CN',
    });
    t.after(() => nonAdminContext.close());
    const nonAdminPage = await nonAdminContext.newPage();
    await nonAdminPage.route('**/api/access', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'member-1', role: 'user', isAdmin: false }),
      });
    });
    await nonAdminPage.goto(
      `${baseUrl}/?view=settings#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(matterLeadId)}`,
    );
    await nonAdminPage.waitForSelector('.settings-page', { timeout: 10_000 });
    await nonAdminPage.waitForTimeout(200);
    assert.equal(await nonAdminPage.getByTestId('settings-assist-bar').count(), 0);

    assert.deepEqual(nativeDialogs, []);
    assert.deepEqual(unexpectedHttpErrors, []);
    assert.deepEqual(errors, []);
  },
);

test(
  'AI-native PluginManager assist bar and 0-session cold start preserve existing home draft without overwriting',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-wave-b-cold-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const emptyFixture = createFixtureAdapter([]);
    const journal = new SendJournal(stateDir);
    const server = buildServer({
      journal,
      service: new PierService(
        [{ adapter: emptyFixture.adapter, source: stateDir, label: 'Codex' }],
        () => true,
      ),
      webRoot: webDistDir,
      ...(await loadPluginHost(stateDir, {})),
    });
    t.after(() => server.close());
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await page.goto(`${baseUrl}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
    const pluginsBar = page.getByTestId('plugins-assist-bar');
    await pluginsBar.waitFor({ state: 'visible', timeout: 10_000 });
    await assertCleanViewport(page, 'plugins-manager-cold-start');

    // Seed an existing Home draft WITH a pure image attachment (even with empty text!) to prove
    // P1-3 (R2) never discards the user's IndexedDB image attachments during cold start!
    const pureImageDraft = {
      text: '',
      images: [
        {
          key: 'img-keep-safe-1',
          name: 'screenshot.png',
          type: 'image/png',
          size: 128,
        },
      ],
    };
    await page.evaluate((draft) => {
      localStorage.setItem('ai-pier.draft.home-composer', JSON.stringify(draft));
    }, pureImageDraft);

    // Click plugin-agnostic preset with 0 sessions -> opens Hub-local new-session home composer preserving prior image!
    await pluginsBar.getByRole('button', { name: '帮我安装或更新指定插件' }).click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(150);
    const prefilled = await readEditorText(page, 'home-prompt');
    assert.match(prefilled, /pier plugin/);
    const persistedHome = await page.evaluate(() => {
      const raw = localStorage.getItem('ai-pier.draft.home-composer');
      return raw ? JSON.parse(raw) : null;
    });
    assert.equal(persistedHome?.images?.length, 1);
    assert.equal(persistedHome?.images?.[0]?.key, 'img-keep-safe-1');
    const toast = page.getByTestId('coordinator-assist-toast');
    await toast.waitFor({ state: 'visible' });
    assert.match((await toast.textContent()) ?? '', /默认预选 Hub 本机设备/);

    // P1-02: Seed a pure file-attachment (PDF) Home draft with empty text & zero images/mentions
    // and verify setup assist preserves `attachments` via shared `hasDraftContent`!
    const purePdfAttachmentDraft = {
      text: '',
      attachments: [
        {
          key: 'att-pdf-keep-1',
          id: 'upl-pdf-1',
          name: 'architecture-spec.pdf',
          path: '/tmp/uploads/architecture-spec.pdf',
          size: 2048,
          mediaType: 'application/pdf',
          sha256: 'a'.repeat(64),
        },
      ],
    };
    await page.goto(`${baseUrl}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
    await page.getByTestId('plugins-assist-bar').waitFor({ state: 'visible', timeout: 10_000 });
    await page.evaluate((draft) => {
      localStorage.setItem('ai-pier.draft.home-composer', JSON.stringify(draft));
    }, purePdfAttachmentDraft);
    await page
      .getByTestId('plugins-assist-bar')
      .getByRole('button', { name: '帮我安装或更新指定插件' })
      .click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(150);
    const pdfPrefilled = await readEditorText(page, 'home-prompt');
    assert.match(pdfPrefilled, /pier plugin/);
    const persistedPdfHome = await page.evaluate(() => {
      const raw = localStorage.getItem('ai-pier.draft.home-composer');
      return raw ? JSON.parse(raw) : null;
    });
    assert.equal(persistedPdfHome?.attachments?.length, 1);
    assert.equal(persistedPdfHome?.attachments?.[0]?.key, 'att-pdf-keep-1');
    assert.equal(persistedPdfHome?.attachments?.[0]?.name, 'architecture-spec.pdf');

    // Standalone setup does NOT depend on /api/sessions catalog; even when /api/sessions returns 503,
    // clicking a default assist preset opens home-composer and preserves existing Home draft text!
    const failedCatalogPage = await browser.newPage({
      viewport: { width: 1280, height: 860 },
      locale: 'zh-CN',
    });
    t.after(() => failedCatalogPage.close());
    await failedCatalogPage.route('**/api/sessions', async (route) => {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'unavailable', message: 'catalog unavailable' }),
      });
    });
    await failedCatalogPage.goto(
      `${baseUrl}/?view=plugins#token=${encodeURIComponent(journal.token)}`,
    );
    await failedCatalogPage.evaluate(() => {
      localStorage.setItem(
        'ai-pier.draft.home-composer',
        JSON.stringify({ text: '切勿被覆盖的既有首页草稿' }),
      );
    });
    const failedPluginsBar = failedCatalogPage.getByTestId('plugins-assist-bar');
    await failedPluginsBar.waitFor({ state: 'visible', timeout: 10_000 });
    await failedCatalogPage.waitForTimeout(200);
    await failedPluginsBar.getByRole('button', { name: '帮我安装或更新指定插件' }).click();
    await failedCatalogPage
      .getByTestId('home-composer')
      .waitFor({ state: 'visible', timeout: 10_000 });
    await failedCatalogPage.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });
    assert.match(
      (await failedCatalogPage.getByTestId('coordinator-assist-toast').textContent()) ?? '',
      /默认预选 Hub 本机设备/,
    );
    const mergedHomeDraft = await readEditorText(failedCatalogPage, 'home-prompt');
    assert.match(mergedHomeDraft, /切勿被覆盖的既有首页草稿/);
    assert.match(mergedHomeDraft, /pier plugin/);

    assert.deepEqual(errors, []);
  },
);
