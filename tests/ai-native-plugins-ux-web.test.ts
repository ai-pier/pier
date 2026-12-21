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
  'AI-native official plugins & Core UX E2E: active matter coordinator routing, Cron/Notify/Sync/Settings/Providers, light/dark 1280/390 & 4 QA screenshots',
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
    const standaloneId = listed.find((s) => s.nativeId === 'standalone-plain')!.id;

    // Bind `matter-lead` as active coordinator of an active Matter even though `newer-other-rw`
    // has a newer updatedAt — this proves Matters' registered coordinator resolver takes priority.
    const seededMatter = await matters.createMatter({
      title: 'Q1 架构升级',
      summary: '推进 AI 原生体验升级',
    });
    await matters.assignSessionMatter(seededMatter.id, {
      sessionId: matterLeadId,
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
      // Standalone createPierHub intentionally omits daemon management routes; PluginManager falls back cleanly.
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

    // 1. Matters one-line quick create -> calls coordinator assist with send-if-ready & closes drawer.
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
    await matterQuickAssist.getByRole('button', { name: '交给主控来建' }).click();
    await drawer.waitFor({ state: 'detached', timeout: 8_000 });
    await page.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });
    assert.equal(fixture.sent.length, sentBeforeMatter + 1);
    assert.equal(fixture.sent.at(-1)?.nativeId, 'matter-lead');
    assert.match(fixture.sent.at(-1)?.text ?? '', /帮我推进 Q1 性能优化/);

    // 2. Cron view: Desktop 1280x860 Light + Mobile 390x844 Dark screenshots, no form wall, preset routing.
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
    // Dismiss earlier toast before taking clean Cron screenshots
    const prevToastClose = page.locator('.coordinator-assist-toast-close');
    if ((await prevToastClose.count()) > 0) {
      await prevToastClose.click();
    }
    await assertCleanViewport(page, 'cron-desktop-light');
    await page.screenshot({
      path: join(qaDir, 'cron-desktop-light.png'),
      animations: 'disabled',
    });

    // Switch to Dark theme via real app toggle & Mobile 390x844, then capture Cron screenshot
    await page.getByRole('button', { name: '切换到深色模式' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(180);
    await assertCleanViewport(page, 'cron-mobile-dark');
    await page.screenshot({
      path: join(qaDir, 'cron-mobile-dark.png'),
      animations: 'disabled',
    });

    // Click a draft preset pill on Cron -> routes to active Matter coordinator (`matter-lead`), switches to Console, prefills & focuses composer!
    await cronBar.getByRole('button', { name: '每天早 9 点汇总进展' }).click();
    await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 10_000 });
    assert.ok(
      page.url().includes(encodeURIComponent(matterLeadId)),
      `Expected Cron assist to route to focused Matter coordinator (${matterLeadId}), got ${page.url()}`,
    );
    await page.waitForTimeout(120);
    const cronDraft = await readEditorText(page, 'reply-input');
    assert.match(cronDraft, /每天早上 9 点汇总项目进展/);
    assert.match(cronDraft, /当前状态：/);
    assert.equal(await isEditorFocused(page, 'reply-input'), true);
    await page.getByTestId('coordinator-assist-toast').waitFor({ state: 'visible' });

    // Clear draft on matterLeadId so later send-if-ready checks stay deterministic.
    await page.evaluate((id) => {
      for (const key of Object.keys(localStorage)) {
        if (key.includes(id)) localStorage.removeItem(key);
      }
    }, matterLeadId);

    // 3. Settings page at Mobile 390x844 Light -> verify compact PierAssistBar + capture screenshot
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
    await assertCleanViewport(page, 'settings-mobile-light');
    await page.screenshot({
      path: join(qaDir, 'settings-mobile-light.png'),
      animations: 'disabled',
    });

    // 4. Notify settings panel -> status overview + PierAssistBar + collapsed unconfigured Feishu manual form + security note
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
    await page.getByTestId('notify-feishu-security-note').waitFor({ state: 'visible' });
    assert.equal(
      await page.getByTestId('notify-feishu-manual-fold').getAttribute('open'),
      null,
      'Unconfigured Feishu credential form should start collapsed',
    );
    await assertCleanViewport(page, 'notify-desktop-light');

    // Click Notify preset -> switches back to active Matter coordinator with prefilled draft
    await notifyBar.getByRole('button', { name: '只提醒审批和提问' }).click();
    await page.getByTestId('reply-input').waitFor({ state: 'visible', timeout: 10_000 });
    assert.ok(page.url().includes(encodeURIComponent(matterLeadId)));
    const notifyDraft = await readEditorText(page, 'reply-input');
    assert.match(notifyDraft, /pier notify config set/);

    // 5. Sync settings panel at Desktop 1280x860 Dark -> health overview + PierAssistBar + collapsed manual editor + device toggle + screenshot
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

    // Verify manual add button expands editor & Devices tab has 1-click pause/resume sync toggle
    await page.getByTestId('sync-manual-add-btn').click();
    await page.getByTestId('sync-manual-editor').waitFor({ state: 'visible' });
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

    assert.deepEqual(nativeDialogs, []);
    assert.deepEqual(unexpectedHttpErrors, []);
    assert.deepEqual(errors, []);
  },
);

test(
  'AI-native PluginManager assist bar and 0-session cold start smoothly open MCP-enabled new session with prefilled draft',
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

    // Click preset with 0 sessions -> opens new-session home composer with prefilled draft + gentle toast
    await pluginsBar.getByRole('button', { name: '帮我装好定时任务和消息通知' }).click();
    await page.getByTestId('home-composer').waitFor({ state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(150);
    const prefilled = await readEditorText(page, 'home-prompt');
    assert.match(prefilled, /定时任务与消息通知插件/);
    const toast = page.getByTestId('coordinator-assist-toast');
    await toast.waitFor({ state: 'visible' });
    assert.match((await toast.textContent()) ?? '', /尚未创建会话/);

    assert.deepEqual(errors, []);
  },
);
