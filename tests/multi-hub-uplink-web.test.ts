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
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';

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
          { id: 'a1', turnId: 't1', role: 'assistant', text: 'Ready.', at: now },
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

async function assertMinTapHeight(page: Page, testId: string, label: string) {
  const box = await page.getByTestId(testId).boundingBox();
  assert.ok(box, `${label}: missing boundingBox for ${testId}`);
  assert.ok(box.height >= 44, `${label}: expected ${testId} height (${box.height}) >= 44px`);
}

test(
  'Multi-Hub Uplink Web UI: UplinkManagerSection CRUD, #/pair secure confirm (hash wipe, no auto-submit, javascript: block), and 390px/1440px light/dark layout',
  { timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-multi-hub-uplink-web-'));
    const projectDir = join(root, 'workspace');
    mkdirSync(projectDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    // Central Hub
    const centralDir = join(root, 'central');
    const centralJournal = new SendJournal(centralDir);
    const centralDevices = new DevicesStore(centralDir, 'Central Hub');
    const centralHub = new DeviceHub(centralDevices);
    const centralServer = buildServer({
      service: new FederatedService([], () => true, centralHub, centralJournal),
      journal: centralJournal,
      hub: centralHub,
      providers: new ProviderStore(centralDir, {}),
      webRoot: resolve('apps/web/dist'),
    });
    const centralUrl = await centralServer.listen({ host: '127.0.0.1', port: 0 });
    const centralClient = new PierClient({ baseUrl: centralUrl, token: centralJournal.token });

    // Local Hub
    const localDir = join(root, 'local');
    const localJournal = new SendJournal(localDir);
    const localDevices = new DevicesStore(localDir, 'Local Personal Hub');
    const localHub = new DeviceHub(localDevices);
    const localService = new FederatedService(
      [{ adapter: makeAdapter('Local Session', projectDir), source: 'local-src' }],
      () => true,
      localHub,
      localJournal,
    );
    const localNode = new DeviceNode(localDevices, localService, localJournal);
    const localServer = buildServer({
      service: localService,
      journal: localJournal,
      hub: localHub,
      node: localNode,
      providers: new ProviderStore(localDir, {}),
      webRoot: resolve('apps/web/dist'),
    });
    const localUrl = await localServer.listen({ host: '127.0.0.1', port: 0 });
    const localClient = new PierClient({ baseUrl: localUrl, token: localJournal.token });

    t.after(async () => {
      await localServer.close();
      await centralServer.close();
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // Pre-authenticate local Hub tab via sessionStorage (same as normal logged-in user)
    await context.addInitScript((token: string) => {
      window.sessionStorage.setItem('ai-pier.token', token);
    }, localJournal.token);

    // --- 1. #/pair security: never read code/token from window.location.search ---
    const page = await context.newPage();
    const pairCodeSearch = await centralClient.createDevicePairCode({ origin: centralUrl });
    await page.goto(
      `${localUrl}/?origin=${encodeURIComponent(centralUrl)}&code=${encodeURIComponent(pairCodeSearch.code)}#/pair`,
    );
    await page.getByTestId('pair-confirm-view').waitFor();
    await page.getByTestId('pair-missing-credential').waitFor();
    assert.equal(await page.getByTestId('pair-confirm-submit-btn').isDisabled(), true);

    // --- 2. #/pair security: hash wipe + no auto-submit + block javascript: returnUrl + explicit click ---
    const pairCodeHash = await centralClient.createDevicePairCode({ origin: centralUrl });
    const unsafeHash = new URLSearchParams({
      origin: centralUrl,
      code: pairCodeHash.code,
      keepLocalHub: '1',
      access: 'read_only_fork',
      name: 'Central Confirmed',
      returnUrl: 'javascript:alert(1)',
    }).toString();
    await page.goto(`${localUrl}/#/pair#${unsafeHash}`);
    await page.getByTestId('pair-confirm-view').waitFor();

    // Immediately stripped sensitive fragment from URL
    const currentHref = await page.evaluate(() => window.location.href);
    assert.equal(
      currentHref.includes(pairCodeHash.code),
      false,
      'pair code must be stripped from URL',
    );
    assert.equal(await page.evaluate(() => window.location.hash), '#/pair');

    // Dangerous javascript: returnUrl is rejected with warning
    await page.getByTestId('pair-unsafe-return-warning').waitFor();

    // Never auto-submits before explicit user click
    await delay(400);
    assert.equal(
      (await localClient.listUplinks()).length,
      0,
      'must never auto-submit before click',
    );

    // Responsive + light/dark + >=44px tap target checks on #/pair (desktop & 390px)
    await assertNoHorizontalOverflow(page, '#/pair desktop light');
    await assertMinTapHeight(page, 'pair-confirm-submit-btn', '#/pair desktop submit');
    await assertMinTapHeight(page, 'pair-access-select', '#/pair desktop access select');
    assert.equal(
      await readPierSelectValue(page.getByTestId('pair-access-select')),
      'read_only_fork',
    );
    await pickPierSelectOption(page, page.getByTestId('pair-access-select'), 'catalog_only');
    assert.equal(await readPierSelectValue(page.getByTestId('pair-access-select')), 'catalog_only');
    await page.getByTestId('pair-theme-toggle').click();
    await assertNoHorizontalOverflow(page, '#/pair desktop dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, '#/pair 390px dark');
    await assertMinTapHeight(page, 'pair-confirm-submit-btn', '#/pair 390px submit');
    await assertMinTapHeight(page, 'pair-access-select', '#/pair 390px access select');
    await pickPierSelectOption(page, page.getByTestId('pair-access-select'), 'read_only_fork');
    assert.equal(
      await readPierSelectValue(page.getByTestId('pair-access-select')),
      'read_only_fork',
    );
    await page.getByTestId('pair-theme-toggle').click();
    await assertNoHorizontalOverflow(page, '#/pair 390px light');

    // Explicit click submits POST /api/devices/uplinks/pair
    await page.getByTestId('pair-confirm-submit-btn').click();
    await page.getByTestId('pair-confirm-success').waitFor();
    // Unsafe returnUrl must NOT render a return button
    assert.equal(await page.getByTestId('pair-return-btn').count(), 0);

    await until(() => centralHub.online(localDevices.id), 'uplink connected after #/pair confirm');
    const uplinksAfterPair = await localClient.listUplinks();
    assert.equal(uplinksAfterPair.length, 1);
    const createdId = uplinksAfterPair[0]!.id;

    // Clean up and verify valid https returnUrl shows return button
    await localClient.deleteUplink(createdId);
    const pairCodeValidReturn = await centralClient.createDevicePairCode({ origin: centralUrl });
    const safeHash = new URLSearchParams({
      origin: centralUrl,
      code: pairCodeValidReturn.code,
      keepLocalHub: '1',
      access: 'read_only_fork',
      returnUrl: 'https://console.example.test/done',
    }).toString();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${localUrl}/#/pair#${safeHash}`);
    await page.getByTestId('pair-confirm-submit-btn').click();
    await page.getByTestId('pair-confirm-success').waitFor();
    assert.equal(await page.getByTestId('pair-return-btn').isVisible(), true);
    const secondUplink = (await localClient.listUplinks())[0]!;
    await localClient.deleteUplink(secondUplink.id);

    // --- 3. UplinkManagerSection inside Devices modal: add, edit policy, pause/resume, delete ---
    await page.goto(`${localUrl}/`);
    await page.getByRole('button', { name: /设备/ }).first().click();
    await page.getByTestId('uplinks-section').waitFor();
    await page.getByTestId('uplinks-empty').waitFor();

    const pairCodeUi = await centralClient.createDevicePairCode({ origin: centralUrl });
    await page.getByTestId('uplink-open-add-btn').click();
    await page.getByTestId('uplink-origin-input').fill(centralUrl);
    await page.getByTestId('uplink-credential-input').fill(pairCodeUi.code);
    await assertMinTapHeight(page, 'uplink-access-select', 'Devices modal access select');
    await pickPierSelectOption(page, page.getByTestId('uplink-access-select'), 'read_only_fork');
    await assertMinTapHeight(page, 'uplink-submit-add-btn', 'Devices modal add button');
    await page.getByTestId('uplink-submit-add-btn').click();

    await until(async () => (await localClient.listUplinks()).length === 1, 'uplink added from UI');
    const uiUplinkId = (await localClient.listUplinks())[0]!.id;
    await page.getByTestId(`uplink-item-${uiUplinkId}`).waitFor();

    // Edit policy to catalog_only
    await page.getByTestId(`uplink-edit-${uiUplinkId}`).click();
    await assertMinTapHeight(
      page,
      `uplink-edit-access-${uiUplinkId}`,
      'Devices modal edit access select',
    );
    await pickPierSelectOption(
      page,
      page.getByTestId(`uplink-edit-access-${uiUplinkId}`),
      'catalog_only',
    );
    await page.getByTestId(`uplink-edit-save-${uiUplinkId}`).click();
    await until(
      async () => (await localClient.listUplinks())[0]?.policy.access === 'catalog_only',
      'policy updated to catalog_only',
    );
    await until(
      async () =>
        /仅目录与状态/.test(
          (await page.getByTestId(`uplink-access-badge-${uiUplinkId}`).textContent()) ?? '',
        ),
      'badge reflects catalog_only',
    );

    // Pause & resume
    await page.getByTestId(`uplink-toggle-${uiUplinkId}`).click();
    await until(
      async () => (await localClient.listUplinks())[0]?.enabled === false,
      'uplink paused from UI',
    );
    await page.getByTestId(`uplink-toggle-${uiUplinkId}`).click();
    await until(
      async () => (await localClient.listUplinks())[0]?.enabled === true,
      'uplink resumed from UI',
    );

    // Check 390px mobile inside Devices modal
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, 'Devices UplinkManagerSection 390px');
    await assertMinTapHeight(page, `uplink-toggle-${uiUplinkId}`, 'Uplink toggle 390px');

    // Delete with confirmation dialog
    await page.getByTestId(`uplink-delete-${uiUplinkId}`).click();
    await page.getByTestId('uplink-delete-confirm-dialog').waitFor();
    await page.getByRole('button', { name: '确认移除' }).click();
    await until(
      async () => (await localClient.listUplinks()).length === 0,
      'uplink deleted from UI',
    );
    await page.getByTestId('uplinks-empty').waitFor();

    // --- 4. NodeRedirectView prefers consoleUrl over raw API origin ---
    const nodeDir = join(root, 'node-console');
    const nodeJournal = new SendJournal(nodeDir);
    const nodeDevices = new DevicesStore(nodeDir, 'Console Node');
    const nodeHub = new DeviceHub(nodeDevices);
    const nodeService = new FederatedService([], () => true, nodeHub, nodeJournal);
    const nodeClientObj = new DeviceNode(nodeDevices, nodeService, nodeJournal);
    const nodeServer = buildServer({
      service: nodeService,
      journal: nodeJournal,
      hub: nodeHub,
      node: nodeClientObj,
      providers: new ProviderStore(nodeDir, {}),
      webRoot: resolve('apps/web/dist'),
    });
    const nodeUrl = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => nodeServer.close());
    const nodeApi = new PierClient({ baseUrl: nodeUrl, token: nodeJournal.token });
    const pairConsole = await centralClient.createDevicePairCode({
      origin: centralUrl,
      consoleUrl: 'https://console.example.test/dashboard',
    });
    await nodeApi.pairDeviceWithCode({ origin: centralUrl, code: pairConsole.code });
    await until(() => nodeClientObj.status() === 'connected', 'console node connected');

    const nodeContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await nodeContext.addInitScript((token: string) => {
      window.sessionStorage.setItem('ai-pier.token', token);
    }, nodeJournal.token);
    const nodePage = await nodeContext.newPage();
    await nodePage.goto(`${nodeUrl}/?local=1`);
    await nodePage.getByTestId('node-ops-card').waitFor();
    assert.equal(
      await nodePage.getByTestId('node-hub-origin').textContent(),
      'https://console.example.test/dashboard',
    );
    await nodeContext.close();
  },
);
