import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  parseSystemEnvelopes,
  replyImageLimits,
  type Adapter,
  type Detail,
  type NativeSession,
  type PierEvent,
  type ReplyImage,
  type Session,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { buildServer, type ServerDependencies } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createBriefingPlugin } from '../plugins/briefing/src/index.ts';
import {
  CaptainClient,
  SqliteCaptainStore,
  STATIC_CAPTAIN_ROLE_POINTER,
  createCaptainPlugin,
  type CaptainCandidate,
  type CaptainProjectionResponse,
  type CaptainStatusResponse,
} from '../plugins/captain/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

const TEST_SOURCE = 'codex.aaaaaaaaaaaaaaaaaaaaaaaa';
const photo: ReplyImage = {
  mediaType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGMQa3KGIwbiOABhUw2xXNfuuQAAAABJRU5ErkJggg==',
};

interface FakeSessionRecord {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messages: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    turnId: string;
    images?: readonly ReplyImage[];
  }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
}

class ControlledAdapter implements Adapter {
  readonly agent = 'codex' as const;
  readonly supportsPierMcp = true;
  supportsImageInput = false;
  readonly sessions = new Map<string, FakeSessionRecord>();
  readonly sentTexts = new Map<string, string[]>();
  private seq = 0;

  sentForNative(nativeId: string): string[] {
    return this.sentTexts.get(nativeId) ?? [];
  }

  addSession(opts: {
    id?: string;
    title: string;
    cwd: string;
    activityState?: Session['activity']['state'];
    lastAssistantText?: string;
  }): FakeSessionRecord {
    const id = opts.id ?? `native-${++this.seq}`;
    const now = new Date().toISOString();
    const messages: FakeSessionRecord['messages'] = [];
    const turns: FakeSessionRecord['turns'] = [];
    if (opts.lastAssistantText) {
      const turnId = `t-${this.seq}`;
      messages.push({
        id: `m-${this.seq}`,
        role: 'assistant',
        text: opts.lastAssistantText,
        turnId,
      });
      turns.push({ id: turnId, status: 'completed' });
    }
    const rec: FakeSessionRecord = {
      id,
      title: opts.title,
      cwd: opts.cwd,
      createdAt: now,
      updatedAt: now,
      messages,
      turns,
      activityState: opts.activityState ?? 'idle',
    };
    this.sessions.set(id, rec);
    return rec;
  }

  startAssistantTurn(nativeId: string, turnId: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    const now = new Date().toISOString();
    s.turns.push({ id: turnId, status: 'running' });
    s.activityState = 'running';
    s.updatedAt = now;
  }

