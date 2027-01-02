import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type Detail,
  type NativeSession,
  type PierEvent,
  type Session,
} from '../../../packages/core/src/index.ts';
import type { PierPlugin, PierPluginServerHost } from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import { PierClient } from '../../../packages/sdk/src/index.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../../../apps/daemon/src/storage/postgres.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import {
  CaptainClient,
  STATIC_CAPTAIN_ROLE_POINTER,
  createCaptainPlugin,
  type CaptainInstance,
  type CaptainSelfHandoverResult,
  type CaptainStore,
} from '../src/index.ts';
import { registerCaptainCli } from '../src/cli.ts';

const TEST_SOURCE = 'codex.bbbbbbbbbbbbbbbbbbbbbbbb';
const AGY_SOURCE = 'agy.aaaaaaaaaaaaaaaaaaaaaaaa';
const AGY_APP_SOURCE = 'agy-app.cccccccccccccccccccccccc';

interface FakeSessionRecord {
  id: string;
  agent: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
  approvals: Array<{ id: string; kind: string; title: string; detail?: string }>;
  pendingQuestions: Array<{
    key: string;
    turnId: string;
    blocking: boolean;
    skip: 'none';
    questions: Array<{
      id: string;
      title: string;
      allowCustom: boolean;
      options: Array<{ label: string; value: string; description?: string }>;
    }>;
  }>;
}

class HandoverTestAdapter implements Adapter {
  readonly agent: string;
  readonly supportsPierMcp: boolean;
  readonly sessions = new Map<string, FakeSessionRecord>();
  readonly sentTexts = new Map<string, string[]>();
  readonly createdCalls: Array<{ cwd: string; text: string; nativeId: string }> = [];
  private seq = 0;

  constructor(agent = 'codex', supportsPierMcp = true) {
    this.agent = agent;
    this.supportsPierMcp = supportsPierMcp;
  }

  addSession(opts: {
    id: string;
    title: string;
    cwd: string;
    activityState?: Session['activity']['state'];
  }): FakeSessionRecord {
    const now = new Date().toISOString();
    const rec: FakeSessionRecord = {
      id: opts.id,
      agent: this.agent,
      title: opts.title,
      cwd: opts.cwd,
      createdAt: now,
      updatedAt: now,
      messages: [],
      turns: [],
      activityState: opts.activityState ?? 'idle',
      approvals: [],
      pendingQuestions: [],
    };
    this.sessions.set(opts.id, rec);
    return rec;
  }

