import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { openSessionMenu } from './helpers/mobile-nav.ts';

test(
  'the workbench shows persisted MCP access and creates an original collaboration session on a selected device',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-coordinator-'));
    const servers = [];
    t.after(async () => {
      for (const server of servers.reverse()) await server.close();
      await rm(root, { recursive: true, force: true });
    });
    const input = '分别核对本次提交。';
    const coordinator = { nativeId: randomUUID(), title: '验收协作会话' };
    const readOnly = { nativeId: randomUUID(), title: '只查询设备' };
    const localWorker = { nativeId: randomUUID(), title: '核对文档' };
    const remoteWorker = { nativeId: randomUUID(), title: '核对构建' };
    const recent = Array.from({ length: 21 }, (_, index) => ({
      nativeId: randomUUID(),
      updatedAt: '2026-01-02T00:00:00Z',
      title: '近期普通会话 ' + index,
    }));
    const originals = new Map(
      [coordinator, readOnly, localWorker, remoteWorker, ...recent].map(({ nativeId }) => [
        nativeId,
        [],
      ]),
    );
    const deliveries = [];
    const creations = [];
    let center;
    async function start(name, originalSessions, agent = 'codex') {
      const journal = new SendJournal(join(root, name));
      const mcp = journal.sessionMcp('fixture:' + name, () => ({}));
      const store = new DevicesStore(journal.directory, name);
      const hub = new DeviceHub(store);
      const sessions = originalSessions.map((session) => ({
        cwd: root,
        updatedAt: '2026-01-01T00:00:00Z',
        ...session,
      }));
      for (const { nativeId } of sessions) {
        if (nativeId === coordinator.nativeId) mcp.remember(nativeId, 'read-write');
        if (nativeId === readOnly.nativeId) mcp.remember(nativeId, 'read');
      }
      let observe;
      const adapter = {
        agent,
        supportsPierMcp: true,
        pierMcpAccess: (id) => mcp.access(id),
        list: async () => sessions,
        lookup: async (id) => sessions.find((s) => s.nativeId === id),
        read: async (id) => ({
          session: sessions.find((s) => s.nativeId === id),
          access: { mode: 'reply' },
          messages: [...originals.get(id)],
        }),
        observe(listener) {
          observe = listener;
          return () => {};
        },
        async send(id, text) {
          deliveries.push(id);
          const messages = originals.get(id);
          messages.push({ id: randomUUID(), role: 'user', text });
          if (id === coordinator.nativeId) {
            assert.equal(text, input);
            for (const worker of [remoteWorker, localWorker]) {
              const {
                sessions: [target],
              } = await center.client.findWorkspaceSessions(worker.nativeId);
              await center.client.callAgentTool('session_send', {
                sessionId: target.id,
                text: '验收任务：' + input,
                requestId: randomUUID(),
              });
            }
            messages.push({ id: randomUUID(), role: 'assistant', text: '已汇总两个设备的结果。' });
          } else {
            messages.push({
              id: randomUUID(),
              role: 'assistant',
              text: id === localWorker.nativeId ? '文档核对完成。' : '构建核对完成。',
            });
          }
          observe?.({ nativeId: id, scope: 'messages' });
          return { nativeId: id };
        },
        async create(cwd, text, _images, _settings, { pierMcp }) {
          assert.equal(pierMcp, 'read-write');
          const nativeId = randomUUID();
          creations.push({ deviceId: store.id, nativeId });
          mcp.remember(nativeId, pierMcp);
          sessions.unshift({ nativeId, cwd, title: text, updatedAt: new Date().toISOString() });
          originals.set(nativeId, [{ id: randomUUID(), role: 'user', text }]);
          observe?.({ nativeId, scope: 'session' });
          return { nativeId };
        },
      };
      const service = new FederatedService(
        [{ adapter, source: journal.directory }],
        () => true,
        hub,
        journal,
      );
      const node = new DeviceNode(store, service, journal);
      const app = buildServer({
        service,
        journal,
        hub,
        node,
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      servers.push(app);
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      return {
        url,
        journal,
        store,
        client: new PierClient({ baseUrl: url, token: journal.token }),
      };
    }

    center = await start('测试中心', [coordinator, localWorker, ...recent]);
    const node = await start('远程构建设备', [remoteWorker, readOnly], 'claude');
    const invitation = await center.client.deviceInvitation(center.url);
    await node.client.registerDevice(invitation.link);
    const deadline = Date.now() + 10_000;
    while ((await center.client.list()).sessions.length !== 4 + recent.length) {
      assert.ok(Date.now() < deadline, 'the remote catalog is published');
      await delay(50);
    }
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(center.url + '/?open=1#invite=' + center.journal.issueAccessLink());
    const list = page.getByRole('complementary', { name: '会话列表' });
    const roRow = list.getByTestId('session-row').filter({ hasText: '只查询设备' });
    await roRow.waitFor();
    assert.equal(await roRow.getByTestId('session-collaboration').count(), 0);
    await roRow.click();
    await openSessionMenu(page);
    const roMenu = page.getByTestId('session-menu');
    assert.ok(await roMenu.getByText('工作区只读', { exact: true }).isVisible());
    await page.keyboard.press('Escape');
    const row = list.getByTestId('session-row').filter({ hasText: '验收协作会话' });
    await row.waitFor();
    assert.equal(await row.getByTestId('session-collaboration').count(), 0);
    await row.click();
    await openSessionMenu(page);
    const menu = page.getByTestId('session-menu');
    assert.ok(await menu.getByText('可协作', { exact: true }).isVisible());
    await page.keyboard.press('Escape');
    await page.getByTestId('reply-input').fill(input);
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await page.getByText('已汇总两个设备的结果。', { exact: true }).waitFor();
    await page.getByTestId('sidebar-filter-toggle').click();
    await page.getByRole('combobox', { name: '筛选设备' }).click();
    await page.locator(`[role="option"][data-value="${node.store.id}"]`).click();
    await list.getByTestId('session-row').filter({ hasText: '核对构建' }).click();
    await page.getByText('构建核对完成。', { exact: true }).waitFor();
    assert.equal(await page.getByText('已汇总两个设备的结果。', { exact: true }).count(), 0);
    assert.deepEqual(deliveries, [
      coordinator.nativeId,
      remoteWorker.nativeId,
      localWorker.nativeId,
    ]);
    assert.equal(originals.get(remoteWorker.nativeId)[0].text, '验收任务：' + input);
    assert.equal(originals.get(localWorker.nativeId)[0].text, '验收任务：' + input);

    await page.getByTestId('sidebar-new-chat').click();
    const home = page.getByTestId('home-composer');
    await home.getByTestId('home-env-summary').click();
    const envPanel = home.getByTestId('home-env-panel');
    await envPanel.waitFor({ state: 'visible' });
    const device = envPanel.getByRole('combobox', { name: '设备' });
    await device.click();
    await page.locator(`[role="option"][data-value="${node.store.id}"]`).click();
    const cwdInput = envPanel.getByLabel('所选设备的工作目录');
    await cwdInput.fill(root);
    await cwdInput.press('Escape');
    await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
    await envPanel.waitFor({ state: 'hidden' });
    const first = '远程新建协作会话';
    await home.getByRole('textbox', { name: '首条消息' }).fill(first);
    const post = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === '/api/agent-tools' &&
        request.postDataJSON()?.tool === 'workspace_session_create',
    );
    await home.getByRole('button', { name: '创建并发送' }).click();
    const submission = (await post).postDataJSON().args;
    assert.equal(submission.deviceId, node.store.id);
    assert.equal(submission.agent, 'claude');
    assert.equal(submission.pierMcp, 'read-write');
    assert.equal(submission.text, first);
    await page.getByRole('heading', { name: first }).waitFor();
    const createdRow = list.getByTestId('session-row').filter({ hasText: first });
    await createdRow.waitFor();
    assert.equal(await createdRow.getByTestId('session-collaboration').count(), 0);
    await openSessionMenu(page);
    assert.ok(
      await page.getByTestId('session-menu').getByText('可协作', { exact: true }).isVisible(),
    );
    await page.keyboard.press('Escape');
    assert.equal(creations.length, 1);
    assert.equal(creations[0].deviceId, node.store.id);
    assert.equal(originals.get(creations[0].nativeId)[0].text, first);
    const operation = await center.client.operation(submission.requestId);
    assert.ok(operation.receipt.sessionId.startsWith(`device.${node.store.id}.`));
    assert.equal(operation.receipt.nativeId, creations[0].nativeId);
    const repeated = await node.client.createWorkspaceSession(submission);
    assert.equal(repeated.sessionId, operation.receipt.sessionId);
    assert.equal(creations.length, 1);
  },
);
