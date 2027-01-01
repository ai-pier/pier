import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  formatGroupLogicalTarget,
  type Adapter,
  type Message,
  type NativeSession,
  type Receipt,
  type SessionGroupDissolvedContext,
} from '../packages/core/src/index.ts';
import type { PierPlugin, PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { PierHubStorage, SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import { SessionGroupService } from '../apps/daemon/src/session-groups/logical-target.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';
import { PostgresMattersStore } from '../plugins/matters/src/store-postgres.ts';
import { executeCoordinatorHandover } from '../plugins/matters/src/handover.ts';

interface HarnessRuntime {
  sessions: Map<string, NativeSession>;
  messages: Map<string, Message[]>;
  sentCalls: Array<{ nativeId: string; text: string; requestId?: string }>;
  onBeforeRead?: (nativeId: string) => Promise<void> | void;
  onBeforeSend?: (nativeId: string, text: string) => Promise<void> | void;
  onBeforeCreate?: () => Promise<void> | void;
}

function createRuntime(cwd: string, ids = ['sess-a', 'sess-b', 'sess-c']): HarnessRuntime {
  const now = new Date().toISOString();
  const sessions = new Map<string, NativeSession>();
  const messages = new Map<string, Message[]>();
  for (const nativeId of ids) {
    sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: now,
      activity: { state: 'idle' },
    });
    messages.set(nativeId, [
      { id: `init-${nativeId}`, role: 'assistant', text: `Ready ${nativeId}` },
    ]);
  }
  return { sessions, messages, sentCalls: [] };
}

function createMockAdapter(
  agent: string,
  ownedIds: readonly string[],
  rt: HarnessRuntime,
): Adapter {
  const owned = new Set(ownedIds);
  const lookup = async (nativeId: string) => {
    const found = rt.sessions.get(nativeId);
    if (!found) throw new PierError('session_not_found', `Missing ${nativeId}`, 404);
    return found;
  };
  return {
    agent,
    supportsPierMcp: true,
    async list() {
      return [...rt.sessions.values()].filter((s) => owned.has(s.nativeId));
    },
    lookup,
    async read(nativeId) {
      await rt.onBeforeRead?.(nativeId);
      const session = await lookup(nativeId);
      return {
        session,
        messages: rt.messages.get(nativeId) ?? [],
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, _settings, options): Promise<Receipt> {
      await rt.onBeforeCreate?.();
      const nativeId = `created-${randomUUID().slice(0, 8)}`;
      owned.add(nativeId);
      rt.sessions.set(nativeId, {
        nativeId,
        title: text.slice(0, 32),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      rt.messages.set(nativeId, [{ id: `u-${nativeId}`, role: 'user', text }]);
      return { nativeId, turnId: `turn-${nativeId}`, clientMessageId: options?.requestId };
    },
    async send(nativeId, text, _images, _settings, context): Promise<Receipt> {
      await rt.onBeforeSend?.(nativeId, text);
      const session = await lookup(nativeId);
      rt.sentCalls.push({ nativeId, text, requestId: context?.requestId });
      const list = rt.messages.get(nativeId) ?? [];
      list.push({ id: `u-${randomUUID()}`, role: 'user', text });
      rt.messages.set(nativeId, list);
      session.updatedAt = new Date().toISOString();
      return { nativeId, turnId: `turn-${randomUUID()}` };
    },
  };
}

function makePgliteExecutor(db: PGlite, onQuery?: (sql: string) => void): SqlExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      onQuery?.(sql);
      const result = await db.query(sql, params ? [...params] : undefined);
      return {
        rows: result.rows as TRow[],
        rowCount: result.affectedRows ?? result.rows.length,
      };
    },
  };
}

async function bootTestServer(opts: {
  driver: 'sqlite' | 'postgres';
  stateDir: string;
  pglite?: PGlite;
  onPgQuery?: (sql: string) => void;
  runtime: HarnessRuntime;
  policy?: HubAuthPolicy;
  plugins?: readonly PierPlugin[];
}) {
  const storage: PierHubStorage =
    opts.driver === 'sqlite'
      ? createSqliteHubStorage({ stateDir: opts.stateDir })
      : createPostgresHubStorage({
          stateDir: opts.stateDir,
          schema: 'pier_sg_f1',
          executor: makePgliteExecutor(opts.pglite!, opts.onPgQuery),
        });
  await storage.init();

  const service = new PierService(
    [
      {
        adapter: createMockAdapter('codex', [...opts.runtime.sessions.keys()], opts.runtime),
        label: 'Codex',
        source: 'codex-src',
      },
    ],
    () => true,
  );

  const app = buildServer({
    service,
    storage,
    journal: storage.journal,
    events: storage.events,
    eventBus: storage.eventBus,
    policy: opts.policy,
    plugins: opts.plugins ?? [],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const adminClient = new PierClient({ baseUrl, token: storage.journal.token });
  const sessions = (await adminClient.list()).sessions;
  const idByNative = new Map(sessions.map((s) => [s.nativeId, s.id]));
  const adminMatters = new MattersClient(adminClient);

  return {
    storage,
    app,
    baseUrl,
    token: storage.journal.token,
    adminClient,
    adminMatters,
    idByNative,
    close: () => app.close(),
  };
}

function startSseCollector(baseUrl: string, token: string, query = '') {
  const controller = new AbortController();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });

  const task = (async () => {
    const res = await fetch(`${baseUrl}/api/events${query}`, {
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${token}`,
      },
      signal: controller.signal,
    });
    assert.equal(res.status, 200, `SSE failed with ${res.status}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let currentEvent = 'message';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            if (raw) {
              const data = JSON.parse(raw) as Record<string, unknown>;
              if (currentEvent === 'ready' || currentEvent === 'reset') {
                readyResolve();
              } else {
                events.push({ event: currentEvent, data });
              }
            }
          } else if (line === '') {
            currentEvent = 'message';
          }
          idx = buf.indexOf('\n');
        }
      }
    } catch {
      /* aborted on close */
    }
  })();

  return {
    events,
    ready,
    async close() {
      controller.abort();
      await task;
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 4000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test('P0-1: SessionGroup create(activate)/switch/detach enforce Matters write authorization and reject MatterGrant bypass', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p0-1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bobToken = 'tok-bob-restricted';
  const aliceToken = 'tok-alice-owner';
  const grantCallerToken = 'tok-grant-carrier';

  let matterM1Id = '';
  let matterM2Id = '';

  const policy: HubAuthPolicy = {
    resolvePrincipal(req) {
      const auth = req.headers.authorization;
      if (auth === `Bearer ${bobToken}`) return { id: 'bob', role: 'user' };
      if (auth === `Bearer ${aliceToken}`) return { id: 'alice', role: 'user' };
      // Simulate a request that passes user principal resolution while also carrying a MatterGrant header
      if (req.headers['x-test-principal'] === 'alice-via-grant') {
        return { id: 'alice', role: 'user' };
      }
      return undefined;
    },
    authorizeSession(principal) {
      // Both bob and alice have reply permission on sessions A, B, C
      return principal.id === 'bob' || principal.id === 'alice';
    },
    authorizeResource(principal, action, ctx) {
      if (ctx.resourceType !== 'matter') return false;
      if (principal.id === 'alice') {
        // Alice can write M1, NOT M2
        return ctx.resourceId === matterM1Id && action === 'write';
      }
      // Bob has NO write permission on any matter
      return false;
    },
  };

  const runtime = createRuntime(dir);
  const h = await bootTestServer({
    driver: 'sqlite',
    stateDir: dir,
    runtime,
    policy,
    plugins: [createMattersPlugin()],
  });
  t.after(() => h.close());

  const A = h.idByNative.get('sess-a')!;
  const B = h.idByNative.get('sess-b')!;
  const C = h.idByNative.get('sess-c')!;

  const m1 = await h.adminMatters.createMatter({ title: 'Matter One', ownerId: 'alice' });
  const m2 = await h.adminMatters.createMatter({ title: 'Matter Two', ownerId: 'charlie' });
  matterM1Id = m1.id;
  matterM2Id = m2.id;

  await h.adminMatters.assignSessionMatter(m1.id, {
    sessionId: A,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await h.adminMatters.assignSessionMatter(m2.id, {
    sessionId: C,
    role: 'member',
    contextMode: 'collaborate',
  });

  // Issue a MatterGrant scoped to M2 (another matter)
  const issuedGrant = await h.adminClient.requestJson<{ token: string }>(
    `/api/matters/${m2.id}/grants`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'collaborate' }),
    },
  );
  assert.ok(issuedGrant.token);

  const bobClient = new PierClient({ baseUrl: h.baseUrl, token: bobToken });
  const aliceClient = new PierClient({ baseUrl: h.baseUrl, token: aliceToken });

  const coordinatorOf = async (matterId: string) =>
    (await h.adminMatters.getMatter(matterId)).members
      .filter((m) => m.role === 'coordinator')
      .map((m) => m.sessionId);

  // 1. Bob tries first-time createSessionGroup with activate: true (A -> B) -> MUST 403 and leave DB untouched
  await assert.rejects(
    () =>
      bobClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: B,
        activate: true,
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'matter_access_denied',
  );
  assert.equal((await h.adminClient.listSessionGroups()).groups.length, 0);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 2. Bob tries first-time createSessionGroup putting coordinator A as non-active member (source=B, target=A) -> MUST 403
  await assert.rejects(
    () =>
      bobClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: B,
        targetSessionId: A,
      }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'matter_access_denied',
  );
  assert.equal((await h.adminClient.listSessionGroups()).groups.length, 0);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 3. Admin creates group [A, B] (A active)
  const created = await h.adminClient.createSessionGroup({
    mode: 'link',
    sourceSessionId: A,
    targetSessionId: B,
  });
  const groupId = created.group.groupId;

  // 4. Bob tries switchActive A -> B -> MUST 403, group & M1 unchanged
  await assert.rejects(
    () => bobClient.switchSessionGroup(groupId, { toSessionId: B }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'matter_access_denied',
  );
  assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, A);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 5. Bob tries detaching active member A (which would promote B) -> MUST 403, group & M1 unchanged
  await assert.rejects(
    () => bobClient.detachSessionGroupMember(groupId, A),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'matter_access_denied',
  );
  assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, A);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 6. MatterGrant token (for M2) carried on switch request -> MUST 403 even if header principal is alice
  const grantSwitchRes = await fetch(`${h.baseUrl}/api/session-groups/${groupId}/switch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${issuedGrant.token}`,
      'x-test-principal': 'alice-via-grant',
    },
    body: JSON.stringify({ toSessionId: B }),
  });
  assert.equal(grantSwitchRes.status, 403);
  const grantErr = (await grantSwitchRes.json()) as { error?: { code?: string } };
  assert.equal(grantErr.error?.code, 'matter_access_denied');
  assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, A);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 7. Alice has write on M1, NOT on M2 (which owns C). Adding C and switching A -> C MUST 403!
  await h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: C });
  await assert.rejects(
    () => aliceClient.switchSessionGroup(groupId, { toSessionId: C }),
    (err: unknown) =>
      err instanceof PierClientError && err.status === 403 && err.code === 'matter_access_denied',
  );
  assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, A);
  assert.deepEqual(await coordinatorOf(m1.id), [A]);

  // 8. Alice has write on M1 and B is unbound -> switching A -> B succeeds and hands over M1 to B!
  const switched = await aliceClient.switchSessionGroup(groupId, { toSessionId: B });
  assert.equal(switched.group.activeSessionId, B);
  assert.deepEqual(await coordinatorOf(m1.id), [B]);
  void grantCallerToken;
});

