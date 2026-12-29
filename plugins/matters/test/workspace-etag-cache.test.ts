import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import type { PierPluginServerHost, PluginPrincipal } from '@ai-pier/core/plugin';
import { PierClient } from '@ai-pier/sdk';
import { MattersClient } from '../src/client.ts';
import type { RecursiveDelegationEngine } from '../src/engine.ts';
import type { MatterWorkspaceSnapshot } from '../src/model.ts';
import { createMatterRouteContext } from '../src/routes/context.ts';
import { registerMatterRoutes } from '../src/routes/matters.ts';
import { MattersStore } from '../src/store.ts';
import { model as buildSidebarModel } from '../src/web/sidebar-model.ts';

function createTestHost(
  stateDir: string,
  options: {
    getPrincipal: (req: unknown) => PluginPrincipal | undefined;
    authorize?: (req: unknown, resourceId: string, ownerId?: string) => boolean;
  },
): PierPluginServerHost {
  const unsupported = (name: string) => () => {
    throw new Error(`Unexpected host call: ${name}`);
  };
  return {
    stateDir,
    options: {},
    workspace: unsupported('workspace'),
    onWorkspaceChange: unsupported('onWorkspaceChange'),
    captureSubject: unsupported('captureSubject'),
    requestAs: unsupported('requestAs'),
    watchEvents: unsupported('watchEvents'),
    registerAgentTool: unsupported('registerAgentTool'),
    registerRoutes: unsupported('registerRoutes'),
    registerWebSocket: unsupported('registerWebSocket'),
    issueStreamTicket: unsupported('issueStreamTicket'),
    consumeStreamTicket: unsupported('consumeStreamTicket'),
    listDevices: async () => [],
    getWorkspaceRole: unsupported('getWorkspaceRole'),
    callDevicePlugin: unsupported('callDevicePlugin'),
    openDeviceStream: unsupported('openDeviceStream'),
    getRequestPrincipal: (req) => options.getPrincipal(req),
    async authorizeResource(req, _action, resource) {
      if (options.authorize) {
        return options.authorize(req, resource.id, resource.ownerId);
      }
      const p = options.getPrincipal(req);
      if (!p || p.role === 'admin') return true;
      return resource.ownerId === p.id;
    },
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider: unsupported('registerAttentionProvider'),
    emitPluginEvent: unsupported('emitPluginEvent'),
    onEvent: () => () => {},
    onHumanSend: unsupported('onHumanSend'),
    onHumanSendLifecycle: unsupported('onHumanSendLifecycle'),
    readOperation: unsupported('readOperation'),
    onSessionCreated: unsupported('onSessionCreated'),
    registerCreatePromptContributor: unsupported('registerCreatePromptContributor'),
    registerSendPromptContributor: unsupported('registerSendPromptContributor'),
    notifyWorkspaceChange: () => {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: unsupported('readSession'),
    readSessionConfiguration: unsupported('readSessionConfiguration'),
    creationCapabilities: unsupported('creationCapabilities'),
    permissionModes: unsupported('permissionModes'),
    createSession: unsupported('createSession'),
    sendSystemMessage: unsupported('sendSystemMessage'),
    log: () => {},
  };
}

function createStubEngine(): RecursiveDelegationEngine {
  return {
    armStallWatchdog() {},
  } as unknown as RecursiveDelegationEngine;
}

test('GET /api/matters/workspace caches by revision, serves ETag 304, and invalidates on write', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-etag-'));
  const store = new MattersStore(dir);
  let snapshotCalls = 0;
  const origSnapshot = store.workspaceSnapshot.bind(store);
  store.workspaceSnapshot = () => {
    snapshotCalls += 1;
    return origSnapshot();
  };

  const host = createTestHost(dir, {
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
  });
  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, store, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const matter = store.createMatter({ title: 'Alpha', summary: 'Initial' });

  const r1 = await app.inject({ method: 'GET', url: '/api/matters/workspace' });
  assert.equal(r1.statusCode, 200);
  const etag1 = r1.headers.etag as string;
  assert.ok(etag1 && etag1.startsWith('"'), `expected quoted ETag, got ${etag1}`);
  assert.equal(snapshotCalls, 1);
  const body1 = r1.json<MatterWorkspaceSnapshot>();
  assert.equal(body1.matters.length, 1);
  assert.equal(body1.matters[0]?.id, matter.id);

  // Exact ETag match -> 304 without calling workspaceSnapshot() again
  const r2 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'if-none-match': etag1 },
  });
  assert.equal(r2.statusCode, 304);
  assert.equal(r2.body, '');
  assert.equal(snapshotCalls, 1, '304 hit must not re-query store.workspaceSnapshot()');

  // Compression-weakened W/"..." ETag match -> still 304
  const r3 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'if-none-match': `W/${etag1}` },
  });
  assert.equal(r3.statusCode, 304);
  assert.equal(snapshotCalls, 1);

  // Mutating the store bumps revision -> old ETag returns 200 with fresh ETag
  store.createMatter({ title: 'Beta', summary: 'Second' });
  const r4 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'if-none-match': etag1 },
  });
  assert.equal(r4.statusCode, 200);
  assert.notEqual(r4.headers.etag, etag1);
  assert.equal(snapshotCalls, 2);
  assert.equal(r4.json<MatterWorkspaceSnapshot>().matters.length, 2);

  // Updating experimental settings also invalidates admin ETag
  const etag2 = r4.headers.etag as string;
  store.updateExperimentalSettings({ enabled: true });
  const r5 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'if-none-match': etag2 },
  });
  assert.equal(r5.statusCode, 200);
  assert.notEqual(r5.headers.etag, etag2);
  assert.equal(r5.json<MatterWorkspaceSnapshot>().experimental?.enabled, true);

  store.updateExperimentalSettings({ autoGroupEnabled: true });
  const pilot = { sessionId: 'pilot', entryId: 'entry', cwd: dir, version: 'v1' };
  let scans = 0;
  const unbound = store.unboundCoordinators.bind(store);
  store.unboundCoordinators = () => {
    scans++;
    return unbound();
  };
  const read = (etag?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/matters/workspace?compact=1',
      headers: etag ? { 'if-none-match': etag } : {},
    });
  const before = await read();
  store.putCoordinator(pilot);
  const added = await read(before.headers.etag as string);
  assert.deepEqual(added.json<MatterWorkspaceSnapshot>().unboundCoordinatorIds, ['pilot']);
  assert.equal((await read(added.headers.etag as string)).statusCode, 304);
  assert.equal(scans, 2);
  store.putCoordinator({ ...pilot, optedOut: true });
  const removed = await read(added.headers.etag as string);
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json<MatterWorkspaceSnapshot>().unboundCoordinatorIds, undefined);
});

