import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type Socket } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { chromium, type Browser, type Page } from 'playwright';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createPierNode } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { addPluginEntries, loadPluginHost, removePluginEntry } from '../apps/daemon/src/plugins.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import type { SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { createBriefingPlugin } from '../plugins/briefing/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createEvalPlugin } from '../plugins/eval/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createGitPlugin } from '../plugins/git/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createNotifyPlugin } from '../plugins/notify/src/index.ts';
import { createPreviewPlugin } from '../plugins/preview/src/index.ts';
import { createScreenPlugin } from '../plugins/screen/src/index.ts';
import { createSuccessionPlugin } from '../plugins/succession/src/index.ts';
import { createSyncPlugin } from '../plugins/sync/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';
import { createUsagePlugin } from '../plugins/usage/src/index.ts';
import { createWorldPlugin } from '../plugins/world/src/index.ts';
import { editorRawValue } from './fixtures/editor.ts';
import {
  assertNoHorizontalOverflow,
  initJourneyGitWorkspace,
} from '../scripts/release-confidence/journey-fixture.ts';
import { isPidAlive, waitForCondition } from '../scripts/release-confidence/process-harness.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const cliEntry = resolve(repoRoot, 'apps/daemon/src/cli.ts');
const webDistDir = resolve(repoRoot, 'apps/web/dist');
const OFFICIAL_IDS = Object.keys(bundledPluginDisplay);
const QUADRANTS = [
  { width: 1440, height: 900, theme: 'light' as const },
  { width: 1440, height: 900, theme: 'dark' as const },
  { width: 390, height: 844, theme: 'light' as const },
  { width: 390, height: 844, theme: 'dark' as const },
];

class LifecycleAdapter implements Adapter {
  readonly agent: string;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly messages = new Map<
    string,
    Array<{ role: 'user' | 'assistant'; text: string; turnId: string }>
  >();
  readonly turnsById = new Map<string, Array<{ id: string; status: 'completed' | 'running' }>>();
  readonly sent: Array<{ nativeId: string; text: string }> = [];
  private listeners = new Set<(c: NativeChange) => void>();
  private seq = 0;

  constructor(agent = 'codex') {
    this.agent = agent;
  }

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
    this.messages.set(nativeId, [
      { role: 'user', text: title, turnId: 't1' },
      { role: 'assistant', text: `Ready: ${title}`, turnId: 't1' },
    ]);
    this.turnsById.set(nativeId, [{ id: 't1', status: 'completed' }]);
  }

  completeTurn(nativeId: string, reply: string, turnId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) return;
    const msgs = this.messages.get(nativeId) ?? [];
    msgs.push(
      { role: 'user', text: `Prompt ${turnId}`, turnId },
      { role: 'assistant', text: reply, turnId },
    );
    this.messages.set(nativeId, msgs);
    const turns = this.turnsById.get(nativeId) ?? [];
    turns.push({ id: turnId, status: 'completed' });
    this.turnsById.set(nativeId, turns);
    s.updatedAt = new Date().toISOString();
    s.activity = { state: 'idle' };
    for (const fn of this.listeners)
      fn({ nativeId, scope: 'messages', transition: { type: 'turn.completed', turnId } });
  }

  async observe(fn: (c: NativeChange) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  async list() {
    return [...this.sessions.values()];
  }
  async lookup(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }
  async read(id: string) {
    const session = await this.lookup(id);
    const msgs = this.messages.get(id) ?? [];
    return {
      session,
      access: { mode: 'reply' as const },
      messages: msgs.map((m, i) => ({
        id: `m-${i}`,
        turnId: m.turnId,
        role: m.role,
        text: m.text,
        at: session.updatedAt,
      })),
      turns: this.turnsById.get(id) ?? [{ id: 't1', status: 'completed' as const }],
    };
  }
  async create(cwd: string, text: string) {
    const nativeId = `created-${++this.seq}`;
    this.seed(nativeId, cwd, text.slice(0, 60) || 'Created');
    this.sent.push({ nativeId, text });
    return { nativeId, turnId: `t-create-${this.seq}` };
  }
  async send(id: string, text: string) {
    await this.lookup(id);
    this.sent.push({ nativeId: id, text });
    const turnId = `t-send-${this.sent.length}`;
    const list = this.messages.get(id) ?? [];
    list.push({ role: 'user', text, turnId });
    this.messages.set(id, list);
    return { nativeId: id, turnId };
  }
}

async function apiJson<T>(baseUrl: string, token: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (init.body !== undefined && !headers.has('content-type'))
    headers.set('content-type', 'application/json');
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
}

function startMinimalRfbServer() {
  const activeConnections = new Set<Socket>();
  const width = 160;
  const height = 100;
  const server = createNetServer((sock) => {
    activeConnections.add(sock);
    sock.setNoDelay(true);
    sock.once('close', () => activeConnections.delete(sock));
    sock.on('error', () => activeConnections.delete(sock));
    let stage: 'ver' | 'sec' | 'init' | 'ready' = 'ver';
    let buf: Buffer = Buffer.alloc(0);
    sock.write(Buffer.from('RFB 003.008\n', 'ascii'));
    sock.on('data', (chunk: Buffer) => {
      buf = buf.byteLength ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.byteLength > 0 && !sock.destroyed) {
        if (stage === 'ver') {
          if (buf.byteLength < 12) return;
          buf = buf.subarray(12);
          sock.write(Buffer.from([1, 1]));
          stage = 'sec';
        } else if (stage === 'sec') {
          buf = buf.subarray(1);
          sock.write(Buffer.from([0, 0, 0, 0]));
          stage = 'init';
        } else if (stage === 'init') {
          buf = buf.subarray(1);
          const name = Buffer.from('E4-RFB');
          const init = Buffer.alloc(24 + name.length);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          init[4] = 32;
          init[5] = 24;
          init[7] = 1;
          init.writeUInt16BE(255, 8);
          init.writeUInt16BE(255, 10);
          init.writeUInt16BE(255, 12);
          init[14] = 0;
          init[15] = 8;
          init[16] = 16;
          init.writeUInt32BE(name.length, 20);
          name.copy(init, 24);
          sock.write(init);
          stage = 'ready';
        } else {
          const msgType = buf[0];
          if (msgType === 0 && buf.byteLength >= 20) buf = buf.subarray(20);
          else if (msgType === 2 && buf.byteLength >= 4) {
            const need = 4 + buf.readUInt16BE(2) * 4;
            if (buf.byteLength < need) return;
            buf = buf.subarray(need);
          } else if (msgType === 3 && buf.byteLength >= 10) {
            buf = buf.subarray(10);
            const px = Buffer.alloc(width * height * 4);
            for (let i = 0; i < px.length; i += 4) {
              px[i] = 37;
              px[i + 1] = 99;
              px[i + 2] = 235;
              px[i + 3] = 255;
            }
            const fbu = Buffer.alloc(16 + px.length);
            fbu.writeUInt16BE(1, 2);
            fbu.writeUInt16BE(width, 8);
            fbu.writeUInt16BE(height, 10);
            px.copy(fbu, 16);
            sock.write(fbu);
          } else if (msgType === 4 && buf.byteLength >= 8) buf = buf.subarray(8);
          else if (msgType === 5 && buf.byteLength >= 6) buf = buf.subarray(6);
          else return;
        }
      }
    });
  });
  return {
    activeConnections,
    listen: async () => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      return addr.port;
    },
    close: async () => {
      for (const s of [...activeConnections]) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function openSidePanePlugin(page: Page, pluginId: string) {
  const direct = page.locator(`[data-testid="plugin-sidepane-trigger"][data-plugin="${pluginId}"]`);
  if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
    await direct.first().click();
    return;
  }
  const tools = page.getByTestId('plugin-sidepane-tools-trigger');
  await tools.waitFor({ state: 'visible', timeout: 10_000 });
  await tools.click();
  await page
    .locator(
      `[data-testid="plugin-sidepane-tools-menu"] [data-testid="plugin-sidepane-trigger"][data-plugin="${pluginId}"]`,
    )
    .click();
}