test('P0-2: SessionGroup REST projection and SSE update/delete events isolate unauthorized members and principals', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p0-2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const userAToken = 'tok-user-a';
  const userNoneToken = 'tok-user-none';
  let sessionA = '';

  const policy: HubAuthPolicy = {
    resolvePrincipal(req) {
      const auth = req.headers.authorization;
      if (auth === `Bearer ${userAToken}`) return { id: 'user-a', role: 'user' };
      if (auth === `Bearer ${userNoneToken}`) return { id: 'user-none', role: 'user' };
      return undefined;
    },
    authorizeSession(principal, _action, ctx) {
      if (principal.id === 'user-a') return ctx.sessionId === sessionA;
      return false;
    },
  };

  const runtime = createRuntime(dir);
  const h = await bootTestServer({
    driver: 'sqlite',
    stateDir: dir,
    runtime,
    policy,
  });
  t.after(() => h.close());

  const A = h.idByNative.get('sess-a')!;
  const B = h.idByNative.get('sess-b')!;
  const C = h.idByNative.get('sess-c')!;
  sessionA = A;

  const userAClient = new PierClient({ baseUrl: h.baseUrl, token: userAToken });
  const userNoneClient = new PierClient({ baseUrl: h.baseUrl, token: userNoneToken });

  // Open real SSE connections for admin, userA (can read A only), and userNone (cannot read any)
  const adminSse = startSseCollector(h.baseUrl, h.token);
  const userASse = startSseCollector(h.baseUrl, userAToken);
  const userNoneSse = startSseCollector(h.baseUrl, userNoneToken);
  t.after(async () => {
    await Promise.all([adminSse.close(), userASse.close(), userNoneSse.close()]);
  });
  await Promise.all([adminSse.ready, userASse.ready, userNoneSse.ready]);

  // Admin creates group [A, B, C] (A active) and switches A -> B -> A to generate handoff history involving B
  const { group } = await h.adminClient.createSessionGroup({
    mode: 'link',
    sourceSessionId: A,
    targetSessionId: B,
  });
  const groupId = group.groupId;
  await h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: C });
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: B });
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: A });

  // REST list & detail as userA: MUST NOT leak B or C in memberSessionIds, members, or handoffHistory
  const listA = await userAClient.listSessionGroups();
  assert.equal(listA.groups.length, 1);
  assert.deepEqual(listA.groups[0]!.memberSessionIds, [A]);
  assert.deepEqual(
    listA.groups[0]!.members.map((m) => m.sessionId),
    [A],
  );
  assert.deepEqual(listA.groups[0]!.handoffHistory, []);
  const serializedListA = JSON.stringify(listA);
  assert.ok(!serializedListA.includes(B), 'list response must not leak unauthorized member B');
  assert.ok(!serializedListA.includes(C), 'list response must not leak unauthorized member C');

  const detailA = await userAClient.getSessionGroup(groupId);
  assert.deepEqual(detailA.memberSessionIds, [A]);
  assert.deepEqual(detailA.handoffHistory, []);
  assert.ok(!JSON.stringify(detailA).includes(B));
  assert.ok(!JSON.stringify(detailA).includes(C));

  // REST as userNone: list is empty, detail is 403
  assert.deepEqual((await userNoneClient.listSessionGroups()).groups, []);
  await assert.rejects(
    () => userNoneClient.getSessionGroup(groupId),
    (err: unknown) => err instanceof PierClientError && err.status === 403,
  );

  // SSE: userA should only see session_group.updated events where activeSessionId === A, NEVER B!
  await waitFor(
    () =>
      adminSse.events.filter((e) => e.data.type === 'session_group.updated').length >= 4 &&
      userASse.events.filter((e) => e.data.type === 'session_group.updated').length >= 3,
    'initial group updated SSE events',
  );
  const userAUpdated = userASse.events.filter((e) => e.data.type === 'session_group.updated');
  assert.ok(userAUpdated.length >= 3);
  for (const ev of userAUpdated) {
    assert.equal(ev.data.sessionId, A, 'userA must never receive activeSessionId !== A');
    assert.ok(!JSON.stringify(ev).includes(B), 'userA SSE event must not leak B');
    assert.ok(!JSON.stringify(ev).includes(C), 'userA SSE event must not leak C');
  }
  assert.equal(
    userNoneSse.events.filter((e) => e.data.type === 'session_group.updated').length,
    0,
    'userNone must receive 0 session_group.updated events',
  );

  // Switch active to B -> userA loses REST visibility too
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: B });
  assert.deepEqual((await userAClient.listSessionGroups()).groups, []);
  await assert.rejects(
    () => userAClient.getSessionGroup(groupId),
    (err: unknown) => err instanceof PierClientError && err.status === 403,
  );

  // Switch back to A, detach C, then detach A (dissolves group while previousActiveSessionId === A)
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: A });
  await h.adminClient.detachSessionGroupMember(groupId, C);
  await h.adminClient.detachSessionGroupMember(groupId, A);

  await waitFor(
    () =>
      adminSse.events.some((e) => e.data.type === 'session_group.deleted') &&
      userASse.events.some((e) => e.data.type === 'session_group.deleted'),
    'session_group.deleted SSE delivery to authorized subscribers',
  );
  // Give a brief tick to verify userNone still receives nothing
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(
    userNoneSse.events.filter((e) => e.data.type === 'session_group.deleted').length,
    0,
    'userNone must receive 0 session_group.deleted events',
  );
});

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] P1-1: read-only beforeSwitch, durable sync intent replay across restart, and onDissolved hook`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-p1-1-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const runtime = createRuntime(dir);
    let failBeforeSwitch = false;
    let failBeforeSwitchOnce = false;
    let failOnSwitchedOnce = false;
    const dissolvedEvents: SessionGroupDissolvedContext[] = [];

    const makeObserverPlugin = (): PierPlugin => ({
      protocolVersion: 1,
      id: 'test-sg-atomicity-observer',
      name: 'Test SG Atomicity Observer',
      server(host) {
        host.registerSessionGroupSwitchHook?.({
          beforeSwitch() {
            if (failBeforeSwitchOnce) {
              failBeforeSwitchOnce = false;
              throw new PierError(
                'transient_sg_sync_failure',
                'Simulated transient sync error',
                503,
              );
            }
            if (failBeforeSwitch) {
              throw new PierError('veto_for_atomicity', 'Vetoed after matters beforeSwitch', 409);
            }
          },
          onSwitched() {
            if (failOnSwitchedOnce) {
              failOnSwitchedOnce = false;
              throw new Error('Simulated crash during post-commit hook');
            }
          },
          onDissolved(ctx) {
            dissolvedEvents.push(ctx);
          },
        });
      },
    });

    let h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [createMattersPlugin(), makeObserverPlugin()],
    });

    try {
      const A = h.idByNative.get('sess-a')!;
      const B = h.idByNative.get('sess-b')!;
      const C = h.idByNative.get('sess-c')!;

      const matter = await h.adminMatters.createMatter({ title: 'Atomic Sync Matter' });
      await h.adminMatters.assignSessionMatter(matter.id, {
        sessionId: A,
        role: 'coordinator',
        contextMode: 'collaborate',
      });

      const created = await h.adminClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: B,
      });
      const groupId = created.group.groupId;

      const coordinators = async () =>
        (await h.adminMatters.getMatter(matter.id)).members
          .filter((m) => m.role === 'coordinator')
          .map((m) => m.sessionId);

      // 1. Read-only beforeSwitch: if a downstream hook vetoes (or storage fails), Matters DB MUST have 0 side effects!
      failBeforeSwitch = true;
      await assert.rejects(
        () => h.adminClient.switchSessionGroup(groupId, { toSessionId: B }),
        (err: unknown) => err instanceof PierClientError && err.code === 'veto_for_atomicity',
      );
      failBeforeSwitch = false;
      assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, A);
      assert.deepEqual(
        await coordinators(),
        [A],
        'Matters coordinator MUST remain A when group switch aborts',
      );

      // 2. Simulate post-commit hook failure leaving durable sync intent pending across restart
      failOnSwitchedOnce = true;
      await h.adminClient.switchSessionGroup(groupId, {
        toSessionId: B,
        requestId: 'req-durable-replay-1',
      });
      const pendingBeforeRestart = await h.storage.sessionGroups!.listPendingSyncIntents(groupId);
      assert.equal(
        pendingBeforeRestart.length,
        1,
        'Failed post-commit hook must keep sync intent pending in durable storage',
      );
      assert.equal(pendingBeforeRestart[0]!.operationId, 'req-durable-replay-1');

      // Reboot fresh Daemon against same DB -> onReady must replay pending sync intent & mark completed!
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        plugins: [createMattersPlugin(), makeObserverPlugin()],
      });

      const pendingAfterRestart = await h.storage.sessionGroups!.listPendingSyncIntents(groupId);
      assert.equal(
        pendingAfterRestart.length,
        0,
        'Restart must converge and complete pending intent',
      );
      assert.equal((await h.adminClient.getSessionGroup(groupId)).activeSessionId, B);
      assert.deepEqual(await coordinators(), [B]);

      // 3. 2-member detach dissolves group -> onDissolved MUST fire AND Matters coordinator MUST promote to A!
      dissolvedEvents.length = 0;
      const detached = await h.adminClient.detachSessionGroupMember(groupId, B);
      assert.equal(detached.dissolved, true);
      assert.equal(detached.promotedSessionId, A);
      assert.deepEqual(
        await coordinators(),
        [A],
        '2-member group dissolve detaching active B must still hand over Matters coordinator to A',
      );
      assert.equal(dissolvedEvents.length, 1);
      assert.equal(dissolvedEvents[0]!.groupId, groupId);
      assert.equal(dissolvedEvents[0]!.removedSessionId, B);
      assert.equal(dissolvedEvents[0]!.promotedSessionId, A);
      assert.equal(dissolvedEvents[0]!.previousActiveSessionId, B);
      assert.deepEqual([...dissolvedEvents[0]!.previousMemberSessionIds].sort(), [A, B].sort());
      assert.ok(dissolvedEvents[0]!.operationId);

      // 4. First-time createSessionGroup with activate: true hands over Matters coordinator A -> C!
      const freshGroup = await h.adminClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: C,
        activate: true,
      });
      assert.equal(freshGroup.group.activeSessionId, C);
      assert.deepEqual(
        await coordinators(),
        [C],
        'First-time group creation with activate=true must trigger Matters handover',
      );

      // 5. Reverse direction (Matters -> SessionGroup): transient createOrJoin failure persists pending sync and converges on restart!
      await h.adminClient.detachSessionGroupMember(freshGroup.group.groupId, A);
      assert.equal((await h.adminClient.listSessionGroups()).groups.length, 0);
      failBeforeSwitchOnce = true;
      await h.adminClient.requestJson(`/api/matters/${matter.id}/handover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromSessionId: C,
          toSessionId: B,
          notify: false,
          requestId: randomUUID(),
        }),
      });
      assert.deepEqual(await coordinators(), [B]);
      assert.equal(
        (await h.adminClient.listSessionGroups()).groups.length,
        0,
        'Group sync transiently failed on first attempt',
      );

      // Reboot fresh Daemon -> Matters startup recovery must replay pending reverse sync to SessionGroup!
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        plugins: [createMattersPlugin(), makeObserverPlugin()],
      });
      const convergedGroups = (await h.adminClient.listSessionGroups()).groups;
      assert.equal(
        convergedGroups.length,
        1,
        'Restart must converge pending Matters->SessionGroup sync',
      );
      assert.equal(convergedGroups[0]!.activeSessionId, B);
      assert.deepEqual([...convergedGroups[0]!.memberSessionIds].sort(), [B, C].sort());
    } finally {
      await h.close();
    }
  });
}

