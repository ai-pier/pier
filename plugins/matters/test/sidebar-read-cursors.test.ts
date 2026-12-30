import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierEvent, Session } from '@ai-pier/core';
import type { PierWebPluginHost, PierWebState } from '@ai-pier/core/plugin';
import type { MatterWorkspaceSnapshot } from '../src/model.ts';
import { isCoordinatorUnread } from '../src/web/sidebar-model.ts';
import { createSidebarReadCursors } from '../src/web/sidebar-read-cursors.ts';
import { createSidebarScope } from '../src/web/sidebar-scope.ts';
import { COORD_READ_STORAGE_KEY } from '../src/web/sidebar-storage.ts';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeSession(id: string, updatedAt: string): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt,
    activity: { state: 'idle' },
  };
}

function makeWorkspace(bindings: MatterWorkspaceSnapshot['bindings']): MatterWorkspaceSnapshot {
  const now = '2026-12-26T09:00:00.000Z';
  const policy = { defaultMaxAutoRounds: 5, autoWakeSupervisors: true };
  return {
    enabled: true,
    revision: 1,
    matters: [
      {
        id: 'm-1',
        title: 'Matter 1',
        summary: '',
        status: 'active',
        parentId: null,
        policy,
        createdAt: now,
        updatedAt: now,
      },
    ],
    bindings,
    delegations: [],
    memoryCounts: {},
  };
}

interface RecordedRequest {
  path: string;
  method: string;
  body?: unknown;
}

function createFakeHost(options: {
  initialState: PierWebState;
  onRequest?: (req: RecordedRequest) => Promise<unknown> | unknown;
}) {
  let state = options.initialState;
  const stateListeners = new Set<() => void>();
  const eventListeners = new Set<(event: PierEvent) => void>();
  const requests: RecordedRequest[] = [];
  let invalidations = 0;

  const host = {
    getState: () => state,
    subscribe(listener: () => void) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    onEvent(listener: (event: PierEvent) => void) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      const rec: RecordedRequest = {
        path,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      requests.push(rec);
      if (options.onRequest) return (await options.onRequest(rec)) as T;
      return { cursors: {}, updated: {} } as T;
    },
    invalidate() {
      invalidations += 1;
    },
  } as unknown as PierWebPluginHost;

  return {
    host,
    requests,
    get invalidations() {
      return invalidations;
    },
    get eventListenerCount() {
      return eventListeners.size;
    },
    setState(patch: Partial<PierWebState>) {
      state = { ...state, ...patch };
      for (const listener of [...stateListeners]) listener();
    },
    emitEvent(event: PierEvent) {
      for (const listener of [...eventListeners]) listener(event);
    },
  };
}

function withMockStorage<T>(initial: Record<string, string>, fn: () => Promise<T> | T): Promise<T> {
  const storage = new Map<string, string>(Object.entries(initial));
  const prevWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    },
  });
  return Promise.resolve(fn()).finally(() => {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
  });
}

test('SSE session.read_cursors.updated clears unread dot immediately and unsubscribes on dispose', async () => {
  await withMockStorage(
    { [COORD_READ_STORAGE_KEY]: JSON.stringify({ 's-lead': '2026-12-26T09:00:00.000Z' }) },
    async () => {
      const binding: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      };
      const workspace = makeWorkspace([binding]);
      const fake = createFakeHost({
        initialState: {
          sessions: [makeSession('s-lead', '2026-12-26T09:10:00.000Z')],
          devices: [],
          runtimes: [],
        },
        onRequest: () => ({ cursors: { 's-lead': '2026-12-26T09:00:00.000Z' } }),
      });

      const cursors = createSidebarReadCursors(fake.host, () => workspace);
      await flushMicrotasks();

      assert.equal(isCoordinatorUnread(binding, cursors.coordReadAt), true);
      const beforeInv = fake.invalidations;
      const beforeVer = cursors.coordReadVersion;

      fake.emitEvent({
        cursor: 0,
        type: 'session.read_cursors.updated',
        sessionId: 's-lead',
        agent: 'pier',
        source: 'snapshot',
        observedAt: '2026-12-26T09:11:00.000Z',
        payload: {
          principalId: 'admin',
          cursors: { 's-lead': '2026-12-26T09:11:00.000Z' },
        },
      });

      assert.equal(cursors.coordReadAt['s-lead'], '2026-12-26T09:11:00.000Z');
      assert.equal(isCoordinatorUnread(binding, cursors.coordReadAt), false);
      assert.equal(cursors.coordReadVersion, beforeVer + 1);
      assert.equal(fake.invalidations, beforeInv + 1);

      // Dispose must unsubscribe SSE listener so subsequent events are ignored
      cursors.dispose();
      assert.equal(fake.eventListenerCount, 0);
      const afterDisposeInv = fake.invalidations;
      fake.emitEvent({
        cursor: 0,
        type: 'session.read_cursors.updated',
        sessionId: 's-lead',
        agent: 'pier',
        source: 'snapshot',
        observedAt: '2026-12-26T09:15:00.000Z',
        payload: { cursors: { 's-lead': '2026-12-26T09:15:00.000Z' } },
      });
      assert.equal(fake.invalidations, afterDisposeInv);
      assert.equal(cursors.coordReadAt['s-lead'], '2026-12-26T09:11:00.000Z');
    },
  );
});

