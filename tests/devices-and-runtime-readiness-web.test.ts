import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium, type Page } from 'playwright';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { createHubPublicPinResolver } from '../apps/daemon/src/hub-origin-suggest.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { collectHubRemoteRuntimeIssues } from '../apps/daemon/src/runtime-remote-issues.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { PierService } from '../packages/core/src/service.ts';

async function assertNoOverflowInBothThemes390(page: Page, label: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((next) => {
      document.documentElement.dataset.theme = next;
    }, theme);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflow, false, `${label} must not overflow at 390px (${theme})`);
  }
}

test(
  'P1-5 & E4: Devices modal binds reconnect command to each target device origin/pin, Runtime view renders readiness/remote notices, and Hub/Node views stay overflow-free at 390px light/dark',
  { timeout: 60_000 },
  async (t) => {
    const hubState = await mkdtemp(join(tmpdir(), 'pier-ui-hub-'));
    const nodeState = await mkdtemp(join(tmpdir(), 'pier-ui-node-'));
    t.after(() => rm(hubState, { recursive: true, force: true }));
    t.after(() => rm(nodeState, { recursive: true, force: true }));

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const lanOrigin = 'https://192.168.10.2:4477';
    const pubOrigin = 'https://hub.example.com';
    const lanOldPin = Buffer.alloc(32, 3).toString('base64url');
    const lanNewPin = Buffer.alloc(32, 4).toString('base64url');
    const pubOldPin = Buffer.alloc(32, 5).toString('base64url');
    const pubNewPin = Buffer.alloc(32, 6).toString('base64url');

    const hubJournal = new SendJournal(hubState);
    const hubStore = new DevicesStore(hubState, 'MyHub');
    const devLanId = randomUUID();
    const devPubId = randomUUID();
    const devPlainId = randomUUID();
    hubStore.enroll(devLanId, 'MacBook-LAN', 'tok-lan', undefined, {
      origin: lanOrigin,
      pin: lanOldPin,
    });
    hubStore.enroll(devPubId, 'MacBook-Pub', 'tok-pub', undefined, {
      origin: pubOrigin,
      pin: pubOldPin,
    });
    hubStore.enroll(devPlainId, 'Linux-Dev', 'tok-plain', undefined, {
      origin: lanOrigin,
      pin: lanNewPin,
    });
    hubStore.snapshot(
      devLanId,
      [],
      [
        {
          agent: 'traex',
          code: 'traex_home_unconfirmed',
          message: 'Traex home directory not confirmed',
          severity: 'error',
        },
      ],
    );

    const hub = new DeviceHub(
      hubStore,
      createHubPublicPinResolver({
        publicOrigin: pubOrigin,
        staticPublicPin: pubNewPin,
        lanTls: { origin: () => lanOrigin, publicPin: () => lanNewPin },
      }),
    );
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PIER_RUNTIME_CONFIG;
    const runtimeManagement = await createRuntimeManagement({
      state: hubState,
      env,
      active: () => [],
      probeLocalEnvironment: async (id) => {
        if (id === 'codex') {
          return {
            status: 'ready',
            detectedVersion: '0.99.0',
            summary: 'Local CLI ready (0.99.0)',
            summaryZh: '本机已就绪 (0.99.0)',
          };
        }
        if (id === 'claude') {
          return {
            status: 'incompatible',
            summary: 'Local CLI probe failed',
            summaryZh: '本机 CLI 探测异常',
          };
        }
        return {
          status: 'missing',
          summary: 'Local CLI not detected',
          summaryZh: '未检测到本机 CLI',
        };
      },
      remoteIssues: () => collectHubRemoteRuntimeIssues(hub),
    });
    const hubServer = buildServer({
      journal: hubJournal,
      service: new PierService([], () => true),
      hub,
      publicOrigin: pubOrigin,
      webRoot: resolve('apps/web/dist'),
      ...(await loadPluginHost(hubState, {})),
      runtimeManagement,
    });
    t.after(async () => {
      await hubServer.close();
      hubStore.close();
      hubJournal.close();
    });
    const hubBase = await hubServer.listen({ host: '127.0.0.1', port: 0 });

    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    t.after(() => page.close());

    // 1. Runtime tab: readiness notice, persisted remote issues (cold start), local env badges, 390px light/dark
    await page.goto(hubBase + '/?view=plugins#token=' + encodeURIComponent(hubJournal.token));
    await page.getByRole('tab', { name: '运行时' }).click();
    await page.getByTestId('runtime-readiness-notice').waitFor();
    await page.getByTestId('runtime-remote-issues').waitFor();
    const remoteText = (await page.getByTestId('runtime-remote-issues').textContent()) ?? '';
    assert.match(remoteText, /MacBook-LAN · traex/);
    assert.match(remoteText, /pier runtime remove/);
    assert.match(
      (await page
        .getByTestId('runtime-codex')
        .getByTestId('runtime-local-env-badge')
        .textContent()) ?? '',
      /本机已就绪 0\.99\.0/,
    );
    assert.match(
      (await page
        .getByTestId('runtime-claude')
        .getByTestId('runtime-local-env-badge')
        .textContent()) ?? '',
      /需先升级本机工具/,
    );
    assert.match(
      (await page
        .getByTestId('runtime-gemini')
        .getByTestId('runtime-local-env-badge')
        .textContent()) ?? '',
      /未检测到本机工具/,
    );
    await assertNoOverflowInBothThemes390(page, 'Runtime view');

    // 2. Hub Devices modal: consecutive clicks on two different offline devices switch target name, origin, and matching --pin
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(hubBase + '/#token=' + encodeURIComponent(hubJournal.token));
    await page.getByRole('button', { name: '设备' }).click();

    const lanRow = page.getByTestId('paired-device-' + devLanId);
    const pubRow = page.getByTestId('paired-device-' + devPubId);
    const plainRow = page.getByTestId('paired-device-' + devPlainId);
    await lanRow.getByTestId('device-pin-outdated-badge').waitFor();
    await pubRow.getByTestId('device-pin-outdated-badge').waitFor();
    await plainRow.getByTestId('device-reconnect-btn').waitFor();

    // Click LAN device reconnect -> command binds to lanOrigin + lanNewPin
    await lanRow.getByTestId('device-reconnect-pin-btn').click();
    await page.getByTestId('devices-pin-reconnect-hint').waitFor();
    assert.match(
      (await page.getByTestId('devices-pair-target-device').textContent()) ?? '',
      /MacBook-LAN/,
    );
    assert.match(
      (await page.getByTestId('devices-pin-reconnect-hint').textContent()) ?? '',
      /--keep-local-hub/,
    );
    const lanCmd = await page.getByLabel('命令行一键接入命令').inputValue();
    assert.ok(lanCmd.includes(`--hub ${lanOrigin}`), `expected LAN origin in command: ${lanCmd}`);
    assert.ok(lanCmd.includes(`--pin ${lanNewPin}`), `expected LAN pin in command: ${lanCmd}`);

    // Click Public device reconnect -> target name & command immediately switch to pubOrigin + pubNewPin
    await pubRow.getByTestId('device-reconnect-pin-btn').click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="devices-pair-target-device"]');
      return el?.textContent?.includes('MacBook-Pub') ?? false;
    });
    const pubCmd = await page.getByLabel('命令行一键接入命令').inputValue();
    assert.ok(
      pubCmd.includes(`--hub ${pubOrigin}`),
      `expected Public origin in command: ${pubCmd}`,
    );
    assert.ok(pubCmd.includes(`--pin ${pubNewPin}`), `expected Public pin in command: ${pubCmd}`);

    await assertNoOverflowInBothThemes390(page, 'Devices modal');

    // 3. Node ops page: disconnected state + lastError card + 390px light/dark
    const nodeJournal = new SendJournal(nodeState);
    const nodeStore = new DevicesStore(nodeState, 'WorkerNode');
    const nodeEvents = new EventStore(nodeState);
    const nodeService = new PierService([], () => true);
    const nodeShutdown = new AbortController();
    const nodeDirectory = new SessionDirectory(nodeEvents, nodeService, nodeShutdown.signal);
    t.after(() => nodeShutdown.abort());
    nodeStore.join({ id: randomUUID(), origin: 'http://127.0.0.1:1', token: 'tok-node' });

    const node = new DeviceNode(nodeStore, nodeService, nodeJournal);
    node.bindEvents(nodeEvents, nodeDirectory);
    const nodeServer = buildServer({
      journal: nodeJournal,
      service: nodeService,
      events: nodeEvents,
      hub: new DeviceHub(nodeStore),
      node,
      webRoot: resolve('apps/web/dist'),
      ...(await loadPluginHost(nodeState, {})),
    });
    t.after(async () => {
      await node.close();
      await nodeServer.close();
      nodeEvents.close();
      nodeStore.close();
      nodeJournal.close();
    });
    const nodeBase = await nodeServer.listen({ host: '127.0.0.1', port: 0 });
    await node.start();
    for (let i = 0; i < 40 && !node.lastConnectionError(); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(nodeBase + '/#token=' + encodeURIComponent(nodeJournal.token));
    await page.getByTestId('node-ops-card').waitFor();
    const connAttr = await page
      .getByTestId('node-connection-badge')
      .getAttribute('data-connection');
    assert.ok(connAttr === 'disconnected' || connAttr === 'connecting');
    await page.getByTestId('node-connection-error').waitFor();
    assert.match(
      (await page.getByTestId('node-connection-error').textContent()) ?? '',
      /无法到达汇总中心服务/,
    );
    await assertNoOverflowInBothThemes390(page, 'NodeRedirectView');
  },
);