test('P1-6: delivery admission barrier closes TOCTOU race with concurrent switch across direct send, queue drain, and sendSystemMessage', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-6-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const runtime = createRuntime(dir);
  let pluginHost!: PierPluginServerHost;
  let pauseOnceOnTarget: string | undefined;
  let pausedEnteredResolve: (() => void) | undefined;
  let pausedEntered = new Promise<void>((r) => {
    pausedEnteredResolve = r;
  });
  let releasePause: (() => void) | undefined;
  let staleRedirectFrom: string | undefined;
  let staleRedirectTo: string | undefined;

  const armPause = (sessionId: string) => {
    pauseOnceOnTarget = sessionId;
    pausedEntered = new Promise<void>((r) => {
      pausedEnteredResolve = r;
    });
    let gate!: () => void;
    const wait = new Promise<void>((r) => {
      gate = r;
    });
    releasePause = gate;
    return { wait, entered: pausedEntered };
  };

  const racePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-p1-6-race-plugin',
    name: 'Test P1-6 Race Plugin',
    server(host) {
      pluginHost = host;
      host.registerSendPromptContributor(async (input) => {
        if (pauseOnceOnTarget === input.sessionId) {
          pauseOnceOnTarget = undefined;
          pausedEnteredResolve?.();
          await new Promise<void>((resolve) => {
            const orig = releasePause;
            releasePause = () => {
              orig?.();
              resolve();
            };
          });
        }
        return { text: input.text };
      });
      host.registerSessionTargetResolver?.(async (sid) => {
        if (staleRedirectFrom && staleRedirectTo && sid === staleRedirectFrom) {
          return { targetSessionId: staleRedirectTo, reason: 'stale_test_redirect' };
        }
        return undefined;
      });
    },
  };

  const h = await bootTestServer({
    driver: 'sqlite',
    stateDir: dir,
    runtime,
    plugins: [racePlugin],
  });
  t.after(() => h.close());

  const A = h.idByNative.get('sess-a')!;
  const B = h.idByNative.get('sess-b')!;
  const { group } = await h.adminClient.createSessionGroup({
    mode: 'link',
    sourceSessionId: A,
    targetSessionId: B,
  });
  const groupId = group.groupId;
  const groupTarget = formatGroupLogicalTarget(groupId);

  // 1. Direct send to logical group:G pauses mid-flight; concurrent switch A -> B occurs; send MUST reroute to B with 0 sends to A!
  let sendCountABefore = runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length;
  const pause1 = armPause(A);
  const logicalSendPromise = h.adminClient.send(groupTarget, 'Logical race message', randomUUID());
  await pause1.entered;
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: B });
  releasePause?.();
  const logicalReceipt = await logicalSendPromise;
  assert.equal(logicalReceipt.nativeId, 'sess-b');
  assert.equal(logicalReceipt.resolvedSessionId, B);
  assert.equal(
    runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length,
    sendCountABefore,
    'Inactive A must receive 0 calls when group switches mid-flight',
  );

  // Switch back to A for physical race test
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: A });

  // 2. Direct send to physical A pauses mid-flight; concurrent switch A -> B occurs -> MUST reject with 409 and 0 calls to A!
  sendCountABefore = runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length;
  const pause2 = armPause(A);
  const physicalSendPromise = h.adminClient.send(A, 'Physical race message', randomUUID());
  await pause2.entered;
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: B });
  releasePause?.();
  await assert.rejects(
    () => physicalSendPromise,
    (err: unknown) =>
      err instanceof PierClientError &&
      err.status === 409 &&
      err.code === 'session_group_inactive_member',
  );
  assert.equal(
    runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length,
    sendCountABefore,
    'Physical A must receive 0 calls after mid-flight switch',
  );

  // 3. sendSystemMessage enforcement:
  // 3a. Physical inactive A WITHOUT skipTargetRedirect -> 409 session_group_inactive_member (0 sends to A)
  await assert.rejects(
    () => pluginHost.sendSystemMessage(A, 'System msg to inactive A', randomUUID()),
    (err: unknown) =>
      err instanceof PierError &&
      err.status === 409 &&
      err.code === 'session_group_inactive_member',
  );
  assert.equal(runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length, sendCountABefore);

  // 3b. Physical inactive A WITH skipTargetRedirect: true (retirement farewell whitelist) -> allowed!
  const farewellReceipt = await pluginHost.sendSystemMessage(A, 'Farewell notice', randomUUID(), {
    skipTargetRedirect: true,
  });
  assert.equal(farewellReceipt.nativeId, 'sess-a');
  assert.equal(
    runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length,
    sendCountABefore + 1,
  );

  // 3c. Active group member B with a stale external redirect B -> A: group activeSessionId (B) MUST win!
  staleRedirectFrom = B;
  staleRedirectTo = A;
  const sysToActive = await pluginHost.sendSystemMessage(
    B,
    'Active beats stale redirect',
    randomUUID(),
  );
  assert.equal(sysToActive.nativeId, 'sess-b');
  const logicalToActive = await pluginHost.sendSystemMessage(
    groupTarget,
    'Logical active beats stale redirect',
    randomUUID(),
  );
  assert.equal(logicalToActive.nativeId, 'sess-b');
  staleRedirectFrom = undefined;
  staleRedirectTo = undefined;

  // 4. Queued message drain mid-flight switch race: enqueue on B via group:G, pause during drain prompt contributor, switch B -> A -> MUST land on A!
  const sendCountBBeforeQueue = runtime.sentCalls.filter((c) => c.nativeId === 'sess-b').length;
  const sendCountABeforeQueue = runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length;
  const pauseQueue = armPause(B);
  const queuedReceipt = await h.adminClient.send(
    groupTarget,
    'Queued logical race message',
    randomUUID(),
    { delivery: { mode: 'queue' } },
  );
  assert.equal(queuedReceipt.queued, true);
  await pauseQueue.entered;
  await h.adminClient.switchSessionGroup(groupId, { toSessionId: A });
  releasePause?.();
  await waitFor(
    () => runtime.sentCalls.filter((c) => c.nativeId === 'sess-a').length > sendCountABeforeQueue,
    'queued logical message rerouted to A',
  );
  assert.equal(
    runtime.sentCalls.filter((c) => c.nativeId === 'sess-b').length,
    sendCountBBeforeQueue,
    'Old active B must receive 0 calls from queued drain after switch',
  );
});

