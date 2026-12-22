import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { buildServer } from '../apps/daemon/src/server.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DeviceNode } from '../apps/daemon/src/device-node.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { loadRuntimes } from '../apps/daemon/src/runtimes.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';

test('a fresh host resolves a third-party runtime and its original ID directly from configured bindings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-extension-'));
  const entry = join(root, 'fixture.mjs');
  const config = join(root, 'runtimes.json');
  const journal = new SendJournal(root);
  t.after(async () => {
    journal.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(
    entry,
    `
    export default {
      protocolVersion: 1,
      id: 'independent-runtime',
      label: 'Independent Runtime',
      create({options, sessionMcp}) {
        const mcp = sessionMcp(options.profile);
        const session = { nativeId: 'ses_fixture-1', title: 'Existing session', cwd: options.profile, updatedAt: '2026-01-01T00:00:00Z' };
        return { source: options.profile, adapter: {
          agent: 'independent-runtime',
          list() { throw Error('a direct lookup must not scan'); },
          async lookup(id) { if (id !== session.nativeId) throw Error('incorrect ID'); return session; },
          async read() { return { session, access: { mode: 'reply' }, messages: [] }; },
          async create() { throw Error('not needed'); },
          async send(id) { return { nativeId: id }; },
          pierMcpAccess(id) { return mcp.access(id); },
        }};
      },
    };
  `,
  );
  const record = { module: entry, options: { profile: root } };
  await writeFile(config, JSON.stringify([record]));
  const provider = (identity: string) => journal.sessionMcp(identity, () => ({}));
  provider('independent-runtime:' + root).remember('ses_fixture-1', 'read');
  const registered = () => loadRuntimes(root, { PIER_RUNTIME_CONFIG: config }, provider);
  const host = new PierService(await registered(), () => true);
  const [{ prefix }] = host.sourceAgents;
  const id = prefix + '.ses_fixture-1';
  const fresh = new PierService(await registered(), () => true);
  assert.deepEqual(fresh.runtimeSources(), [
    {
      id: 'independent-runtime',
      label: 'Independent Runtime',
      sourceBindingId: prefix,
      canCreate: true,
    },
  ]);
  const detail = await fresh.read(id);
  assert.equal(detail.session.id, id);
  assert.equal(detail.session.agentLabel, 'Independent Runtime');
  assert.equal(detail.session.pierMcp, 'read');
  assert.deepEqual(await (await fresh.prepareSend(id, 'continue')).deliver(), {
    nativeId: 'ses_fixture-1',
  });
  await writeFile(config, JSON.stringify([record, record]));
  await assert.rejects(registered(), /Duplicate runtime extension/);
  await writeFile(config, JSON.stringify([{ module: './relative.mjs' }]));
  await assert.rejects(registered(), /paths must be absolute/);
});