  completeAssistantTurn(nativeId: string, assistantText: string, turnId: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Session not found: ${nativeId}`);
    s.messages.push({ id: `a-${++this.seq}`, role: 'assistant', text: assistantText, turnId });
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
    if (!s) throw new PierError('not_found', `Session not found: ${nativeId}`, 404);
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
    if (!s) throw new PierError('not_found', `Session not found: ${nativeId}`, 404);
    return {
      session: {
        nativeId: s.id,
        id: s.id,
        agent: this.agent,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        activity: { state: s.activityState },
      } as unknown as Session,
      access: { mode: 'reply' },
      messages: s.messages.map((m) => ({ ...m, at: s.updatedAt })),
      turns: s.turns,
      approvals: s.approvals,
      pendingQuestions: s.pendingQuestions,
    } as unknown as Detail;
  }

  async create(cwd: string, text: string) {
    const nativeId = `${this.agent}-cap-${++this.seq}`;
    const turnId = `turn-${nativeId}-1`;
    const now = new Date().toISOString();
    this.sessions.set(nativeId, {
      id: nativeId,
      agent: this.agent,
      title: `Captain ${nativeId}`,
      cwd,
      createdAt: now,
      updatedAt: now,
      messages: [
        { id: `u-${this.seq}`, role: 'user', text, turnId },
        { id: `a-${this.seq}`, role: 'assistant', text: '已就绪。', turnId },
      ],
      turns: [{ id: turnId, status: 'completed' }],
      activityState: 'idle',
      approvals: [],
      pendingQuestions: [],
    });
    this.sentTexts.set(nativeId, [text]);
    this.createdCalls.push({ cwd, text, nativeId });
    return { nativeId, turnId };
  }

  async send(nativeId: string, text: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', `Session not found: ${nativeId}`, 404);
    const turnId = `turn-${nativeId}-${s.turns.length + 1}`;
    s.messages.push({ id: `u-${Date.now()}-${s.messages.length}`, role: 'user', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = new Date().toISOString();
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: this.supportsPierMcp };
  }
}

async function runSelfHandoverE2ESuite(driver: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-self-handover-${driver}-`));
  let pglite: PGlite | undefined;
  if (driver === 'postgres') {
    pglite = new PGlite();
    await pglite.waitReady;
  }

  const codexAdapter = new HandoverTestAdapter('codex', true);
  const agyAdapter = new HandoverTestAdapter('agy', true);
  const agyAppAdapter = new HandoverTestAdapter('agy-app', false);
  const lead = codexAdapter.addSession({ id: 'lead-alpha', title: 'Alpha Lead', cwd: dir });
  const lead2 = codexAdapter.addSession({ id: 'lead-beta', title: 'Beta Lead', cwd: dir });
  const lead3 = codexAdapter.addSession({ id: 'lead-gamma', title: 'Gamma Lead', cwd: dir });

  const storage = pglite
    ? createPostgresHubStorage({
        stateDir: dir,
        executor: pglite,
      })
    : undefined;
  if (storage) await storage.init();

  const journal = storage ? storage.journal : new SendJournal(dir);
  const events = storage ? storage.events : new EventStore(dir);
  const service = new PierService(
    [
      { adapter: codexAdapter, source: TEST_SOURCE },
      { adapter: agyAdapter, source: AGY_SOURCE },
      { adapter: agyAppAdapter, source: AGY_APP_SOURCE },
    ],
    () => true,
  );

  let probeHost: PierPluginServerHost | undefined;
  const probePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'test-handover-probe',
    name: 'Test Handover Probe',
    server(host) {
      probeHost = host;
    },
  };

  const emittedEvents: PierEvent[] = [];
  const app = buildServer({
    service,
    journal,
    events,
    plugins: [createMattersPlugin(), createCaptainPlugin(), probePlugin],
    ...(storage && { storage }),
    onEvent(event) {
      emittedEvents.push(event);
    },
  });
  await app.ready();

  const mcpCreds = journal.sessionCredentials as SessionMcpCredentials;
  const wrappedMcp = mcpCreds.wrap(TEST_SOURCE, {
    access: () => 'read-write',
    servers: () => ({
      pier_sessions: { command: 'node', args: [], env: {} },
    }),
    remember: () => {},
  });
  const headers = { authorization: `Bearer ${journal.token}` };
  const mcpHeadersForRequest = (requestId: string) => {
    const servers = wrappedMcp.servers('read-write', { requestId });
    const credential = servers.pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(credential, `Expected daemon-minted MCP credential for requestId=${requestId}`);
    return { 'x-pier-mcp-session-credential': credential };
  };
  const mcpHeadersForSession = (sessionId: string) => {
    const servers = wrappedMcp.servers('read-write', { sessionId });
    const credential = servers.pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(credential, `Expected daemon-minted MCP credential for sessionId=${sessionId}`);
    return { 'x-pier-mcp-session-credential': credential };
  };

  try {
    // 1. Start Captain Gen 1 and discover lead public session ID.
    const startReqId = randomUUID();
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers,
      payload: {
        id: 'cap-main',
        name: '总船长',
        agent: 'codex',
        cwd: dir,
        prompt: '启动初始化',
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const started = startRes.json() as {
      captain: CaptainInstance;
      sessionId: string;
      generation: number;
    };
    const gen1SessionId = started.sessionId;
    const gen1NativeId = codexAdapter.createdCalls[0]!.nativeId;
    assert.equal(started.generation, 1);

    const sessionsRes = await app.inject({ method: 'GET', url: '/api/sessions', headers });
    const allSessions = (sessionsRes.json() as { sessions: Array<{ id: string; title: string }> })
      .sessions;
    const leadSessionId = allSessions.find((s) => s.title === lead.title)!.id;
    const lead2SessionId = allSessions.find((s) => s.title === lead2.title)!.id;
    const lead3SessionId = allSessions.find((s) => s.title === lead3.title)!.id;

    // 2. Create 3 Matters (so each generates an independent inbox item), active route, policy memory, triage policy, exclusions.
    const bootstrapMatter = async (title: string, coordSessionId: string) => {
      const mRes = await app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers,
        payload: {
          title,
          summary: `${title} 摘要`,
          coordinatorSessionId: coordSessionId,
        },
      });
      assert.equal(mRes.statusCode, 200, mRes.body);
      return (mRes.json() as { matter: { id: string } }).matter.id;
    };
    const matterId = await bootstrapMatter('核心交付事项', leadSessionId);
    await bootstrapMatter('回滚演练事项', lead2SessionId);
    await bootstrapMatter('灰名单治理事项', lead3SessionId);

    // Policy memory
    const polRes = await app.inject({
      method: 'PUT',
      url: '/api/plugins/captain/captains/cap-main/policies/release_window',
      headers,
      payload: { value: '晚间 21:00 后发版' },
    });
    assert.equal(polRes.statusCode, 200, polRes.body);

    // Triage policy
    const triagePolRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/policies',
      headers,
      payload: {
        captainId: 'cap-main',
        patternKind: 'keyword',
        patternValue: '常规心跳',
        action: 'digest',
        note: '心跳播报归入航志',
      },
    });
    assert.equal(triagePolRes.statusCode, 200, triagePolRes.body);

    // Matter exclusions
    await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/exclusions',
      headers,
      payload: { matterId: 'matter-muted-1', mode: 'mute' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/exclusions',
      headers,
      payload: { matterId: 'matter-isolated-1', mode: 'isolate' },
    });

    // Route via Gen 1 MCP
    const routeRes = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_route',
      headers: mcpHeadersForRequest(startReqId),
      payload: {
        action: 'dispatch_existing',
        itemKey: 'item-1',
        matterId,
        intent: '请检查主干发布清单',
      },
    });
    assert.equal(routeRes.statusCode, 200, routeRes.body);

    // Create 3 L0 waiting-input inbox items via real EventStore events -> then transition 1 to delegated and 1 to snoozed
    const seedWaitingInput = (
      nativeId: string,
      turnId: string,
      text: string,
      questionTitle: string,
    ) => {
      codexAdapter.completeAssistantTurn(nativeId, text, turnId);
      const s = codexAdapter.sessions.get(nativeId)!;
      s.activityState = 'waiting-input';
      s.pendingQuestions = [
        {
          key: `q-${turnId}`,
          turnId,
          blocking: true,
          skip: 'none',
          questions: [
            {
              id: 'q1',
              title: questionTitle,
              allowCustom: false,
              options: [
                { label: '方案 A', value: 'opt-a' },
                { label: '方案 B', value: 'opt-b' },
              ],
            },
          ],
        },
      ];
    };
    seedWaitingInput(
      lead.id,
      'esc-turn-open',
      '需要你的确认：是否批准发布窗口 A？\n- 方案 A：今晚执行\n- 方案 B：顺延',
      '是否批准发布窗口 A？',
    );
    seedWaitingInput(
      lead2.id,
      'esc-turn-delegated',
      '需要你的确认：是否需要补充回滚演练？\n- 方案 A：补充演练\n- 方案 B：跳过',
      '是否需要补充回滚演练？',
    );
    seedWaitingInput(
      lead3.id,
      'esc-turn-snoozed',
      '需要你的确认：是否延后灰名单清理？\n- 方案 A：延后 24 小时\n- 方案 B：立即清理',
      '是否延后灰名单清理？',
    );
    for (const [sid, turnId] of [
      [leadSessionId, 'esc-turn-open'],
      [lead2SessionId, 'esc-turn-delegated'],
      [lead3SessionId, 'esc-turn-snoozed'],
    ] as const) {
      await events.queueNative(sid, {
        type: 'turn.completed',
        turnId,
      });
      await events.publishNative();
      await new Promise((r) => setTimeout(r, 30));
    }

    // Wait briefly for collector to materialize all 3 escalation inbox items.
    let inboxItems: Array<{ id: string; state: string; version: number; summary: string }> = [];
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/plugins/captain/inbox?captainId=cap-main',
        headers,
      });
      inboxItems = (res.json() as { items: typeof inboxItems }).items;
      if (inboxItems.length >= 3) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(inboxItems.length, 3, 'Expected 3 inbox items before handover');

    const itemDelegated = inboxItems.find((i) => i.summary.includes('回滚演练'))!;
    const itemSnoozed = inboxItems.find((i) => i.summary.includes('灰名单'))!;
    const itemOpen = inboxItems.find((i) => i.summary.includes('发布窗口 A'))!;
    assert.ok(itemDelegated && itemSnoozed && itemOpen);

    // Transition 1 to delegated (via decide delegateToCaptain) and 1 to snoozed
    const delRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(itemDelegated.id)}/decide`,
      headers,
      payload: { delegateToCaptain: true, expectedVersion: itemDelegated.version },
    });
    assert.equal(delRes.statusCode, 200, delRes.body);
    const snoozeRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/captain/inbox/${encodeURIComponent(itemSnoozed.id)}/snooze`,
      headers,
      payload: { durationMinutes: 60, expectedVersion: itemSnoozed.version },
    });
    assert.equal(snoozeRes.statusCode, 200, snoozeRes.body);

    // 3. Quiet-window guard: running / waiting-approval / waiting-input MUST block external REST handover with 409.
    const gen1Rec = codexAdapter.sessions.get(gen1NativeId)!;
    gen1Rec.activityState = 'running';
    const blockedRunning = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: { summary: '上下文偏长，准备瘦身' },
    });
    assert.equal(blockedRunning.statusCode, 409, blockedRunning.body);
    const blockedRunningBody = blockedRunning.json() as {
      error?: { code?: string; details?: { blockedReasons?: string[] } };
      code?: string;
    };
    const runningCode = blockedRunningBody.error?.code ?? blockedRunningBody.code;
    assert.equal(runningCode, 'captain_quiet_window_blocked');

    gen1Rec.activityState = 'waiting-approval';
    const blockedApproval = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: {},
    });
    assert.equal(blockedApproval.statusCode, 409);

    gen1Rec.activityState = 'waiting-input';
    const blockedInput = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: {},
    });
    assert.equal(blockedInput.statusCode, 409);

    // Explicit agy-app target must be rejected with clear recommendation for agy.
    gen1Rec.activityState = 'idle';
    const agyAppRejected = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: { agent: 'agy-app' },
    });
    assert.equal(agyAppRejected.statusCode, 400, agyAppRejected.body);
    assert.match(agyAppRejected.body, /agy/);

    // 4. Lossless handover Gen 1 -> Gen 2 when idle (with explicit requestId for idempotent replay test).
    const handoverReq1 = randomUUID();
    const handover1Res = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: {
        summary: '瘦身交接：保留全部待拍板事项',
        reason: 'context_slim',
        requestId: handoverReq1,
      },
    });
    assert.equal(handover1Res.statusCode, 200, handover1Res.body);
    const h1 = handover1Res.json<CaptainSelfHandoverResult>();
    assert.equal(h1.ok, true);
    assert.equal(h1.captainId, 'cap-main');
    assert.equal(h1.fromGeneration, 1);
    assert.equal(h1.toGeneration, 2);
    assert.equal(h1.fromSessionId, gen1SessionId);
    assert.notEqual(h1.toSessionId, gen1SessionId);
    assert.equal(h1.selfInitiated, false);
    assert.equal(h1.forced, false);
    assert.equal(h1.replayed, false);
    assert.equal(h1.pendingInboxCount, 3);
    assert.ok(h1.activeRoutesCount >= 1);
    assert.equal(h1.policyCount, 1);
    assert.equal(h1.triagePolicyCount, 1);
    assert.ok(h1.auditEntryId);
    assert.equal(h1.farewellDelivered, true);
    assert.equal(h1.captain.name, '总船长');
    assert.equal(h1.captain.policyRevision, 1);
    assert.deepEqual(h1.captain.scope.excludeGroupIds, ['matter-muted-1']);
    assert.deepEqual(h1.captain.scope.isolatedGroupIds, ['matter-isolated-1']);

    const gen2SessionId = h1.toSessionId;
    const gen2Create = codexAdapter.createdCalls[1]!;
    assert.ok(gen2Create, 'Gen 2 session must be created');
    const gen2NativeId = gen2Create.nativeId;
    assert.ok(
      gen2Create.text.endsWith(STATIC_CAPTAIN_ROLE_POINTER),
      'Gen 2 first turn must preserve exact STATIC_CAPTAIN_ROLE_POINTER',
    );
    const briefPart = gen2Create.text.slice(
      0,
      gen2Create.text.length - STATIC_CAPTAIN_ROLE_POINTER.length,
    );
    assert.ok(
      briefPart.length <= 3210,
      `Handover brief must stay bounded, got ${briefPart.length}`,
    );
    assert.match(briefPart, /瘦身交接：保留全部待拍板事项/);
    assert.match(briefPart, /发布窗口 A/);
    assert.match(briefPart, /回滚演练/);
    assert.match(briefPart, /灰名单/);
    assert.match(briefPart, /release_window/);
    assert.match(briefPart, /分诊策略计数：1/);

    // Retirement farewell notice must land on retired Gen 1 via skipTargetRedirect=true and NEVER redirect onto Gen 2.
    const gen1TextsAfterHandover = codexAdapter.sentTexts.get(gen1NativeId) ?? [];
    const gen2TextsAfterHandover = codexAdapter.sentTexts.get(gen2NativeId) ?? [];
    assert.ok(
      gen1TextsAfterHandover.some((text) => text.includes('[船长换代通知]')),
      'Retired Gen 1 must receive the retirement farewell notice directly',
    );
    assert.equal(
      gen2TextsAfterHandover.some((text) => text.includes('[船长换代通知]')),
      false,
      'Newly activated Gen 2 must NEVER receive a redirected retirement farewell notice',
    );

    // Subsequent human turn on Gen 2 MUST inject ZERO bytes.
    const humanText = '检查刚才的发布窗口进展';
    const sendGen2Res = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/messages',
      headers,
      payload: { text: humanText },
    });
    assert.equal(sendGen2Res.statusCode, 200, sendGen2Res.body);
    assert.equal(codexAdapter.sentTexts.get(gen2NativeId)?.at(-1), humanText);

    // 1-hop redirect from retired Gen 1 -> active Gen 2.
    const redirect1To2 = await probeHost?.resolveSessionTarget?.(gen1SessionId);
    assert.deepEqual(redirect1To2, {
      targetSessionId: gen2SessionId,
      reason: 'captain_generation_handover',
      hops: 1,
      chain: [gen1SessionId, gen2SessionId],
    });
    assert.equal(await probeHost?.resolveSessionTarget?.(gen2SessionId), undefined);

    // SSE handover.completed event must have been emitted.
    assert.ok(
      emittedEvents.some(
        (e) => e.type === 'plugin.captain.handover.completed' && e.sessionId === gen2SessionId,
      ),
      'Expected plugin.captain.handover.completed SSE event',
    );

    // Idempotent replay with same requestId MUST return Gen 2 with zero new sessions.
    const createdCountBeforeReplay = codexAdapter.createdCalls.length;
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-main/handover',
      headers,
      payload: { requestId: handoverReq1 },
    });
    assert.equal(replayRes.statusCode, 200, replayRes.body);
    const replay = replayRes.json<CaptainSelfHandoverResult>();
    assert.equal(replay.replayed, true);
    assert.equal(replay.toSessionId, gen2SessionId);
    assert.equal(replay.fromSessionId, gen1SessionId);
    assert.equal(codexAdapter.createdCalls.length, createdCountBeforeReplay);

    // Verify defaultCaptainId, inbox, routes, policies, triage policies 100% preserved.
    const statusAfter = (
      await app.inject({ method: 'GET', url: '/api/plugins/captain/status', headers })
    ).json() as { defaultCaptainId?: string };
    assert.equal(statusAfter.defaultCaptainId, 'cap-main');

    // Retired Gen 1 is blocked from MCP tools; active Gen 2 can immediately call captain_inbox_list & captain_inbox_resolve!
    const gen1McpBlocked = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_inbox_list',
      headers: mcpHeadersForRequest(startReqId),
      payload: {},
    });
    assert.equal(gen1McpBlocked.statusCode, 409, gen1McpBlocked.body);

    const gen2InboxList = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_inbox_list',
      headers: mcpHeadersForSession(gen2SessionId),
      payload: {},
    });
    assert.equal(gen2InboxList.statusCode, 200, gen2InboxList.body);
    const gen2Items = (gen2InboxList.json() as { items: Array<{ id: string; state: string }> })
      .items;
    assert.equal(gen2Items.length, 3, 'Gen 2 must see all 3 open/delegated/snoozed inbox items');

    const gen2ResolveRes = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_inbox_resolve',
      headers: mcpHeadersForSession(gen2SessionId),
      payload: {
        action: 'dismiss',
        itemId: itemOpen.id,
        reason: 'gen2_verified_resolved',
      },
    });
    assert.equal(gen2ResolveRes.statusCode, 200, gen2ResolveRes.body);

    // 5. Self-initiated MCP captain_handover (Gen 2 -> Gen 3) MUST succeed while Gen 2 is `running` (no deadlock!).
    const gen2Rec = codexAdapter.sessions.get(gen2NativeId)!;
    gen2Rec.activityState = 'running';

    // However, waiting-approval still blocks even self-initiated handover unless force=true.
    gen2Rec.approvals = [{ id: 'app-1', kind: 'exec', title: 'Approve command' }];
    const selfBlockedApproval = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_handover',
      headers: mcpHeadersForSession(gen2SessionId),
      payload: { summary: '自触发换代（待审批应阻塞）' },
    });
    assert.equal(selfBlockedApproval.statusCode, 409, selfBlockedApproval.body);
    gen2Rec.approvals = [];

    const selfHandoverRes = await app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_handover',
      headers: mcpHeadersForSession(gen2SessionId),
      payload: {
        summary: '船长自触发瘦身换代',
        reason: 'self_slim',
      },
    });
    assert.equal(selfHandoverRes.statusCode, 200, selfHandoverRes.body);
    const h2 = selfHandoverRes.json<CaptainSelfHandoverResult>();
    assert.equal(h2.selfInitiated, true);
    assert.equal(h2.fromGeneration, 2);
    assert.equal(h2.toGeneration, 3);
    assert.equal(h2.fromSessionId, gen2SessionId);
    assert.notEqual(h2.toSessionId, gen2SessionId);
    assert.equal(h2.farewellDelivered, undefined, 'Self-initiated handover skips farewell notice');
    const gen3SessionId = h2.toSessionId;

    // Both Gen 1 and Gen 2 now resolve in strictly 1 hop to Gen 3!
    assert.deepEqual(await probeHost?.resolveSessionTarget?.(gen1SessionId), {
      targetSessionId: gen3SessionId,
      reason: 'captain_generation_handover',
      hops: 1,
      chain: [gen1SessionId, gen3SessionId],
    });
    assert.deepEqual(await probeHost?.resolveSessionTarget?.(gen2SessionId), {
      targetSessionId: gen3SessionId,
      reason: 'captain_generation_handover',
      hops: 1,
      chain: [gen2SessionId, gen3SessionId],
    });

    // 6. External force=true handover via default route /api/plugins/captain/handover & SDK/CLI.
    const gen3NativeId = codexAdapter.createdCalls[2]!.nativeId;
    const gen3Rec = codexAdapter.sessions.get(gen3NativeId)!;
    gen3Rec.activityState = 'running';

    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const pierClient = new PierClient({ baseUrl, token: journal.token });
    const capClient = new CaptainClient({ request: pierClient.requestJson.bind(pierClient) });

    await assert.rejects(
      () => capClient.handoverCaptain(undefined, { summary: '无 force 应拒绝' }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 && e.code === 'captain_quiet_window_blocked';
      },
    );

    const forcedRes = await capClient.handoverCaptain(undefined, {
      force: true,
      summary: '显式 force 强切到 Gen 4',
    });
    assert.equal(forcedRes.fromGeneration, 3);
    assert.equal(forcedRes.toGeneration, 4);
    assert.equal(forcedRes.forced, true);

    // Verify CLI `pier captain handover --json` end-to-end against the real HTTP server.
    const program = new Command();
    registerCaptainCli({
      program,
      client: () => pierClient,
    } as unknown as Parameters<typeof registerCaptainCli>[0]);
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      await program.parseAsync(
        ['node', 'pier', 'captain', 'handover', '--summary', 'CLI 瘦身交接', '--json'],
        { from: 'node' },
      );
    } finally {
      console.log = origLog;
    }
    const cliResult = JSON.parse(logs.join('\n')) as CaptainSelfHandoverResult;
    assert.equal(cliResult.ok, true);
    assert.equal(cliResult.fromGeneration, 4);
    assert.equal(cliResult.toGeneration, 5);
  } finally {
    await app.close();
    await storage?.close();
    await pglite?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain self-handover full E2E (SQLite): quiet window, brief, 1-hop redirect, MCP self-handover, idempotency & CLI', async () => {
  await runSelfHandoverE2ESuite('sqlite');
});

