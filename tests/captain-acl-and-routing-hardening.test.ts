import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Adapter, Detail, NativeSession, Session } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  createCaptainPlugin,
  type CaptainProjectionResponse,
  type CaptainStatusResponse,
  type CaptainStore,
} from '../plugins/captain/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const TEST_SOURCE = 'codex.bbbbbbbbbbbbbbbbbbbbbbbb';

interface FakeSession {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
}

class HardeningAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, FakeSession>();
  readonly sentTexts = new Map<string, string[]>();
  private seq = 0;

  addSession(title: string, cwd: string, updatedAt?: string): FakeSession {
    const id = `native-${++this.seq}`;
    const rec: FakeSession = {
      id,
      title,
      cwd,
      updatedAt: updatedAt ?? new Date(Date.now() + this.seq * 1000).toISOString(),
      messages: [],
      turns: [],
      activityState: 'idle',
    };
    this.sessions.set(id, rec);
    return rec;
  }

  completeAssistantTurn(nativeId: string, text: string, turnId = `t-${++this.seq}`): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.activityState = 'idle';
    s.updatedAt = new Date().toISOString();
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: s.activityState },
    }));
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: { state: s.activityState },
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    return {
      session: {
        id: `${TEST_SOURCE}.${s.id}`,
        agent: this.agent,
        nativeId: s.id,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: s.activityState },
      },
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: s.messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        turnId: m.turnId,
        at: s.updatedAt,
      })),
      turns: s.turns.map((t) => ({ id: t.id, status: t.status })),
    };
  }

  async create(cwd: string, text: string) {
    const id = `created-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    this.sessions.set(id, {
      id,
      title: text.slice(0, 40),
      cwd,
      updatedAt: now,
      messages: [{ id: `u-${this.seq}`, role: 'user', text, turnId }],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
    });
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    const turnId = `turn-${++this.seq}`;
    s.messages.push({ id: `u-${this.seq}`, role: 'user', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = new Date().toISOString();
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: true };
  }
}

async function runMultiTenantInboxAclFlow(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-acl-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  const adapter = new HardeningAdapter();
  const leadA = adapter.addSession('用户A私密事项主控', dir);
  const leadShared = adapter.addSession('共享协作事项主控', dir);

  const sessionOwner = new Map<string, string>();
  let sharedRevokedForB = false;

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      const auth = req.headers.authorization;
      if (auth === 'Bearer user-a-token') return { id: 'user-a', role: 'user' };
      if (auth === 'Bearer user-b-token') return { id: 'user-b', role: 'user' };
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      const owner = sessionOwner.get(ctx.sessionId);
      if (owner === principal.id) return true;
      if (owner === 'shared-b' && principal.id === 'user-b') return !sharedRevokedForB;
      return false;
    },
    async authorizeResource(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      if (ctx.resourceType === 'device') return true;
      if (ctx.pluginId === 'captain') return true;
      if (ctx.pluginId === 'matters') {
        if (ctx.ownerId === principal.id) {
          if (principal.id === 'user-b' && sharedRevokedForB) return false;
          return true;
        }
        return false;
      }
      return false;
    },
  };

  const storage = pglite
    ? createPostgresHubStorage({ stateDir: dir, executor: pglite })
    : undefined;
  if (storage) await storage.init();

  // Seed multi-tenant Captain records cleanly before starting the Hub
  // (non-admin hub-local startCaptain must fail closed with 403 and 0 zombie rows).
  const seedStore: CaptainStore = pglite
    ? new PostgresCaptainStore({
        driver: 'postgres',
        schema: 'public',
        async ping() {
          return true;
        },
        async query<T extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) {
          const res = await pglite.query<T>(sql, params ? [...params] : undefined);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        async transaction<T>(
          fn: (tx: {
            query<R extends Record<string, unknown> = Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ): Promise<{ rows: R[]; rowCount: number }>;
          }) => Promise<T>,
        ): Promise<T> {
          return pglite.transaction(async (tx) =>
            fn({
              async query<R extends Record<string, unknown> = Record<string, unknown>>(
                sql: string,
                params?: readonly unknown[],
              ) {
                const res = await tx.query<R>(sql, params ? [...params] : undefined);
                return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
              },
            }),
          );
        },
      })
    : new SqliteCaptainStore(dir);
  await seedStore.init?.();
  const wsId = hostname();
  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-a',
    id: 'cap-hardening-a',
    name: '船长A',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.hardening-cap-a',
  });
  await seedStore.saveSubject('cap-hardening-a', { id: 'user-a', role: 'user' });
  await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'user-b',
    id: 'cap-hardening-b',
    name: '船长B',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.hardening-cap-b',
  });
  await seedStore.saveSubject('cap-hardening-b', { id: 'user-b', role: 'user' });
  await seedStore.close();

  const journal = storage ? storage.journal : new SendJournal(dir);
  const events = storage ? storage.events : new EventStore(dir);

  const app = buildServer({
    journal,
    events,
    ...(storage && { storage }),
    policy,
    service: new PierService([{ adapter, source: TEST_SOURCE }], () => true),
    plugins: [createMattersPlugin(), createCaptainPlugin()],
  });
  await app.ready();

  try {
    const adminHeaders = { authorization: `Bearer ${journal.token}` };
    const headersA = { authorization: 'Bearer user-a-token' };
    const headersB = { authorization: 'Bearer user-b-token' };

    const catalogRes = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: adminHeaders,
    });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    const pubA = catalog.find((s) => s.nativeId === leadA.id)!.id;
    const pubShared = catalog.find((s) => s.nativeId === leadShared.id)!.id;
    sessionOwner.set(pubA, 'user-a');
    sessionOwner.set(pubShared, 'shared-b');

    // User A creates a private matter; User B creates a matter later revoked
    const mARes = await app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersA,
      payload: { title: '用户A机密项目', summary: '仅A可见', coordinatorSessionId: pubA },
    });
    assert.equal(mARes.statusCode, 200, mARes.body);

    const mBRes = await app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersB,
      payload: {
        title: '用户B协作事项',
        summary: 'B临时拥有权限',
        coordinatorSessionId: pubShared,
      },
    });
    assert.equal(mBRes.statusCode, 200, mBRes.body);

    // Non-admin hub-local startCaptain must fail closed with 403 and leave ZERO zombie rows.
    const startA = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: headersA,
      payload: {
        id: 'cap-a-denied',
        name: '被拒船长A',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startA.statusCode, 403, startA.body);
    const listA = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers: headersA,
    });
    assert.deepEqual(
      (listA.json() as { captains: Array<{ id: string }> }).captains.map((c) => c.id),
      ['cap-hardening-a'],
    );

    const startB = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: headersB,
      payload: {
        id: 'cap-b-denied',
        name: '被拒船长B',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startB.statusCode, 403, startB.body);
    const listB = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers: headersB,
    });
    assert.deepEqual(
      (listB.json() as { captains: Array<{ id: string }> }).captains.map((c) => c.id),
      ['cap-hardening-b'],
    );

    // User A's private lead session hits an L0 failure with confidential text
    adapter.completeAssistantTurn(
      leadA.id,
      '机密报价单：执行 500 万合同校验时失败中断。',
      'priv-turn-1',
    );
    await events.queueNative(pubA, { type: 'turn.failed', turnId: 'priv-turn-1' });
    await events.publishNative();

    // Wait for User A's inbox to collect it
    let itemsA: Array<{ id: string; summary: string }> = [];
    for (let i = 0; i < 40; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?state=open',
        headers: headersA,
      });
      itemsA = (res.json() as { items: typeof itemsA }).items;
      if (itemsA.length > 0) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(itemsA.length, 1, 'Authorized owner A must receive inbox item');
    assert.match(itemsA[0]!.summary, /机密报价单/);

    // Verify User B receives ZERO leakage across inbox, status, and projection
    const inboxBRes = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/inbox',
      headers: headersB,
    });
    assert.equal(inboxBRes.statusCode, 200);
    assert.equal((inboxBRes.json() as { items: unknown[] }).items.length, 0);

    const statusBRes = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/status',
      headers: headersB,
    });
    assert.equal(statusBRes.json<CaptainStatusResponse>().pendingCount, 0);

    const projBRes = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/projection',
      headers: headersB,
    });
    assert.equal(projBRes.json<CaptainProjectionResponse>().pendingItems.length, 0);

    // Now test read-time revocation: B collects own L0 failure item first, then loses ACL
    adapter.completeAssistantTurn(leadShared.id, '发布脚本执行失败中断，请确认。', 'shared-turn-1');
    await events.queueNative(pubShared, { type: 'turn.failed', turnId: 'shared-turn-1' });
    await events.publishNative();

    let itemsB: Array<{ id: string; version: number }> = [];
    for (let i = 0; i < 40; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?state=open',
        headers: headersB,
      });
      itemsB = (res.json() as { items: typeof itemsB }).items;
      if (itemsB.length > 0) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(itemsB.length, 1);

    // Revoke B's access and verify inbox, status, projection, and mutations all fail closed
    sharedRevokedForB = true;
    const inboxAfterRevoke = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/inbox',
      headers: headersB,
    });
    assert.equal((inboxAfterRevoke.json() as { items: unknown[] }).items.length, 0);
    const statusAfterRevoke = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/status',
      headers: headersB,
    });
    assert.equal(statusAfterRevoke.json<CaptainStatusResponse>().pendingCount, 0);
    const projAfterRevoke = await app.inject({
      method: 'GET',
      url: '/api/plugins/captain/projection',
      headers: headersB,
    });
    assert.equal(projAfterRevoke.json<CaptainProjectionResponse>().pendingItems.length, 0);
    const dismissAfterRevoke = await app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${itemsB[0]!.id}/dismiss`,
      headers: headersB,
      payload: { expectedVersion: itemsB[0]!.version },
    });
    assert.equal(dismissAfterRevoke.statusCode, 404);
  } finally {
    await app.close();
    await storage?.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain P0-1 multi-tenant inbox & projection ACL isolation + revocation (SQLite)', async () => {
  await runMultiTenantInboxAclFlow('sqlite');
});

