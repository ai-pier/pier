import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  type Adapter,
  type CatalogScan,
  type NativeSession,
  type ToolBody,
  type ToolBodyRef,
} from '@ai-pier/core';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginServerHost,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { NativeObserver } from '../src/observer.ts';
import { buildServer } from '../src/server.ts';

function silentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    trace() {},
    child() {
      return this;
    },
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 2_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.ok(await predicate(), message);
}

test('NativeObserver.hintSession immediately publishes newly created unindexed session into local_catalog', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observer-hint-'));
  const store = new EventStore(dir);
  const existing: NativeSession = {
    nativeId: 'existing-1',
    title: 'Existing Indexed',
    cwd: dir,
    updatedAt: '2026-12-29T00:00:00.000Z',
    activity: { state: 'idle' },
  };
  let newlyCreated: NativeSession | undefined;
  let listCalls = 0;

  const adapter: Adapter = {
    agent: 'codex',
    async list(_reportIssue, scan?: CatalogScan) {
      listCalls += 1;
      // Indexed scan deliberately omits the brand-new unindexed session.
      if (scan === 'indexed') return [existing];
      return newlyCreated ? [existing, newlyCreated] : [existing];
    },
    async lookup(nativeId: string) {
      if (nativeId === existing.nativeId) return existing;
      if (newlyCreated && nativeId === newlyCreated.nativeId) return newlyCreated;
      throw new PierError('session_not_found', 'missing', 404);
    },
    async read(nativeId: string) {
      const session =
        nativeId === existing.nativeId
          ? existing
          : newlyCreated && nativeId === newlyCreated.nativeId
            ? newlyCreated
            : undefined;
      if (!session) throw new PierError('session_not_found', 'missing', 404);
      return { session, access: { mode: 'reply' as const }, messages: [] };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  const service = new PierService([{ source: '/codex-hint', adapter }], ({ cwd }) => cwd === dir);
  const sourcePrefix = service.runtimeRoots()[0]!.sourcePrefix;
  // Long polling interval (60s) proves hintSession wakes immediately instead of waiting for periodic scan.
  const observer = new NativeObserver(store, service, silentLog(), 60_000);
  t.after(async () => {
    await observer.close();
    await service.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  observer.start();
  await waitUntil(
    () => (store.catalogAfter(0)?.list.sessions.length ?? 0) === 1,
    'initial scan should publish existing session',
  );
  const revBefore = store.catalogAfter(0)!.revision;
  const listCallsBefore = listCalls;

  newlyCreated = {
    nativeId: 'fresh-unindexed-1',
    title: 'Fresh Coordinator',
    cwd: dir,
    updatedAt: '2026-12-29T00:01:00.000Z',
    activity: { state: 'running' },
  };
  const publicId = `${sourcePrefix}.${newlyCreated.nativeId}`;
  observer.hintSession(publicId);

  await waitUntil(
    () => store.catalogAfter(0)?.list.sessions.some((s) => s.id === publicId) === true,
    'hintSession must immediately upsert newly created session into local_catalog',
    1_500,
  );
  const after = store.catalogAfter(0)!;
  assert.ok(after.revision > revBefore, 'catalog revision must advance on hintSession upsert');
  assert.equal(
    listCalls,
    listCallsBefore,
    'direct O(1) lookupSessionSummary should publish without needing a full cross-adapter list scan',
  );
  assert.equal(store.known(publicId), true, 'new session must be marked known in observed');
});

test('create.ts, workspace.ts, and plugin host.createSession immediately wake observer, and host.readToolBody proxies service.readToolBody', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-create-wake-toolbody-'));
  const created = new Map<string, NativeSession>();
  const toolBodyCalls: Array<{ nativeId: string; ref: ToolBodyRef }> = [];
  const sampleToolBody: ToolBody = {
    command: { text: 'git status --short', title: 'Check status' },
    input: '{"cwd":"/tmp/work"}',
    output: 'M apps/daemon/src/observer.ts',
  };

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async create(cwd, text) {
      const nativeId = randomUUID();
      created.set(nativeId, {
        nativeId,
        title: text.slice(0, 32),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'running' },
      });
      return { nativeId };
    },
    async list(_reportIssue, scan?: CatalogScan) {
      // Simulate indexed lag: indexed scan returns empty so only direct hint upsert can surface new sessions fast.
      if (scan === 'indexed') return [];
      return [...created.values()];
    },
    async lookup(nativeId: string) {
      const found = created.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return found;
    },
    async read(nativeId: string) {
      const found = created.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      return { session: found, access: { mode: 'reply' as const }, messages: [] };
    },
    async readToolBody(nativeId: string, ref: ToolBodyRef) {
      const found = created.get(nativeId);
      if (!found) throw new PierError('session_not_found', 'missing', 404);
      toolBodyCalls.push({ nativeId, ref });
      return { source: found, body: sampleToolBody };
    },
    async send(nativeId: string) {
      return { nativeId };
    },
  };

  let capturedHost: PierPluginServerHost | undefined;
  const probePlugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: 'probe-host-api',
    name: 'Probe Host API',
    server(host) {
      capturedHost = host;
    },
  };

  const journal = new SendJournal(join(dir, 'state'));
  const service = new PierService([{ source: '/codex-server', adapter }], ({ cwd }) => cwd === dir);
  const app = buildServer({ journal, service, plugins: [probePlugin] });
  t.after(async () => {
    await app.close();
    await service.close();
    await rm(dir, { recursive: true, force: true });
  });
  await app.ready();
  assert.ok(capturedHost, 'plugin server hook should receive PierPluginServerHost');
  assert.equal(typeof capturedHost.readToolBody, 'function');

  const authHeaders = { authorization: `Bearer ${journal.token}` };
  const listSessionIds = async (): Promise<string[]> => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions', headers: authHeaders });
    assert.equal(res.statusCode, 200);
    const body = res.json<{ sessions: Array<{ id: string }> }>();
    return body.sessions.map((s) => s.id);
  };

  // 1. POST /api/sessions (create.ts)
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: authHeaders,
    payload: {
      agent: 'codex',
      cwd: dir,
      text: 'from create route',
      requestId: randomUUID(),
    },
  });
  assert.equal(createRes.statusCode, 200);
  const createdViaCreate = createRes.json<{ sessionId?: string }>().sessionId!;
  assert.ok(createdViaCreate);
  await waitUntil(
    async () => (await listSessionIds()).includes(createdViaCreate),
    'POST /api/sessions must immediately publish new session via observer.hintSession',
    1_500,
  );

  // 2. POST /api/workspace/sessions (workspace.ts)
  const devicesRes = await app.inject({
    method: 'GET',
    url: '/api/workspace/devices',
    headers: authHeaders,
  });
  assert.equal(devicesRes.statusCode, 200);
  const localDeviceId = devicesRes.json<{ devices: Array<{ id: string }> }>().devices[0]!.id;
  const wsRes = await app.inject({
    method: 'POST',
    url: '/api/workspace/sessions',
    headers: authHeaders,
    payload: {
      deviceId: localDeviceId,
      agent: 'codex',
      cwd: dir,
      text: 'from workspace route',
      requestId: randomUUID(),
    },
  });
  assert.equal(wsRes.statusCode, 200);
  const createdViaWorkspace = wsRes.json<{ sessionId?: string }>().sessionId!;
  assert.ok(createdViaWorkspace);
  await waitUntil(
    async () => (await listSessionIds()).includes(createdViaWorkspace),
    'POST /api/workspace/sessions must immediately publish new session via observer.hintSession',
    1_500,
  );

  // 3. host.createSession (plugin-bindings.ts)
  const pluginReceipt = await capturedHost.createSession({
    agent: 'codex',
    cwd: dir,
    text: 'from plugin host.createSession',
    requestId: randomUUID(),
  });
  const createdViaPlugin = pluginReceipt.sessionId!;
  assert.ok(createdViaPlugin);
  await waitUntil(
    async () => (await listSessionIds()).includes(createdViaPlugin),
    'plugin host.createSession must immediately publish new session via observer.hintSession',
    1_500,
  );

  // 4. host.readToolBody proxies to service.readToolBody and returns full ToolBody
  const ref: ToolBodyRef = { turnId: 'turn-1', itemId: 'tool-1', revision: 'rev-1' };
  const body = await capturedHost.readToolBody!(createdViaPlugin, ref);
  assert.deepEqual(body, sampleToolBody);
  assert.equal(toolBodyCalls.length, 1);
  assert.deepEqual(toolBodyCalls[0]!.ref, ref);

  // Errors propagate cleanly without silent swallowing.
  const sourcePrefix = service.runtimeRoots()[0]!.sourcePrefix;
  await assert.rejects(
    () => capturedHost!.readToolBody!(`${sourcePrefix}.non-existent-id`, ref),
    (err: unknown) => err instanceof PierError && err.code === 'session_not_found',
  );
});
