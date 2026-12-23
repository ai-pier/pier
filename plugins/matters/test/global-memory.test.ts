import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession, type ReplySettings } from '@ai-pier/core';
import type { PluginPostgresDatabaseContext, PluginSqlExecutor } from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createPierHub, createPierNode } from '../../../packages/hub/src/index.ts';
import { registerCli } from '../src/cli.ts';
import { GlobalMemoryClient } from '../src/global-memory-client.ts';
import {
  formatGlobalMemoryUpdatesEnvelope,
  parseGlobalMemoryUpdatesEnvelope,
} from '../src/global-memory-model.ts';
import {
  createMattersPlugin,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
} from '../src/index.ts';
import type { MatterRouteContext } from '../src/routes/context.ts';
import { registerGlobalMemoryRoutes } from '../src/routes/global-memory.ts';
import { matterGlobalMemoryTools } from '../src/tools-global-memory.ts';
import { transformMatterBubble } from '../src/web/bubble-transformer.ts';

class MockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly sent: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  failNextSend = false;

  seed(nativeId: string, cwd: string, title: string, state: 'idle' | 'running' = 'idle') {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state },
    });
  }

  async list() {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [
        {
          id: 'u1',
          turnId: 't1',
          role: 'user' as const,
          text: session.title,
          at: session.updatedAt,
        },
      ],
      turns: [{ id: 't1', status: 'completed' as const }],
      access: { mode: 'reply' as const },
    };
  }

  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new PierError('send_failed', '模拟投递失败', 502);
    }
    this.sent.push({ nativeId, text, settings });
    return { nativeId, turnId: `turn-${this.sent.length}` };
  }
}

test('Global Shared Memory: envelope budget (inline vs pointer) and bubble pill parsing', () => {
  const shortDelta = [
    {
      id: '1',
      key: 'review-etiquette',
      title: 'Review 礼仪',
      summary: 'IM 找人只发 1-2 句',
      content: 'IM 找同事 Review 只发 1-2 句简短链接，细节全部写在 MR 线程。',
      audience: 'coordinators' as const,
      revision: 3,
      createdAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:00:00.000Z',
    },
    {
      id: '2',
      key: 'old-rule',
      title: '已废弃旧规则',
      summary: '旧规则',
      content: '旧规则正文',
      audience: 'coordinators' as const,
      revision: 4,
      createdAt: '2026-12-23T09:00:00.000Z',
      updatedAt: '2026-12-23T10:05:00.000Z',
      deletedAt: '2026-12-23T10:05:00.000Z',
    },
  ];
  const inlineEnv = formatGlobalMemoryUpdatesEnvelope({
    deltas: shortDelta,
    latestRevision: 4,
    hasMcp: true,
    localOverrideKeys: new Set(['review-etiquette']),
  });
  assert.ok(inlineEnv.includes('mode=inline'));
  assert.ok(inlineEnv.includes('[added] review-etiquette'));
  assert.ok(inlineEnv.includes('本事项已有同名局部覆写'));
  assert.ok(inlineEnv.includes('[removed] old-rule'));

  const longEnv = formatGlobalMemoryUpdatesEnvelope({
    deltas: [
      {
        ...shortDelta[0]!,
        content: 'A'.repeat(400),
      },
    ],
    latestRevision: 5,
    hasMcp: false,
  });
  assert.ok(longEnv.includes('mode=pointer'));
  assert.ok(longEnv.includes('pier matter global-memory get <key>'));

  const bubble = transformMatterBubble(`请继续排查\n\n${inlineEnv}`);
  assert.equal(bubble.text, '请继续排查');
  assert.equal(bubble.pills?.length, 1);
  assert.equal(bubble.pills?.[0]?.label, '全局记忆已同步 · 2 条');
  assert.ok(bubble.pills?.[0]?.title?.includes('review-etiquette'));
  assert.ok(bubble.pills?.[0]?.title?.includes('old-rule'));

  const parsed = parseGlobalMemoryUpdatesEnvelope(`hello\n\n${inlineEnv}`);
  assert.equal(parsed.text, 'hello');
  assert.equal(parsed.updates?.revision, 4);
  assert.deepEqual(parsed.updates?.keys, ['review-etiquette', 'old-rule']);
});