test('Captain P0-1 multi-tenant inbox & projection ACL isolation + revocation (PostgreSQL / PGlite)', async () => {
  await runMultiTenantInboxAclFlow('postgres');
});

test('Captain P1-1 & P1-2: Web direct multi-turn itemKey routing and >20 active matters exact target dispatch/ask_user', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-p1-1-p1-2-'));
  const adapter = new HardeningAdapter();
  const leads: FakeSession[] = [];
  for (let i = 1; i <= 25; i++) {
    leads.push(
      adapter.addSession(
        `事项主控-${String(i).padStart(2, '0')}`,
        dir,
        new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString(),
      ),
    );
  }

  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const app = buildServer({
    journal,
    events,
    service: new PierService([{ adapter, source: TEST_SOURCE }], () => true),
    plugins: [createMattersPlugin(), createCaptainPlugin()],
  });
  await app.ready();

  try {
    const headers = { authorization: `Bearer ${journal.token}` };
    const catalog = (await app.inject({ method: 'GET', url: '/api/sessions', headers })).json<{
      sessions: Array<{ id: string; nativeId: string }>;
    }>().sessions;

    const matterIds: string[] = [];
    for (let i = 0; i < leads.length; i++) {
      const pubId = catalog.find((s) => s.nativeId === leads[i]!.id)!.id;
      const res = await app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers,
        payload: {
          title: `活跃事项-${String(i + 1).padStart(2, '0')}`,
          summary: `用于验证超过20个事项的精准目标路由 #${i + 1}`,
          coordinatorSessionId: pubId,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      matterIds.push((res.json() as { matter: { id: string } }).matter.id);
    }

    const startReqId = randomUUID();
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers,
      payload: { name: '主船长', agent: 'codex', cwd: dir, requestId: startReqId },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const { sessionId: captainSessionId } = startRes.json<{ sessionId: string }>();

    const creds = journal.sessionCredentials as SessionMcpCredentials;
    const wrapped = creds.wrap(TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred);
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    // P1-1: Turn 1 routes with itemKey="1" to matter #25 (newest)
    const turn1Route = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: '1',
        matterId: matterIds[24],
        intent: '第一轮发给25号事项的指令',
      },
    });
    assert.equal(turn1Route.statusCode, 200, turn1Route.body);
    const turn1Body = turn1Route.json<{ routeId: string; replayed?: boolean }>();
    assert.equal(turn1Body.replayed, undefined);

    // User sends Turn 2 via generic Web PierSessionEmbed endpoint (/api/sessions/:id/messages)
    const webFollowUp = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(captainSessionId)}/messages`,
      headers,
      payload: { text: '第二轮独立指令：发给1号最老事项', requestId: randomUUID() },
    });
    assert.equal(webFollowUp.statusCode, 200, webFollowUp.body);

    // P1-1 + P1-2 combined: Turn 2 reuses itemKey="1" AND targets oldest matter #1 (outside latest 20!)
    const turn2Route = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: '1',
        matterId: matterIds[0],
        intent: '第二轮发给1号最老事项的指令',
      },
    });
    assert.equal(turn2Route.statusCode, 200, turn2Route.body);
    const turn2Body = turn2Route.json<{ routeId: string; replayed?: boolean }>();
    assert.notEqual(
      turn2Body.routeId,
      turn1Body.routeId,
      'Web follow-up turn must NOT collide with Turn 1 idempotency key',
    );
    assert.equal(turn2Body.replayed, undefined);
    assert.ok(
      adapter.sentTexts
        .get(leads[0]!.id)
        ?.some((msg) => msg.includes('第二轮发给1号最老事项的指令')),
      'Oldest matter #1 (beyond top 20) must receive the dispatched intent',
    );

    // Same-turn retry of itemKey="1" MUST still be idempotent
    const turn2Retry = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: '1',
        matterId: matterIds[0],
        intent: '第二轮发给1号最老事项的指令',
      },
    });
    assert.equal(turn2Retry.statusCode, 200, turn2Retry.body);
    const turn2RetryBody = turn2Retry.json<{ routeId: string; replayed?: boolean }>();
    assert.equal(turn2RetryBody.routeId, turn2Body.routeId);
    assert.equal(turn2RetryBody.replayed, true);
    assert.equal(adapter.sentTexts.get(leads[0]!.id)?.length, 1);

    // P1-2: ask_user with oldest matter #1 and newest matter #25 must keep BOTH valid options
    const askRes = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'ask_user',
        itemKey: '2',
        matterIds: [matterIds[0], matterIds[24]],
        reason: 'ambiguous',
        intent: '请确认归属哪一个事项',
      },
    });
    assert.equal(askRes.statusCode, 200, askRes.body);
    const choiceOptions = (askRes.json() as { choice: { options: Array<{ matterId?: string }> } })
      .choice.options;
    const optionMatterIds = choiceOptions.map((o) => o.matterId).filter(Boolean);
    assert.ok(optionMatterIds.includes(matterIds[0]), 'Oldest matter #1 must not be truncated');
    assert.ok(optionMatterIds.includes(matterIds[24]), 'Newest matter #25 must be present');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