test('mount GET /api/sessions/read-cursors merges monotonic max and clears remotely read blue dot', async () => {
  await withMockStorage(
    { [COORD_READ_STORAGE_KEY]: JSON.stringify({ 's-lead': '2026-12-26T09:00:00.000Z' }) },
    async () => {
      const binding: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      };
      const workspace = makeWorkspace([binding]);
      const fake = createFakeHost({
        initialState: {
          sessions: [makeSession('s-lead', '2026-12-26T09:10:00.000Z')],
          devices: [],
          runtimes: [],
        },
        onRequest: (req) => {
          if (req.method === 'GET') {
            return { cursors: { 's-lead': '2026-12-26T09:12:00.000Z' } };
          }
          return { cursors: {}, updated: {} };
        },
      });

      const cursors = createSidebarReadCursors(fake.host, () => workspace);
      await flushMicrotasks();

      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0]!.method, 'GET');
      assert.ok(fake.requests[0]!.path.startsWith('/api/sessions/read-cursors'));
      assert.equal(cursors.coordReadAt['s-lead'], '2026-12-26T09:12:00.000Z');
      assert.equal(isCoordinatorUnread(binding, cursors.coordReadAt), false);
      assert.ok(fake.invalidations >= 1);
      cursors.dispose();
    },
  );
});

test('clicking unread coordinator posts read-cursors once with skew-safe readAt, while baseline init never storms POSTs', async () => {
  await withMockStorage(
    { [COORD_READ_STORAGE_KEY]: JSON.stringify({ 's-lead-1': '2026-12-26T09:00:00.000Z' }) },
    async () => {
      const b1: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead-1',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:30.000Z', // 30s ahead of local clock to test skew protection
      };
      const b2: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead-2',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:05:00.000Z',
        lastReplyAt: '2026-12-26T09:05:00.000Z',
      };
      const workspace = makeWorkspace([b1, b2]);
      const fake = createFakeHost({
        initialState: {
          sessions: [
            makeSession('s-lead-1', '2026-12-26T09:10:30.000Z'),
            makeSession('s-lead-2', '2026-12-26T09:05:00.000Z'),
          ],
          devices: [],
          runtimes: [],
        },
        onRequest: (req) => {
          if (req.method === 'POST') {
            const payload = req.body as { sessionIds: string[]; readAt: string };
            return {
              cursors: { [payload.sessionIds[0]!]: payload.readAt },
              updated: { [payload.sessionIds[0]!]: payload.readAt },
            };
          }
          return { cursors: { 's-lead-1': '2026-12-26T09:00:00.000Z' } };
        },
      });

      const cursors = createSidebarReadCursors(fake.host, () => workspace, {
        now: () => Date.parse('2026-12-26T09:10:00.000Z'),
      });
      await flushMicrotasks();

      // Passive sync initializes baseline for s-lead-2 without sending any POST write storm.
      cursors.syncCoordReadCursors();
      await flushMicrotasks();
      assert.equal(cursors.coordReadAt['s-lead-2'], '2026-12-26T09:05:00.000Z');
      assert.equal(fake.requests.filter((r) => r.method === 'POST').length, 0);

      // Explicitly clicking unread s-lead-1 posts once anchored to server reply watermark.
      cursors.markCoordinatorRead('s-lead-1');
      cursors.markCoordinatorRead('s-lead-1'); // duplicate click must dedupe
      await flushMicrotasks();

      const posts = fake.requests.filter((r) => r.method === 'POST');
      assert.equal(posts.length, 1);
      assert.equal(posts[0]!.path, '/api/sessions/read-cursors');
      assert.deepEqual(posts[0]!.body, {
        sessionIds: ['s-lead-1'],
        readAt: '2026-12-26T09:10:30.000Z',
        seenThrough: '2026-12-26T09:10:30.000Z',
      });
      assert.equal(isCoordinatorUnread(b1, cursors.coordReadAt), false);
      cursors.dispose();
    },
  );
});