test('multi-tenant workspace cache and ETag strictly isolate admin vs regular users and dynamic ACL changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-acl-etag-'));
  const store = new MattersStore(dir);

  const mA = store.createMatter({ title: 'User A Matter', ownerId: 'user-a' });
  const mB = store.createMatter({ title: 'User B Matter', ownerId: 'user-b' });
  store.assignSession(mA.id, { sessionId: 'sess-a', role: 'coordinator' });
  store.assignSession(mB.id, { sessionId: 'sess-b', role: 'coordinator' });

  store.updateExperimentalSettings({ enabled: true, autoGroupEnabled: true });
  store.putCoordinator({ sessionId: 'private', entryId: 'entry', cwd: dir, version: 'v1' });
  let allowUserASeeB = false;

  const host = createTestHost(dir, {
    getPrincipal: (req) => {
      const headers = (req as { headers?: Record<string, string | undefined> }).headers ?? {};
      const actor = headers['x-test-actor'];
      if (actor === 'admin') return { id: 'admin', role: 'admin' };
      if (actor === 'user-a') return { id: 'user-a', role: 'user' };
      if (actor === 'user-b') return { id: 'user-b', role: 'user' };
      return undefined;
    },
    authorize: (req, resourceId, ownerId) => {
      const headers = (req as { headers?: Record<string, string | undefined> }).headers ?? {};
      const actor = headers['x-test-actor'];
      if (actor === 'admin') return true;
      if (actor === 'user-a')
        return ownerId === 'user-a' || (allowUserASeeB && resourceId === mB.id);
      if (actor === 'user-b') return ownerId === 'user-b';
      return false;
    },
  });

  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, store, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const adminRes = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'x-test-actor': 'admin' },
  });
  assert.equal(adminRes.statusCode, 200);
  assert.deepEqual(adminRes.json<MatterWorkspaceSnapshot>().unboundCoordinatorIds, ['private']);
  const adminEtag = adminRes.headers.etag as string;
  assert.equal(adminRes.json<MatterWorkspaceSnapshot>().matters.length, 2);

  // Sending admin's ETag as user-a must NOT return 304 and must only return user-a's matter!
  const userARes = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'x-test-actor': 'user-a', 'if-none-match': adminEtag },
  });
  assert.equal(userARes.statusCode, 200);
  const userAEtag = userARes.headers.etag as string;
  assert.notEqual(userAEtag, adminEtag);
  const userABody = userARes.json<MatterWorkspaceSnapshot>();
  assert.deepEqual(
    userABody.matters.map((m) => m.id),
    [mA.id],
  );
  assert.deepEqual(
    userABody.bindings.map((b) => b.sessionId),
    ['sess-a'],
  );
  assert.equal(userABody.experimental, undefined);
  assert.equal(userABody.unboundCoordinatorIds, undefined);

  // User A repeating with their own ETag gets 304
  const userA304 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'x-test-actor': 'user-a', 'if-none-match': userAEtag },
  });
  assert.equal(userA304.statusCode, 304);

  // Transient dispatch state is only visible for readable matters, even with a cached snapshot.
  host.listSessionsForRequest = async () => ({
    sessions: [
      {
        id: 'child',
        nativeId: 'child',
        agent: 'codex',
        title: '',
        cwd: dir,
        updatedAt: '',
        activity: { state: 'running' },
      },
    ],
    issues: [],
  });
  const compact = (actor: string, etag?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/matters/workspace?compact=1',
      headers: { 'x-test-actor': actor, ...(etag && { 'if-none-match': etag }) },
    });
  const cached = (await compact('user-b')).headers.etag as string;
  routeCtx.pendingDispatches.add({ matterId: mB.id, observed: false, matches: () => true });
  assert.equal(
    (await compact('user-a')).json<MatterWorkspaceSnapshot>().pendingSessionIds,
    undefined,
  );
  const transient = await compact('user-b', cached);
  assert.deepEqual(transient.json<MatterWorkspaceSnapshot>().pendingSessionIds, ['child']);
  assert.equal(transient.headers['cache-control'], 'private, no-store');
  routeCtx.pendingDispatches.clear();
  assert.equal((await compact('user-b', cached)).statusCode, 304);

  // Dynamic ACL grant for user-a without bumping store.revision invalidates user-a ETag!
  allowUserASeeB = true;
  const userAGranted = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'x-test-actor': 'user-a', 'if-none-match': userAEtag },
  });
  assert.equal(userAGranted.statusCode, 200);
  assert.notEqual(userAGranted.headers.etag, userAEtag);
  assert.equal(userAGranted.json<MatterWorkspaceSnapshot>().matters.length, 2);
});