  completeAssistantTurn(nativeId: string, assistantText: string, turnId = `t-${++this.seq}`): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    const now = new Date().toISOString();
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text: assistantText, turnId });
    const existing = s.turns.find((t) => t.id === turnId);
    if (existing) existing.status = 'completed';
    else s.turns.push({ id: turnId, status: 'completed' });
    s.activityState = 'idle';
    s.updatedAt = now;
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
    if (!s) throw new Error(`Session not found: ${nativeId}`);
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
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    return {
      session: {
        nativeId: s.id,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: s.activityState },
      } as unknown as Session,
      access: { mode: 'reply' },
      messages: s.messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        turnId: m.turnId,
      })),
      turns: s.turns,
      approvals: [],
      questions: [],
    } as unknown as Detail;
  }

  async create(cwd: string, text: string) {
    const id = `created-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    const rec: FakeSessionRecord = {
      id,
      title: text.slice(0, 40),
      cwd,
      createdAt: now,
      updatedAt: now,
      messages: [{ id: `u-${this.seq}`, role: 'user', text, turnId }],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
    };
    this.sessions.set(id, rec);
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string, images?: readonly ReplyImage[]) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    const turnId = `turn-${++this.seq}`;
    const now = new Date().toISOString();
    s.messages.push({ id: `u-${this.seq}`, role: 'user', text, turnId, images });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = now;
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: true };
  }
}

async function initTempGitRepo(baseDir: string, name: string): Promise<string> {
  const repoDir = join(baseDir, name);
  execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  await writeFile(join(repoDir, 'README.md'), '# test repo\n');
  execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return repoDir;
}

async function startTestHub(opts: {
  dir: string;
  adapter: ControlledAdapter;
  plugins: PierPlugin[];
  pglite?: PGlite;
  policy?: ServerDependencies['policy'];
}) {
  const storage = opts.pglite
    ? createPostgresHubStorage({
        stateDir: opts.dir,
        executor: opts.pglite,
      })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(opts.dir);
  const events = storage ? storage.events : new EventStore(opts.dir);
  const service = new PierService([{ adapter: opts.adapter, source: TEST_SOURCE }], () => true);
  const emittedEvents: PierEvent[] = [];
  const app = buildServer({
    service,
    journal,
    events,
    plugins: opts.plugins,
    policy: opts.policy,
    ...(storage && { storage }),
    onEvent(event) {
      emittedEvents.push(event);
    },
  });
  await app.ready();
  const headers = { authorization: `Bearer ${journal.token}` };
  return {
    app,
    journal,
    events,
    headers,
    emittedEvents,
    async close() {
      await app.close();
      await storage?.close();
    },
  };
}

async function runCoreCaptainHubFlow(driver: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-hub-${driver}-`));
  const repoDir = await initTempGitRepo(dir, 'sample-repo');
  const worktreeBase = join(dir, 'worktrees');
  let pglite: PGlite | undefined;

  if (driver === 'postgres') {
    pglite = new PGlite();
    await pglite.waitReady;
  }

  const adapter = new ControlledAdapter();
  const lead1 = adapter.addSession({ id: 'lead-1', title: 'Daily Ops Lead', cwd: repoDir });
  const lead3 = adapter.addSession({ id: 'lead-3', title: 'Gateway Lead', cwd: repoDir });
  const lead4 = adapter.addSession({ id: 'lead-4', title: 'Billing Lead', cwd: repoDir });
  const lead5 = adapter.addSession({ id: 'lead-5', title: 'Muted Lead', cwd: repoDir });
  const lead6 = adapter.addSession({ id: 'lead-6', title: 'Isolated Lead', cwd: repoDir });

  const hub = await startTestHub({
    dir,
    adapter,
    plugins: [
      createMattersPlugin({ worktreeBase }),
      createCaptainPlugin(),
      createBriefingPlugin({ digestTimeoutMs: 1000 }),
    ],
    pglite,
  });

  try {
    // 1. Status reports mattersDependency = 'ready'
    const statusRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/status',
      headers: hub.headers,
    });
    assert.equal(statusRes.statusCode, 200, statusRes.body);
    const status = statusRes.json<CaptainStatusResponse>();
    assert.equal(status.mattersDependency, 'ready');
    assert.equal(status.captainsCount, 0);

    // 2. Discover real public session IDs via GET /api/sessions and create test matters M1, M3, M4, M5, M6
    const sessionsRes = await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: hub.headers,
    });
    assert.equal(sessionsRes.statusCode, 200);
    const catalogSessions = (
      sessionsRes.json() as { sessions: Array<{ id: string; title: string }> }
    ).sessions;
    const pubIdByTitle = (title: string) => {
      const found = catalogSessions.find((s) => s.title === title);
      assert.ok(found, `session "${title}" must exist in catalog`);
      return found.id;
    };
    const nativeIdOf = async (publicId: string) => {
      const res = await hub.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(publicId)}`,
        headers: hub.headers,
      });
      assert.equal(res.statusCode, 200, res.body);
      const detail = res.json() as { session: { nativeId?: string; title: string } };
      if (detail.session.nativeId && adapter.sessions.has(detail.session.nativeId)) {
        return detail.session.nativeId;
      }
      for (const rec of adapter.sessions.values()) {
        if (rec.title === detail.session.title) return rec.id;
      }
      throw new Error(`Could not resolve nativeId for ${publicId}`);
    };

    const lead1Pub = pubIdByTitle('Daily Ops Lead');
    const lead3Pub = pubIdByTitle('Gateway Lead');
    const lead4Pub = pubIdByTitle('Billing Lead');
    const lead5Pub = pubIdByTitle('Muted Lead');
    const lead6Pub = pubIdByTitle('Isolated Lead');

    const createMatter = async (title: string, summary: string, coordPubId: string) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.headers,
        payload: {
          title,
          summary,
          coordinatorSessionId: coordPubId,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const m1 = await createMatter('日常事务', '处理会议室与日程协调 MARKER_A_7K', lead1Pub);
    const m3 = await createMatter('网关优化', '超时重试与限流治理', lead3Pub);
    const m4 = await createMatter('结算重构', '超时重试与对账链路', lead4Pub);
    const m5 = await createMatter('上行静音事项', '自己常驻盯盘', lead5Pub);
    const m6 = await createMatter('完全隔离事项', 'PRIVATE_MARKER_6Z', lead6Pub);

    // 3. Start Captain -> verify static <pier-captain> pointer on turn 1
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.headers,
      payload: {
        id: 'cap-main',
        name: '主船长',
        agent: 'codex',
        cwd: repoDir,
        prompt: '帮我准备一下工作台',
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const started = startRes.json() as { captain: { id: string }; sessionId: string };
    const capSessionId = started.sessionId;
    const capNativeId = await nativeIdOf(capSessionId);
    const capSent = adapter.sentForNative(capNativeId);
    assert.equal(capSent.length, 1);
    assert.ok(capSent[0]!.includes(STATIC_CAPTAIN_ROLE_POINTER));

    // Double-click start with same requestId is strictly idempotent
    const startReplay = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.headers,
      payload: {
        id: 'cap-main',
        agent: 'codex',
        cwd: repoDir,
        requestId: startReqId,
      },
    });
    assert.equal(startReplay.statusCode, 200);
    assert.equal((startReplay.json() as { replayed: boolean }).replayed, true);
    assert.equal(adapter.sentForNative(capNativeId).length, 1);

    // 4. Subsequent human messages receive ZERO bytes of injection
    for (const msg of ['今天天气怎么样？', '帮我把两件事分开推进', '谢谢']) {
      const sendRes = await hub.app.inject({
        method: 'POST',
        url: '/api/plugins/captain/captains/cap-main/messages',
        headers: hub.headers,
        payload: { text: msg },
      });
      assert.equal(sendRes.statusCode, 200, sendRes.body);
      const all = adapter.sentForNative(capNativeId);
      assert.equal(all.at(-1), msg, 'subsequent human turn must have 0 bytes injected');
      assert.equal(all.at(-1)!.includes('<pier-captain>'), false);
    }

    // 5. Captain session is strictly forbidden from binding into Matters (assign / bootstrap / handover)
    const assignAttempt = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${m1}/sessions`,
      headers: hub.headers,
      payload: { sessionId: capSessionId, role: 'member' },
    });
    assert.equal(assignAttempt.statusCode, 403);

    const bootstrapPromoteAttempt = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.headers,
      payload: { title: '非法绑定', coordinatorSessionId: capSessionId },
    });
    assert.equal(bootstrapPromoteAttempt.statusCode, 403);

    const handoverAttempt = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${m1}/handover`,
      headers: hub.headers,
      payload: { toSessionId: capSessionId },
    });
    assert.equal(handoverAttempt.statusCode, 403);

    // 6. Configure two-tier exclusions: M5 muted, M6 isolated
    await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/exclusions',
      headers: hub.headers,
      payload: { matterId: m5, mode: 'mute' },
    });
    await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/exclusions',
      headers: hub.headers,
      payload: { matterId: m6, mode: 'isolate' },
    });

    // 7. Call MCP tools as trusted Captain session using the real daemon-minted restricted session credential
    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrappedMcp = creds.wrap(TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({
        pier_sessions: { command: 'node', args: [], env: {} },
      }),
      remember: () => {},
    });
    const mcpServers = wrappedMcp.servers('read-write', { requestId: startReqId });
    const capCredential = mcpServers.pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCredential, 'daemon must mint restricted MCP session credential for Captain');
    const mcpHeaders = {
      'x-pier-mcp-session-credential': capCredential,
    };

    // Unauthenticated/non-captain caller is rejected
    const untrustedRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_candidates',
      headers: hub.headers,
      payload: {},
    });
    assert.equal(untrustedRes.statusCode, 403);

    const candRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_candidates',
      headers: mcpHeaders,
      payload: {},
    });
    assert.equal(candRes.statusCode, 200, candRes.body);
    const candidates = (candRes.json() as { candidates: CaptainCandidate[] }).candidates;
    const candIds = candidates.map((c) => c.matterId);
    assert.ok(candIds.includes(m1), 'M1 must be visible');
    assert.ok(candIds.includes(m5), 'Muted M5 must remain visible downstream');
    assert.equal(candIds.includes(m6), false, 'Isolated M6 must NEVER appear in candidates');
    for (const c of candidates) {
      assert.deepEqual(Object.keys(c).sort(), [
        'activeCoordinatorSessionId',
        'matterId',
        'status',
        'summary',
        'title',
      ]);
    }

    // A delivered queue receipt can be replayed after a newer turn starts.
    const baseUrl = await hub.app.listen({ host: '127.0.0.1', port: 0 });
    const api = new PierClient({ baseUrl, token: hub.journal.token });
    const client = new CaptainClient({ request: api.requestJson.bind(api) });
    const session = adapter.sessions.get(capNativeId)!;
    adapter.supportsImageInput = true;
    session.activityState = 'running';
    const hold = await api.send(capSessionId, 'hold', randomUUID(), {
      delivery: { mode: 'queue' },
    });
    const input = { images: [photo], requestId: randomUUID() };
    const pending = await client.sendMessage('cap-main', input);
    assert.equal(pending.receipt.queued, true);
    await api.cancelQueuedMessage(capSessionId, hold.queuedId!);
    session.activityState = 'idle';
    let dispatchedTurnId: string | undefined;
    try {
      const dispatched = await api.sendQueuedMessageNow(capSessionId, pending.receipt.queuedId!);
      dispatchedTurnId = dispatched.receipt?.turnId;
    } catch (error) {
      // On slow CI runners, the 2s queue backstop timer may start dispatching `pending`
      // right as `session.activityState` flips to `idle`.
      if (
        !(error instanceof PierClientError) ||
        (error.code !== 'queue_dispatching' && error.code !== 'queue_already_settled')
      ) {
        throw error;
      }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && session.messages.at(-1)?.images?.length !== 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      dispatchedTurnId = session.turns.at(-1)?.id;
    }
    assert.ok(dispatchedTurnId);
    assert.deepEqual(session.messages.at(-1)?.images, [photo]);
    const current = await client.sendMessage('cap-main', { text: 'current B' });
    const replay = await client.sendMessage('cap-main', input);
    assert.equal(replay.receipt.replayedFromQueue, true);
    assert.equal(replay.turnId, dispatchedTurnId);
    assert.equal(session.turns.at(-1)?.id, current.turnId);

    // 8. One sentence split into two independent tasks (dispatch_existing + create_matter with git worktree)
    const routeExisting = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: 'task-room',
        matterId: m1,
        intent: '查询今天下午可用会议室 MARKER_A_7K',
      },
    });
    assert.equal(routeExisting.statusCode, 200, routeExisting.body);
    assert.equal((routeExisting.json() as { state: string }).state, 'delivered');
    const { routes } = await client.listRoutes({ captainId: 'cap-main' });
    assert.equal(routes.find((r) => r.itemKey === 'task-room')?.sourceTurnId, current.turnId);
    const lead1Dispatched = adapter.sentForNative(lead1.id);
    assert.equal(lead1Dispatched.length, 1);
    const parsedRoute = parseSystemEnvelopes(lead1Dispatched[0]!);
    assert.equal(parsedRoute.hasSystemEnvelope, true);
    assert.ok(parsedRoute.humanBody.startsWith('查询今天下午可用会议室 MARKER_A_7K'));

    const routeCreate = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'create_matter',
        itemKey: 'task-pay-test',
        title: '支付回调超时单测',
        intent: '补齐支付回调超时单测 MARKER_B_9Q',
      },
    });
    assert.equal(routeCreate.statusCode, 200, routeCreate.body);
    const createdBody = routeCreate.json() as {
      state: string;
      receipt: {
        action: string;
        targetMatterId: string;
        targetSessionId: string;
        worktreeManaged: boolean;
      };
    };
    assert.equal(createdBody.state, 'delivered');
    assert.equal(createdBody.receipt.action, 'created');
    assert.equal(
      createdBody.receipt.worktreeManaged,
      true,
      'real git repo must yield managed worktree',
    );
    const m2NativeId = await nativeIdOf(createdBody.receipt.targetSessionId);
    const m2Texts = adapter.sentForNative(m2NativeId);
    assert.ok(m2Texts.some((t) => t.includes('MARKER_B_9Q')));
    assert.equal(
      m2Texts.some((t) => t.includes('MARKER_A_7K')),
      false,
    );
    assert.equal(
      adapter.sentForNative(lead1.id).some((t) => t.includes('MARKER_B_9Q')),
      false,
    );

    // Isolated matter M6 cannot be dispatched to directly
    const isolatedDispatch = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'dispatch_existing',
        itemKey: 'task-isolated',
        matterId: m6,
        intent: '尝试派发到隔离事项',
      },
    });
    assert.equal(isolatedDispatch.statusCode, 403);

    // 9. Ambiguity choice pills + concurrent double-resolve CAS
    const askRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeaders,
      payload: {
        action: 'ask_user',
        itemKey: 'task-retry',
        intent: '把超时重试阈值改成两次',
        matterIds: [m3, m4],
        reason: 'ambiguous',
      },
    });
    assert.equal(askRes.statusCode, 200, askRes.body);
    const askBody = askRes.json() as {
      state: string;
      choice: {
        id: string;
        version: number;
        options: Array<{ optionId: string; matterId?: string }>;
      };
    };
    assert.equal(askBody.state, 'waiting_user_confirmation');
    const optM3 = askBody.choice.options.find((o) => o.matterId === m3)!;
    const optM4 = askBody.choice.options.find((o) => o.matterId === m4)!;

    const captainTurnsBeforeChoice = adapter.sentForNative(capNativeId).length;
    const [res1, res2] = await Promise.all([
      hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/choices/${askBody.choice.id}/resolve`,
        headers: hub.headers,
        payload: { optionId: optM3.optionId, expectedVersion: askBody.choice.version },
      }),
      hub.app.inject({
        method: 'POST',
        url: `/api/plugins/captain/choices/${askBody.choice.id}/resolve`,
        headers: hub.headers,
        payload: { optionId: optM4.optionId, expectedVersion: askBody.choice.version },
      }),
    ]);
    const codes = [res1.statusCode, res2.statusCode].sort();
    assert.deepEqual(codes, [200, 409], 'concurrent choice resolution must allow exactly 1 winner');
    assert.equal(
      adapter.sentForNative(capNativeId).length,
      captainTurnsBeforeChoice,
      'choice resolution must consume 0 extra Captain turns',
    );
    const totalDelivered =
      adapter.sentForNative(lead3.id).length + adapter.sentForNative(lead4.id).length;
    assert.equal(totalDelivered, 1, 'exactly one target lead must receive the message');

    // 10. Upstream lead-only L0 capture via real EventStore turn.completed (waiting-approval) + inline reply (Δ captain = 0)
    adapter.completeAssistantTurn(
      lead1.id,
      '需要你的确认：是否执行方案 A？',
      'lead1-decision-turn',
    );
    adapter.completeAssistantTurn(lead5.id, '需要你的确认：静音事项测试？', 'lead5-muted-turn');
    adapter.completeAssistantTurn(
      lead6.id,
      '需要你的确认：PRIVATE_MARKER_6Z 隔离测试？',
      'lead6-isolated-turn',
    );
    adapter.completeAssistantTurn(
      capNativeId,
      '需要你的确认：船长自身回复不应被总览捕获？',
      'cap-anti-loop-turn',
    );
    for (const nativeId of [lead1.id, lead5.id, lead6.id, capNativeId]) {
      const s = adapter.sessions.get(nativeId);
      if (s) s.activityState = 'waiting-approval';
    }

    for (const [sid, turnId] of [
      [lead1Pub, 'lead1-decision-turn'],
      [lead5Pub, 'lead5-muted-turn'],
      [lead6Pub, 'lead6-isolated-turn'],
      [capSessionId, 'cap-anti-loop-turn'],
    ] as const) {
      await hub.events.queueNative(sid, {
        type: 'turn.completed',
        turnId,
      });
      await hub.events.publishNative();
      await new Promise((r) => setTimeout(r, 30));
    }

    let openItems: Array<{ id: string; matterId: string; sessionId: string; version: number }> = [];
    for (let i = 0; i < 40; i++) {
      const inboxRes = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?state=open',
        headers: hub.headers,
      });
      openItems = (inboxRes.json() as { items: typeof openItems }).items;
      if (openItems.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(
      openItems.length,
      1,
      `only unmuted non-isolated lead M1 must enter pending inbox; events=${JSON.stringify(
        hub.emittedEvents.map((e) => ({ type: e.type, sid: e.sessionId })),
      )}`,
    );
    assert.equal(openItems[0]!.matterId, m1);

    const capCountBeforeReply = adapter.sentForNative(capNativeId).length;
    const lead1CountBeforeReply = adapter.sentForNative(lead1.id).length;
    const lead3CountBeforeReply = adapter.sentForNative(lead3.id).length;

    const replyRes = await hub.app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${openItems[0]!.id}/reply`,
      headers: hub.headers,
      payload: {
        text: '采用方案 A，继续执行。',
        expectedVersion: openItems[0]!.version,
      },
    });
    assert.equal(replyRes.statusCode, 200, replyRes.body);
    assert.equal(
      adapter.sentForNative(capNativeId).length - capCountBeforeReply,
      0,
      'Δ captain turns must be 0 on inline reply',
    );
    assert.equal(
      adapter.sentForNative(lead1.id).length - lead1CountBeforeReply,
      1,
      'Δ target lead messages must be 1 on inline reply',
    );
    assert.equal(
      adapter.sentForNative(lead3.id).length - lead3CountBeforeReply,
      0,
      'Δ other lead messages must be 0 on inline reply',
    );

    // 11. Projection & SSE contract verification
    const projRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/projection',
      headers: hub.headers,
    });
    assert.equal(projRes.statusCode, 200);
    const proj = projRes.json<CaptainProjectionResponse>();
    assert.equal(proj.schemaVersion, 1);
    assert.equal(proj.latestDigest, null);
    assert.equal(proj.captains.length, 1);
    const projJson = JSON.stringify(proj);
    assert.equal(projJson.includes('PRIVATE_MARKER_6Z'), false, 'isolated marker must never leak');
    assert.equal(projJson.includes(m6), false, 'isolated matter ID must never leak');

    // Wait briefly for async plugin event dispatch
    await new Promise((r) => setTimeout(r, 100));
    const emittedTypes = new Set(hub.emittedEvents.map((e) => e.type));
    assert.ok(emittedTypes.has('plugin.captain.route.dispatched'));
    assert.ok(emittedTypes.has('plugin.captain.choice.pending'));
    assert.ok(emittedTypes.has('plugin.captain.choice.resolved'));
    assert.ok(emittedTypes.has('plugin.captain.inbox.updated'));

    // 12. Briefing coexistence anti-loop: Captain turn events are NOT captured by Briefing
    const briefingItemsRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items',
      headers: hub.headers,
    });
    assert.equal(briefingItemsRes.statusCode, 200);
    const briefingItems = (briefingItemsRes.json() as { items: Array<{ sessionId?: string }> })
      .items;
    assert.equal(
      briefingItems.some((item) => item.sessionId === capSessionId),
      false,
      'Briefing must NEVER capture Captain session events',
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain full Hub E2E (SQLite): static pointer, 0-byte turns, split routes + worktree, choice CAS, inline reply, exclusions, projection/SSE, Briefing anti-loop', async () => {
  await runCoreCaptainHubFlow('sqlite');
});

test('Captain full Hub E2E (PGlite / PostgreSQL): full parity across routing, inbox, projection, and anti-loop', async () => {
  await runCoreCaptainHubFlow('postgres');
});

test('Captain HTTP messages preserve image-only and mixed turns, ACL, receipts and image limits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-images-'));
  const adapter = new ControlledAdapter();
  adapter.supportsImageInput = true;
  const hub = await startTestHub({
    dir,
    adapter,
    plugins: [createCaptainPlugin()],
    policy: {
      resolvePrincipal: (req) =>
        req.headers.authorization === 'Bearer other' ? { id: 'other', role: 'user' } : undefined,
    },
  });
  const store = new SqliteCaptainStore(dir);
  t.after(async () => {
    store.close();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await hub.app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: hub.journal.token });
  const client = new CaptainClient({ request: api.requestJson.bind(api) });
  const id = 'cap-images';
  const started = await client.startCaptain({ id, agent: 'codex', cwd: dir });
  const session = adapter.sessions.get(started.receipt!.nativeId)!;
  const requestId = randomUUID();
  const pure = await client.sendMessage(id, { images: [photo], requestId });
  assert.equal(pure.requestId, requestId);
  assert.equal(pure.turnId, session.messages.at(-1)!.turnId);
  assert.equal(pure.receipt.turnId, pure.turnId);
  assert.deepEqual((await api.operation(requestId)).receipt, pure.receipt);
  assert.equal(session.messages.at(-1)!.text, '');
  assert.deepEqual(session.messages.at(-1)!.images, [photo]);
  const turn = store.getTurnByRequestId(requestId);
  assert.equal(turn?.sourceTurnId, pure.turnId);
  assert.equal(turn?.inputRef, 'session-turn');
  assert.deepEqual(await client.sendMessage(id, { text: '', images: [photo], requestId }), pure);
  await assert.rejects(client.sendMessage(id, { images: [photo, photo], requestId }), {
    code: 'request_conflict',
  });

  // Uncompressed PNG above the daemon's default 512 KiB body limit. Three fit the
  // message route's wire budget but exceed the aggregate decoded image budget.
  const sharp = createRequire(new URL('../apps/daemon/package.json', import.meta.url))('sharp');
  const png: Buffer = await sharp({
    create: { width: 1024, height: 912, channels: 3, background: 'blue' },
  })
    .png({ compressionLevel: 0 })
    .toBuffer();
  const large: ReplyImage = { mediaType: 'image/png', data: png.toString('base64') };
  const text = '  **看看这两张图**\n\n- 保留空格  ';
  const mixed = await client.sendMessage(id, { text, images: [large, photo] });
  assert.notEqual(mixed.turnId, pure.turnId);
  assert.equal(session.messages.at(-1)!.text, text);
  assert.deepEqual(session.messages.at(-1)!.images, [large, photo]);
  assert.equal(store.getTurnByRequestId(mixed.requestId)?.inputRef, text);

  const other = new PierClient({ baseUrl, token: 'other' });
  const outsider = new CaptainClient({ request: other.requestJson.bind(other) });
  await assert.rejects(outsider.sendMessage(id, { images: [photo] }), {
    status: 404,
    code: 'captain_not_found',
  });
  await assert.rejects(client.sendMessage(id, { text: '  ', images: [] }), { status: 400 });
  await assert.rejects(client.sendMessage(id, { text: 'x'.repeat(16_001), images: [photo] }), {
    status: 400,
  });
  await assert.rejects(
    client.sendMessage(id, { images: Array(replyImageLimits.count + 1).fill(photo) }),
    { status: 400 },
  );
  // One extra decoded byte still fits the per-image base64 length bound.
  const overLimit = Buffer.alloc(replyImageLimits.bytesPerImage + 1).toString('base64');
  for (const images of [[{ ...photo, data: overLimit }], [large, large, large]]) {
    await assert.rejects(client.sendMessage(id, { images }), {
      status: 413,
      code: 'image_too_large',
    });
  }
  for (const invalid of [
    { ...photo, data: '!!!!' },
    { ...photo, mediaType: 'image/jpeg' as const },
  ]) {
    const failedId = randomUUID();
    await assert.rejects(client.sendMessage(id, { text, images: [invalid], requestId: failedId }), {
      status: 400,
      code: 'invalid_image',
    });
    assert.equal(store.getTurnByRequestId(failedId), undefined);
  }
  adapter.supportsImageInput = false;
  await assert.rejects(client.sendMessage(id, { text, images: [photo] }), {
    status: 409,
    code: 'image_input_unavailable',
  });
  assert.equal(
    session.messages.length,
    3,
    'only the initial, image-only and mixed turns reached the adapter',
  );

  adapter.supportsImageInput = true;
  session.activityState = 'running';
  const waiting = await api.send(started.sessionId, 'wait', randomUUID(), {
    delivery: { mode: 'queue' },
  });
  assert.equal(waiting.queued, true);
  const queued = await client.sendMessage(id, { images: [photo] });
  assert.equal(queued.receipt.queued, true);
  assert.equal(queued.turnId, undefined);
  assert.equal(store.getTurnByRequestId(queued.requestId), undefined);
  assert.equal(store.getLatestTurn(id, started.generation)?.sourceTurnId, mixed.turnId);
});

test('Captain graceful degradation when Matters is not installed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-no-matters-'));
  const adapter = new ControlledAdapter();
  const hub = await startTestHub({
    dir,
    adapter,
    plugins: [createCaptainPlugin()],
  });
  try {
    const res = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/status',
      headers: hub.headers,
    });
    assert.equal(res.statusCode, 200);
    const status = res.json<CaptainStatusResponse>();
    assert.equal(status.mattersDependency, 'not_installed');
    assert.ok(status.mattersMessage);
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Matters bootstrap requestId idempotency prevents duplicate matters on crash re-entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-idempotent-'));
  const adapter = new ControlledAdapter();
  const hub = await startTestHub({
    dir,
    adapter,
    plugins: [createMattersPlugin()],
  });
  try {
    const reqId = randomUUID();
    const first = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.headers,
      payload: {
        title: '幂等事项',
        prompt: '初始化任务',
        agent: 'codex',
        cwd: dir,
        requestId: reqId,
      },
    });
    assert.equal(first.statusCode, 200, first.body);
    const second = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.headers,
      payload: {
        title: '幂等事项',
        prompt: '初始化任务',
        agent: 'codex',
        cwd: dir,
        requestId: reqId,
      },
    });
    assert.equal(second.statusCode, 200, second.body);
    const firstId = (first.json() as { matter: { id: string } }).matter.id;
    const secondId = (second.json() as { matter: { id: string } }).matter.id;
    assert.equal(secondId, firstId, 'same requestId must return the existing matter');
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});