test('disconnected state skips server calls and server errors fail safely without throwing', async () => {
  await withMockStorage(
    { [COORD_READ_STORAGE_KEY]: JSON.stringify({ 's-lead': '2026-12-26T09:00:00.000Z' }) },
    async () => {
      const binding: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      };
      const workspace = makeWorkspace([binding]);
      const fake = createFakeHost({
        initialState: {
          sessions: [makeSession('s-lead', '2026-12-26T09:10:00.000Z')],
          devices: [],
          runtimes: [],
          disconnected: true,
        },
        onRequest: () => {
          throw new Error('network down');
        },
      });

      const cursors = createSidebarReadCursors(fake.host, () => workspace);
      cursors.markCoordinatorRead('s-lead');
      await flushMicrotasks();
      assert.equal(fake.requests.length, 0);

      // Reconnecting with a failing endpoint must not throw unhandled rejections
      fake.setState({ disconnected: false });
      cursors.refreshFromServer();
      await flushMicrotasks();
      assert.equal(fake.requests.length, 1);
      cursors.dispose();
    },
  );
});

test('R1 P0-1: empty-cache cold start preserves older server readAt (unread dot) even when workspace arrives before GET', async () => {
  await withMockStorage({}, async () => {
    let resolveInitialGet!: (value: { cursors: Record<string, string> }) => void;
    let getCount = 0;
    const bindingUnread: MatterWorkspaceSnapshot['bindings'][number] = {
      sessionId: 's-remote-unread',
      matterId: 'm-1',
      role: 'coordinator',
      contextMode: 'collaborate',
      workState: 'active',
      joinedAt: '2026-12-26T08:00:00.000Z',
      updatedAt: '2026-12-26T09:10:00.000Z',
      lastReplyAt: '2026-12-26T09:10:00.000Z',
    };
    const bindingLegacy: MatterWorkspaceSnapshot['bindings'][number] = {
      sessionId: 's-legacy-no-cursor',
      matterId: 'm-1',
      role: 'coordinator',
      contextMode: 'collaborate',
      workState: 'active',
      joinedAt: '2026-12-26T08:00:00.000Z',
      updatedAt: '2026-12-26T09:05:00.000Z',
      lastReplyAt: '2026-12-26T09:05:00.000Z',
    };
    const workspace = makeWorkspace([bindingUnread, bindingLegacy]);
    const fake = createFakeHost({
      initialState: {
        sessions: [
          makeSession('s-remote-unread', '2026-12-26T09:10:00.000Z'),
          makeSession('s-legacy-no-cursor', '2026-12-26T09:05:00.000Z'),
        ],
        devices: [],
        runtimes: [],
      },
      onRequest: (req) => {
        if (req.method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return new Promise((resolve) => {
              resolveInitialGet = resolve;
            });
          }
          return { cursors: { 's-remote-new': '2026-12-26T09:00:00.000Z' } };
        }
        return { cursors: {}, updated: {} };
      },
    });

    const cursors = createSidebarReadCursors(fake.host, () => workspace);
    // Workspace arrives and triggers syncCoordReadCursors BEFORE GET /api/sessions/read-cursors resolves.
    assert.equal(cursors.syncCoordReadCursors(), false);
    assert.equal(cursors.coordReadAt['s-remote-unread'], undefined);
    assert.equal(cursors.coordReadAt['s-legacy-no-cursor'], undefined);

    // Authoritative server response arrives with older readAt (< lastReplyAt) for s-remote-unread
    // and no record for s-legacy-no-cursor.
    resolveInitialGet({ cursors: { 's-remote-unread': '2026-12-26T09:00:00.000Z' } });
    await flushMicrotasks();

    assert.equal(cursors.coordReadAt['s-remote-unread'], '2026-12-26T09:00:00.000Z');
    assert.equal(isCoordinatorUnread(bindingUnread, cursors.coordReadAt), true);
    // Legacy coordinator with no server record gets local baseline without flashing or POST storm.
    assert.equal(cursors.coordReadAt['s-legacy-no-cursor'], '2026-12-26T09:05:00.000Z');
    assert.equal(isCoordinatorUnread(bindingLegacy, cursors.coordReadAt), false);
    assert.equal(fake.requests.filter((r) => r.method === 'POST').length, 0);

    // Cross-device newly discovered coordinator: even if a synthetic baseline was created first,
    // an authoritative older server cursor from refresh must overwrite it instead of max-swallowing.
    const bindingNew: MatterWorkspaceSnapshot['bindings'][number] = {
      sessionId: 's-remote-new',
      matterId: 'm-1',
      role: 'coordinator',
      contextMode: 'collaborate',
      workState: 'active',
      joinedAt: '2026-12-26T08:00:00.000Z',
      updatedAt: '2026-12-26T09:20:00.000Z',
      lastReplyAt: '2026-12-26T09:20:00.000Z',
    };
    workspace.bindings = [...workspace.bindings, bindingNew];
    cursors.syncCoordReadCursors();
    assert.equal(cursors.coordReadAt['s-remote-new'], '2026-12-26T09:20:00.000Z');

    cursors.refreshFromServer();
    await flushMicrotasks();
    assert.equal(cursors.coordReadAt['s-remote-new'], '2026-12-26T09:00:00.000Z');
    assert.equal(isCoordinatorUnread(bindingNew, cursors.coordReadAt), true);
    cursors.dispose();
  });
});

