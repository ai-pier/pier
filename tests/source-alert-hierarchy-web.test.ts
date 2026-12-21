import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { openMobileSessionList } from './helpers/mobile-nav.ts';

function session(nativeId: string, title: string): NativeSession {
  return {
    nativeId,
    title,
    cwd: '/tmp',
    updatedAt: '2026-12-18T00:00:00Z',
    activity: { state: 'idle' },
  };
}

function matrixAdapter(
  agent: string,
  options: { sessions?: NativeSession[]; issue?: PierError } = {},
): Adapter {
  const sessions = options.sessions ?? [];
  return {
    agent,
    async list(reportIssue) {
      if (options.issue) reportIssue?.(options.issue);
      return sessions;
    },
    async lookup(id) {
      return sessions.find((item) => item.nativeId === id) ?? sessions[0] ?? session('x', 'x');
    },
    async read() {
      return { session: sessions[0] ?? session('x', 'x'), messages: [], access: { mode: 'reply' } };
    },
    async send() {
      return { nativeId: sessions[0]?.nativeId ?? 'x' };
    },
  };
}

async function bootMatrix() {
  const root = await mkdtemp(join(tmpdir(), 'pier-alert-web-'));
  const state = join(root, 'state');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await chmod(state, 0o700);
  const journal = new SendJournal(state);
  const missingCli = (agent: string) =>
    new PierError(
      'cli_not_installed',
      `未检测到本机 ${agent} CLI，安装后即可使用。`,
      503,
      'warning',
    );
  const bindings = [
    {
      source: 'codex-profile',
      adapter: matrixAdapter('codex', { sessions: [session('codex-1', 'Codex 会话')] }),
    },
    {
      source: 'claude-profile',
      adapter: matrixAdapter('claude', { issue: missingCli('Claude Code') }),
    },
    { source: 'agy-profile', adapter: matrixAdapter('agy', { issue: missingCli('Agy') }) },
    { source: 'pi-profile', adapter: matrixAdapter('pi', { issue: missingCli('Pi') }) },
    { source: 'zcode-profile', adapter: matrixAdapter('zcode', { issue: missingCli('ZCode') }) },
    {
      // An actively loaded source that still reports the optional CLI missing:
      // the green Running badge must yield to the gentle missing-CLI badge.
      source: 'active-cli-profile',
      adapter: matrixAdapter('active-cli', { issue: missingCli('ActiveCli') }),
    },
    {
      source: 'gemini-profile',
      adapter: matrixAdapter('acp-gemini', { issue: missingCli('Gemini CLI') }),
    },
    {
      source: 'opencode-profile',
      adapter: matrixAdapter('acp-opencode', {
        sessions: [session('oc-1', 'OpenCode 会话')],
        issue: new PierError('source_timeout', 'OpenCode 目录扫描超时。', 504),
      }),
    },
  ];
  const service = new PierService(bindings, () => true);
  const env = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  const runtimeManagement = await createRuntimeManagement({
    state,
    env,
    active: () => [{ id: 'active-cli', label: 'Active CLI' }],
    liveIssues: () => service.lastCatalogIssues(),
  });
  const devices = new DevicesStore(state, 'Hub');
  const hub = new DeviceHub(devices);
  const server = buildServer({
    service,
    journal,
    runtimeManagement,
    hub,
    webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  return { root, journal, server, devices, baseUrl };
}

async function assertNoConsoleErrors(page: Page, errors: string[]) {
  assert.deepEqual(errors, [], 'browser console/page errors');
}

test(
  'alert hierarchy: P2 stays quiet, P1 capsule expands and links to runtime rows, across widths and themes',
  { timeout: 120000 },
  async (t) => {
    const env = await bootMatrix();
    t.after(async () => {
      await env.server.close();
      env.journal.close();
      env.devices.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());

    for (const width of [1440, 390] as const) {
      for (const theme of ['light', 'dark'] as const) {
        await t.test(`${width}px ${theme}`, async (sub) => {
          const page = await browser.newPage({
            viewport: { width, height: width === 390 ? 844 : 900 },
            locale: 'zh-CN',
          });
          sub.after(() => page.close());
          const errors: string[] = [];
          const badResponses: string[] = [];
          page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));
          page.on('console', (message) => {
            if (message.type() === 'error') errors.push('console: ' + message.text());
          });
          page.on('response', (response) => {
            if (response.status() >= 400)
              badResponses.push(`${response.status()} ${response.url()}`);
          });
          await page.addInitScript((value) => localStorage.setItem('ai-pier.theme', value), theme);
          await page.goto(env.baseUrl + '/#token=' + encodeURIComponent(env.journal.token));
          await page.locator('html[data-theme="' + theme + '"]').waitFor();

          if (width === 390) await openMobileSessionList(page);
          await page.getByTestId('session-row').filter({ hasText: 'Codex 会话' }).waitFor();

          const sidebar = page.locator('[data-pier-sidebar]');
          await sidebar.waitFor();

          // P2 warnings render nowhere in the main sidebar.
          assert.equal(
            await sidebar.getByText(/未检测到本机/).count(),
            0,
            'P2 missing-CLI text must not appear in the sidebar',
          );
          assert.equal(
            await sidebar.locator('p[role="alert"].problem').count(),
            0,
            'P1/P2 must not use the red P0 block',
          );

          // P1 renders the single low-disturbance capsule.
          const capsule = page.getByTestId('sidebar-source-notice');
          await capsule.waitFor();
          await assert.match(await capsule.innerText(), /来源暂时异常/);
          await page.getByTestId('sidebar-source-notice-toggle').click();
          await page.getByTestId('sidebar-source-notice-detail').waitFor();
          const detailText = await capsule.innerText();
          await assert.match(detailText, /OpenCode 目录扫描超时/);
          assert.doesNotMatch(detailText, /已有会话仍可正常使用/);
          assert.match(detailText, /其他正常来源的会话仍可正常使用/);

          // Capsule stays inside the viewport at narrow width.
          const box = await page.getByTestId('sidebar-source-notice-toggle').boundingBox();
          assert.ok(box);
          assert.ok(box.x >= 0 && box.x + box.width <= width + 1, 'capsule overflows viewport');
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          assert.ok(overflow <= 1, `horizontal overflow ${overflow}px at ${width}`);

          // Deep link opens Plugins → Runtimes with gentle badges and no red dot.
          await page.getByTestId('sidebar-source-notice-action').click();
          await page.getByTestId('runtime-claude').waitFor();
          const claudeBadge = page.getByTestId('runtime-claude').getByTestId('runtime-issue-badge');
          await claudeBadge.waitFor();
          assert.ok((await claudeBadge.getAttribute('class'))?.includes('is-warning'));
          await assert.match(await claudeBadge.innerText(), /未检测到本机 CLI/);
          const opencodeBadge = page
            .getByTestId('runtime-opencode')
            .getByTestId('runtime-issue-badge');
          assert.ok((await opencodeBadge.getAttribute('class'))?.includes('is-warning'));
          assert.equal(await page.getByTestId('runtime-tab-alert').count(), 0);
          assert.equal(
            await page.getByTestId('runtime-codex').getByTestId('runtime-issue-badge').count(),
            0,
          );

          // An active runtime with a missing optional CLI must never show the
          // green Running badge alongside the amber missing-CLI badge.
          const activeCliRow = page.getByTestId('runtime-active-cli');
          await activeCliRow.waitFor();
          assert.equal(
            await activeCliRow.locator('.plugin-badge.is-active').count(),
            0,
            'active+cliMissing must not render the Running badge',
          );
          assert.equal(
            await activeCliRow.getByText('运行中', { exact: true }).count(),
            0,
            'active+cliMissing must not render Running text',
          );
          const activeCliBadge = activeCliRow.getByTestId('runtime-issue-badge');
          await activeCliBadge.waitFor();
          assert.ok(
            (await activeCliBadge.getAttribute('class'))?.includes('is-warning'),
            'missing CLI stays gentle amber',
          );
          await assert.match(await activeCliBadge.innerText(), /未检测到本机 CLI/);
          assert.equal(
            await activeCliRow.locator('.plugin-title-row .plugin-badge').count(),
            1,
            'exactly one status badge in the title row',
          );

          assert.deepEqual(badResponses, [], 'bad responses: ' + badResponses.join(' | '));
          await assertNoConsoleErrors(page, errors);
        });
      }
    }
  },
);

test('P0 catalog fetch failure keeps the blocking red alert', { timeout: 60000 }, async (t) => {
  const env = await bootMatrix();
  t.after(async () => {
    await env.server.close();
    env.journal.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/sessions**', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'catalog_failed', message: '目录加载失败' } }),
    }),
  );
  await page.goto(env.baseUrl + '/#token=' + encodeURIComponent(env.journal.token));
  const alert = page.locator('p[role="alert"].problem');
  await alert.first().waitFor();
  await assert.match(await alert.first().innerText(), /目录|失败/);
  assert.deepEqual(errors, []);
});

