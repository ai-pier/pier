import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type Page } from 'playwright';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error('Timeout waiting for: ' + label);
}

function makeAdapter(title: string, projectDir: string): Adapter {
  const nativeId = randomUUID();
  const now = new Date().toISOString();
  const session: NativeSession = {
    nativeId,
    title,
    cwd: projectDir,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  return {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [session];
    },
    async lookup(id) {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在', 404);
      return session;
    },
    async read(id) {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在', 404);
      return {
        session,
        messages: [
          { id: 'u1', turnId: 't1', role: 'user', text: title, at: now },
          { id: 'a1', turnId: 't1', role: 'assistant', text: '准备就绪。', at: now },
        ],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async send(id) {
      return { nativeId: id, turnId: 't2' };
    },
  };
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: expected scrollWidth (${metrics.scrollWidth}) <= innerWidth (${metrics.innerWidth})`,
  );
}

async function assertCardWithinViewport(page: Page, testId: string, label: string) {
  const box = await page.getByTestId(testId).boundingBox();
  const vp = page.viewportSize()!;
  assert.ok(box, `${label}: missing boundingBox for ${testId}`);
  assert.ok(box.x >= -1, `${label}: overflows left (${box.x})`);
  assert.ok(box.x + box.width <= vp.width + 1, `${label}: overflows right (${box.x + box.width})`);
}

test(
  'Node Web UI replaces local workbench with auto-redirect & minimal ops page across 1440px/390px light/dark, supports providers & leave, and keeps Hub zero-regression',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-node-redirect-web-'));
    const projectDir = join(root, 'workspace');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // --- Spin up real Hub server ---
    const hubDir = join(root, 'hub');
    const hubJournal = new SendJournal(hubDir);
    const hubDevices = new DevicesStore(hubDir, 'Devbox Hub');
    const deviceHub = new DeviceHub(hubDevices);
    const hubProviders = new ProviderStore(hubDir, {});
    const hubServer = buildServer({
      service: new FederatedService(
        [{ adapter: makeAdapter('Hub 主控会话', projectDir), source: 'hub-src' }],
        () => true,
        deviceHub,
        hubJournal,
      ),
      journal: hubJournal,
      hub: deviceHub,
      providers: hubProviders,
      webRoot: resolve('apps/web/dist'),
    });
    const hubUrl = await hubServer.listen({ host: '127.0.0.1', port: 0 });
    const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

    // --- Spin up real Node server (with matters-next plugin installed to prove node UI never mounts it!) ---
    const nodeDir = join(root, 'node');
    const nodeJournal = new SendJournal(nodeDir);
    const nodeDevices = new DevicesStore(nodeDir, 'MacBook Pro Node');
    const nodeHub = new DeviceHub(nodeDevices);
    const nodeProviders = new ProviderStore(nodeDir, {});
    const nodeService = new FederatedService(
      [{ adapter: makeAdapter('Node 本机会话', projectDir), source: 'node-src' }],
      () => true,
      nodeHub,
      nodeJournal,
    );
    const deviceNode = new DeviceNode(nodeDevices, nodeService, nodeJournal, nodeProviders);
    const nodeMattersPlugin = createMattersNextPlugin({ worktreeBase: join(nodeDir, 'worktrees') });
    const nodeServer = buildServer({
      service: nodeService,
      journal: nodeJournal,
      hub: nodeHub,
      node: deviceNode,
      providers: nodeProviders,
      plugins: [nodeMattersPlugin],
      webRoot: resolve('apps/web/dist'),
    });
    const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
    await deviceNode.start();
    const nodeClient = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });

    t.after(async () => {
      await nodeServer.close();
      await hubServer.close();
    });

    // Pair Node -> Hub and verify live connected state
    const pairCode = await hubClient.createDevicePairCode({ origin: hubUrl });
    await nodeClient.pairDeviceWithCode({ origin: hubUrl, code: pairCode.code });
    await until(() => deviceHub.online(nodeDevices.id), 'node online on hub');
    await until(() => deviceNode.status() === 'connected', 'node connected to hub');

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedResponses: string[] = [];
    const attachErrorChecks = (page: Page) => {
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (res) => {
        if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
      });
    };

    // --- 1. Hub state zero regression ---
    const hubPage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    hubPage.setDefaultTimeout(10_000);
    attachErrorChecks(hubPage);
    await hubPage.goto(`${hubUrl}/#token=${encodeURIComponent(hubJournal.token)}`);
    await hubPage.locator('aside.sidebar').waitFor();
    await hubPage.getByTestId('session-row').filter({ hasText: 'Hub 主控会话' }).waitFor();
    await hubPage.getByTestId('session-row').filter({ hasText: 'Node 本机会话' }).waitFor();
    assert.equal(await hubPage.getByTestId('node-redirect-view').count(), 0);
    await hubPage.close();

    // --- 2. Node online (no ?local=1): shows redirect card, mounts ZERO workbench/plugins, Stay button adds ?local=1 and stops countdown ---
    const stayPage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    stayPage.setDefaultTimeout(10_000);
    attachErrorChecks(stayPage);
    const pluginRequests: string[] = [];
    stayPage.on('request', (req) => {
      const pathname = new URL(req.url()).pathname;
      if (pathname.startsWith('/api/plugins')) pluginRequests.push(pathname);
    });

    await stayPage.goto(`${nodeUrl}/#token=${encodeURIComponent(nodeJournal.token)}`);
    await stayPage.getByTestId('node-redirect-card').waitFor();
    await stayPage.getByRole('heading', { name: '已接入主汇总中心，正在跳转…' }).waitFor();
    await stayPage.getByTestId('node-redirect-countdown').waitFor();

    // Verify local fake workbench & plugins are NEVER rendered/loaded
    assert.equal(await stayPage.locator('aside.sidebar').count(), 0);
    assert.equal(await stayPage.locator('[data-testid="reply-input"]').count(), 0);
    assert.equal(await stayPage.locator('[data-testid="matter-scope-bar"]').count(), 0);
    assert.deepEqual(pluginRequests, []);

    // Click "停留在节点运维页" before 1.5s timer expires -> URL gains ?local=1 and stays on ops page
    await stayPage.getByRole('button', { name: '停留在节点运维页' }).click();
    await stayPage.getByTestId('node-ops-card').waitFor();
    assert.equal(new URL(stayPage.url()).searchParams.get('local'), '1');

    // Wait past 1.8s to confirm countdown was cancelled and no redirect happened
    await delay(1800);
    assert.equal(new URL(stayPage.url()).origin, nodeUrl);
    await stayPage.getByTestId('node-ops-card').waitFor();

    // Verify ops card displays device name, connected badge, hub origin, local runtimes summary
    assert.equal(
      (await stayPage.getByTestId('node-device-name').textContent())?.trim(),
      'MacBook Pro Node',
    );
    assert.equal(
      await stayPage.getByTestId('node-connection-badge').getAttribute('data-connection'),
      'connected',
    );
    assert.equal((await stayPage.getByTestId('node-hub-origin').textContent())?.trim(), hubUrl);
    await stayPage.getByTestId('node-runtimes-summary').getByText('Codex').waitFor();

    // --- 3. 4-Quadrant Visual & Layout Verification (Desktop 1440 + Mobile 390 x Light + Dark) + Bilingual ---
    // Quadrant 1: Desktop 1440 Light
    assert.equal(await stayPage.evaluate(() => document.documentElement.dataset.theme), 'light');
    await assertNoHorizontalOverflow(stayPage, 'desktop-1440-light-ops');
    await assertCardWithinViewport(stayPage, 'node-ops-card', 'desktop-1440-light-ops');

    // Quadrant 2: Desktop 1440 Dark
    await stayPage.getByTestId('node-theme-toggle').click();
    assert.equal(await stayPage.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await assertNoHorizontalOverflow(stayPage, 'desktop-1440-dark-ops');
    await assertCardWithinViewport(stayPage, 'node-ops-card', 'desktop-1440-dark-ops');

    // Quadrant 3: Mobile 390 Dark
    await stayPage.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(stayPage, 'mobile-390-dark-ops');
    await assertCardWithinViewport(stayPage, 'node-ops-card', 'mobile-390-dark-ops');

    // Quadrant 4: Mobile 390 Light
    await stayPage.getByTestId('node-theme-toggle').click();
    assert.equal(await stayPage.evaluate(() => document.documentElement.dataset.theme), 'light');
    await assertNoHorizontalOverflow(stayPage, 'mobile-390-light-ops');
    await assertCardWithinViewport(stayPage, 'node-ops-card', 'mobile-390-light-ops');

    // Bilingual check (switch to EN and back to ZH)
    await stayPage.getByTestId('node-locale-toggle').click();
    await stayPage.getByRole('heading', { name: 'Collector Node Maintenance' }).waitFor();
    await stayPage.getByRole('button', { name: 'Open Hub ↗' }).waitFor();
    await assertNoHorizontalOverflow(stayPage, 'mobile-390-light-ops-en');
    await stayPage.getByTestId('node-locale-toggle').click();
    await stayPage.getByRole('heading', { name: '采集节点运维页' }).waitFor();

    // --- 4. Open reused ProvidersDialog ("本机模型通道") ---
    await stayPage.setViewportSize({ width: 1440, height: 900 });
    await stayPage.getByTestId('node-open-providers-btn').click();
    const providersDialog = stayPage.getByRole('dialog');
    await providersDialog.waitFor();
    await assertNoHorizontalOverflow(stayPage, 'desktop-providers-dialog');
    await stayPage.keyboard.press('Escape');
    await providersDialog.waitFor({ state: 'detached' });
    await stayPage.close();

    // --- 5. Direct ?open=1&local=1#invite=... (pier open --local flow) preserves local=1 & lands on ops page ---
    const localInviteContext = await browser.newContext({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    const localInvitePage = await localInviteContext.newPage();
    localInvitePage.setDefaultTimeout(10_000);
    attachErrorChecks(localInvitePage);
    await localInvitePage.goto(
      `${nodeUrl}/?open=1&local=1#invite=${encodeURIComponent(nodeJournal.issueAccessLink())}`,
    );
    await localInvitePage.getByTestId('node-ops-card').waitFor();
    assert.equal(new URL(localInvitePage.url()).searchParams.get('local'), '1');
    assert.equal(new URL(localInvitePage.url()).searchParams.get('open'), null);
    assert.equal(new URL(localInvitePage.url()).hash, '');
    await delay(1800);
    assert.equal(new URL(localInvitePage.url()).origin, nodeUrl);
    await localInviteContext.close();

    // --- 6. Auto-redirect countdown fires window.location.assign(hub.origin) & redirect card fits 390px ---
    const autoPage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 390, height: 844 },
    });
    autoPage.setDefaultTimeout(10_000);
    attachErrorChecks(autoPage);
    let interceptedHubTarget = '';
    await autoPage.route(`${hubUrl}/**`, async (route) => {
      if (route.request().isNavigationRequest()) {
        interceptedHubTarget = route.request().url();
        await route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><title>Hub Reached</title><main id="hub-reached">Hub Reached</main>',
        });
        return;
      }
      await route.continue();
    });
    await autoPage.goto(`${nodeUrl}/#token=${encodeURIComponent(nodeJournal.token)}`);
    await autoPage.getByTestId('node-redirect-card').waitFor();
    await assertNoHorizontalOverflow(autoPage, 'mobile-390-light-redirect');
    await assertCardWithinViewport(autoPage, 'node-redirect-card', 'mobile-390-light-redirect');
    await autoPage.locator('#hub-reached').waitFor({ timeout: 5_000 });
    assert.equal(new URL(interceptedHubTarget).origin, hubUrl);
    await autoPage.close();

    // --- 7. Security: non-http(s) hub.origin never redirects & disables CTA ---
    const xssPage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    xssPage.setDefaultTimeout(10_000);
    attachErrorChecks(xssPage);
    await xssPage.route(`${nodeUrl}/api/devices`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: nodeDevices.id,
          name: 'MacBook Pro Node',
          role: 'node',
          hub: {
            id: hubDevices.id,
            origin: 'javascript:alert(1)',
            connection: 'connected',
          },
          devices: [],
        }),
      }),
    );
    await xssPage.goto(`${nodeUrl}/#token=${encodeURIComponent(nodeJournal.token)}`);
    await xssPage.getByTestId('node-ops-card').waitFor();
    assert.equal(await xssPage.getByTestId('node-redirect-card').count(), 0);
    assert.equal(await xssPage.getByTestId('node-open-hub-btn').isDisabled(), true);
    await xssPage
      .getByRole('alert')
      .getByText(/协议无效/)
      .waitFor();
    await xssPage.close();

    // --- 8. Revoked/disconnected state (without ?local=1) renders ops page & Leave restores Hub workbench ---
    await hubClient.revokeDevice(nodeDevices.id);
    await until(() => deviceNode.status() === 'revoked', 'node revoked before ops check');

    const leavePage = await browser.newPage({
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
    });
    leavePage.setDefaultTimeout(10_000);
    attachErrorChecks(leavePage);
    await leavePage.goto(`${nodeUrl}/#token=${encodeURIComponent(nodeJournal.token)}`);
    await leavePage.getByTestId('node-ops-card').waitFor();
    assert.equal(await leavePage.getByTestId('node-redirect-card').count(), 0);
    assert.equal(
      await leavePage.getByTestId('node-connection-badge').getAttribute('data-connection'),
      'revoked',
    );
    await leavePage.getByTestId('node-connection-badge').getByText('已撤销').waitFor();

    // Trigger two-step leave confirmation: cancel first, then confirm
    await leavePage.getByTestId('node-leave-btn').click();
    await leavePage.getByTestId('node-leave-confirm').waitFor();
    await leavePage.getByTestId('node-leave-cancel-btn').click();
    await leavePage.getByTestId('node-leave-confirm').waitFor({ state: 'detached' });

    await leavePage.getByTestId('node-leave-btn').click();
    await leavePage.getByTestId('node-leave-confirm-btn').click();

    // Page automatically recovers back into normal standalone Hub workspace!
    await leavePage.getByTestId('node-redirect-view').waitFor({ state: 'detached' });
    await leavePage.locator('aside.sidebar').waitFor();
    await leavePage.getByTestId('session-row').filter({ hasText: 'Node 本机会话' }).waitFor();
    assert.equal(new URL(leavePage.url()).searchParams.get('local'), null);
    await leavePage.close();

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console errors: ${consoleErrors.join('; ')} | failed responses: ${failedResponses.join(', ')}`,
    );
  },
);