test('R1 P0-2: consoleActive=false prevents background auto-read on selected coordinator; returning to consoleActive=true flushes POST', async () => {
  await withMockStorage(
    { [COORD_READ_STORAGE_KEY]: JSON.stringify({ 's-lead': '2026-12-26T09:00:00.000Z' }) },
    async () => {
      let binding: MatterWorkspaceSnapshot['bindings'][number] = {
        sessionId: 's-lead',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:00:00.000Z',
        lastReplyAt: '2026-12-26T09:00:00.000Z',
      };
      let workspace = makeWorkspace([binding]);
      const fake = createFakeHost({
        initialState: {
          sessions: [makeSession('s-lead', '2026-12-26T09:00:00.000Z')],
          selectedSessionId: 's-lead',
          consoleActive: false,
          devices: [],
          runtimes: [],
        },
        onRequest: (req) => {
          if (req.method === 'GET') {
            return { cursors: { 's-lead': '2026-12-26T09:00:00.000Z' } };
          }
          const payload = req.body as { sessionIds: string[]; readAt: string };
          return {
            cursors: { [payload.sessionIds[0]!]: payload.readAt },
            updated: { [payload.sessionIds[0]!]: payload.readAt },
          };
        },
      });

      const scope = createSidebarScope(
        fake.host,
        () => workspace,
        () => {},
        { now: () => Date.parse('2026-12-26T09:12:00.000Z') },
      );
      await flushMicrotasks();

      // While user is inside a fullscreen plugin view (consoleActive: false), selected coordinator receives a new reply.
      binding = {
        ...binding,
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      };
      workspace = makeWorkspace([binding]);
      fake.setState({ sessions: [makeSession('s-lead', '2026-12-26T09:10:00.000Z')] });
      await flushMicrotasks();

      assert.equal(isCoordinatorUnread(binding, scope.coordReadAt), true);
      assert.equal(fake.requests.filter((r) => r.method === 'POST').length, 0);

      // Returning to console (consoleActive: true) triggers host.subscribe -> auto-reads and POSTs cursor.
      fake.setState({ consoleActive: true });
      await flushMicrotasks();

      const posts = fake.requests.filter((r) => r.method === 'POST');
      assert.equal(posts.length, 1);
      assert.deepEqual(posts[0]!.body, {
        sessionIds: ['s-lead'],
        readAt: '2026-12-26T09:10:00.000Z',
        seenThrough: '2026-12-26T09:10:00.000Z',
      });
      assert.equal(isCoordinatorUnread(binding, scope.coordReadAt), false);
      scope.dispose();
    },
  );
});