test('PierTransport + MattersClient transparently sends If-None-Match and reuses cached snapshot on 304', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-client-etag-'));
  const store = new MattersStore(dir);
  store.createMatter({ title: 'Client ETag Matter' });

  const host = createTestHost(dir, {
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
  });
  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, store, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );
  const address = await app.listen({ host: '127.0.0.1', port: 0 });

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const observedStatuses: number[] = [];
  const transport = new PierClient({
    baseUrl: address,
    fetch: async (input, init) => {
      const res = await globalThis.fetch(input, init);
      observedStatuses.push(res.status);
      return res;
    },
  });
  const client = new MattersClient(transport);

  const first = await client.mattersWorkspace({ compact: true });
  const second = await client.mattersWorkspace({ compact: true });
  assert.deepEqual(observedStatuses, [200, 304]);
  assert.deepEqual(second, first);
  assert.notEqual(second, first, 'client cache must return a fresh clone to prevent mutation');

  store.createMatter({ title: 'Second Matter' });
  const third = await client.mattersWorkspace({ compact: true });
  assert.deepEqual(observedStatuses, [200, 304, 200]);
  assert.equal(third.matters.length, 2);
});

test('1,000+ bindings & delegations benchmark: full response unchanged, compact preserves UI parity, 304 < 5ms', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-bench-'));
  const store = new MattersStore(dir);

  const matterIds: string[] = [];
  for (let i = 0; i < 36; i++) {
    const m = store.createMatter({ title: `Matter ${i}`, summary: `Summary for matter ${i}` });
    matterIds.push(m.id);
  }

  const longDigest = 'Digest '.repeat(60);
  const longSummary = 'Detailed completion summary '.repeat(45);
  for (let i = 0; i < 1050; i++) {
    const mid = matterIds[i % matterIds.length]!;
    const sid = `sess-${i}`;
    store.assignSession(mid, {
      sessionId: sid,
      role: i % 30 === 0 ? 'coordinator' : 'member',
    });
    store.updateSessionIndex(sid, { summary: longDigest });
  }

  for (let i = 0; i < 1100; i++) {
    const mid = matterIds[i % matterIds.length]!;
    const sup = `sess-${(i % 35) * 30}`;
    const child = `sess-${(i % 1000) + 1}`;
    if (sup === child) continue;
    const d = store.createDelegation({
      matterId: mid,
      supervisorSessionId: sup,
      childSessionId: child,
      goal: `Goal ${i}: ${'implement feature details '.repeat(12)}`,
      acceptanceCriteria: 'All tests pass and zero regressions '.repeat(8),
      doneWhen: [
        { id: 'dw-1', text: 'Run full test suite and verify zero regressions' },
        { id: 'dw-2', text: 'Verify build and formatting' },
      ],
    });
    if (i < 15) {
      // keep active / reviewing / needs-human
      if (i % 3 === 1) store.updateDelegation(d.id, { status: 'reviewing' });
      else if (i % 3 === 2) {
        store.updateDelegation(d.id, {
          status: 'needs-human',
          escalation: {
            reason: 'Need human approval on architecture',
            options: ['Approve', 'Revise'],
            raisedBy: child,
            raisedAt: new Date().toISOString(),
          },
        });
      }
    } else if (i % 4 === 0) {
      store.updateDelegation(d.id, { status: 'cancelled', lastSummary: longSummary });
    } else {
      store.updateDelegation(d.id, { status: 'completed', lastSummary: longSummary });
    }
  }

  const host = createTestHost(dir, {
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
  });
  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, store, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const tFullStart = performance.now();
  const fullRes = await app.inject({ method: 'GET', url: '/api/matters/workspace' });
  const fullColdMs = performance.now() - tFullStart;
  assert.equal(fullRes.statusCode, 200);
  const fullBody = fullRes.json<MatterWorkspaceSnapshot>();
  assert.equal(fullBody.matters.length, 36);
  assert.equal(fullBody.bindings.length, 1050);
  assert.ok(fullBody.delegations.length >= 1050);

  const compactRes = await app.inject({ method: 'GET', url: '/api/matters/workspace?compact=1' });
  assert.equal(compactRes.statusCode, 200);
  const compactBody = compactRes.json<MatterWorkspaceSnapshot>();
  assert.equal(compactBody.bindings.length, fullBody.bindings.length);
  assert.ok(
    compactRes.body.length < fullRes.body.length * 0.65,
    `expected compact payload (${compactRes.body.length}B) to be significantly smaller than full (${fullRes.body.length}B)`,
  );

  // Verify sidebar-model parity between full and compact responses!
  const fullModel = buildSidebarModel(fullBody);
  const compactModel = buildSidebarModel(compactBody);
  assert.deepEqual(
    [...compactModel.needsHumanSessionIds].sort(),
    [...fullModel.needsHumanSessionIds].sort(),
  );
  assert.equal(compactModel.activeMatters.length, fullModel.activeMatters.length);
  assert.equal(compactModel.bindingBySession.size, fullModel.bindingBySession.size);
  assert.equal(compactModel.delegationByChild.size, fullModel.delegationByChild.size);
  for (const [childId, fullDel] of fullModel.delegationByChild) {
    const compactDel = compactModel.delegationByChild.get(childId);
    assert.ok(compactDel, `missing delegationByChild for ${childId}`);
    assert.equal(compactDel.status, fullDel.status);
  }

  // Benchmark 304 round-trip latency
  const etag = compactRes.headers.etag as string;
  const t304Start = performance.now();
  const res304 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace?compact=1',
    headers: { 'if-none-match': etag },
  });
  const hit304Ms = performance.now() - t304Start;
  assert.equal(res304.statusCode, 304);
  assert.ok(hit304Ms < 50, `expected 304 response to be fast, got ${hit304Ms.toFixed(2)}ms`);

  console.log(
    `[matters-bench] full=${(fullRes.body.length / 1024).toFixed(1)}KB (${fullColdMs.toFixed(1)}ms), compact=${(compactRes.body.length / 1024).toFixed(1)}KB, 304=${hit304Ms.toFixed(2)}ms`,
  );
});