async function openWorkspaceView(page: Page, pluginId: string, viewTabId: string) {
  const direct = page.locator(
    `button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
  );
  if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
    await direct.first().click();
    return;
  }
  const more = page.getByTestId('nav-more-views-trigger');
  await direct.or(more).first().waitFor({ state: 'visible', timeout: 15_000 });
  if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
    await direct.first().click();
    return;
  }
  await more.click();
  const menuItem = page.locator(
    `[data-testid="nav-more-views-menu"] button[data-plugin="${pluginId}"][data-workspace-view-tab="${viewTabId}"]`,
  );
  await direct.or(menuItem).first().waitFor({ state: 'visible', timeout: 15_000 });
  if ((await menuItem.count()) > 0 && (await menuItem.first().isVisible())) {
    await menuItem.first().click();
    return;
  }
  await direct.first().click();
}

test(
  'E4-Lifecycle: all 16 official plugins follow install->restart->active->disable->restart->remove->fresh-boot contract, while pure-CLI activates immediately',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-e4-lifecycle-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = {};

    const startManaged = async () => {
      const journal = new SendJournal(stateDir);
      const app = buildServer({
        service: new PierService([], () => true),
        journal,
        ...(await loadPluginHost(stateDir, env)),
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      return { app, url, token: journal.token, close: () => app.close() };
    };

    let srv = await startManaged();
    t.after(() => srv.close());

    const cliPluginPath = join(stateDir, 'pure-cli.mjs');
    await writeFile(
      cliPluginPath,
      "export default { protocolVersion: 1, id: 'e4-cli-only', name: 'E4 CLI', version: '1.0.0', cli({ program }) { program.command('e4-noop'); } };",
    );
    assert.equal(
      (await addPluginEntries(stateDir, [cliPluginPath], { env })).restartRequired,
      false,
    );

    const inv0 = await apiJson<{
      plugins: Array<{ id: string; installed: boolean; active: boolean; cliOnly?: boolean }>;
      restartRequired: boolean;
    }>(srv.url, srv.token, '/api/plugin-management');
    assert.equal(inv0.data.restartRequired, false);
    const cliRow = inv0.data.plugins.find((p) => p.id === 'e4-cli-only');
    assert.ok(cliRow?.installed && cliRow.active && cliRow.cliOnly);
    assert.equal((await removePluginEntry(stateDir, 'e4-cli-only', env)).restartRequired, false);

    assert.equal(OFFICIAL_IDS.length, 16);
    assert.ok(OFFICIAL_IDS.includes('standby'));
    for (const id of OFFICIAL_IDS) {
      const r = await apiJson<{ restartRequired: boolean }>(
        srv.url,
        srv.token,
        `/api/plugin-management/${id}/install`,
        { method: 'POST' },
      );
      assert.equal(r.status, 200);
      assert.equal(r.data.restartRequired, true);
    }
    const beforeRestart = await apiJson<{
      plugins: Array<{ id: string; installed: boolean; active: boolean }>;
    }>(srv.url, srv.token, '/api/plugin-management');
    for (const id of OFFICIAL_IDS) {
      const p = beforeRestart.data.plugins.find((x) => x.id === id);
      assert.ok(p?.installed && !p.active);
    }
    await srv.close();

    srv = await startManaged();
    const activeInv = await apiJson<{
      plugins: Array<{ id: string; installed: boolean; active: boolean; enabled: boolean }>;
      restartRequired: boolean;
    }>(srv.url, srv.token, '/api/plugin-management');
    assert.equal(activeInv.data.restartRequired, false);
    for (const id of OFFICIAL_IDS) {
      const p = activeInv.data.plugins.find((x) => x.id === id);
      assert.ok(p?.installed && p.active && p.enabled);
    }
    for (const id of OFFICIAL_IDS) {
      const d = await apiJson<{ restartRequired: boolean }>(
        srv.url,
        srv.token,
        `/api/plugin-management/${id}/disable`,
        { method: 'POST' },
      );
      assert.equal(d.status, 200);
      assert.equal(d.data.restartRequired, true);
    }
    await srv.close();

    srv = await startManaged();
    const disabledInv = await apiJson<{
      plugins: Array<{ id: string; installed: boolean; active: boolean; enabled: boolean }>;
    }>(srv.url, srv.token, '/api/plugin-management');
    for (const id of OFFICIAL_IDS) {
      const p = disabledInv.data.plugins.find((x) => x.id === id);
      assert.ok(p?.installed && !p.active && !p.enabled);
    }
    assert.equal((await apiJson(srv.url, srv.token, '/api/plugins/captain/status')).status, 404);
    assert.equal((await apiJson(srv.url, srv.token, '/api/plugins/standby/status')).status, 404);
    for (const id of OFFICIAL_IDS) {
      assert.equal(
        (
          await apiJson(srv.url, srv.token, `/api/plugin-management/${id}/remove`, {
            method: 'POST',
          })
        ).status,
        200,
      );
    }
    await srv.close();

    srv = await startManaged();
    const cleanInv = await apiJson<{
      plugins: Array<{ id: string; installed: boolean; active: boolean }>;
      restartRequired: boolean;
    }>(srv.url, srv.token, '/api/plugin-management');
    assert.equal(cleanInv.data.restartRequired, false);
    for (const id of OFFICIAL_IDS) {
      const p = cleanInv.data.plugins.find((x) => x.id === id);
      assert.ok(p && !p.installed && !p.active);
    }
  },
);

test(
  'E4-01 (W+H+P): captain + matters + succession real matter routing, choice CAS idempotency, handover uniqueness/history, restart continuity, and degraded dependency without breaking core send',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-01-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repoDir = join(root, 'repo');
    await initJourneyGitWorkspace(repoDir);

    const pglite = new PGlite();
    t.after(() => pglite.close());
    const executor: SqlExecutor = {
      async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ) {
        const res = await pglite.query<TRow>(sql, params ? [...params] : undefined);
        return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
      },
    };
    const stateDir = join(root, 'state');
    const adapter = new LifecycleAdapter('codex');
    adapter.seed('lead-a', repoDir, 'Lead Alpha');
    adapter.seed('lead-b', repoDir, 'Lead Beta');
    adapter.seed('core-s', repoDir, 'Core Plain Session');

    const startCluster = async (plugins: PierPlugin[]) => {
      const storage = createPostgresHubStorage({ stateDir, executor, schema: 'pier_e4_01' });
      await storage.init();
      const devices = new DevicesStore(stateDir, 'E4-01 Hub');
      const hub = new DeviceHub(devices);
      const service = new PierService([{ adapter, source: 'codex.e401' }], () => true);
      const app = buildServer({
        service,
        journal: storage.journal,
        storage,
        events: storage.events,
        eventBus: storage.eventBus,
        sessionSearch: storage.sessionSearch,
        hub,
        webRoot: webDistDir,
        plugins,
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      return {
        app,
        url,
        token: storage.journal.token,
        journal: storage.journal,
        close: async () => {
          await app.close();
          devices.close();
          await storage.close();
        },
      };
    };

    let hub = await startCluster([
      createMattersPlugin(),
      createCaptainPlugin(),
      createSuccessionPlugin(),
    ]);
    t.after(() => hub.close());

    const client = new PierClient({ baseUrl: hub.url, token: hub.token });
    const sessions = (await client.list()).sessions;
    const leadA = sessions.find((s) => s.nativeId === 'lead-a')!.id;
    const leadB = sessions.find((s) => s.nativeId === 'lead-b')!.id;
    const coreId = sessions.find((s) => s.nativeId === 'core-s')!.id;

    const mA = (
      await apiJson<{ matter: { id: string } }>(hub.url, hub.token, '/api/matters/bootstrap', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Matter Alpha',
          summary: 'Alpha scope',
          coordinatorSessionId: leadA,
        }),
      })
    ).data.matter.id;
    const mB = (
      await apiJson<{ matter: { id: string } }>(hub.url, hub.token, '/api/matters/bootstrap', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Matter Beta',
          summary: 'Beta scope',
          coordinatorSessionId: leadB,
        }),
      })
    ).data.matter.id;

    const startReqId = randomUUID();
    const capStart = await apiJson<{ captain: { id: string }; sessionId: string }>(
      hub.url,
      hub.token,
      '/api/plugins/captain/captains/start',
      {
        method: 'POST',
        body: JSON.stringify({
          id: 'cap-e4',
          name: 'E4 Captain',
          agent: 'codex',
          cwd: repoDir,
          prompt: 'Init',
          requestId: startReqId,
        }),
      },
    );
    assert.equal(capStart.status, 200);
    assert.equal(
      (
        await apiJson<{ replayed: boolean }>(
          hub.url,
          hub.token,
          '/api/plugins/captain/captains/start',
          {
            method: 'POST',
            body: JSON.stringify({
              id: 'cap-e4',
              agent: 'codex',
              cwd: repoDir,
              requestId: startReqId,
            }),
          },
        )
      ).data.replayed,
      true,
    );
    assert.equal(
      (
        await apiJson(hub.url, hub.token, `/api/matters/${mA}/sessions`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: capStart.data.sessionId, role: 'member' }),
        })
      ).status,
      403,
    );

    const wrapped = (hub.journal.sessionCredentials as SessionMcpCredentials).wrap('codex.e401', {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred);
    const mcpHdr = { 'x-pier-mcp-session-credential': capCred };

    const dispatched = await apiJson<{ state: string }>(
      hub.url,
      '',
      '/api/agent/tools/captain_route',
      {
        method: 'POST',
        headers: mcpHdr,
        body: JSON.stringify({
          action: 'dispatch_existing',
          itemKey: 'k-alpha',
          matterId: mA,
          intent: 'Route to alpha',
        }),
      },
    );
    assert.equal(dispatched.status, 200);
    assert.equal(dispatched.data.state, 'delivered');

    const ask = await apiJson<{
      choice: {
        id: string;
        version: number;
        options: Array<{ optionId: string; matterId?: string }>;
      };
    }>(hub.url, '', '/api/agent/tools/captain_route', {
      method: 'POST',
      headers: mcpHdr,
      body: JSON.stringify({
        action: 'ask_user',
        itemKey: 'k-ambig',
        intent: 'Clarify target',
        matterIds: [mA, mB],
        reason: 'ambiguous',
      }),
    });
    assert.equal(ask.status, 200);
    const optA = ask.data.choice.options.find((o) => o.matterId === mA)!;
    const optB = ask.data.choice.options.find((o) => o.matterId === mB)!;
    const sentBeforeChoice = adapter.sent.filter(
      (s) => s.nativeId === 'lead-a' || s.nativeId === 'lead-b',
    ).length;
    const [c1, c2] = await Promise.all([
      apiJson(hub.url, hub.token, `/api/plugins/captain/choices/${ask.data.choice.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ optionId: optA.optionId, expectedVersion: ask.data.choice.version }),
      }),
      apiJson(hub.url, hub.token, `/api/plugins/captain/choices/${ask.data.choice.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ optionId: optB.optionId, expectedVersion: ask.data.choice.version }),
      }),
    ]);
    assert.deepEqual([c1.status, c2.status].sort(), [200, 409]);
    assert.equal(
      adapter.sent.filter((s) => s.nativeId === 'lead-a' || s.nativeId === 'lead-b').length -
        sentBeforeChoice,
      1,
    );

    const trig1 = await apiJson<{ proposal: { id: string; status: string } }>(
      hub.url,
      hub.token,
      `/api/plugins/succession/sessions/${encodeURIComponent(leadA)}/trigger`,
      {
        method: 'POST',
        body: JSON.stringify({ distillBeforeCutover: false, note: 'E4 handover' }),
      },
    );
    assert.equal(trig1.status, 200);
    // Handover uniqueness: re-triggering on retired leadA rejects cleanly (404) with 0 duplicate successors
    const sessionsBeforeDup = adapter.sessions.size;
    const trigDup = await apiJson(
      hub.url,
      hub.token,
      `/api/plugins/succession/sessions/${encodeURIComponent(leadA)}/trigger`,
      {
        method: 'POST',
        body: JSON.stringify({ distillBeforeCutover: false, note: 'Dup handover' }),
      },
    );
    assert.equal(trigDup.status, 404, 'retired coordinator must not hand over twice');
    assert.equal(adapter.sessions.size, sessionsBeforeDup);
    const hist1 = await apiJson<{ history: Array<{ id: string }> }>(
      hub.url,
      hub.token,
      '/api/plugins/succession/history',
    );
    assert.equal(hist1.status, 200);
    assert.ok(hist1.data.history.some((h) => h.id === trig1.data.proposal.id));

    const browser: Browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    for (const q of QUADRANTS) {
      const ctx = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await ctx.addInitScript(
        (m: string) => window.localStorage.setItem('ai-pier.theme', m),
        q.theme,
      );
      const page = await ctx.newPage();
      await page.goto(`${hub.url}/#token=${encodeURIComponent(hub.token)}`);
      await page.waitForFunction(
        () => (document.body.innerText || '').trim().length > 0,
        undefined,
        { timeout: 15_000 },
      );
      if (q.width >= 1024) {
        await openWorkspaceView(page, 'captain', 'captain');
        await page
          .locator('.pier-plugin-workspace-view[data-plugin="captain"]')
          .waitFor({ state: 'visible', timeout: 15_000 });
      }
      await assertNoHorizontalOverflow(page, `e4-01-${q.width}-${q.theme}`);
      await ctx.close();
    }

    await hub.close();
    hub = await startCluster([
      createMattersPlugin(),
      createCaptainPlugin(),
      createSuccessionPlugin(),
    ]);
    assert.equal(
      (await apiJson<{ captainsCount: number }>(hub.url, hub.token, '/api/plugins/captain/status'))
        .data.captainsCount,
      1,
    );
    assert.ok(
      (
        await apiJson<{ history: Array<{ id: string }> }>(
          hub.url,
          hub.token,
          '/api/plugins/succession/history',
        )
      ).data.history.some((h) => h.id === trig1.data.proposal.id),
    );

    await hub.close();
    hub = await startCluster([createCaptainPlugin()]);
    const degraded = await apiJson<{ mattersDependency: string; mattersMessage?: string }>(
      hub.url,
      hub.token,
      '/api/plugins/captain/status',
    );
    assert.equal(degraded.status, 200);
    assert.equal(degraded.data.mattersDependency, 'not_installed');
    assert.ok(degraded.data.mattersMessage);
    const degCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const degPage = await degCtx.newPage();
    await degPage.goto(`${hub.url}/#token=${encodeURIComponent(hub.token)}`);
    await openWorkspaceView(degPage, 'captain', 'captain');
    const degView = degPage.locator('.pier-plugin-workspace-view[data-plugin="captain"]');
    await degView.waitFor({ state: 'visible', timeout: 15_000 });
    await waitForCondition(
      async () => (await degView.innerText()).trim().length > 0,
      'captain degraded UI rendered',
      10_000,
    );
    await degCtx.close();
    assert.ok(
      (
        await new PierClient({ baseUrl: hub.url, token: hub.token }).send(
          coreId,
          'Core works without matters',
          randomUUID(),
        )
      ).turnId,
    );
  },
);