test('Captain self-handover full E2E (PGlite / PostgreSQL): full parity across quiet window, brief, 1-hop redirect, MCP & CLI', async () => {
  await runSelfHandoverE2ESuite('postgres');
});

test('Captain self-handover: dispatching routes block even self-initiated handover, and inherited agy-app auto-maps to local agy', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-self-handover-edge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { SqliteCaptainStore } = await import('../src/store/sqlite.ts');
  const { executeCaptainSelfHandover } = await import('../src/service-self-handover.ts');
  const store: CaptainStore = new SqliteCaptainStore(dir);
  t.after(() => store.close());

  const created: Array<{ agent: string; cwd: string }> = [];
  const mockHost = {
    stateDir: dir,
    workspace: () => ({ id: 'ws-edge', role: 'hub' as const }),
    listRuntimeRoots: () => [{ agent: 'agy', label: 'Agy', root: dir }],
    creationCapabilities: (agent: string) => ({ pierMcp: agent !== 'agy-app' }),
    readOperation: async () => undefined,
    requestAs: async () => ({
      session: { activity: { state: 'running' } },
      approvals: [],
      pendingQuestions: [],
    }),
    createSession: async (input: { agent: string; cwd: string }) => {
      created.push({ agent: input.agent, cwd: input.cwd });
      return { nativeId: 'agy-gen-2', sessionId: 'agy.dev.gen2', turnId: 'turn-agy-2' };
    },
  } as unknown as PierPluginServerHost;

  const cap = await store.createCaptain({
    workspaceId: 'ws-edge',
    ownerId: 'admin',
    id: 'cap-agy-app',
    name: 'AgyApp Captain',
    agent: 'agy-app',
    cwd: dir,
    sessionId: 'agy-app.dev.gen1',
    generation: 1,
  });
  await store.createGeneration({
    captainId: cap.id,
    generation: 1,
    createRequestId: randomUUID(),
    sessionId: 'agy-app.dev.gen1',
    state: 'active',
  });
  await store.createRoute({
    id: 'route-inflight-1',
    captainId: cap.id,
    generation: 1,
    sourceTurnId: 't-1',
    itemKey: 'k-1',
    action: 'dispatch_existing',
    state: 'dispatching',
    intentRef: 'inflight',
  });

  // Self-initiated MCP handover MUST still block when routes are dispatching.
  await assert.rejects(
    () =>
      executeCaptainSelfHandover(
        { host: mockHost, store },
        {
          captain: cap,
          mode: 'self_mcp',
          selfInitiated: true,
          subject: { id: 'admin', role: 'admin' },
          input: {},
        },
      ),
    (err: unknown) =>
      err instanceof PierError && err.code === 'captain_quiet_window_blocked' && err.status === 409,
  );

  // With force=true, inherited agy-app auto-maps to local agy runtime.
  const res = await executeCaptainSelfHandover(
    { host: mockHost, store },
    {
      captain: cap,
      mode: 'self_mcp',
      selfInitiated: true,
      subject: { id: 'admin', role: 'admin' },
      input: { force: true, summary: '迁移至 agy' },
    },
  );
  assert.ok(res);
  assert.equal(res.mappedFromAgyApp, true);
  assert.equal(res.captain.agent, 'agy');
  assert.equal(created.length, 1);
  assert.equal(created[0]!.agent, 'agy');
});