test('P1-7: PostgreSQL SessionGroup storage strictly locks session_groups before session_group_members under concurrent ops', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-p1-7-pg-'));
  const pglite = new PGlite();
  await pglite.waitReady;
  t.after(async () => {
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Track lock order per transaction
  let inTx = false;
  let lockedMembersInTx = false;
  const violations: string[] = [];

  const runtime = createRuntime(dir, ['sess-a', 'sess-b', 'sess-c', 'sess-d']);
  const h = await bootTestServer({
    driver: 'postgres',
    stateDir: dir,
    pglite,
    runtime,
    onPgQuery(sql) {
      const upper = sql.trim().toUpperCase();
      if (upper === 'BEGIN') {
        inTx = true;
        lockedMembersInTx = false;
        return;
      }
      if (upper === 'COMMIT' || upper === 'ROLLBACK') {
        inTx = false;
        lockedMembersInTx = false;
        return;
      }
      if (!inTx || !upper.includes('FOR UPDATE')) return;
      if (upper.includes('PIER_SESSION_GROUP_MEMBERS')) {
        lockedMembersInTx = true;
      } else if (upper.includes('PIER_SESSION_GROUPS') && lockedMembersInTx) {
        violations.push(`Locked session_groups AFTER session_group_members: ${sql}`);
      }
    },
  });
  t.after(() => h.close());

  const A = h.idByNative.get('sess-a')!;
  const B = h.idByNative.get('sess-b')!;
  const C = h.idByNative.get('sess-c')!;
  const D = h.idByNative.get('sess-d')!;

  const { group } = await h.adminClient.createSessionGroup({
    mode: 'link',
    sourceSessionId: A,
    targetSessionId: B,
  });
  const groupId = group.groupId;

  // Concurrent createOrJoin (add C/D), switchActive (A -> B), and detachMember on the same group
  const results = await Promise.allSettled([
    h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: C }),
    h.adminClient.switchSessionGroup(groupId, { toSessionId: B }),
    h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: D }),
    h.adminClient.detachSessionGroupMember(groupId, A),
  ]);
  // All settled cleanly with zero deadlocks; every failure if any must be a clean 409 conflict
  // (or 404 session_group_not_found if concurrent detachMember dissolved the 2-member group first).
  for (const r of results) {
    if (r.status === 'rejected') {
      assert.ok(r.reason instanceof PierClientError, String(r.reason));
      assert.ok(
        r.reason.status === 409 ||
          (r.reason.status === 404 && r.reason.code === 'session_group_not_found'),
        `Unexpected concurrent failure: ${r.reason.status} ${r.reason.code}`,
      );
    }
  }
  assert.deepEqual(
    violations,
    [],
    `PostgreSQL lock-order invariant violated:\n${violations.join('\n')}`,
  );
});

test('Track F2 prerequisite: Matters dispatch forwards active recipeId to DispatchProfileOverrideContext', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-f2-prereq-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const runtime = createRuntime(dir, ['sess-a']);
  const capturedContexts: Array<{ role: string; matterId?: string; recipeId?: string }> = [];

  const probePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-recipe-override-probe',
    name: 'Test Recipe Override Probe',
    server(host) {
      host.registerDispatchProfileOverrideProvider?.((ctx) => {
        capturedContexts.push({
          role: ctx.role,
          matterId: ctx.matterId,
          recipeId: ctx.recipeId,
        });
        return undefined;
      });
    },
  };

  const h = await bootTestServer({
    driver: 'sqlite',
    stateDir: dir,
    runtime,
    plugins: [createMattersPlugin(), probePlugin],
  });
  t.after(() => h.close());

  const A = h.idByNative.get('sess-a')!;
  const matter = await h.adminMatters.createMatter({ title: 'Recipe Forward Matter' });
  await h.adminMatters.assignSessionMatter(matter.id, {
    sessionId: A,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Create and apply a custom preset so lastAppliedId is set in PresetLibrary
  const listed = await h.adminMatters.listDispatchPresets();
  const saved = await h.adminMatters.editDispatchPreset({
    action: 'save',
    name: 'Custom F2 Test Recipe',
    version: listed.version,
    profiles: {
      coordinator: { agent: 'codex' },
      work: { agent: 'codex' },
    },
  });
  assert.ok(saved.id);
  const afterSave = await h.adminMatters.listDispatchPresets();
  const savedPreview = afterSave.presets.find((p) => p.id === saved.id);
  assert.ok(savedPreview?.token, 'saved preset preview must exist');
  await h.adminMatters.applyDispatchPreset({
    id: saved.id,
    providers: savedPreview.providers,
    token: savedPreview.token,
    confirm: true,
  });

  await h.adminMatters.dispatchMatterSession({
    matterId: matter.id,
    supervisorSessionId: A,
    mode: 'work',
    goal: 'Verify recipeId forwarding',
    text: 'Do work',
    cwd: dir,
    requestId: randomUUID(),
  });

  assert.equal(capturedContexts.length, 1);
  assert.equal(capturedContexts[0]!.role, 'work');
  assert.equal(capturedContexts[0]!.matterId, matter.id);
  assert.equal(capturedContexts[0]!.recipeId, saved.id);
});

