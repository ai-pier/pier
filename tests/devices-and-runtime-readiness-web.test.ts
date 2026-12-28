import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { loadPluginHost } from '../apps/daemon/src/plugins.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { PierService } from '../packages/core/src/service.ts';

test(
  'Devices modal shows pinOutdated reconnect guidance on Hub and disconnected/lastError on Node, and Runtime view renders readiness notice, local badges, and remote issues cleanly in light/dark/390px',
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

    // 1. Hub server with pinOutdated device + ordinary offline device + runtimeManagement with localEnvironment & remoteIssues
    const hubJournal = new SendJournal(hubState);
    const hubStore = new DevicesStore(hubState, 'MyHub');
    const outdatedId = randomUUID();
    const offlineId = randomUUID();
    hubStore.enroll(outdatedId, 'MacBook-Pro', 'tok-outdated');
    hubStore.enroll(offlineId, 'Linux-Dev', 'tok-offline');
    const oldPin = Buffer.alloc(32, 3).toString('base64url');
    const newPin = Buffer.alloc(32, 4).toString('base64url');
    hubStore.setLastVerifiedPin(outdatedId, oldPin);
    hubStore.setLastVerifiedPin(offlineId, newPin);

    const hub = new DeviceHub(hubStore, newPin);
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
      remoteIssues: () => [
        {
          deviceId: outdatedId,
          deviceName: 'JGVF74XWF6',
          agent: 'traex',
          code: 'traex_home_unconfirmed',
          error: 'Traex home directory not confirmed',
          severity: 'error',
        },
      ],
    });
    const hubServer = buildServer({
      journal: hubJournal,
      service: new PierService([], () => true),
      hub,
      publicOrigin: 'https://192.168.10.2:4477',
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

    // Open Runtime tab and verify readiness notice, remote issues, and local env badges.
    await page.goto(hubBase + '/?view=plugins#token=' + encodeURIComponent(hubJournal.token));
    await page.getByRole('tab', { name: '运行时' }).click();
    await page.getByTestId('runtime-readiness-notice').waitFor();
    assert.match(
      (await page.getByTestId('runtime-readiness-notice').textContent()) ?? '',
      /只会自动接入本机已安装且版本兼容的运行时/,
    );
    await page.getByTestId('runtime-remote-issues').waitFor();
    const remoteText = (await page.getByTestId('runtime-remote-issues').textContent()) ?? '';
    assert.match(remoteText, /JGVF74XWF6 · traex/);
    assert.match(remoteText, /pier runtime remove/);

    const codexBadge = await page
      .getByTestId('runtime-codex')
      .getByTestId('runtime-local-env-badge')
      .textContent();
    assert.match(codexBadge ?? '', /本机已就绪 0\.99\.0/);

    const claudeBadge = await page
      .getByTestId('runtime-claude')
      .getByTestId('runtime-local-env-badge')
      .textContent();
    assert.match(claudeBadge ?? '', /需先升级本机工具/);

    const geminiBadge = await page
      .getByTestId('runtime-gemini')
      .getByTestId('runtime-local-env-badge')
      .textContent();
    assert.match(geminiBadge ?? '', /未检测到本机工具/);

    // Verify 390px narrow screen + dark theme has no horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    const overflowRuntime = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(overflowRuntime, false, 'Runtime view should not overflow at 390px dark mode');

    // Open Devices modal from Hub view and verify pinOutdated badge + reconnect command flow.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(hubBase + '/#token=' + encodeURIComponent(hubJournal.token));
    await page.getByRole('button', { name: '设备' }).click();
    const outdatedRow = page.getByTestId('paired-device-' + outdatedId);
    await outdatedRow.waitFor();
    await outdatedRow.getByTestId('device-pin-outdated-badge').waitFor();
    await outdatedRow.getByTestId('device-reconnect-pin-btn').click();
    await page.getByTestId('devices-pin-reconnect-hint').waitFor();

    const offlineRow = page.getByTestId('paired-device-' + offlineId);
    await offlineRow.getByTestId('device-reconnect-btn').waitFor();

    // 2. Node server with disconnected state + hub.lastError
    const nodeJournal = new SendJournal(nodeState);
    const nodeStore = new DevicesStore(nodeState, 'WorkerNode');
    const nodeEvents = new EventStore(nodeState);
    const nodeService = new PierService([], () => true);
    const nodeShutdown = new AbortController();
    const nodeDirectory = new SessionDirectory(nodeEvents, nodeService, nodeShutdown.signal);
    t.after(() => nodeShutdown.abort());
    nodeStore.join({
      id: randomUUID(),
      origin: 'http://127.0.0.1:1',
      token: 'tok-node',
    });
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
    // Wait briefly for ECONNREFUSED to be captured
    for (let i = 0; i < 40 && !node.lastConnectionError(); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    await page.goto(nodeBase + '/#token=' + encodeURIComponent(nodeJournal.token));
    await page.getByTestId('node-ops-card').waitFor();
    const connBadge = page.getByTestId('node-connection-badge');
    const connAttr = await connBadge.getAttribute('data-connection');
    assert.ok(connAttr === 'disconnected' || connAttr === 'connecting');
    await page.getByTestId('node-connection-error').waitFor();
    const errText = (await page.getByTestId('node-connection-error').textContent()) ?? '';
    assert.match(errText, /无法到达汇总中心服务/);
  },
);