test(
  'delivery_unknown source disconnect shows accurate unavailable guidance in sidebar notice',
  { timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-alert-disconnect-'));
    const state = join(root, 'state');
    await mkdir(state, { recursive: true, mode: 0o700 });
    await chmod(state, 0o700);
    const journal = new SendJournal(state);
    const devices = new DevicesStore(state, 'Hub');
    const hub = new DeviceHub(devices);
    const service = new PierService(
      [
        {
          source: 'codex-profile',
          adapter: matrixAdapter('codex', {
            sessions: [session('codex-1', 'Codex 会话')],
            issue: new PierError('delivery_unknown', '运行时托管连接已中断，请核对原会话。', 502),
          }),
        },
      ],
      () => true,
    );
    const server = buildServer({
      service,
      journal,
      hub,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await server.close();
      journal.close();
      devices.close();
      await rm(root, { recursive: true, force: true });
    });

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    t.after(() => page.close());
    await page.goto(baseUrl + '/#token=' + encodeURIComponent(journal.token));
    const capsule = page.getByTestId('sidebar-source-notice');
    await capsule.waitFor();
    await page.getByTestId('sidebar-source-notice-toggle').click();
    const detail = page.getByTestId('sidebar-source-notice-detail');
    await detail.waitFor();
    const text = await detail.innerText();
    assert.doesNotMatch(text, /已有会话仍可正常使用/);
    assert.match(text, /受影响来源的会话在连接恢复前暂时无法打开/);
  },
);