test('Captain self-handover: user_rest farewell uses sendSystemMessage with skipTargetRedirect=true (and skips safely if absent)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-self-handover-farewell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { SqliteCaptainStore } = await import('../src/store/sqlite.ts');
  const { executeCaptainSelfHandover } = await import('../src/service-self-handover.ts');
  const store: CaptainStore = new SqliteCaptainStore(dir);
  t.after(() => store.close());

  const systemMessages: Array<{
    sessionId: string;
    text: string;
    requestId: string;
    options?: { skipTargetRedirect?: boolean };
  }> = [];
  const requestAsCalls: Array<{ method: string; url: string }> = [];

  const mockHost = {
    stateDir: dir,
    workspace: () => ({ id: 'ws-farewell', role: 'hub' as const }),
    listRuntimeRoots: () => [{ agent: 'codex', label: 'Codex', root: dir }],
    creationCapabilities: () => ({ pierMcp: true }),
    readOperation: async () => undefined,
    requestAs: async (_subject: unknown, req: { method: string; url: string }) => {
      requestAsCalls.push({ method: req.method, url: req.url });
      return {
        session: { activity: { state: 'idle' } },
        approvals: [],
        pendingQuestions: [],
      };
    },
    createSession: async () => ({
      nativeId: 'codex-gen-2',
      sessionId: 'codex.dev.gen2',
      turnId: 'turn-2',
    }),
    sendSystemMessage: async (
      sessionId: string,
      text: string,
      requestId: string,
      options?: { skipTargetRedirect?: boolean },
    ) => {
      systemMessages.push({ sessionId, text, requestId, options });
      return { nativeId: 'codex-gen-1', sessionId };
    },
  } as unknown as PierPluginServerHost;

  const cap = await store.createCaptain({
    workspaceId: 'ws-farewell',
    ownerId: 'admin',
    id: 'cap-farewell',
    name: 'Farewell Captain',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.dev.gen1',
    generation: 1,
  });
  await store.createGeneration({
    captainId: cap.id,
    generation: 1,
    createRequestId: randomUUID(),
    sessionId: 'codex.dev.gen1',
    state: 'active',
  });

  const res = await executeCaptainSelfHandover(
    { host: mockHost, store },
    {
      captain: cap,
      mode: 'user_rest',
      selfInitiated: false,
      subject: { id: 'admin', role: 'admin' },
      input: { summary: '退任通知防重定向校验' },
    },
  );
  assert.ok(res);
  assert.equal(res.farewellDelivered, true);
  assert.equal(systemMessages.length, 1);
  assert.equal(systemMessages[0]!.sessionId, 'codex.dev.gen1');
  assert.deepEqual(systemMessages[0]!.options, { skipTargetRedirect: true });
  assert.match(systemMessages[0]!.text, /\[船长换代通知\]/);
  assert.equal(
    requestAsCalls.some((c) => c.method === 'POST' && c.url.includes('/messages')),
    false,
    'Farewell notice must never fall back to POST /api/sessions/:id/messages',
  );

  // When host lacks sendSystemMessage, skip farewell cleanly without calling POST /messages.
  const hostWithoutSystemSend = {
    ...mockHost,
    sendSystemMessage: undefined,
    createSession: async () => ({
      nativeId: 'codex-gen-3',
      sessionId: 'codex.dev.gen3',
      turnId: 'turn-3',
    }),
  } as unknown as PierPluginServerHost;
  const gen2Cap = (await store.getCaptainById(cap.id))!;
  const res2 = await executeCaptainSelfHandover(
    { host: hostWithoutSystemSend, store },
    {
      captain: gen2Cap,
      mode: 'user_rest',
      selfInitiated: false,
      subject: { id: 'admin', role: 'admin' },
      input: { summary: '无 sendSystemMessage 安全跳过' },
    },
  );
  assert.ok(res2);
  assert.equal(res2.farewellDelivered, undefined);
  assert.equal(
    requestAsCalls.some((c) => c.method === 'POST' && c.url.includes('/messages')),
    false,
  );
});