test('R1 P2-1 & P2-2: refreshFromServer batches >500 coordinators and ignores stale out-of-order responses', async () => {
  await withMockStorage({}, async () => {
    const count = 600;
    const bindings: MatterWorkspaceSnapshot['bindings'] = [];
    const sessions: Session[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `s-coord-${String(i).padStart(4, '0')}`;
      bindings.push({
        sessionId: id,
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      });
      sessions.push(makeSession(id, '2026-12-26T09:10:00.000Z'));
    }
    const workspace = makeWorkspace(bindings);
    const getBatches: string[][] = [];
    const fake = createFakeHost({
      initialState: { sessions, devices: [], runtimes: [] },
      onRequest: (req) => {
        if (req.method === 'GET') {
          const url = new URL(req.path, 'http://localhost');
          const ids = (url.searchParams.get('sessionIds') ?? '').split(',').filter(Boolean);
          getBatches.push(ids);
          const cursors: Record<string, string> = {};
          for (const id of ids) cursors[id] = '2026-12-26T09:15:00.000Z';
          return { cursors };
        }
        return { cursors: {}, updated: {} };
      },
    });

    const cursors = createSidebarReadCursors(fake.host, () => workspace);
    await flushMicrotasks();

    assert.ok(getBatches.length >= 2, `expected chunked GET requests, got ${getBatches.length}`);
    assert.equal(
      getBatches.reduce((sum, batch) => sum + batch.length, 0),
      count,
    );
    assert.equal(cursors.coordReadAt['s-coord-0000'], '2026-12-26T09:15:00.000Z');
    assert.equal(cursors.coordReadAt['s-coord-0599'], '2026-12-26T09:15:00.000Z');
    cursors.dispose();

    // P2-1 stale sequence guard: an older in-flight GET resolving after a newer GET must be ignored
    let resolveStale!: (value: { cursors: Record<string, string> }) => void;
    let callNum = 0;
    const staleFake = createFakeHost({
      initialState: {
        sessions: [makeSession('s-race', '2026-12-26T09:10:00.000Z')],
        devices: [],
        runtimes: [],
      },
      onRequest: () => {
        callNum += 1;
        if (callNum === 1) {
          return new Promise((resolve) => {
            resolveStale = resolve;
          });
        }
        return { cursors: { 's-race': '2026-12-26T09:05:00.000Z' } };
      },
    });
    const raceWs = makeWorkspace([
      {
        sessionId: 's-race',
        matterId: 'm-1',
        role: 'coordinator',
        contextMode: 'collaborate',
        workState: 'active',
        joinedAt: '2026-12-26T08:00:00.000Z',
        updatedAt: '2026-12-26T09:10:00.000Z',
        lastReplyAt: '2026-12-26T09:10:00.000Z',
      },
    ]);
    const raceCursors = createSidebarReadCursors(staleFake.host, () => raceWs);
    raceCursors.refreshFromServer(); // seq 2 supersedes seq 1
    await flushMicrotasks();
    assert.equal(raceCursors.coordReadAt['s-race'], '2026-12-26T09:05:00.000Z');

    // Now seq 1 resolves late with a different value -> must be dropped by fetchSeq !== seq
    resolveStale({ cursors: { 's-race': '2026-12-26T09:59:00.000Z' } });
    await flushMicrotasks();
    assert.equal(raceCursors.coordReadAt['s-race'], '2026-12-26T09:05:00.000Z');
    raceCursors.dispose();
  });
});