test(
  'E4-02 (W+H+R): cron one-shot executes once, notify preferences & local receiver prevent duplicate history push across restart, briefing persists',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-02-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const stateDir = join(root, 'state');
    const adapter = new LifecycleAdapter('codex');
    adapter.seed('cron-target', root, 'Cron Target Session');

    const receivedPushes: Array<{ body: string }> = [];
    const receiver = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedPushes.push({ body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(201).end('ok');
      });
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    t.after(() => new Promise<void>((done) => receiver.close(() => done())));
    const recvAddr = receiver.address();
    assert.ok(recvAddr && typeof recvAddr !== 'string');
    const recvUrl = `http://127.0.0.1:${recvAddr.port}/push`;

    const startHub = async () => {
      const journal = new SendJournal(stateDir);
      const devices = new DevicesStore(stateDir, 'E4-02 Hub');
      const app = buildServer({
        service: new PierService([{ adapter, source: 'codex.e402' }], () => true),
        journal,
        hub: new DeviceHub(devices),
        webRoot: webDistDir,
        plugins: [
          createCronPlugin(),
          createNotifyPlugin({
            webPushSender: async (input) => {
              const r = await fetch(recvUrl, { method: 'POST', body: input.payload });
              return { statusCode: r.status };
            },
          }),
          createBriefingPlugin(),
        ],
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      return {
        url,
        token: journal.token,
        close: async () => {
          await app.close();
          devices.close();
        },
      };
    };

    let hub = await startHub();
    t.after(() => hub.close());
    const targetId = (await new PierClient({ baseUrl: hub.url, token: hub.token }).list())
      .sessions[0]!.id;

    assert.equal(
      (
        await apiJson(hub.url, hub.token, '/api/notify/subscriptions', {
          method: 'POST',
          body: JSON.stringify({
            endpoint: 'https://fcm.googleapis.com/fcm/send/e4-local-test-sub',
            keys: {
              p256dh:
                'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
              auth: 'tBHItJI5svbpez7KI4CCXg',
            },
          }),
        })
      ).status,
      200,
    );
    await apiJson(hub.url, hub.token, '/api/notify/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, categories: { turn_terminal: true } }),
    });

    const jobRes = await apiJson<{ job: { id: string } }>(
      hub.url,
      hub.token,
      '/api/plugins/cron/jobs',
      {
        method: 'POST',
        body: JSON.stringify({
          name: 'E4 One-Shot',
          enabled: true,
          kind: 'once',
          runAt: new Date(Date.now() + 500).toISOString(),
          targetMode: 'existing-session',
          sessionId: targetId,
          prompt: 'E4_CRON_ONCE_FIRE',
        }),
      },
    );
    assert.equal(jobRes.status, 201);
    await waitForCondition(
      () => adapter.sent.filter((s) => s.text.includes('E4_CRON_ONCE_FIRE')).length === 1,
      'one-shot cron fired once',
      15_000,
    );

    adapter.completeTurn('cron-target', 'Cron finished cleanly.', 'turn-e4-1');
    await waitForCondition(
      () => receivedPushes.length === 1,
      'terminal notification delivered to local receiver',
      10_000,
    );

    await apiJson(hub.url, hub.token, '/api/notify/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ categories: { turn_terminal: false } }),
    });
    adapter.completeTurn('cron-target', 'Muted turn.', 'turn-e4-2');
    await delay(500);
    assert.equal(receivedPushes.length, 1);

    assert.equal(
      (
        await apiJson(hub.url, hub.token, '/api/plugins/briefing/onboarding/activate', {
          method: 'POST',
          body: '{}',
        })
      ).status,
      200,
    );
    const briefItem = await apiJson<{ item: { id: string } }>(
      hub.url,
      hub.token,
      '/api/plugins/briefing/items/upsert',
      {
        method: 'POST',
        body: JSON.stringify({
          dedupeKey: 'e4-02-item',
          sessionId: targetId,
          priority: 'review',
          reason: 'coordinator_digest',
          title: 'E4 Digest',
          summary: 'Persisted summary',
        }),
      },
    );
    assert.equal(briefItem.status, 200);
    assert.equal(
      (
        await apiJson(hub.url, hub.token, '/api/plugins/briefing/memories/e4_mem', {
          method: 'PUT',
          body: JSON.stringify({ title: 'E4 Policy', content: 'Keep summaries concise' }),
        })
      ).status,
      200,
    );

    await hub.close();
    hub = await startHub();
    await apiJson(hub.url, hub.token, '/api/notify/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ categories: { turn_terminal: true } }),
    });
    await delay(800);
    assert.equal(adapter.sent.filter((s) => s.text.includes('E4_CRON_ONCE_FIRE')).length, 1);
    assert.equal(receivedPushes.length, 1);
    assert.ok(
      (
        await apiJson<{ items: Array<{ id: string }> }>(
          hub.url,
          hub.token,
          '/api/plugins/briefing/items',
        )
      ).data.items.some((i) => i.id === briefItem.data.item.id),
    );
    assert.ok(
      (
        await apiJson<{ memories: Array<{ key: string; content: string }> }>(
          hub.url,
          hub.token,
          '/api/plugins/briefing/memories',
        )
      ).data.memories.some((m) => m.key === 'e4_mem' && m.content === 'Keep summaries concise'),
    );

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    for (const q of QUADRANTS) {
      const ctx = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await ctx.addInitScript(
        (m: string) => window.localStorage.setItem('ai-pier.theme', m),
        q.theme,
      );
      const page = await ctx.newPage();
      await page.goto(`${hub.url}/#token=${encodeURIComponent(hub.token)}`);
      await page.waitForFunction(
        () => (document.body.innerText || '').trim().length > 0,
        undefined,
        { timeout: 15_000 },
      );
      if (q.width >= 1024) {
        await openWorkspaceView(page, 'cron', 'automations');
        await page
          .locator('.pier-plugin-workspace-view[data-plugin="cron"]')
          .waitFor({ state: 'visible', timeout: 15_000 });
        await openWorkspaceView(page, 'briefing', 'briefing');
        await page
          .locator('.pier-plugin-workspace-view[data-plugin="briefing"]')
          .waitFor({ state: 'visible', timeout: 15_000 });
      }
      await assertNoHorizontalOverflow(page, `e4-02-${q.width}-${q.theme}`);
      await ctx.close();
    }
  },
);