test('Global Shared Memory: SQLite and PostgreSQL (PGlite) v15 migration & store parity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-gm-store-'));
  const pg = new PGlite();
  t.after(async () => {
    await pg.close();
    await rm(dir, { recursive: true, force: true });
  });

  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  const dbCtx: PluginPostgresDatabaseContext = {
    driver: 'postgres',
    schema: 'public',
    ...makeExecutor(pg),
    async ping() {
      return true;
    },
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExecutor(tx)));
    },
  };

  const sqlite = new MattersStore(dir);
  const postgres = new PostgresMattersStore(dbCtx);
  await postgres.init();
  t.after(async () => {
    sqlite.close();
    await postgres.close();
  });

  for (const store of [sqlite, postgres] as const) {
    const matter = await store.createMatter({ title: 'Matter Alpha' });
    assert.equal(await store.getGlobalMemoryRevision(), 0);

    const g1 = await store.upsertGlobalMemory({
      key: 'review-etiquette',
      title: 'Review 礼仪',
      content: 'IM 只发简短链接，细节写 MR。',
    });
    assert.equal(g1.revision, 1);
    assert.equal(g1.audience, 'coordinators');

    const g2 = await store.upsertGlobalMemory({
      key: 'coding-rules',
      title: '编码规范',
      summary: '严格类型且单文件 <= 600 行',
      content: '禁止 any，单文件不超过 600 行。',
      audience: 'collaborators',
    });
    assert.equal(g2.revision, 2);
    assert.equal(await store.getGlobalMemoryRevision(), 2);

    // effectiveMemory includes global layer above ancestors & own
    const eff = await store.effectiveMemory(matter.id);
    assert.equal(eff.global?.length, 2);

    // Soft-delete increments revision and records tombstone
    const del = await store.deleteGlobalMemory('review-etiquette', 'admin');
    assert.equal(del.deleted, true);
    assert.equal(del.entry?.revision, 3);
    assert.ok(del.entry?.deletedAt);
    assert.equal((await store.listGlobalMemories()).length, 1);
    assert.equal((await store.listGlobalMemories({ includeDeleted: true })).length, 2);

    // Re-creating a deleted key revives it cleanly with fresh createdAt === updatedAt
    const revived = await store.upsertGlobalMemory({
      key: 'review-etiquette',
      title: 'Review 礼仪 v2',
      content: '统一带 --follow-up。',
    });
    assert.equal(revived.revision, 4);
    assert.equal(revived.deletedAt, undefined);
    assert.equal(revived.createdAt, revived.updatedAt);

    // Changes since revision 1 returns rev 2 & 4 (rev 3 was overwritten by rev 4 for same key)
    const deltas = await store.listGlobalMemoryChangesSince(1);
    assert.deepEqual(
      deltas.map((d) => [d.key, d.revision]),
      [
        ['coding-rules', 2],
        ['review-etiquette', 4],
      ],
    );

    // Monotonic watermark commit
    const sync1 = await store.markSessionGlobalMemorySeen('sess-a', 2, 'req-1', 0);
    assert.equal(sync1.seenRevision, 2);
    assert.equal(sync1.lastRequestId, 'req-1');
    assert.equal(sync1.lastPreviousRevision, 0);
    // Out-of-order lower revision must NOT regress watermark
    const syncRegress = await store.markSessionGlobalMemorySeen('sess-a', 1, 'req-old', 0);
    assert.equal(syncRegress.seenRevision, 2);
    assert.equal(syncRegress.lastRequestId, 'req-1');

    const snap = await store.workspaceSnapshot();
    assert.equal(snap.globalMemoryCount, 2);
    assert.equal(snap.globalMemoryRevision, 4);
  }
});