// ============================================================================
// Track F3 Final 8 Closers Regression Tests (SQLite + PGlite)
// ============================================================================

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] F3 P0-1: authorizedScope binds prechecked matters across replay + createOrJoin enforces precheck revision in tx`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3-p0-1-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const aliceToken = 'tok-f3-alice';
    let matterM1Id = '';
    let failOnSwitchedOnce = false;

    const policy: HubAuthPolicy = {
      resolvePrincipal(req) {
        if (req.headers.authorization === `Bearer ${aliceToken}`) {
          return { id: 'alice', role: 'user' };
        }
        return undefined;
      },
      authorizeSession(principal) {
        return principal.id === 'alice';
      },
      authorizeResource(principal, action, ctx) {
        if (ctx.resourceType !== 'matter') return false;
        // Alice can ONLY write M1, NEVER M2!
        return principal.id === 'alice' && action === 'write' && ctx.resourceId === matterM1Id;
      },
    };

    const makeFailOncePlugin = (): PierPlugin => ({
      protocolVersion: 1,
      id: 'test-f3-p01-fail-once',
      name: 'Test F3 P0-1 Fail Once',
      server(host) {
        host.registerSessionGroupSwitchHook?.({
          onSwitched() {
            if (failOnSwitchedOnce) {
              failOnSwitchedOnce = false;
              throw new Error('Injected transient failure before replay');
            }
          },
        });
      },
    });

    const runtime = createRuntime(dir, ['sess-a', 'sess-b', 'sess-c']);
    let h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      policy,
      plugins: [makeFailOncePlugin(), createMattersPlugin()],
    });

    try {
      const A = h.idByNative.get('sess-a')!;
      const B = h.idByNative.get('sess-b')!;
      const C = h.idByNative.get('sess-c')!;
      const aliceClient = new PierClient({ baseUrl: h.baseUrl, token: aliceToken });

      const m1 = await h.adminMatters.createMatter({ title: 'F3 Authorized M1', ownerId: 'alice' });
      const m2 = await h.adminMatters.createMatter({
        title: 'F3 Unauthorized M2',
        ownerId: 'charlie',
      });
      matterM1Id = m1.id;

      // At precheck time, A is ONLY coordinator of M1.
      await h.adminMatters.assignSessionMatter(m1.id, {
        sessionId: A,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
      const created = await h.adminClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: B,
      });
      const groupId = created.group.groupId;

      // Trigger switch A -> B as Alice, but fail the first plugin hook so the intent stays pending
      // AND simulate matters hook not running yet by running a fresh replay after M2 is bound to A.
      // First verify what persisted in authorizedScopesByPlugin right after switch:
      failOnSwitchedOnce = true;
      await aliceClient.switchSessionGroup(groupId, {
        toSessionId: B,
        requestId: 'req-f3-p01-scope',
      });
      const pending = await h.storage.sessionGroups!.listPendingSyncIntents(groupId);
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0]!.authorizedScopesByPlugin?.['matters'], {
        restrictedToMatterIds: [m1.id],
      });

      // Now AFTER group commit and BEFORE replay, reset M1 back to A AND bind A as a second
      // active coordinator on M2 (which Alice CANNOT write), then clear completedPluginIds to
      // simulate a crash right after SessionGroup commit before Matters onSwitched ran.
      await h.adminMatters.unassignSessionMatter(B);
      await h.adminMatters.assignSessionMatter(m1.id, {
        sessionId: A,
        role: 'coordinator',
        contextMode: 'collaborate',
      });
      const nowIso = new Date().toISOString();
      if (driver === 'sqlite') {
        const { DatabaseSync } = await import('node:sqlite');
        const mattersDb = new DatabaseSync(join(dir, 'matters.sqlite'));
        try {
          mattersDb
            .prepare(
              `INSERT INTO matter_sessions(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
               VALUES(?, ?, 'coordinator', 'collaborate', 'active', 0, ?, ?)`,
            )
            .run(A, m2.id, nowIso, nowIso);
        } finally {
          mattersDb.close();
        }
      } else {
        await pglite!.query(
          `INSERT INTO "pier_sg_f1"."pier_matters_sessions"(session_id, matter_id, role, context_mode, work_state, focused, joined_at, updated_at)
           VALUES($1, $2, 'coordinator', 'collaborate', 'active', FALSE, $3, $4)`,
          [A, m2.id, nowIso, nowIso],
        );
      }
      await h.storage.sessionGroups!.updateSyncIntentCompletedPlugins('req-f3-p01-scope', []);

      const coordinatorsOf = async (matterId: string) =>
        (await h.adminMatters.getMatter(matterId)).members
          .filter((m) => m.role === 'coordinator')
          .map((m) => m.sessionId);

      // Confirm A is simultaneously active coordinator of BOTH M1 and M2 right before replay!
      assert.deepEqual(await coordinatorsOf(m1.id), [A]);
      assert.deepEqual(await coordinatorsOf(m2.id), [A]);

      // Reboot fresh daemon -> onSwitched replays with persisted authorizedScope { restrictedToMatterIds: [m1.id] }!
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        policy,
        plugins: [makeFailOncePlugin(), createMattersPlugin()],
      });

      assert.equal((await h.storage.sessionGroups!.listPendingSyncIntents(groupId)).length, 0);
      assert.deepEqual(await coordinatorsOf(m1.id), [B], 'Authorized M1 MUST hand over to B');
      assert.deepEqual(
        await coordinatorsOf(m2.id),
        [A],
        'P0-1: Unauthorized M2 added after precheck MUST NOT be handed over during replay!',
      );

      // Part 2: createOrJoin MUST reject with 409 session_group_conflict if revision changes between precheck and locked tx!
      const sgStorage = h.storage.sessionGroups!;
      await assert.rejects(
        () =>
          sgStorage.createOrJoin({
            groupId,
            activeSessionId: B,
            memberSessionIds: [B, C],
            activateSessionId: C,
            beforeCommit: async () => {
              // Mutate group revision out-of-band during precheck (simulating concurrent write across connections)
              if (driver === 'sqlite') {
                const { DatabaseSync } = await import('node:sqlite');
                const rawDb = new DatabaseSync(join(dir, 'session-groups.sqlite'));
                try {
                  rawDb
                    .prepare('UPDATE session_groups SET revision = revision + 1 WHERE group_id = ?')
                    .run(groupId);
                } finally {
                  rawDb.close();
                }
              } else {
                await pglite!.query(
                  `UPDATE "pier_sg_f1"."pier_session_groups" SET revision = revision + 1 WHERE group_id = $1`,
                  [groupId],
                );
              }
            },
          }),
        (err: unknown) =>
          err instanceof PierError && err.status === 409 && err.code === 'session_group_conflict',
      );
      const afterConflict = await sgStorage.getByGroupId(groupId);
      assert.equal(afterConflict?.activeSessionId, B);
      assert.ok(!afterConflict?.memberSessionIds.includes(C));
    } finally {
      await h.close();
    }
  });

  test(`[${driver}] F3 P0-2: REST createOrJoin authorizes existing group activeSessionId and write endpoints never fall back to raw group`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3-p0-2-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const bobToken = 'tok-f3-bob-p02';
    let sessionA = '';
    let allowBobReadA = false;
    let allowBobReplyA = false;

    const policy: HubAuthPolicy = {
      resolvePrincipal(req) {
        if (req.headers.authorization === `Bearer ${bobToken}`) {
          return { id: 'bob', role: 'user' };
        }
        return undefined;
      },
      authorizeSession(principal, action, ctx) {
        if (principal.id !== 'bob') return false;
        if (ctx.sessionId === sessionA) {
          return action === 'read' ? allowBobReadA : allowBobReplyA;
        }
        // Bob can read/reply B and C
        return true;
      },
    };

    const runtime = createRuntime(dir, ['sess-a', 'sess-b', 'sess-c']);
    const h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      policy,
    });
    t.after(() => h.close());

    const A = h.idByNative.get('sess-a')!;
    const B = h.idByNative.get('sess-b')!;
    const C = h.idByNative.get('sess-c')!;
    sessionA = A;

    const bobClient = new PierClient({ baseUrl: h.baseUrl, token: bobToken });

    // Admin creates group [A, B] with activeSessionId = A
    const { group } = await h.adminClient.createSessionGroup({
      mode: 'link',
      sourceSessionId: A,
      targetSessionId: B,
    });
    const groupId = group.groupId;

    // 1. Bob has reply permission on B and C, NOT on A -> POST /session-groups with B+C MUST be rejected with 403!
    await assert.rejects(
      () =>
        bobClient.createSessionGroup({
          mode: 'link',
          sourceSessionId: B,
          targetSessionId: C,
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () =>
        bobClient.createSessionGroup({
          mode: 'link',
          sourceSessionId: C,
          targetSessionId: B,
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    const unchanged = await h.adminClient.getSessionGroup(groupId);
    assert.deepEqual([...unchanged.memberSessionIds].sort(), [A, B].sort());
    assert.equal(unchanged.activeSessionId, A);

    // 2. Write routes MUST NEVER fall back to returning unfiltered raw group when projection returns undefined!
    // Grant Bob reply on A (so pre-check passes) while denying read on A (so projectGroupForRequest returns undefined):
    allowBobReplyA = true;
    allowBobReadA = false;
    const addRes = await fetch(`${h.baseUrl}/api/session-groups/${groupId}/members`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({ mode: 'link', sessionId: C }),
    });
    assert.equal(
      addRes.status,
      403,
      'POST /members must return 403 when projection is undefined, never raw group',
    );
    const addBody = await addRes.text();
    assert.ok(!addBody.includes(A), '403 body must not leak unauthorized active session ID A');

    // Switch back to A -> projection for active=A is undefined -> POST /switch MUST return 403, never raw group!
    await h.adminClient.switchSessionGroup(groupId, { toSessionId: B });
    const switchRes = await fetch(`${h.baseUrl}/api/session-groups/${groupId}/switch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bobToken}`,
      },
      body: JSON.stringify({ toSessionId: A }),
    });
    assert.equal(
      switchRes.status,
      403,
      'POST /switch must return 403 when projection is undefined, never raw group',
    );
    const switchBody = await switchRes.text();
    assert.ok(!switchBody.includes('"handoffHistory"'), '403 body must not leak raw group object');
  });

  test(`[${driver}] F3 P1-1a: handoverCoordinator persists reverse sync intent atomically inside tx & alreadySoleCoordinator retry drains it`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3-p1-1a-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    let store: MattersStore | PostgresMattersStore;
    if (driver === 'sqlite') {
      store = new MattersStore(dir);
    } else {
      const pgStore = new PostgresMattersStore({
        driver: 'postgres',
        schema: 'public',
        async ping() {
          return true;
        },
        async query<TRow extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) {
          const res = await pglite!.query<TRow>(sql, params ? [...params] : undefined);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        async transaction<T>(
          fn: (tx: {
            query<R extends Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ): Promise<{ rows: R[]; rowCount: number }>;
          }) => Promise<T>,
        ): Promise<T> {
          return pglite!.transaction(async (tx) =>
            fn({
              async query<R extends Record<string, unknown>>(
                sql: string,
                params?: readonly unknown[],
              ) {
                const res = await tx.query<R>(sql, params ? [...params] : undefined);
                return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
              },
            }),
          );
        },
      });
      await pgStore.init();
      store = pgStore;
    }
    t.after(() => store.close());

    const matter = await store.createMatter({ title: 'Atomic Reverse Sync Matter' });
    await store.assignSession(matter.id, {
      sessionId: 'sess-a',
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // 1. Directly invoke store.handoverCoordinator (simulating crash immediately after DB commit, BEFORE any post-commit sync runs!)
    const opId = randomUUID();
    const storeRes = await store.handoverCoordinator(matter.id, {
      fromSessionId: 'sess-a',
      toSessionId: 'sess-b',
      requestId: opId,
    });
    assert.equal(storeRes.alreadySoleCoordinator, false);
    assert.ok(storeRes.pendingSessionGroupSync, 'must return persisted pendingSessionGroupSync');
    assert.equal(storeRes.pendingSessionGroupSync!.operationId, opId);

    const pendingInDb = await store.listPendingSessionGroupSyncs();
    assert.equal(
      pendingInDb.length,
      1,
      'pending reverse sync row MUST already exist in DB right after handoverCoordinator tx commits',
    );
    assert.equal(pendingInDb[0]!.operationId, opId);
    assert.deepEqual(pendingInDb[0]!.demotedSessionIds, ['sess-a']);
    assert.equal(pendingInDb[0]!.toSessionId, 'sess-b');

    // 2. Retry executeCoordinatorHandover -> hits alreadySoleCoordinator === true, MUST drain the pending sync into SessionGroup!
    const createdOrJoined: Array<{ activeSessionId: string; activateSessionId?: string }> = [];
    const mockHost = {
      log: () => undefined,
      emitPluginEvent: () => undefined,
      notifyWorkspaceChange: () => undefined,
      readSession: async () => undefined,
      sessionGroups: {
        getByGroupId: async () => undefined,
        getBySessionId: async () => undefined,
        list: async () => [],
        createOrJoin: async (input: {
          activeSessionId: string;
          activateSessionId?: string;
          memberSessionIds: readonly string[];
        }) => {
          createdOrJoined.push({
            activeSessionId: input.activeSessionId,
            activateSessionId: input.activateSessionId,
          });
          const now = new Date().toISOString();
          return {
            groupId: 'grp-synced',
            activeSessionId: input.activateSessionId ?? input.activeSessionId,
            memberSessionIds: [...input.memberSessionIds],
            members: input.memberSessionIds.map((sid, idx) => ({
              sessionId: sid,
              joinedAt: now,
              orderIndex: idx,
            })),
            handoffHistory: [],
            revision: 1,
            createdAt: now,
            updatedAt: now,
          };
        },
        switchActive: async () => {
          throw new Error('unused');
        },
        detachMember: async () => {
          throw new Error('unused');
        },
      },
    } as unknown as PierPluginServerHost;

    const retryRes = await executeCoordinatorHandover({ store, host: mockHost }, matter.id, {
      fromSessionId: 'sess-a',
      toSessionId: 'sess-b',
      notify: false,
      requestId: opId,
    });
    assert.equal(retryRes.alreadySoleCoordinator, true);
    assert.equal(
      createdOrJoined.length,
      1,
      'alreadySoleCoordinator retry MUST drain persisted reverse sync intent',
    );
    assert.equal(createdOrJoined[0]!.activateSessionId, 'sess-b');
    assert.equal((await store.listPendingSessionGroupSyncs()).length, 0);
  });

  test(`[${driver}] F3 P1-1b: same-group failed intent blocks subsequent switch FIFO & absent expected plugin never marks intent completed`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3-p1-1b-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const runtime = createRuntime(dir, ['sess-a', 'sess-b', 'sess-c']);
    let failPair: string | undefined;
    const executedTransitions: string[] = [];

    const makeOrderedPlugin = (id = 'test-f3-ordered-plugin'): PierPlugin => ({
      protocolVersion: 1,
      id,
      name: `Plugin ${id}`,
      server(host) {
        host.registerSessionGroupSwitchHook?.({
          onSwitched(ctx) {
            const pair = `${ctx.fromSessionId}->${ctx.toSessionId}`;
            if (failPair === pair) {
              throw new Error(`Injected failure for ${pair}`);
            }
            executedTransitions.push(`${id}:${pair}`);
          },
        });
      },
    });

    let h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [makeOrderedPlugin(), createMattersPlugin()],
    });

    try {
      const A = h.idByNative.get('sess-a')!;
      const B = h.idByNative.get('sess-b')!;
      const C = h.idByNative.get('sess-c')!;

      const matter = await h.adminMatters.createMatter({ title: 'F3 FIFO Order Matter' });
      await h.adminMatters.assignSessionMatter(matter.id, {
        sessionId: A,
        role: 'coordinator',
        contextMode: 'collaborate',
      });

      const created = await h.adminClient.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: B,
      });
      const groupId = created.group.groupId;
      await h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: C });
      executedTransitions.length = 0;

      // 1. Fail A -> B on first attempt -> subsequent B -> C MUST be rejected with 409 session_group_sync_pending
      // so no stale empty authorizedScope can ever be frozen behind an unfinished prior transition!
      failPair = `${A}->${B}`;
      await h.adminClient.switchSessionGroup(groupId, {
        toSessionId: B,
        requestId: 'req-fifo-ab',
      });
      await assert.rejects(
        () =>
          h.adminClient.switchSessionGroup(groupId, {
            toSessionId: C,
            requestId: 'req-fifo-bc',
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err.message.includes('session_group_sync_pending') ||
            err.message.includes('尚未完成的跨模块同步')),
        'P1-1b: B->C must be rejected with 409 session_group_sync_pending while A->B is still pending',
      );
      assert.equal(
        (await h.storage.sessionGroups!.getByGroupId(groupId))?.activeSessionId,
        B,
        'Group active member must stay on B while A->B sync is unfinished',
      );
      assert.deepEqual(
        (await h.storage.sessionGroups!.listPendingSyncIntents(groupId)).map((i) => i.operationId),
        ['req-fifo-ab'],
      );
      assert.ok(
        !executedTransitions.some((e) => e.endsWith(`${B}->${C}`)),
        'P1-1b: B->C hook must NOT run while A->B is still failing',
      );

      // 2. Reboot WITHOUT test-f3-ordered-plugin -> expected plugin is absent, so A->B MUST remain pending
      // AND B->C MUST STILL be rejected with 409 session_group_sync_pending!
      failPair = undefined;
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        plugins: [createMattersPlugin()],
      });
      assert.deepEqual(
        (await h.storage.sessionGroups!.listPendingSyncIntents(groupId)).map((i) => i.operationId),
        ['req-fifo-ab'],
        'P1-1b: absent expected plugin MUST keep intent pending instead of marking completed',
      );
      await assert.rejects(
        () =>
          h.adminClient.switchSessionGroup(groupId, {
            toSessionId: C,
            requestId: 'req-fifo-bc-absent',
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err.message.includes('session_group_sync_pending') ||
            err.message.includes('尚未完成的跨模块同步')),
      );

      // 3. Reboot WITH test-f3-ordered-plugin restored -> replays A->B cleanly, then B->C succeeds and converges M1 to C!
      executedTransitions.length = 0;
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        plugins: [makeOrderedPlugin(), createMattersPlugin()],
      });
      assert.deepEqual(await h.storage.sessionGroups!.listPendingSyncIntents(groupId), []);
      await h.adminClient.switchSessionGroup(groupId, {
        toSessionId: C,
        requestId: 'req-fifo-bc-final',
      });
      assert.deepEqual(executedTransitions, [
        `test-f3-ordered-plugin:${A}->${B}`,
        `test-f3-ordered-plugin:${B}->${C}`,
      ]);
      const finalCoords = (await h.adminMatters.getMatter(matter.id)).members
        .filter((m) => m.role === 'coordinator')
        .map((m) => m.sessionId);
      assert.deepEqual(finalCoords, [C], 'Final Matters coordinator MUST converge to C');
    } finally {
      await h.close();
    }
  });

  test(`[${driver}] F3 P1-6: standalone session delivery admission and first-time createOrJoin serialize on session:<id> gate`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3-p1-6-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const storage =
      driver === 'sqlite'
        ? createSqliteHubStorage({ stateDir: dir })
        : createPostgresHubStorage({
            stateDir: dir,
            schema: 'pier_f3_p16',
            executor: makePgliteExecutor(pglite!),
          });
    await storage.init();
    t.after(() => storage.close());

    const svc = new SessionGroupService({ storage: storage.sessionGroups! });

    // Case 1: Standalone A acquires delivery admission FIRST -> concurrent first-time createOrJoin([A, B], activate: B) MUST wait until admission releases!
    const eventsOrder: string[] = [];
    const admission = await svc.acquireDeliveryAdmission({
      rawTarget: 'standalone-a',
      candidateSessionId: 'standalone-a',
      isLogicalTarget: false,
    });
    assert.equal(admission.status, 'admitted');
    eventsOrder.push('delivery_admitted');

    let createFinished = false;
    const createPromise = svc
      .createOrJoin({
        activeSessionId: 'standalone-a',
        memberSessionIds: ['standalone-a', 'standalone-b'],
        activateSessionId: 'standalone-b',
      })
      .then((grp) => {
        createFinished = true;
        eventsOrder.push('group_created');
        return grp;
      });

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      createFinished,
      false,
      'P1-6: first-time createOrJoin MUST block on session:standalone-a while delivery admission is held',
    );
    assert.equal(await svc.getBySessionId('standalone-a'), undefined);

    eventsOrder.push('delivery_released');
    admission.release();
    const createdGroup = await createPromise;
    assert.equal(createdGroup.activeSessionId, 'standalone-b');
    assert.deepEqual(eventsOrder, ['delivery_admitted', 'delivery_released', 'group_created']);

    // Case 2: First-time createOrJoin([standalone-c, standalone-d], activate: d) holds session:c while inside beforeSwitch ->
    // concurrent delivery admission for standalone-c MUST block until createOrJoin commits and then reject with 409!
    let enteredBeforeSwitch!: () => void;
    const beforeSwitchReached = new Promise<void>((r) => {
      enteredBeforeSwitch = r;
    });
    let releaseBeforeSwitch!: () => void;
    const holdBeforeSwitch = new Promise<void>((r) => {
      releaseBeforeSwitch = r;
    });
    svc.registerSwitchHook('test-p1-6-hold', {
      async beforeSwitch(ctx) {
        if (ctx.fromSessionId === 'standalone-c') {
          enteredBeforeSwitch();
          await holdBeforeSwitch;
        }
      },
    });

    const createCD = svc.createOrJoin({
      activeSessionId: 'standalone-c',
      memberSessionIds: ['standalone-c', 'standalone-d'],
      activateSessionId: 'standalone-d',
    });
    await beforeSwitchReached;

    let admissionSettled = false;
    const admissionC = svc
      .acquireDeliveryAdmission({
        rawTarget: 'standalone-c',
        candidateSessionId: 'standalone-c',
        isLogicalTarget: false,
      })
      .finally(() => {
        admissionSettled = true;
      });

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      admissionSettled,
      false,
      'P1-6: standalone delivery admission MUST wait for in-flight first-time createOrJoin',
    );

    releaseBeforeSwitch();
    await createCD;
    await assert.rejects(
      () => admissionC,
      (err: unknown) =>
        err instanceof PierError &&
        err.status === 409 &&
        err.code === 'session_group_inactive_member',
    );
  });

  test(`[${driver}] F3-R2 P0-1: replay strictly honors persisted expectedPluginIds and Matters fails closed on missing authorizedScope`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3r2-p01-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const runtime = createRuntime(dir, ['sess-a', 'sess-b']);
    let failAux = false;
    const makeAuxPlugin = (): PierPlugin => ({
      protocolVersion: 1,
      id: 'test-aux-p01',
      name: 'Aux P0-1',
      server(host) {
        host.registerSessionGroupSwitchHook?.({
          onSwitched() {
            if (failAux) throw new Error('aux transient failure');
          },
        });
      },
    });

    // Step 1: Seed Matter with coordinator A first, then disable Matters and switch A->B while aux fails.
    let h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [makeAuxPlugin(), createMattersPlugin()],
    });
    const A = h.idByNative.get('sess-a')!;
    const B = h.idByNative.get('sess-b')!;
    const matter = await h.adminMatters.createMatter({ title: 'P0-1 Disabled Matters Guard' });
    await h.adminMatters.assignSessionMatter(matter.id, {
      sessionId: A,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const created = await h.adminClient.createSessionGroup({
      mode: 'link',
      sourceSessionId: A,
      targetSessionId: B,
    });
    const groupId = created.group.groupId;
    await h.close();

    // Reboot WITHOUT Matters: switch A->B fails in aux plugin, leaving pending intent whose expectedPluginIds=['test-aux-p01'] (no matters).
    failAux = true;
    h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [makeAuxPlugin()],
    });
    try {
      await h.adminClient.switchSessionGroup(groupId, {
        toSessionId: B,
        requestId: 'req-no-matters',
      });
      const pendingBeforeReenable = await h.storage.sessionGroups!.listPendingSyncIntents(groupId);
      assert.equal(pendingBeforeReenable.length, 1);
      assert.deepEqual(pendingBeforeReenable[0]!.expectedPluginIds, ['test-aux-p01']);
    } finally {
      await h.close();
    }

    // Step 2: Re-enable Matters and let aux succeed -> replay MUST NOT pull Matters into handing over A->B!
    failAux = false;
    h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [makeAuxPlugin(), createMattersPlugin()],
    });
    try {
      assert.deepEqual(await h.storage.sessionGroups!.listPendingSyncIntents(groupId), []);
      const coordsAfterReenable = (await h.adminMatters.getMatter(matter.id)).members
        .filter((m) => m.role === 'coordinator')
        .map((m) => m.sessionId);
      assert.deepEqual(
        coordsAfterReenable,
        [A],
        'P0-1: Matters MUST NOT hand over an intent created while Matters was disabled (not in expectedPluginIds)',
      );

      // Step 3: Simulate a legacy upgraded intent (expected_plugins_json IS NULL & authorized_scopes_json IS NULL)
      // and verify Matters onSwitched FAILS CLOSED (performs 0 handovers instead of handing over all matters).
      const groupNow = (await h.storage.sessionGroups!.getByGroupId(groupId))!;
      const nowIso = new Date().toISOString();
      if (driver === 'sqlite') {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(join(dir, 'session-groups.sqlite'));
        try {
          db.prepare(
            `INSERT INTO session_group_sync_intents (
               operation_id, event_kind, group_id, from_session_id, to_session_id,
               member_session_ids_json, previous_group_json, next_group_json,
               sync_status, created_at, updated_at
             ) VALUES (?, 'switched', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          ).run(
            'legacy-no-scope-op',
            groupId,
            A,
            B,
            JSON.stringify([A, B]),
            JSON.stringify({ ...groupNow, activeSessionId: A }),
            JSON.stringify(groupNow),
            nowIso,
            nowIso,
          );
        } finally {
          db.close();
        }
      } else {
        await pglite!.query(
          `INSERT INTO pier_sg_f1.pier_session_group_sync_intents (
             operation_id, event_kind, group_id, from_session_id, to_session_id,
             member_session_ids_json, previous_group_json, next_group_json,
             sync_status, created_at, updated_at
           ) VALUES ($1, 'switched', $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
          [
            'legacy-no-scope-op',
            groupId,
            A,
            B,
            JSON.stringify([A, B]),
            JSON.stringify({ ...groupNow, activeSessionId: A }),
            JSON.stringify(groupNow),
            nowIso,
            nowIso,
          ],
        );
      }
      await h.close();
      h = await bootTestServer({
        driver,
        stateDir: dir,
        pglite,
        runtime,
        plugins: [createMattersPlugin()],
      });
      const coordsAfterLegacy = (await h.adminMatters.getMatter(matter.id)).members
        .filter((m) => m.role === 'coordinator')
        .map((m) => m.sessionId);
      assert.deepEqual(
        coordsAfterLegacy,
        [A],
        'P0-1: legacy intent missing authorizedScope MUST fail closed in Matters onSwitched (0 handovers)',
      );
    } finally {
      await h.close();
    }
  });

  test(`[${driver}] F3-R2 P0-2: REST addMember binds authorized revision/activeSessionId across spawnMemberSession window`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3r2-p02-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    let enterSpawn!: () => void;
    const spawnEntered = new Promise<void>((r) => {
      enterSpawn = r;
    });
    let releaseSpawn!: () => void;
    const spawnReleased = new Promise<void>((r) => {
      releaseSpawn = r;
    });

    let allowedSessionId = '';
    const runtime = createRuntime(dir, ['sess-a', 'sess-d']);
    runtime.onBeforeCreate = async () => {
      enterSpawn();
      await spawnReleased;
    };

    const policy: HubAuthPolicy = {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-token') {
          return { id: 'alice', role: 'user' };
        }
        return undefined;
      },
      authorizeSession(principal, _action, ctx) {
        if (principal.id === 'alice') return ctx.sessionId === allowedSessionId;
        return false;
      },
    };

    const h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [],
      policy,
    });
    t.after(() => h.close());

    const A = h.idByNative.get('sess-a')!;
    const D = h.idByNative.get('sess-d')!;
    allowedSessionId = A;
    const created = await h.adminClient.createSessionGroup({
      mode: 'link',
      sourceSessionId: A,
      targetSessionId: D,
    });
    const groupId = created.group.groupId;
    assert.equal(created.group.activeSessionId, A);

    const aliceClient = new PierClient({ baseUrl: h.baseUrl, token: 'alice-token' });
    // Alice initiates POST /session-groups/:groupId/members (mode: spawn) while active is A (authorized).
    const spawnReq = aliceClient.addSessionGroupMember(groupId, {
      mode: 'spawn',
      spawn: { agent: 'codex', cwd: dir, text: 'spawn while active switches to D' },
    });
    await spawnEntered;

    // Concurrently, admin switches group active member to D (which Alice CANNOT access)!
    await h.adminClient.switchSessionGroup(groupId, { toSessionId: D });
    releaseSpawn();

    await assert.rejects(
      () => spawnReq,
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 409 &&
        err.code === 'session_group_conflict',
      'P0-2: REST addMember MUST fail 409 session_group_conflict when active member/revision changed after REST auth',
    );
    const groupAfter = (await h.storage.sessionGroups!.getByGroupId(groupId))!;
    assert.equal(groupAfter.activeSessionId, D);
    assert.equal(
      groupAfter.memberSessionIds.length,
      2,
      'P0-2: newly spawned session MUST NOT be added to group after active member switched to unauthorized D',
    );
  });

  test(`[${driver}] F3-R2 P1-1b: Matters own onSwitched failure blocks B->C and converges both stores to C upon recovery`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-f3r2-p11b-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;
    t.after(async () => {
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const runtime = createRuntime(dir, ['sess-a', 'sess-b', 'sess-c']);
    let failMattersOnce = false;
    const baseMatters = createMattersPlugin();
    const wrappedMatters: PierPlugin = {
      ...baseMatters,
      server(host) {
        const wrappedHost = {
          ...host,
          registerSessionGroupSwitchHook: host.registerSessionGroupSwitchHook
            ? (hook: Parameters<NonNullable<typeof host.registerSessionGroupSwitchHook>>[0]) =>
                host.registerSessionGroupSwitchHook!({
                  beforeSwitch: hook.beforeSwitch,
                  onDissolved: hook.onDissolved,
                  async onSwitched(ctx) {
                    if (failMattersOnce) {
                      throw new Error('Injected Matters handover failure on A->B');
                    }
                    return hook.onSwitched?.(ctx);
                  },
                })
            : undefined,
        };
        return baseMatters.server?.(wrappedHost);
      },
    };

    const h = await bootTestServer({
      driver,
      stateDir: dir,
      pglite,
      runtime,
      plugins: [wrappedMatters],
    });
    t.after(() => h.close());

    const A = h.idByNative.get('sess-a')!;
    const B = h.idByNative.get('sess-b')!;
    const C = h.idByNative.get('sess-c')!;

    const matter = await h.adminMatters.createMatter({ title: 'P1-1b Real Matters Failure' });
    await h.adminMatters.assignSessionMatter(matter.id, {
      sessionId: A,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    const created = await h.adminClient.createSessionGroup({
      mode: 'link',
      sourceSessionId: A,
      targetSessionId: B,
    });
    const groupId = created.group.groupId;
    await h.adminClient.addSessionGroupMember(groupId, { mode: 'link', sessionId: C });

    // 1. A->B commits in SessionGroup, but Matters onSwitched fails -> intent stays pending, Matters still has A.
    failMattersOnce = true;
    await h.adminClient.switchSessionGroup(groupId, { toSessionId: B, requestId: 'req-m-ab' });
    assert.equal(
      (await h.storage.sessionGroups!.listPendingSyncIntents(groupId)).length,
      1,
      'A->B intent must remain pending after Matters failure',
    );
    assert.deepEqual(
      (await h.adminMatters.getMatter(matter.id)).members
        .filter((m) => m.role === 'coordinator')
        .map((m) => m.sessionId),
      [A],
    );

    // 2. While Matters is STILL failing, B->C MUST be rejected with 409 session_group_sync_pending
    // (MUST NOT commit B->C with an empty authorized whitelist)!
    await assert.rejects(
      () => h.adminClient.switchSessionGroup(groupId, { toSessionId: C, requestId: 'req-m-bc-1' }),
      (err: unknown) =>
        err instanceof Error &&
        (err.message.includes('session_group_sync_pending') ||
          err.message.includes('尚未完成的跨模块同步')),
      'P1-1b: B->C MUST be rejected while Matters A->B handover is still pending',
    );

    // 3. Matters recovers -> calling B->C auto-drains A->B first (B becomes coordinator of matter),
    // then prechecks B->C (binding matter into authorizedScope), commits, and hands over B->C!
    failMattersOnce = false;
    const switchedToC = await h.adminClient.switchSessionGroup(groupId, {
      toSessionId: C,
      requestId: 'req-m-bc-2',
    });
    assert.equal(switchedToC.group.activeSessionId, C);
    assert.deepEqual(await h.storage.sessionGroups!.listPendingSyncIntents(groupId), []);
    assert.deepEqual(
      (await h.adminMatters.getMatter(matter.id)).members
        .filter((m) => m.role === 'coordinator')
        .map((m) => m.sessionId),
      [C],
      'P1-1b: after recovery, BOTH SessionGroup active and Matters coordinator MUST converge to C',
    );
  });
}