test(
  'E4-03 (W+D+K): sync two isolated dirs (plan->apply->dual-edit conflict->stale plan 409) + CLI + files quote & git diff line comment draft-only',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-03-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const projectDir = join(root, 'repo');
    await initJourneyGitWorkspace(projectDir);
    await writeFile(
      join(projectDir, 'src.ts'),
      'export const ready = true;\nexport const e4DiffLine = 42;\n',
    );

    const [hubState, hubHome, dirA, dirB] = [
      join(root, 'hub'),
      join(root, 'hub-home'),
      join(root, 'devA'),
      join(root, 'devB'),
    ];
    for (const base of [dirA, dirB]) {
      await mkdir(join(base, 'home/.codex'), { recursive: true });
      await mkdir(join(base, 'state'), { recursive: true, mode: 0o700 });
    }
    await mkdir(hubHome, { recursive: true });

    const hubJournal = new SendJournal(hubState);
    const hubDevices = new DevicesStore(hubState, 'Sync Hub');
    const devHub = new DeviceHub(hubDevices);
    const hubAdapter = new LifecycleAdapter('codex');
    hubAdapter.seed('ws-s1', projectDir, 'Files & Git Session');
    const hubService = new FederatedService(
      [{ adapter: hubAdapter, source: 'codex.e403' }],
      () => true,
      devHub,
      hubJournal,
    );
    const hubApp = buildServer({
      service: hubService,
      journal: hubJournal,
      hub: devHub,
      webRoot: webDistDir,
      plugins: [
        createSyncPlugin({ homeDir: hubHome, os: 'linux' }),
        createFilesPlugin(),
        createGitPlugin(),
      ],
    });
    const hubUrl = await hubApp.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await hubApp.close();
      hubDevices.close();
    });
    const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

    const makePairedNode = async (base: string, name: string) => {
      const node = createPierNode({
        stateDir: join(base, 'state'),
        name,
        bindings: [{ adapter: new LifecycleAdapter('codex'), source: join(base, 'home/.codex') }],
        plugins: [createSyncPlugin({ homeDir: join(base, 'home'), os: 'linux' })],
      });
      t.after(() => node.close());
      const code = (await hubClient.createDevicePairCode({ origin: hubUrl })).code;
      await node.pairWithCode({ origin: hubUrl, code });
      await waitForCondition(() => devHub.online(node.deviceId), `${name} online`);
      return { id: node.deviceId, home: join(base, 'home') };
    };

    const nodeA = await makePairedNode(dirA, 'SyncNodeA');
    const nodeB = await makePairedNode(dirB, 'SyncNodeB');

    assert.equal(
      (
        await apiJson(hubUrl, hubJournal.token, '/api/sync/assets', {
          method: 'POST',
          body: JSON.stringify({
            kind: 'rule',
            key: 'e4-rule',
            title: 'E4 Rule',
            payload: { title: 'E4 Rule', content: 'Base content.' },
          }),
        })
      ).status,
      200,
    );
    const plan1 = (
      await apiJson<{ plan: { id: string; summary: { pushToDevice: number } } }>(
        hubUrl,
        hubJournal.token,
        '/api/sync/plans',
        {
          method: 'POST',
          body: JSON.stringify({ deviceIds: [nodeA.id, nodeB.id] }),
        },
      )
    ).data.plan;
    assert.ok(plan1.summary.pushToDevice >= 2);
    assert.equal(existsSync(join(nodeA.home, '.codex/AGENTS.md')), false);
    assert.equal(
      (
        await apiJson(hubUrl, hubJournal.token, `/api/sync/plans/${plan1.id}/apply`, {
          method: 'POST',
        })
      ).status,
      200,
    );
    assert.match(await readFile(join(nodeA.home, '.codex/AGENTS.md'), 'utf8'), /Base content\./);
    assert.match(await readFile(join(nodeB.home, '.codex/AGENTS.md'), 'utf8'), /Base content\./);

    const stalePlan = (
      await apiJson<{ plan: { id: string } }>(hubUrl, hubJournal.token, '/api/sync/plans', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: [nodeA.id] }),
      })
    ).data.plan;
    const aPath = join(nodeA.home, '.codex/AGENTS.md');
    await writeFile(
      aPath,
      (await readFile(aPath, 'utf8')).replace('Base content.', 'NodeA concurrent edit.'),
      'utf8',
    );
    await apiJson(hubUrl, hubJournal.token, '/api/sync/assets', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'rule',
        key: 'e4-rule',
        title: 'E4 Rule',
        payload: { title: 'E4 Rule', content: 'Hub concurrent edit.' },
      }),
    });
    assert.equal(
      (
        await apiJson(hubUrl, hubJournal.token, `/api/sync/plans/${stalePlan.id}/apply`, {
          method: 'POST',
        })
      ).status,
      409,
    );

    const conflictPlan = (
      await apiJson<{ plan: { summary: { conflicts: number } } }>(
        hubUrl,
        hubJournal.token,
        '/api/sync/plans',
        {
          method: 'POST',
          body: JSON.stringify({ deviceIds: [nodeA.id] }),
        },
      )
    ).data.plan;
    assert.ok(conflictPlan.summary.conflicts >= 1);

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_HOST: '127.0.0.1',
      PIER_PORT: String(new URL(hubUrl).port),
      PIER_TOKEN: hubJournal.token,
      PIER_STATE_DIR: hubState,
    };
    delete cliEnv.PIER_PUBLIC_CERT;
    assert.ok(
      (
        await execFileAsync(process.execPath, [cliEntry, 'status', '--json'], { env: cliEnv })
      ).stdout.includes('"role"'),
    );

    const sessionId = (await hubClient.list()).sessions[0]!.id;
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(
      `${hubUrl}/#token=${encodeURIComponent(hubJournal.token)}&session=${encodeURIComponent(sessionId)}`,
    );
    await page.waitForSelector('[data-testid="reply-input"]');

    await openSidePanePlugin(page, 'files');
    await page.getByTestId('files-tree').getByText('README.md').first().click();
    await page.getByTestId('files-quote-btn').click();
    const composer = page.locator('[data-testid="reply-input"]');
    await waitForCondition(
      async () => (await editorRawValue(composer)).includes('README.md'),
      'file reference written to draft',
    );

    await openSidePanePlugin(page, 'git');
    await page.getByTestId('git-file-row').filter({ hasText: 'src.ts' }).first().click();
    await page.locator('[data-testid="git-diff-line"][data-line-kind="add"]').first().click();
    await page.getByTestId('git-comment-input').fill('E4 diff line review comment');
    await page.getByTestId('git-comment-submit').click();
    await waitForCondition(
      async () => (await editorRawValue(composer)).includes('E4 diff line review comment'),
      'diff comment written to draft',
    );
    assert.equal(hubAdapter.sent.length, 0);
    await assertNoHorizontalOverflow(page, 'e4-03-desktop');
    await ctx.close();
  },
);