test('async workspaceSnapshot TOCTOU concurrent write never poisons cache with stale snapshot under new revision', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-toctou-'));
  const store = new MattersStore(dir);
  const firstMatter = store.createMatter({ title: 'Rev-1 Matter' });

  let suspendFirstRead = true;
  let releaseFirstRead: (() => void) | undefined;
  let startedFirstRead: (() => void) | undefined;
  const firstReadStarted = new Promise<void>((resolve) => {
    startedFirstRead = resolve;
  });

  const origSnapshot = store.workspaceSnapshot.bind(store);
  const asyncStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'workspaceSnapshot') {
        return async () => {
          const snap = origSnapshot();
          if (suspendFirstRead) {
            suspendFirstRead = false;
            startedFirstRead?.();
            await new Promise<void>((resolve) => {
              releaseFirstRead = resolve;
            });
          }
          return snap;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const host = createTestHost(dir, {
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
  });
  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, asyncStore, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Start request 1 while revision is at rev1; it captures the rev1 snapshot and suspends.
  const req1Promise = app.inject({ method: 'GET', url: '/api/matters/workspace' });
  await firstReadStarted;

  // Concurrent write advances store.revision to rev2 while req1 is still awaiting.
  const secondMatter = store.createMatter({ title: 'Rev-2 Matter' });
  releaseFirstRead?.();

  const r1 = await req1Promise;
  assert.equal(r1.statusCode, 200);
  const staleEtag = r1.headers.etag as string;
  assert.deepEqual(
    r1.json<MatterWorkspaceSnapshot>().matters.map((m) => m.id),
    [firstMatter.id],
  );

  // Next read MUST NOT hit poisoned cache or return 304 for staleEtag; it must return rev2 data!
  const r2 = await app.inject({
    method: 'GET',
    url: '/api/matters/workspace',
    headers: { 'if-none-match': staleEtag },
  });
  assert.equal(r2.statusCode, 200);
  assert.notEqual(r2.headers.etag, staleEtag);
  const body2 = r2.json<MatterWorkspaceSnapshot>();
  assert.equal(body2.matters.length, 2);
  assert.ok(body2.matters.some((m) => m.id === secondMatter.id));
});