test(
  'the browser discovers a device-only runtime and writes to the original session',
  { timeout: 40000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-extension-device-'));
    const entry = join(root, 'runtime.mjs');
    const native = join(root, 'original.json');
    await writeFile(join(root, 'runtimes.json'), JSON.stringify([{ module: entry }]));
    await writeFile(
      entry,
      `
    import {readFile, writeFile} from 'node:fs/promises';
    const native = ${JSON.stringify(native)};
    const cwd = ${JSON.stringify(root)};
    const session = { nativeId: 'ses_runner-7', title: 'Source device session', cwd, updatedAt: new Date().toISOString() };
    const read = async () => JSON.parse(await readFile(native, 'utf8'));
    export default {
      protocolVersion: 1,
      id: 'workflow-runner',
      label: 'Workflow Runner',
      create({sessionMcp}) {
        const mcp = sessionMcp(cwd);
        return { source: cwd, adapter: {
          agent: 'workflow-runner',
          supportsPierMcp: true,
          pierMcpAccess: mcp.access,
          async list() { return (await read()).length ? [session] : []; },
          async lookup(id) { if (id !== session.nativeId) throw new Error('Wrong source'); return session; },
          async read(id) {
            return { session: await this.lookup(id), access: { mode: 'reply' }, messages: await read() };
          },
          async create(_, text, images, settings, options) {
            mcp.remember(session.nativeId, options.pierMcp);
            await writeFile(native, JSON.stringify([{ id: options.requestId, role: 'user', text, sourceMessageId: options.requestId }]));
            return { nativeId: session.nativeId };
          },
          async send(id, text, images, settings, {requestId, onStream}) {
            await this.lookup(id);
            const messages = await read();
            messages.push({ id: requestId, sourceMessageId: requestId, role: 'user', text });
            await writeFile(native, JSON.stringify(messages));
            onStream?.({type: 'start', messageId: 'fixture-reply'});
            onStream?.({type: 'delta', messageId: 'fixture-reply', text: 'Reply from source device'});
            messages.push({ id: 'fixture-reply', sourceMessageId: 'fixture-reply', role: 'assistant', text: 'Reply from source device' });
            await writeFile(native, JSON.stringify(messages));
            onStream?.({type: 'complete', messageId: 'fixture-reply', sourceMessageId: 'fixture-reply'});
            return { nativeId: id, clientMessageId: requestId };
          },
        }};
      },
    };
  `,
    );
    await writeFile(native, '[]');
    async function start(name: string, source: boolean) {
      const state = join(root, name);
      const journal = new SendJournal(state);
      const store = new DevicesStore(state, name);
      const hub = new DeviceHub(store);
      const bindings = source
        ? await loadRuntimes(root, {}, (identity) => journal.sessionMcp(identity, () => ({})))
        : [];
      const service = new FederatedService(bindings, () => true, hub, journal);
      const node = new DeviceNode(store, service, journal);
      const server = buildServer({
        journal,
        hub,
        service,
        node,
        webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
      });
      t.after(() => server.close());
      const url = await server.listen({ host: '127.0.0.1', port: 0 });
      await node.start();
      return { journal, url };
    }
    const center = await start('Center', false);
    const device = await start('Source node', true);
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(async () => {
      await browser.close();
      await rm(root, { recursive: true, force: true });
    });
    const page = await browser.newPage();
    const nodePage = await browser.newPage();
    await page.goto(center.url + '/#invite=' + center.journal.issueAccessLink());
    await nodePage.goto(device.url + '/#invite=' + device.journal.issueAccessLink());
    const inviteRes = await fetch(center.url + '/api/devices/invitation', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + center.journal.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ origin: center.url }),
    });
    assert.equal(inviteRes.status, 200);
    const { link: invitation } = (await inviteRes.json()) as { link: string };
    await nodePage.getByRole('button', { name: '设备', exact: true }).click();
    await nodePage.getByLabel('输入设备配对链接').fill(invitation);
    await nodePage.getByRole('button', { name: '加入工作区' }).click();
    await nodePage.getByText('已加入工作区：', { exact: false }).waitFor();
    const home = page.getByTestId('home-composer');
    await home.waitFor();
    await home.getByTestId('home-env-summary').click();
    const envPanel = home.getByTestId('home-env-panel');
    await envPanel.waitFor({ state: 'visible' });
    await envPanel.getByRole('combobox', { name: '设备' }).click();
    await page.getByRole('option', { name: 'Source node' }).click();
    const cwdInput = envPanel.getByLabel('所选设备的工作目录');
    await cwdInput.fill(root);
    await cwdInput.press('Escape');
    await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
    await envPanel.waitFor({ state: 'hidden' });
    await home.getByTestId('new-session-exec-trigger').getByText('Workflow Runner').waitFor();
    await home.getByLabel('首条消息').fill('Start with independent runtime');
    await home.getByRole('button', { name: '创建并发送' }).click();
    const transcript = page.getByTestId('transcript');
    await transcript.getByText('Start with independent runtime', { exact: true }).waitFor();
    await page.getByTestId('sidebar-filter-toggle').click();
    await page.getByRole('button', { name: 'Workflow Runner', exact: true }).click();
    await page.getByTestId('reply-input').fill('Follow up from center');
    await page.getByTestId('send').click();
    await transcript.getByText('Reply from source device', { exact: true }).waitFor();
    await page.reload();
    await transcript.getByText('Start with independent runtime', { exact: true }).waitFor();
    await transcript.getByText('Reply from source device', { exact: true }).waitFor();
    assert.equal(await transcript.getByText('Follow up from center', { exact: true }).count(), 1);
    const history = JSON.parse(await readFile(native, 'utf8'));
    assert.deepEqual(
      history.map(({ text }: { text: string }) => text),
      ['Start with independent runtime', 'Follow up from center', 'Reply from source device'],
    );
  },
);