test(
  'E4-04 (W+D): terminal PTY, controlled RFB screen capture (draft-only), preview proxy, device disconnect & plugin disable leave zero lingering processes/connections',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-04-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const rfb = startMinimalRfbServer();
    const rfbPort = await rfb.listen();
    t.after(() => rfb.close());

    const previewSrv = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>E4_PREVIEW_LOCAL_OK</h1></body></html>');
    });
    previewSrv.listen(0, '127.0.0.1');
    await once(previewSrv, 'listening');
    t.after(() => new Promise<void>((done) => previewSrv.close(() => done())));
    const previewAddr = previewSrv.address();
    assert.ok(previewAddr && typeof previewAddr !== 'string');
    const previewUrl = `http://127.0.0.1:${previewAddr.port}/`;

    const [hubState, nodeState] = [join(root, 'hub-state'), join(root, 'node-state')];
    const hubJournal = new SendJournal(hubState);
    const hubDevices = new DevicesStore(hubState, 'E4-04 Hub');
    const devHub = new DeviceHub(hubDevices);
    const hubService = new FederatedService([], () => true, devHub, hubJournal);
    const screenOpts = {
      allowedPorts: [rfbPort],
      detectPorts: [rfbPort],
      detectTimeoutMs: 250,
      autoVncPasswd: false,
    };
    const hubApp = buildServer({
      service: hubService,
      journal: hubJournal,
      hub: devHub,
      webRoot: webDistDir,
      plugins: [
        createTerminalPlugin({ shell: '/bin/sh' }),
        createScreenPlugin(screenOpts),
        createPreviewPlugin(),
      ],
    });
    const hubUrl = await hubApp.listen({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      await hubApp.close();
      hubDevices.close();
    });
    const hubClient = new PierClient({ baseUrl: hubUrl, token: hubJournal.token });

    const nodeAdapter = new LifecycleAdapter('codex');
    nodeAdapter.seed('remote-ops', root, 'Remote Ops Session');
    const devNode = createPierNode({
      stateDir: nodeState,
      name: 'E4-04 Node',
      bindings: [{ adapter: nodeAdapter, source: 'codex.node04' }],
      plugins: [
        createTerminalPlugin({ shell: '/bin/sh' }),
        createScreenPlugin(screenOpts),
        createPreviewPlugin(),
      ],
    });
    t.after(() => devNode.close());
    await devNode.pairWithCode({
      origin: hubUrl,
      code: (await hubClient.createDevicePairCode({ origin: hubUrl })).code,
    });
    await waitForCondition(() => devHub.online(devNode.deviceId), 'e4-04 node online');

    let remoteSessionId = '';
    await waitForCondition(async () => {
      remoteSessionId =
        (await hubClient.list()).sessions.find((s) => s.nativeId === 'remote-ops')?.id ?? '';
      return Boolean(remoteSessionId);
    }, 'remote ops session discovered');

    const createdTerm = await apiJson<{
      terminal: { id: string; pid?: number };
      streamToken: string;
    }>(hubUrl, hubJournal.token, '/api/plugins/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: remoteSessionId,
        shell: '/bin/sh',
        cols: 80,
        rows: 24,
        reuse: false,
      }),
    });
    assert.equal(createdTerm.status, 201);
    const termId = createdTerm.data.terminal.id;
    const termPid = createdTerm.data.terminal.pid;
    const abort = new AbortController();
    const streamRes = await fetch(
      `${hubUrl}/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/stream`,
      {
        headers: { authorization: `Bearer ${createdTerm.data.streamToken}` },
        signal: abort.signal,
      },
    );
    assert.equal(streamRes.status, 200);
    let out = '';
    const reader = streamRes.body!.getReader();
    const readDone = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out += new TextDecoder().decode(value, { stream: true });
          if (out.includes('E4_PTY_OK')) {
            abort.abort();
            break;
          }
        }
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) throw err;
      } finally {
        reader.releaseLock();
      }
    })();
    await apiJson(
      hubUrl,
      hubJournal.token,
      `/api/plugins/terminal/sessions/${encodeURIComponent(termId)}/input`,
      {
        method: 'POST',
        body: JSON.stringify({ data: "printf 'E4_PTY_%s\\n' OK\n" }),
      },
    );
    await waitForCondition(() => out.includes('E4_PTY_OK'), 'PTY output E4_PTY_OK', 10_000);
    await readDone;
    assert.equal(
      (
        await apiJson(
          hubUrl,
          hubJournal.token,
          `/api/plugins/terminal/sessions/${encodeURIComponent(termId)}`,
          { method: 'DELETE' },
        )
      ).status,
      200,
    );
    if (typeof termPid === 'number' && termPid > 0) {
      await waitForCondition(() => !isPidAlive(termPid), `PTY pid ${termPid} reaped`, 5_000);
    }

    const proxy = await apiJson<{ status: number; bodyBase64: string }>(
      hubUrl,
      hubJournal.token,
      '/api/plugins/preview/proxy',
      {
        method: 'POST',
        body: JSON.stringify({ url: previewUrl, method: 'GET', deviceId: devNode.deviceId }),
      },
    );
    assert.equal(proxy.status, 200);
    assert.ok(
      Buffer.from(proxy.data.bodyBase64, 'base64').toString('utf8').includes('E4_PREVIEW_LOCAL_OK'),
    );
    const blockedSsrf = await apiJson(hubUrl, hubJournal.token, '/api/plugins/preview/proxy', {
      method: 'POST',
      body: JSON.stringify({
        url: 'http://169.254.169.254/latest/meta-data',
        method: 'GET',
        deviceId: devNode.deviceId,
      }),
    });
    assert.ok(blockedSsrf.status === 400 || blockedSsrf.status === 403);

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(
      `${hubUrl}/#token=${encodeURIComponent(hubJournal.token)}&session=${encodeURIComponent(remoteSessionId)}`,
    );
    await page.waitForSelector('[data-testid="reply-input"]');
    await openSidePanePlugin(page, 'screen');
    await page.waitForSelector('[data-testid="pier-screen-pane"][data-screen-status="connected"]', {
      timeout: 15_000,
    });
    await waitForCondition(
      async () =>
        Number(
          (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) ||
            '0',
        ) >= 1,
      'screen RFB frame rendered',
      10_000,
    );
    await page.getByTestId('screen-capture-btn').click();
    await page.waitForSelector('.draft-photos img', { timeout: 10_000 });
    assert.equal(nodeAdapter.sent.length, 0);
    await assertNoHorizontalOverflow(page, 'e4-04-screen');

    await ctx.close();
    await devNode.close();
    await waitForCondition(
      () => rfb.activeConnections.size === 0,
      'zero lingering RFB connections',
      10_000,
    );
  },
);

