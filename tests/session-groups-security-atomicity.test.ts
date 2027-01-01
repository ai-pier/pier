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
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

interface HarnessRuntime {
  sessions: Map<string, NativeSession>;
  messages: Map<string, Message[]>;
  sentCalls: Array<{ nativeId: string; text: string; requestId?: string }>;
  onBeforeRead?: (nativeId: string) => Promise<void> | void;
  onBeforeSend?: (nativeId: string, text: string) => Promise<void> | void;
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
  for (const r of results) {
    if (r.status === 'rejected') {
      assert.ok(r.reason instanceof PierClientError, String(r.reason));
      assert.equal(r.reason.status, 409);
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