test('Global Shared Memory E2E: passive next-turn delta hint, failure retry, purity rule, tombstone, urgent notify, CLI & MCP', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-gm-e2e-'));
  const adapter = new MockAdapter();
  adapter.seed('coord-1', dir, '主控 A', 'idle');
  adapter.seed('coord-run', dir, '运行中主控 B', 'running');
  adapter.seed('member-collab', dir, '协作子会话', 'idle');
  adapter.seed('member-org', dir, '仅归档成员', 'idle');
  adapter.seed('solo', dir, '独立会话', 'idle');

  const service = new PierService([{ adapter, source: 'src' }], () => true);
  const journal = new SendJournal(dir);
  const plugin = createMattersPlugin();
  const app = buildServer({
    service,
    journal,
    plugins: [plugin],
  });
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  assert.ok(addr && typeof addr !== 'string');
  const pierClient = new PierClient({ baseUrl, token: journal.token });
  const gmClient = new GlobalMemoryClient(pierClient);

  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const listed = await pierClient.list();
  const byTitle = new Map(listed.sessions.map((s) => [s.title, s.id]));
  const coordId = byTitle.get('主控 A')!;
  const coordRunId = byTitle.get('运行中主控 B')!;
  const collabMemberId = byTitle.get('协作子会话')!;
  const orgMemberId = byTitle.get('仅归档成员')!;
  const soloId = byTitle.get('独立会话')!;

  const matter = await pierClient.requestJson<{ id: string }>('/api/matters', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '测试事项' }),
  });
  const assign = (
    sessionId: string,
    role: 'coordinator' | 'member',
    contextMode: 'collaborate' | 'organize',
  ) =>
    pierClient.requestJson(`/api/matters/${matter.id}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, role, contextMode }),
    });
  await assign(coordId, 'coordinator', 'collaborate');
  await assign(coordRunId, 'coordinator', 'collaborate');
  await assign(collabMemberId, 'member', 'collaborate');
  await assign(orgMemberId, 'member', 'organize');

  // Complete initial one-time <pier-matter> intro for coord-1 & collabMember & coord-run
  await pierClient.send(coordId, '首轮初始化', randomUUID());
  await pierClient.send(coordRunId, '首轮初始化', randomUUID());
  await pierClient.send(collabMemberId, '首轮初始化', randomUUID());
  adapter.sent.length = 0;

  // 1. Upsert coordinator-only global rule (passive next-turn mode) -> ZERO messages sent immediately!
  const up1 = await gmClient.upsert('mr-etiquette', {
    title: 'MR 礼仪',
    summary: 'IM 只发 1-2 句',
    content: 'IM 找同事 Review 简短发 1-2 句，具体修改写到 MR 上。',
    audience: 'coordinators',
  });
  assert.equal(up1.latestRevision, 1);
  assert.deepEqual(up1.notifiedSessions, []);
  assert.equal(adapter.sent.length, 0, 'Passive mode must NOT wake idle coordinators');

  // Check observability: both coordinators show pending next turn (1)
  const view1 = await gmClient.list();
  const c1Status = view1.syncStatuses.find((s) => s.sessionId === coordId);
  assert.equal(c1Status?.synced, false);
  assert.equal(c1Status?.pendingCount, 1);

  // 2. Purity rule: standalone & organize-only sessions get ZERO injection;
  //    collaborate member gets ZERO injection for coordinators-only rule!
  await pierClient.send(soloId, '独立消息', randomUUID());
  await pierClient.send(orgMemberId, '归档消息', randomUUID());
  await pierClient.send(collabMemberId, '子会话消息', randomUUID());
  assert.equal(adapter.sent[0]!.text, '独立消息');
  assert.equal(adapter.sent[1]!.text, '归档消息');
  assert.equal(adapter.sent[2]!.text, '子会话消息');
  adapter.sent.length = 0;

  // 3. Failure retry guarantee: if next send to coord-1 fails before onDelivered, watermark MUST NOT advance
  adapter.failNextSend = true;
  await assert.rejects(() => pierClient.send(coordId, '会失败的一轮', randomUUID()));
  const afterFail = await gmClient.list();
  assert.equal(afterFail.syncStatuses.find((s) => s.sessionId === coordId)?.synced, false);

  // 4. Succeeding next turn delivers inline <pier-global-memory-updates> once & commits watermark
  await pierClient.send(coordId, '正常推进', randomUUID());
  assert.equal(adapter.sent.length, 1);
  assert.ok(adapter.sent[0]!.text.includes('<pier-global-memory-updates>'));
  assert.ok(adapter.sent[0]!.text.includes('[added] mr-etiquette'));
  assert.ok(adapter.sent[0]!.text.includes('IM 找同事 Review 简短发 1-2 句'));

  // Subsequent turn with no new global changes injects ZERO bytes
  adapter.sent.length = 0;
  await pierClient.send(coordId, '第二轮无变化', randomUUID());
  assert.equal(adapter.sent.at(-1)?.text, '第二轮无变化');
  const afterSync = await gmClient.list();
  assert.equal(afterSync.syncStatuses.find((s) => s.sessionId === coordId)?.synced, true);
  assert.equal(afterSync.syncStatuses.find((s) => s.sessionId === coordId)?.seenRevision, 1);

  // 5. Urgent notifyRunning: sends ONLY to running coordinator (coord-run), NOT idle coord-1!
  adapter.sent.length = 0;
  const up2 = await gmClient.upsert('freeze', {
    title: '发版封网',
    content: '今晚 20:00 封网暂停发布。',
    audience: 'coordinators',
    notifyRunning: true,
  });
  assert.equal(up2.latestRevision, 2);
  assert.deepEqual(up2.notifiedSessions, [coordRunId]);
  assert.equal(adapter.sent.length, 1);
  assert.equal(adapter.sent.at(-1)?.nativeId, 'coord-run');
  assert.ok(adapter.sent.at(-1)?.text.includes('[added] freeze'));

  // 6. Soft delete tombstone propagates [removed] on coord-1's next turn
  adapter.sent.length = 0;
  const del = await gmClient.remove('mr-etiquette');
  assert.equal(del.deleted, true);
  assert.equal(del.latestRevision, 3);
  await pierClient.send(coordId, '检查废止通知', randomUUID());
  assert.ok(adapter.sent.at(-1)?.text.includes('[added] freeze'));
  assert.ok(adapter.sent.at(-1)?.text.includes('[removed] mr-etiquette'));

  // 7. CLI & MCP parity check
  const cliOutputs: unknown[] = [];
  const program = new Command('pier');
  registerCli({
    program,
    client: () => pierClient,
    output: (val) => cliOutputs.push(val),
    config: { port: addr.port, state: dir, baseUrl },
    pluginDataDir: (id) => join(dir, id),
    env: {},
    options: {},
  });
  await program.parseAsync([
    'node',
    'pier',
    'matter',
    'global-memory',
    'set',
    'cli-rule',
    '--title',
    'CLI 规则',
    '--content',
    '所有协作会话均遵守。',
    '--audience',
    'collaborators',
  ]);
  assert.equal((cliOutputs.at(-1) as { entry: { key: string } }).entry.key, 'cli-rule');

  // Collaborate member now receives collaborators-scoped rule on its next turn
  adapter.sent.length = 0;
  await pierClient.send(collabMemberId, '子会话下轮', randomUUID());
  assert.ok(adapter.sent.at(-1)?.text.includes('[added] cli-rule'));

  // MCP tool handler smoke check
  const listTool = matterGlobalMemoryTools.find(
    (tool) => tool.name === 'matter_global_memory_list',
  )!;
  const mcpRes = (await listTool.handler({}, {
    request: async ({ method, url, payload }: { method: string; url: string; payload?: unknown }) =>
      pierClient.requestJson(url, {
        method,
        ...(payload !== undefined
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
          : {}),
      }),
  } as never)) as { entries: Array<{ key: string }> };
  assert.ok(mcpRes.entries.some((e) => e.key === 'cli-rule'));

  // MatterGrant isolation: scoped matter grant CANNOT read or mutate workspace global memories
  const grant = await pierClient.requestJson<{ token: string }>(
    `/api/matters/${matter.id}/grants`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'collaborate' }),
    },
  );
  const grantRes = await app.inject({
    method: 'GET',
    url: '/api/plugins/matters/global-memory',
    headers: { authorization: `Bearer ${grant.token}` },
  });
  assert.equal(grantRes.statusCode, 403);
  const grantMemRes = await app.inject({
    method: 'GET',
    url: `/api/matters/${matter.id}/memory`,
    headers: { authorization: `Bearer ${grant.token}` },
  });
  assert.equal(grantMemRes.statusCode, 200);
  assert.deepEqual(grantMemRes.json().global, []);

  // Verify persisted state survives opening a fresh store instance (restart parity)
  const freshStore = new MattersStore(dir);
  t.after(() => freshStore.close());
  assert.equal(freshStore.getGlobalMemoryRevision(), 4);
  assert.equal(freshStore.getSessionGlobalMemorySync(coordId)?.seenRevision, 3);
});

async function waitForValue<T>(fn: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('waitForValue timed out');
}

test('Global Shared Memory security: multi-tenant user isolation in syncStatuses, fail-closed write auth, and server principal updatedBy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-gm-sec-'));
  const hubDir = join(root, 'hub');
  const aliceDir = join(root, 'alice');
  const bobDir = join(root, 'bob');
  t.after(() => rm(root, { recursive: true, force: true }));

  const aliceToken = 'alice-tok-' + randomUUID();
  const bobToken = 'bob-tok-' + randomUUID();

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createMattersPlugin()],
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === `Bearer ${aliceToken}`) {
          return { id: 'alice', role: 'user' as const };
        }
        if (req.headers.authorization === `Bearer ${bobToken}`) {
          return { id: 'bob', role: 'user' as const };
        }
        return undefined;
      },
    },
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const adminClient = new PierClient({ baseUrl, token: hub.masterToken });
  const aliceClient = new PierClient({ baseUrl, token: aliceToken });
  const bobClient = new PierClient({ baseUrl, token: bobToken });

  const adminGm = new GlobalMemoryClient(adminClient);
  const aliceGm = new GlobalMemoryClient(aliceClient);
  const bobGm = new GlobalMemoryClient(bobClient);
  const aliceMatters = new MattersClient(aliceClient);
  const bobMatters = new MattersClient(bobClient);

  const aliceAdapter = new MockAdapter();
  aliceAdapter.seed('alice-coord', aliceDir, 'Alice Secret Coordinator');
  const bobAdapter = new MockAdapter();
  bobAdapter.seed('bob-coord', bobDir, 'Bob Secret Coordinator');

  const nodeA = createPierNode({
    stateDir: aliceDir,
    name: 'alice-box',
    bindings: [{ adapter: aliceAdapter, source: 'alice-src' }],
  });
  const nodeB = createPierNode({
    stateDir: bobDir,
    name: 'bob-box',
    bindings: [{ adapter: bobAdapter, source: 'bob-src' }],
  });
  t.after(async () => {
    await nodeA.close();
    await nodeB.close();
  });

  await nodeA.pairWithCode({
    origin: baseUrl,
    code: (await aliceClient.createDevicePairCode({ origin: baseUrl })).code,
  });
  await nodeB.pairWithCode({
    origin: baseUrl,
    code: (await bobClient.createDevicePairCode({ origin: baseUrl })).code,
  });

  const aliceSessionId = await waitForValue(async () => {
    const list = (await aliceClient.list()).sessions;
    return list.find((s) => s.title === 'Alice Secret Coordinator')?.id;
  });
  const bobSessionId = await waitForValue(async () => {
    const list = (await bobClient.list()).sessions;
    return list.find((s) => s.title === 'Bob Secret Coordinator')?.id;
  });

  const aliceMatter = await aliceMatters.createMatter({ title: 'Alice Secret Matter' });
  await aliceMatters.assignSessionMatter(aliceMatter.id, {
    sessionId: aliceSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  const bobMatter = await bobMatters.createMatter({ title: 'Bob Secret Matter' });
  await bobMatters.assignSessionMatter(bobMatter.id, {
    sessionId: bobSessionId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Admin writes a global rule; non-admin user tokens must be rejected (403 forbidden)
  await adminGm.upsert('shared-etiquette', {
    title: 'Workspace Rule',
    content: 'Keep updates concise.',
  });
  const isForbidden = (e: unknown) =>
    e instanceof PierClientError && e.status === 403 && e.code === 'forbidden';
  await assert.rejects(
    () => aliceGm.upsert('sneaky', { title: 'Sneaky', content: 'Nope' }),
    isForbidden,
  );
  await assert.rejects(() => aliceGm.remove('shared-etiquette'), isForbidden);
  await assert.rejects(() => bobGm.remove('shared-etiquette'), isForbidden);

  // Admin sees both Alice and Bob in syncStatuses
  const adminView = await adminGm.list();
  const adminSyncIds = adminView.syncStatuses.map((s) => s.sessionId).sort();
  assert.deepEqual(adminSyncIds, [aliceSessionId, bobSessionId].sort());

  // P1-1: Owner A (alice, role:'user') MUST ONLY see Alice's coordinator, NEVER Bob's sessionId/title/matter
  const aliceView = await aliceGm.list();
  assert.deepEqual(
    aliceView.syncStatuses.map((s) => s.sessionId),
    [aliceSessionId],
  );
  const alicePayload = JSON.stringify(aliceView);
  assert.equal(alicePayload.includes(bobSessionId), false);
  assert.equal(alicePayload.includes('Bob Secret Coordinator'), false);
  assert.equal(alicePayload.includes('Bob Secret Matter'), false);

  // Owner B (bob, role:'user') MUST ONLY see Bob's coordinator, NEVER Alice's sessionId/title/matter
  const bobView = await bobGm.list();
  assert.deepEqual(
    bobView.syncStatuses.map((s) => s.sessionId),
    [bobSessionId],
  );
  const bobPayload = JSON.stringify(bobView);
  assert.equal(bobPayload.includes(aliceSessionId), false);
  assert.equal(bobPayload.includes('Alice Secret Coordinator'), false);
  assert.equal(bobPayload.includes('Alice Secret Matter'), false);

  // P1-2 & P2-3: Direct route checks for missing principal (strict fail-closed) and server principal updatedBy
  const routeStoreDir = join(root, 'direct-route-store');
  const routeStore = new MattersStore(routeStoreDir);
  t.after(() => routeStore.close());
  const seededMatter = routeStore.createMatter({ title: 'Seeded Matter' });
  routeStore.assignSession(seededMatter.id, {
    sessionId: 'codex.src.coord-x',
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  routeStore.upsertGlobalMemory({
    key: 'existing-rule',
    title: 'Existing',
    content: 'Keep intact',
  });

  let activePrincipal: { id: string; role: 'admin' | 'user' } | undefined = undefined;
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    }
    return reply.code(500).send({ error: { code: 'internal_error', message: String(err) } });
  });
  registerGlobalMemoryRoutes(app, {
    host: {
      getRequestPrincipal: () => activePrincipal,
      listSessions: async () => ({ sessions: [], issues: [] }),
      listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
      authorizeSession: async () => false,
      notifyWorkspaceChange: () => {},
      log: () => {},
    },
    store: routeStore,
    canAccessMatter: async () => false,
    assertNoMatterGrant: () => {},
  } as unknown as MatterRouteContext);
  t.after(() => app.close());

  // Missing principal MUST fail closed on PUT and DELETE (403 forbidden) and return empty syncStatuses on GET
  const unauthPut = await app.inject({
    method: 'PUT',
    url: '/plugins/matters/global-memory/no-principal-rule',
    payload: { title: 'Should Fail', content: 'Must not persist' },
  });
  assert.equal(unauthPut.statusCode, 403);
  assert.equal(unauthPut.json().error.code, 'forbidden');
  assert.equal(routeStore.getGlobalMemory('no-principal-rule'), undefined);

  const unauthDel = await app.inject({
    method: 'DELETE',
    url: '/plugins/matters/global-memory/existing-rule',
  });
  assert.equal(unauthDel.statusCode, 403);
  assert.equal(unauthDel.json().error.code, 'forbidden');
  assert.ok(routeStore.getGlobalMemory('existing-rule'));

  const unauthGet = await app.inject({
    method: 'GET',
    url: '/plugins/matters/global-memory',
  });
  assert.equal(unauthGet.statusCode, 200);
  assert.deepEqual(unauthGet.json().syncStatuses, []);

  // P2-3: Server-authenticated principal.id takes precedence over client-supplied updatedBy
  activePrincipal = { id: 'ops-alice', role: 'admin' };
  const adminPut = await app.inject({
    method: 'PUT',
    url: '/plugins/matters/global-memory/audit-rule',
    payload: {
      title: 'Audit Rule',
      content: 'Server identity wins.',
      updatedBy: 'spoofed-actor',
    },
  });
  assert.equal(adminPut.statusCode, 200);
  assert.equal(adminPut.json().entry.updatedBy, 'ops-alice');
});