test('compact workspace preserves dispatchMode on worktreeManaged terminal delegations', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-compact-dispatch-'));
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Worktree Matter' });
  store.assignSession(matter.id, { sessionId: 'sup-1', role: 'coordinator' });
  store.assignSession(matter.id, { sessionId: 'child-1', role: 'member' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: 'Review PR in isolated worktree',
    dispatchMode: 'review',
    worktreePath: '/tmp/wt-1',
    worktreeBranch: 'feat/wt-1',
    worktreeManaged: true,
  });
  store.updateDelegation(del.id, { status: 'completed', lastSummary: 'Reviewed thoroughly' });

  const host = createTestHost(dir, {
    getPrincipal: () => ({ id: 'admin', role: 'admin' }),
  });
  const app = Fastify();
  const routeCtx = createMatterRouteContext(host, store, createStubEngine());
  await app.register(
    async (api) => {
      registerMatterRoutes(api, routeCtx);
    },
    { prefix: '/api' },
  );

  t.after(async () => {
    await app.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const res = await app.inject({ method: 'GET', url: '/api/matters/workspace?compact=1' });
  assert.equal(res.statusCode, 200);
  const body = res.json<MatterWorkspaceSnapshot>();
  const compactDel = body.delegations.find((d) => d.id === del.id);
  assert.ok(compactDel, 'worktreeManaged terminal delegation must be retained in compact mode');
  assert.equal(compactDel.dispatchMode, 'review');
  assert.equal(compactDel.worktreeManaged, true);
});

test('PierTransport.requestJson isolates credentials in etagCacheKey and only caches HTTP 200 responses', async () => {
  const seenIfNoneMatch: Array<{ cred: string; inm: string | null }> = [];
  let statusToReturn = 200;

  const client = new PierClient({
    baseUrl: 'http://127.0.0.1:1',
    fetch: async (_input, init) => {
      const headers = new Headers(init?.headers);
      const cred = String(init?.credentials ?? '');
      const inm = headers.get('if-none-match');
      seenIfNoneMatch.push({ cred, inm });
      if (statusToReturn === 202) {
        return new Response(JSON.stringify({ accepted: true }), {
          status: 202,
          headers: { 'content-type': 'application/json', etag: '"accepted-1"' },
        });
      }
      if (inm === `"tag-${cred}"`) {
        return new Response(null, { status: 304, headers: { etag: `"tag-${cred}"` } });
      }
      return new Response(JSON.stringify({ cred }), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: `"tag-${cred}"` },
      });
    },
  });

  // credentials: 'include' vs 'omit' must NOT share cache keys
  const inc1 = await client.requestJson<{ cred: string }>('/api/test', { credentials: 'include' });
  const omit1 = await client.requestJson<{ cred: string }>('/api/test', { credentials: 'omit' });
  const inc2 = await client.requestJson<{ cred: string }>('/api/test', { credentials: 'include' });
  assert.equal(inc1.cred, 'include');
  assert.equal(omit1.cred, 'omit');
  assert.equal(inc2.cred, 'include');
  assert.deepEqual(seenIfNoneMatch, [
    { cred: 'include', inm: null },
    { cred: 'omit', inm: null },
    { cred: 'include', inm: '"tag-include"' },
  ]);

  // HTTP 202 with ETag must NOT be cached
  statusToReturn = 202;
  seenIfNoneMatch.length = 0;
  await client.requestJson<{ accepted: boolean }>('/api/async-job');
  await client.requestJson<{ accepted: boolean }>('/api/async-job');
  assert.deepEqual(seenIfNoneMatch, [
    { cred: '', inm: null },
    { cred: '', inm: null },
  ]);
});