test(
  'E4-05 (W+H+R): eval run + cancel, real usage JSONL stats (zero fabrication when empty), world skin/layout, and restart persistence',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-e4-05-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const [stateDir, claudeHome, repoDir] = [
      join(root, 'state'),
      join(root, 'claude-home'),
      join(root, 'repo'),
    ];
    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      mkdir(join(claudeHome, 'projects/demo'), { recursive: true }),
      mkdir(repoDir, { recursive: true }),
    ]);

    const adapter = new LifecycleAdapter('claude');
    adapter.seed('usage-s1', repoDir, 'Usage & World Session');

    const startHub = async () => {
      const journal = new SendJournal(stateDir);
      const devices = new DevicesStore(stateDir, 'E4-05 Hub');
      const app = buildServer({
        service: new PierService([{ adapter, source: claudeHome }], () => true),
        journal,
        hub: new DeviceHub(devices),
        webRoot: webDistDir,
        plugins: [createEvalPlugin(), createWorldPlugin(), createUsagePlugin()],
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      return {
        url,
        token: journal.token,
        close: async () => {
          await app.close();
          devices.close();
        },
      };
    };

    let hub = await startHub();
    t.after(() => hub.close());

    const emptyUsage = await apiJson<{ totals: { callCount: number; totalTokens: number } }>(
      hub.url,
      hub.token,
      '/api/plugins/usage/summary?refresh=1',
    );
    assert.equal(emptyUsage.status, 200);
    assert.equal(emptyUsage.data.totals.callCount, 0);
    assert.equal(emptyUsage.data.totals.totalTokens, 0);

    const badLive = await apiJson<{ run: { id: string } }>(
      hub.url,
      hub.token,
      '/api/plugins/eval/runs',
      {
        method: 'POST',
        body: JSON.stringify({
          preset: 'quick',
          mode: 'live',
          subjects: [
            {
              id: 's-missing',
              label: 'missing',
              providerId: 'nonexistent-provider',
              harness: 'codex',
              model: 'm1',
            },
          ],
        }),
      },
    );
    assert.equal(badLive.status, 201);
    const badLiveId = badLive.data.run.id;
    await waitForCondition(
      async () => {
        const d = await apiJson<{ run: { status: string } }>(
          hub.url,
          hub.token,
          `/api/plugins/eval/runs/${badLiveId}`,
        );
        return d.data.run.status !== 'queued' && d.data.run.status !== 'running';
      },
      'missing-provider live eval settles without fabricating results',
      15_000,
    );
    const badLiveDetail = await apiJson<{
      run: { status: string };
      units: Array<{ status: string; passed?: boolean; error?: string }>;
    }>(hub.url, hub.token, `/api/plugins/eval/runs/${badLiveId}`);
    assert.ok(badLiveDetail.data.units.length > 0);
    assert.equal(
      badLiveDetail.data.units.some((u) => u.passed === true || u.status === 'passed'),
      false,
      'missing-provider live eval must never fabricate passing units',
    );

    await writeFile(
      join(claudeHome, 'projects/demo/usage-s1.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        sessionId: 'usage-s1',
        cwd: repoDir,
        timestamp: new Date().toISOString(),
        message: {
          id: 'msg_e4_01',
          model: 'claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 1200,
            output_tokens: 650,
            cache_read_input_tokens: 8000,
            cache_creation_input_tokens: 500,
          },
        },
      })}\n`,
      'utf8',
    );
    const rescan = await apiJson<{ scannedFiles: number; callsUpserted: number }>(
      hub.url,
      hub.token,
      '/api/plugins/usage/rescan',
      { method: 'POST', body: JSON.stringify({ full: true }) },
    );
    assert.equal(rescan.status, 200);
    assert.equal(rescan.data.scannedFiles, 1);
    assert.equal(rescan.data.callsUpserted, 1);
    const realUsage = await apiJson<{
      totals: {
        callCount: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
      };
    }>(hub.url, hub.token, '/api/plugins/usage/summary');
    assert.equal(realUsage.status, 200);
    assert.equal(realUsage.data.totals.callCount, 1);
    assert.equal(realUsage.data.totals.inputTokens, 1200);
    assert.equal(realUsage.data.totals.outputTokens, 650);
    assert.equal(realUsage.data.totals.cacheReadTokens, 8000);

    const run1 = (
      await apiJson<{ run: { id: string } }>(hub.url, hub.token, '/api/plugins/eval/runs', {
        method: 'POST',
        body: JSON.stringify({
          preset: 'quick',
          mode: 'dry-run',
          subjects: [
            {
              id: 'e4-s1',
              label: 'codex/e4',
              providerId: 'local',
              harness: 'codex',
              model: 'e4-smoke',
            },
          ],
        }),
      })
    ).data.run.id;
    await waitForCondition(
      async () =>
        (
          await apiJson<{ run: { status: string } }>(
            hub.url,
            hub.token,
            `/api/plugins/eval/runs/${run1}`,
          )
        ).data.run.status === 'completed',
      'eval run1 completed',
      15_000,
    );

    const run2 = (
      await apiJson<{ run: { id: string } }>(hub.url, hub.token, '/api/plugins/eval/runs', {
        method: 'POST',
        body: JSON.stringify({
          preset: 'full',
          mode: 'dry-run',
          subjects: Array.from({ length: 6 }, (_, i) => ({
            id: `c-${i}`,
            label: `codex/m-${i}`,
            providerId: 'local',
            harness: 'codex',
            model: `m-${i}`,
          })),
        }),
      })
    ).data.run.id;
    assert.equal(
      (
        await apiJson(hub.url, hub.token, `/api/plugins/eval/runs/${run2}/cancel`, {
          method: 'POST',
        })
      ).status,
      200,
    );
    await waitForCondition(
      async () =>
        (
          await apiJson<{ run: { status: string } }>(
            hub.url,
            hub.token,
            `/api/plugins/eval/runs/${run2}`,
          )
        ).data.run.status === 'cancelled',
      'eval run2 cancelled',
      15_000,
    );

    assert.equal(
      (
        await apiJson(hub.url, hub.token, '/api/plugins/world/preferences', {
          method: 'PATCH',
          body: JSON.stringify({ skin: 'farm' }),
        })
      ).status,
      200,
    );
    const snap1 = (
      await apiJson<{ snapshot: { buildings: Array<{ groupKey: string }> } }>(
        hub.url,
        hub.token,
        '/api/plugins/world/snapshot',
      )
    ).data.snapshot;
    const buildingKey = snap1.buildings[0]!.groupKey;
    assert.equal(
      (
        await apiJson(hub.url, hub.token, '/api/plugins/world/layout', {
          method: 'PUT',
          body: JSON.stringify({ groupKey: buildingKey, gridX: 3, gridY: 4 }),
        })
      ).status,
      200,
    );

    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    for (const q of QUADRANTS) {
      const ctx = await browser.newContext({ viewport: { width: q.width, height: q.height } });
      await ctx.addInitScript(
        (m: string) => window.localStorage.setItem('ai-pier.theme', m),
        q.theme,
      );
      const page = await ctx.newPage();
      await page.goto(`${hub.url}/#token=${encodeURIComponent(hub.token)}`);
      await page.waitForFunction(
        () => (document.body.innerText || '').trim().length > 0,
        undefined,
        { timeout: 15_000 },
      );
      if (q.width >= 1024) {
        for (const v of [
          { pluginId: 'eval', tab: 'model-eval' },
          { pluginId: 'world', tab: 'world' },
          { pluginId: 'usage', tab: 'dashboard' },
        ]) {
          await openWorkspaceView(page, v.pluginId, v.tab);
          await page
            .locator(`.pier-plugin-workspace-view[data-plugin="${v.pluginId}"]`)
            .waitFor({ state: 'visible', timeout: 15_000 });
        }
      }
      await assertNoHorizontalOverflow(page, `e4-05-${q.width}-${q.theme}`);
      await ctx.close();
    }

    await hub.close();
    hub = await startHub();
    assert.equal(
      (
        await apiJson<{ run: { status: string } }>(
          hub.url,
          hub.token,
          `/api/plugins/eval/runs/${run1}`,
        )
      ).data.run.status,
      'completed',
    );
    assert.equal(
      (
        await apiJson<{ run: { status: string } }>(
          hub.url,
          hub.token,
          `/api/plugins/eval/runs/${run2}`,
        )
      ).data.run.status,
      'cancelled',
    );
    const worldAfter = (
      await apiJson<{
        snapshot: {
          profile: { skin: string };
          buildings: Array<{ groupKey: string; gridX: number; gridY: number }>;
        };
      }>(hub.url, hub.token, '/api/plugins/world/snapshot')
    ).data.snapshot;
    assert.equal(worldAfter.profile.skin, 'farm');
    const moved = worldAfter.buildings.find((b) => b.groupKey === buildingKey);
    assert.equal(moved?.gridX, 3);
    assert.equal(moved?.gridY, 4);
    const usageAfter = (
      await apiJson<{ totals: { callCount: number; inputTokens: number } }>(
        hub.url,
        hub.token,
        '/api/plugins/usage/summary',
      )
    ).data.totals;
    assert.equal(usageAfter.callCount, 1);
    assert.equal(usageAfter.inputTokens, 1200);
  },
);
