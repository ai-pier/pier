import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PierError,
  historyLimits,
  parsePeerMessageEnvelope,
  type Adapter,
  type DetailReadOptions,
  type NativeChange,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  SESSION_REDIRECT_NOTICE,
  resolveSessionTargetChain,
} from '../apps/daemon/src/session-target-redirect.ts';
import {
  createMattersPlugin,
  ExternalDirectoryClient,
  MattersClient,
  MattersStore,
} from '../plugins/matters/src/index.ts';
import { DISTILL_PROMPT_EXTERNAL_ISOLATED } from '../plugins/matters/src/succession-adapter.ts';
import {
  createSuccessionPlugin,
  SqliteSuccessionStore,
  SuccessionClient,
  SuccessionEngine,
} from '../plugins/succession/src/index.ts';

class SuccessionMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly supportsPierMcp = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly messagesByNative = new Map<
    string,
    Array<{ role: 'user' | 'assistant'; text: string }>
  >();
  readonly sent: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  private listeners = new Set<(change: NativeChange) => void>();
  private createdSeq = 0;

  seed(
    nativeId: string,
    cwd: string,
    title: string,
    state: NativeSession['activity'] = { state: 'idle' },
  ) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: state,
    });
    this.messagesByNative.set(nativeId, [{ role: 'user', text: title }]);
  }

  emitChange(change: NativeChange) {
    for (const fn of this.listeners) fn(change);
  }

  setActivity(nativeId: string, state: NonNullable<NativeSession['activity']>['state']) {
    const s = this.sessions.get(nativeId);
    if (!s) return;
    s.activity = { state };
    s.updatedAt = new Date().toISOString();
    this.emitChange({ nativeId, scope: 'session' });
  }

  completeChildTurn(nativeId: string, replyText: string, turnId = `t-${Date.now()}`) {
    const s = this.sessions.get(nativeId);
    if (!s) return;
    const msgs = this.messagesByNative.get(nativeId) ?? [];
    msgs.push({ role: 'assistant', text: replyText });
    this.messagesByNative.set(nativeId, msgs);
    s.activity = { state: 'idle' };
    s.updatedAt = new Date().toISOString();
    this.emitChange({
      nativeId,
      scope: 'messages',
      transition: { type: 'turn.completed', turnId },
    });
  }

  async observe(listener: (change: NativeChange) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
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
    const list = this.messagesByNative.get(nativeId) ?? [];
    return {
      session,
      messages: list.map((m, idx) => ({
        id: `m-${idx}`,
        turnId: 't1',
        role: m.role,
        text: m.text,
        at: session.updatedAt,
      })),
      turns: [{ id: 't1', status: 'completed' as const }],
      access: { mode: 'reply' as const },
    };
  }

  async create(cwd: string, text: string) {
    this.createdSeq += 1;
    const nativeId = `gen-next-${this.createdSeq}`;
    this.seed(nativeId, cwd, `Coordinator Gen ${this.createdSeq + 1}`);
    this.sent.push({ nativeId, text });
    return { nativeId, turnId: `turn-create-${this.createdSeq}` };
  }

  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    this.sent.push({ nativeId, text, settings });
    const msgs = this.messagesByNative.get(nativeId) ?? [];
    msgs.push({ role: 'user', text });
    this.messagesByNative.set(nativeId, msgs);
    return { nativeId, turnId: `turn-${this.sent.length}` };
  }
}

test('daily fallback respects the daemon history window and keeps external isolation across refresh and snooze', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-daily-history-'));
  let now = new Date(2026, 11, 25, 5).getTime();
  let external = true;
  const windows: number[] = [];
  const mock = new SuccessionMockAdapter();
  mock.seed('daily', dir, 'Daily coordinator');
  const history = Array.from({ length: historyLimits.maxTurns + 1 }, (_, i) => ({
    id: String(i),
    role: 'user' as const,
    text: i === 0 ? 'outside window' : 'hi',
    at: new Date(now - (i === historyLimits.maxTurns ? 0 : 7_200_000)).toISOString(),
  }));
  const read = mock.read.bind(mock);
  mock.read = async (id, options?: DetailReadOptions) => {
    const detail = await read(id);
    if (id !== 'daily') return detail;
    const count = options?.recentTurns ?? 1;
    if (count > 1) windows.push(count);
    const page = history.slice(-count);
    return {
      ...detail,
      messages: page.map((m) => ({ ...m, turnId: m.id })),
      turns: page.map((m) => ({ id: m.id, status: 'completed' as const })),
      history: { before: page[0]!.id },
    };
  };
  const service = new PierService([{ adapter: mock, source: dir }], () => true);
  const sessionId = (await service.list()).sessions[0]!.id;
  const matters = new MattersStore(dir);
  const group = matters.createMatter({ title: 'Daily' });
  matters.assignSession(group.id, { sessionId, role: 'coordinator' });
  matters.close();
  const journal = new SendJournal(dir);
  const store = new SqliteSuccessionStore(dir);
  let engine!: SuccessionEngine;
  const app = buildServer({
    service,
    journal,
    plugins: [
      createMattersPlugin(),
      {
        id: 'daily-test',
        name: 'Daily test',
        protocolVersion: 1,
        server(host) {
          host.registerSessionHealthProvider?.((id) =>
            external
              ? { sessionId: id, level: 'healthy', reasons: [], externalInputObserved: true }
              : undefined,
          );
          engine = new SuccessionEngine(store, host, { now: () => now, sweepIntervalMs: 0 });
        },
      },
    ],
  });
  t.after(async () => {
    engine?.close();
    await app.close();
    store.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  await app.ready();
  await engine.updatePolicy({
    groupOverrides: { [group.id]: { preset: 'lightweight_daily' } },
    distillTimeoutMs: 1_000,
  });
  const proposal = await engine.evaluateSession(sessionId);
  assert.ok(proposal);
  assert.equal(proposal.healthSnapshot?.humanTurns, historyLimits.maxTurns);
  assert.equal(proposal.healthSnapshot?.totalChars, 2 * historyLimits.maxTurns);
  assert.match(proposal.triggeredReasons.join(' '), /跨逻辑日/);
  external = false;
  await engine.evaluateSession(sessionId);
  assert.equal(store.getProposal(proposal.id)?.healthSnapshot?.externalInputObserved, true);
  await engine.snoozeProposal(proposal.id, 1);
  now += 60_001;
  await engine.processDueProposals();
  assert.equal(store.getProposal(proposal.id)?.status, 'reminded');
  assert.deepEqual(windows, [historyLimits.maxTurns], 'no older page or redundant history read');
  await engine.executeProposalNow(proposal.id);
  assert.ok(mock.sent.some((m) => m.text.includes(DISTILL_PROMPT_EXTERNAL_ISOLATED)));
});

test('resolveSessionTargetChain handles multi-hop A->B->C and cycle protection (max 8 hops)', async () => {
  const hops = new Map<string, string>([
    ['a', 'b'],
    ['b', 'c'],
    ['c', 'd'],
  ]);
  const res = await resolveSessionTargetChain('a', [
    {
      pluginId: 'test',
      item: (id) =>
        hops.has(id) ? { targetSessionId: hops.get(id)!, reason: 'retired' } : undefined,
    },
  ]);
  assert.equal(res?.targetSessionId, 'd');
  assert.equal(res?.hops, 3);
  assert.deepEqual(res?.chain, ['a', 'b', 'c', 'd']);

  // Cycle protection: x -> y -> x must terminate cleanly without infinite loop
  const cycle = new Map<string, string>([
    ['x', 'y'],
    ['y', 'x'],
  ]);
  const cycleRes = await resolveSessionTargetChain('x', [
    {
      pluginId: 'test',
      item: (id) => (cycle.has(id) ? { targetSessionId: cycle.get(id)! } : undefined),
    },
  ]);
  assert.equal(cycleRes?.targetSessionId, 'y');
  assert.equal(cycleRes?.hops, 1);
});

test('Zero-leak E2E: Scenarios A-I (callbacks, agent/peer/system redirect, multi-hop, subtree delegations, directory rebind, restart, human send, verification receipt)', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-succession-e2e-'));
  const mock = new SuccessionMockAdapter();
  mock.seed('coord-gen1', stateDir, 'AI Pier 主控');
  mock.seed('child-root', stateDir, 'Root Child', { state: 'running' });
  mock.seed('child-sub', stateDir, 'Subtree Child', { state: 'running' });
  mock.seed('peer-coord', stateDir, 'Sibling Coordinator');

  const startServer = async () => {
    const service = new PierService([{ adapter: mock, source: stateDir }], () => true);
    const journal = new SendJournal(stateDir);
    const app = buildServer({
      service,
      journal,
      plugins: [
        createMattersPlugin({ coalesceMs: 25 }),
        createSuccessionPlugin({ sweepIntervalMs: 0 }),
      ],
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const api = new PierClient({ baseUrl, token: journal.token });
    return { service, journal, app, baseUrl, api };
  };

  let srv = await startServer();
  t.after(async () => {
    await srv.app.close();
    srv.journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await srv.service.list()).sessions;
  const idOf = (nativeId: string) => listed.find((s) => s.nativeId === nativeId)!.id;
  const gen1Id = idOf('coord-gen1');
  const childRootId = idOf('child-root');
  const childSubId = idOf('child-sub');
  const peerCoordId = idOf('peer-coord');

  const matters = new MattersClient(srv.api);
  const directory = new ExternalDirectoryClient(srv.api);
  const succession = new SuccessionClient(srv.api);
  const initialPolicy = await succession.getPolicy();
  assert.ok(initialPolicy.policy.profiles.length > 0);
  const initialProposals = await succession.listProposals();
  assert.ok(Array.isArray(initialProposals.proposals));
  const initialHistory = await succession.listHistory(10);
  assert.ok(Array.isArray(initialHistory.history));
  // Guard DEF-02: even a 1-arg call through PierTransport.request(path) must default init={}.
  const viaProtectedOneArg = await (
    srv.api as unknown as { request<T>(path: string): Promise<T> }
  ).request<{ policy: { profiles: unknown[] } }>('/api/plugins/succession/policy');
  assert.ok(Array.isArray(viaProtectedOneArg.policy.profiles));

  // Setup root matter + descendant sub-matter
  const rootMatter = await matters.createMatter({ title: 'AI Pier Root' });
  const subMatter = await matters.createMatter({
    title: 'AI Pier Subtrack',
    parentId: rootMatter.id,
  });
  await matters.assignSessionMatter(rootMatter.id, {
    sessionId: gen1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(rootMatter.id, { sessionId: childRootId, role: 'member' });
  await matters.assignSessionMatter(subMatter.id, { sessionId: childSubId, role: 'member' });

  // Create delegations in BOTH root matter and descendant sub-matter supervised by Gen-1
  const rootDel = await matters.createDelegation({
    matterId: rootMatter.id,
    supervisorSessionId: gen1Id,
    childSessionId: childRootId,
    goal: 'Root task',
  });
  const subDel = await matters.createDelegation({
    matterId: subMatter.id,
    supervisorSessionId: gen1Id,
    childSessionId: childSubId,
    goal: 'Subtree task',
  });

  // Register external_coordinators directory entry pointing to Gen-1 (Scenario E)
  const dirEntry = await directory.register({
    name: 'AI Pier Coordinator',
    module: 'core',
    description: 'Main coordinator',
    sessionId: gen1Id,
    matterId: rootMatter.id,
  });

  // Clear sent log before succession cutover (skip distill so we test pure zero-message post-cutover)
  mock.sent.length = 0;

  // Execute succession Gen-1 -> Gen-2 via plugin-succession API
  const { proposal: cutover1 } = await succession.triggerSession(gen1Id, {
    distillBeforeCutover: false,
    note: 'Routine retirement to Gen 2',
  });
  assert.equal(cutover1.status, 'completed');
  assert.ok(cutover1.toSessionId, 'expected Gen-2 sessionId');
  const gen2Id = cutover1.toSessionId!;
  const gen2Native = gen2Id.split('.').at(-1)!;

  // Scenario I: VerificationReceipt all green with remainingCount === 0
  assert.ok(cutover1.verificationReceipt, 'expected verificationReceipt');
  assert.equal(cutover1.verificationReceipt!.ok, true);
  for (const check of cutover1.verificationReceipt!.checks) {
    assert.equal(check.ok, true, `check failed: ${check.name} (${check.detail})`);
    assert.equal(check.remainingCount, 0, `remainingCount != 0 for ${check.name}`);
  }
  assert.ok(cutover1.verificationReceipt!.checks.length >= 5);

  // Scenario D: Both root and descendant sub-matter delegations migrated to Gen-2
  const postRootDel = (await matters.listDelegations({ matterId: rootMatter.id })).find(
    (d) => d.id === rootDel.id,
  );
  const postSubDel = (await matters.listDelegations({ matterId: subMatter.id })).find(
    (d) => d.id === subDel.id,
  );
  assert.equal(postRootDel?.supervisorSessionId, gen2Id);
  assert.equal(postSubDel?.supervisorSessionId, gen2Id);

  // Scenario E: External coordinator directory entry automatically rebound to Gen-2
  const dirAfter = (await directory.list()).find((e) => e.id === dirEntry.id);
  assert.equal(dirAfter?.sessionId, gen2Id);

  // Record sent index right after cutover
  const sentAfterCutover1 = mock.sent.length;

  // Scenario A & D: Children run and complete AFTER cutover -> CallbackDelivery wakes ONLY Gen-2; Gen-1 gets 0!
  mock.emitChange({
    nativeId: 'child-root',
    scope: 'messages',
    transition: { type: 'turn.started', turnId: 't-root-1' },
  });
  mock.emitChange({
    nativeId: 'child-sub',
    scope: 'messages',
    transition: { type: 'turn.started', turnId: 't-sub-1' },
  });
  await delay(50);
  mock.completeChildTurn('child-root', 'Root task finished cleanly');
  mock.completeChildTurn('child-sub', 'Subtree task finished cleanly');
  const callbackDeadline = Date.now() + 3_000;
  while (Date.now() < callbackDeadline) {
    const slice = mock.sent.slice(sentAfterCutover1);
    if (
      slice.some((m) => m.nativeId === gen2Native && m.text.includes('Root task')) &&
      slice.some((m) => m.nativeId === gen2Native && m.text.includes('Subtree task'))
    ) {
      break;
    }
    await delay(50);
  }

  const postCutoverSent = mock.sent.slice(sentAfterCutover1);
  assert.equal(
    postCutoverSent.filter((m) => m.nativeId === 'coord-gen1').length,
    0,
    'Gen-1 must receive 0 callback messages after cutover',
  );
  assert.ok(
    postCutoverSent.some((m) => m.nativeId === gen2Native && m.text.includes('Root task')),
    'Gen-2 must receive root child callback',
  );
  assert.ok(
    postCutoverSent.some((m) => m.nativeId === gen2Native && m.text.includes('Subtree task')),
    'Gen-2 must receive subtree child callback',
  );

  // Scenario B: Agent send & peer send to Gen-1 transparently redirect to Gen-2 with <pier-peer-message> intact
  const agentReceipt = await srv.api.requestJson<{
    redirectedFromSessionId?: string;
    redirectedToSessionId?: string;
  }>(`/api/sessions/${encodeURIComponent(gen1Id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Status update from child worker',
      requestId: randomUUID(),
      actor: 'agent',
    }),
  });
  assert.equal(agentReceipt.redirectedFromSessionId, gen1Id);
  assert.equal(agentReceipt.redirectedToSessionId, gen2Id);
  const lastAgentMsg = mock.sent.at(-1)!;
  assert.equal(lastAgentMsg.nativeId, gen2Native);
  assert.ok(lastAgentMsg.text.includes(SESSION_REDIRECT_NOTICE));

  const peerReceipt = await srv.api.requestJson<{
    redirectedFromSessionId?: string;
    redirectedToSessionId?: string;
  }>(`/api/sessions/${encodeURIComponent(gen1Id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Peer coordination ping',
      requestId: randomUUID(),
      fromSessionId: peerCoordId,
      replyMode: 'none',
    }),
  });
  assert.equal(peerReceipt.redirectedFromSessionId, gen1Id);
  assert.equal(peerReceipt.redirectedToSessionId, gen2Id);
  const lastPeerMsg = mock.sent.at(-1)!;
  assert.equal(lastPeerMsg.nativeId, gen2Native);
  assert.ok(
    lastPeerMsg.text.startsWith('<pier-peer-message '),
    'peer envelope must stay at offset 0',
  );
  const parsedPeer = parsePeerMessageEnvelope(lastPeerMsg.text);
  assert.equal(parsedPeer.meta?.fromSessionId, peerCoordId);
  assert.ok(parsedPeer.text.includes(SESSION_REDIRECT_NOTICE));
  assert.ok(parsedPeer.text.includes('Peer coordination ping'));

  // Gen-1 STILL has 0 messages since cutover!
  assert.equal(
    mock.sent.slice(sentAfterCutover1).filter((m) => m.nativeId === 'coord-gen1').length,
    0,
  );

  // Scenario C: Multi-hop Gen-1 -> Gen-2 -> Gen-3
  const { proposal: cutover2 } = await succession.triggerSession(gen2Id, {
    distillBeforeCutover: false,
    note: 'Promote to Gen 3',
  });
  assert.equal(cutover2.status, 'completed');
  const gen3Id = cutover2.toSessionId!;
  const gen3Native = gen3Id.split('.').at(-1)!;

  const multiHopReceipt = await srv.api.requestJson<{
    redirectedFromSessionId?: string;
    redirectedToSessionId?: string;
  }>(`/api/sessions/${encodeURIComponent(gen1Id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Multi-hop message targeting Gen-1',
      requestId: randomUUID(),
      actor: 'agent',
    }),
  });
  assert.equal(multiHopReceipt.redirectedFromSessionId, gen1Id);
  assert.equal(multiHopReceipt.redirectedToSessionId, gen3Id);
  assert.equal(mock.sent.at(-1)!.nativeId, gen3Native);

  // Verify PATCH /api/plugins/succession/policy profile override persists across server restart
  const policyBefore = await succession.getPolicy();
  await succession.updatePolicy({
    profiles: policyBefore.policy.profiles.map((p) =>
      p.id === 'codex-default' ? { ...p, mode: 'auto' } : p,
    ),
  });

  // Scenario G: Restart server with fresh instance using same stateDir -> redirect chain & policy persist!
  await srv.app.close();
  srv.journal.close();
  srv = await startServer();

  const successionAfterRestart = new SuccessionClient(srv.api);
  const policyAfterRestart = await successionAfterRestart.getPolicy();
  assert.equal(
    policyAfterRestart.policy.profiles.find((p) => p.id === 'codex-default')?.mode,
    'auto',
    'profile override must persist across daemon restart',
  );

  const postRestartReceipt = await srv.api.requestJson<{
    redirectedFromSessionId?: string;
    redirectedToSessionId?: string;
  }>(`/api/sessions/${encodeURIComponent(gen1Id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Post-restart agent message to Gen-1',
      requestId: randomUUID(),
      actor: 'agent',
    }),
  });
  assert.equal(postRestartReceipt.redirectedFromSessionId, gen1Id);
  assert.equal(postRestartReceipt.redirectedToSessionId, gen3Id);
  assert.equal(mock.sent.at(-1)!.nativeId, gen3Native);

  // Scenario H: Human send to Gen-1 is NOT hijacked and delivers directly to Gen-1
  const humanReceipt = await srv.api.requestJson<{
    redirectedFromSessionId?: string;
    redirectedToSessionId?: string;
  }>(`/api/sessions/${encodeURIComponent(gen1Id)}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'Human inspecting retired Gen-1 directly',
      requestId: randomUUID(),
    }),
  });
  assert.equal(humanReceipt.redirectedFromSessionId, undefined);
  assert.equal(humanReceipt.redirectedToSessionId, undefined);
  assert.equal(mock.sent.at(-1)!.nativeId, 'coord-gen1');
});

test('Scenario F: CallbackDelivery & StallWatchdog double-check binding and never send to demoted supervisor', async (t) => {
  const { CallbackDelivery } = await import('../plugins/matters/src/callback-delivery.ts');
  const { StallWatchdog } = await import('../plugins/matters/src/stall-watchdog.ts');
  const { MattersStore } = await import('../plugins/matters/src/store.ts');
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-scene-f-'));
  const store = new MattersStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const matter = store.createMatter({
    title: 'Watchdog Matter',
    policy: { defaultStallTimeoutMs: 50, stallEscalationAlerts: 0 },
  });
  store.assignSession(matter.id, { sessionId: 'sup-old', role: 'coordinator' });
  store.assignSession(matter.id, { sessionId: 'child-1', role: 'member' });
  const del = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'sup-old',
    childSessionId: 'child-1',
    goal: 'Stalled worker',
    stallTimeoutMs: 50,
  });

  // Hand over sup-old -> sup-new
  store.handoverCoordinator(matter.id, { toSessionId: 'sup-new', fromSessionId: 'sup-old' });

  const sentTargets: string[] = [];
  const rescheduled: string[] = [];
  const fakeHost = {
    log() {},
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    async listSessions() {
      return {
        sessions: [
          {
            id: 'sup-old',
            nativeId: 'sup-old',
            agent: 'codex',
            title: 'Old',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          {
            id: 'sup-new',
            nativeId: 'sup-new',
            agent: 'codex',
            title: 'New',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          {
            id: 'child-1',
            nativeId: 'child-1',
            agent: 'codex',
            title: 'Child',
            cwd: dir,
            updatedAt: new Date().toISOString(),
            activity: { state: 'running' },
          },
        ],
        issues: [],
      };
    },
    async sendSystemMessage(sessionId: string) {
      sentTargets.push(sessionId);
      return { nativeId: sessionId, turnId: 't-1' };
    },
  } as unknown as import('../packages/core/src/plugin.ts').PierPluginServerHost;

  // 1. StallWatchdog firing after handover must send ONLY to sup-new (never sup-old)
  let fakeNow = Date.now() + 5_000;
  const watchdog = new StallWatchdog(store, fakeHost, {
    readSession: async () => undefined,
    getActivity: (id) => (id === 'child-1' ? { state: 'running' } : { state: 'idle' }),
    scheduleSupervisorFlush: (sup) => rescheduled.push(sup),
    stopped: () => false,
    now: () => fakeNow,
  });
  await watchdog.checkDueNow();
  watchdog.close();
  assert.equal(sentTargets.includes('sup-old'), false, 'StallWatchdog must never send to sup-old');
  assert.equal(sentTargets.includes('sup-new'), true, 'StallWatchdog must send to sup-new');

  // 2. CallbackDelivery double-check aborts if invoked with a demoted supervisor ID
  const delivery = new CallbackDelivery(store, fakeHost, {
    stopped: () => false,
    blocked: () => false,
    schedule: () => {},
    scheduleImmediate: (sup) => rescheduled.push(sup),
    retryLimit: 3,
  });
  // Even if called with stale candidate referencing sup-old, claim/check ensures sup-old gets 0 sends
  const sentBefore = sentTargets.length;
  await delivery.send(
    'sup-old',
    [{ delegation: del, digest: 'done' }],
    new Map(),
    new Map([[matter.id, matter.title]]),
  );
  assert.equal(
    sentTargets.slice(sentBefore).includes('sup-old'),
    false,
    'CallbackDelivery must never send to sup-old',
  );
});

test('E2E agy-app (supportsPierMcp=false) coordinator completes automatic succession without 409 pier_mcp_unavailable and redirects child callbacks', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-succession-agyapp-e2e-'));
  const agyMock = new SuccessionMockAdapter();
  Object.defineProperty(agyMock, 'agent', { value: 'agy-app', writable: false });
  Object.defineProperty(agyMock, 'label', { value: 'Agy App', writable: false });
  Object.defineProperty(agyMock, 'supportsPierMcp', { value: false, writable: false });

  agyMock.seed('agy-gen1', stateDir, 'Release Coordinator');
  agyMock.seed('agy-child', stateDir, 'Track 93 Worker', { state: 'running' });

  const origSend = agyMock.send.bind(agyMock);
  agyMock.send = async (nativeId, text, images, settings) => {
    const res = await origSend(nativeId, text, images, settings);
    if (nativeId === 'agy-gen1' && text.includes('[退休前记忆精馏指令]')) {
      const reviewId = text.match(/reviewId=([0-9a-f-]+)/)![1];
      const sources = [...text.matchAll(/需核实 ref=([a-f0-9]+)/g)].map(([, ref]) => ({
        ref,
        status: 'verified' as const,
        summary: '进度已核实',
      }));
      await assert.rejects(
        matters.submitDistillation({ matterId: matter.id, reviewId, sources: [] }),
        /禁止漏项/,
      );
      await matters.submitDistillation({ matterId: matter.id, reviewId, sources });
      queueMicrotask(() => agyMock.completeChildTurn('agy-gen1', '已提交精馏，可交接', res.turnId));
    }
    return res;
  };

  const service = new PierService([{ adapter: agyMock, source: stateDir }], () => true);
  assert.equal(service.creationCapabilities('agy-app').pierMcp, false);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(client);
  const succession = new SuccessionClient(client);

  t.after(async () => {
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const gen1Id = listed.find((s) => s.nativeId === 'agy-gen1')!.id;
  const childId = listed.find((s) => s.nativeId === 'agy-child')!.id;

  const matter = await matters.createMatter({ title: 'Agy App Coordinator Track' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: gen1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: childId,
    role: 'member',
    contextMode: 'collaborate',
  });
  await matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: gen1Id,
    childSessionId: childId,
    goal: 'Run agy-app cutover regression check',
  });

  // Trigger succession end-to-end through the real daemon HTTP pipeline (which rejects pierMcp on agy-app with 409)
  const triggered = await succession.triggerSession(gen1Id, { distillBeforeCutover: true });
  assert.equal(triggered.proposal.status, 'completed');
  assert.equal(triggered.proposal.errorCode, undefined);
  assert.equal(triggered.proposal.distilled, true, triggered.proposal.degradedReason);
  const reviewed = (await matters.progress(matter.id)).sources[0];
  assert.ok(reviewed.verifiedAt);
  assert.equal(reviewed.pending, undefined, 'moving supervision alone should not mark work stale');
  const expiredId = agyMock.sent
    .find((m) => m.text.includes('reviewId='))!
    .text.match(/reviewId=([0-9a-f-]+)/)![1];
  await assert.rejects(
    matters.submitDistillation({ matterId: matter.id, reviewId: expiredId, sources: [] }),
    /已过期/,
  );
  assert.ok(triggered.proposal.toSessionId, 'Gen-2 agy-app session must be created');
  assert.equal(triggered.proposal.verificationReceipt?.ok, true);

  const gen2Id = triggered.proposal.toSessionId!;
  const gen2Native = gen2Id.split('.').slice(2).join('.');
  const gen2CreatePrompt = agyMock.sent.find((m) => m.nativeId === gen2Native)?.text ?? '';
  assert.match(gen2CreatePrompt, new RegExp(`pier matter show ${matter.id}`));

  // Child callback after cutover must land on Gen-2, never retired Gen-1
  const gen1SentBefore = agyMock.sent.filter((m) => m.nativeId === 'agy-gen1').length;
  agyMock.completeChildTurn('agy-child', 'Track 93 child finished cleanly');
  for (let i = 0; i < 30; i++) {
    if (
      agyMock.sent.some(
        (m) => m.nativeId === gen2Native && m.text.includes('Track 93 child finished cleanly'),
      )
    ) {
      break;
    }
    await delay(50);
  }
  assert.equal(
    agyMock.sent.some(
      (m) => m.nativeId === gen2Native && m.text.includes('Track 93 child finished cleanly'),
    ),
    true,
    'Gen-2 agy-app coordinator must receive redirected child callback',
  );
  assert.equal(
    agyMock.sent.filter((m) => m.nativeId === 'agy-gen1').length,
    gen1SentBefore,
    'Retired Gen-1 agy-app coordinator must receive 0 post-handover callbacks',
  );
});

test('P0-1 Daemon adversarial: handover 503 db_busy retry and post-create crash recovery both call native createSession strictly once', async (t) => {
  // Scenario A: createSession succeeds -> handoverCoordinator throws 503 db_busy once -> Retry completes with creates === 1
  const dirA = await mkdtemp(join(tmpdir(), 'pier-succession-p01-retry-'));
  const mockA = new SuccessionMockAdapter();
  let createCountA = 0;
  const origCreateA = mockA.create.bind(mockA);
  mockA.create = async (cwd, text) => {
    createCountA += 1;
    return origCreateA(cwd, text);
  };
  mockA.seed('coord-a1', dirA, 'P0-1 Retry Coord');

  const serviceA = new PierService([{ adapter: mockA, source: dirA }], () => true);
  const journalA = new SendJournal(dirA);
  const appA = buildServer({
    service: serviceA,
    journal: journalA,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrlA = await appA.listen({ host: '127.0.0.1', port: 0 });
  const clientA = new PierClient({ baseUrl: baseUrlA, token: journalA.token });
  const mattersA = new MattersClient(clientA);
  const successionA = new SuccessionClient(clientA);

  const origHandover = MattersStore.prototype.handoverCoordinator;
  let failHandoverOnce = true;
  MattersStore.prototype.handoverCoordinator = function (...args) {
    if (failHandoverOnce) {
      failHandoverOnce = false;
      throw new PierError('db_busy', 'SQLITE_BUSY: database is locked', 503);
    }
    return origHandover.apply(this, args);
  };

  t.after(async () => {
    MattersStore.prototype.handoverCoordinator = origHandover;
    await appA.close();
    journalA.close();
    await rm(dirA, { recursive: true, force: true });
  });

  const coordA1Id = (await serviceA.list()).sessions.find((s) => s.nativeId === 'coord-a1')!.id;
  const matterA = await mattersA.createMatter({ title: 'P0-1 Retry Track' });
  await mattersA.assignSessionMatter(matterA.id, {
    sessionId: coordA1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // First attempt: createSession succeeds (createCountA === 1), handover throws 503 db_busy
  const firstAttempt = await successionA.triggerSession(coordA1Id, { distillBeforeCutover: false });
  assert.equal(firstAttempt.proposal.status, 'failed');
  assert.equal(firstAttempt.proposal.errorCode, 'db_busy');
  assert.ok(
    firstAttempt.proposal.toSessionId,
    'created toSessionId must be persisted on failed proposal',
  );
  assert.equal(createCountA, 1, 'first attempt created exactly 1 successor');

  // Retry via proposal execute endpoint: MUST reuse existing successor without calling createSession again!
  const retryAttempt = await successionA.executeProposal(firstAttempt.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(retryAttempt.proposal.status, 'completed');
  assert.equal(retryAttempt.proposal.toSessionId, firstAttempt.proposal.toSessionId);
  assert.equal(retryAttempt.proposal.verificationReceipt?.ok, true);
  assert.equal(createCountA, 1, 'retry after handover failure must NOT create a second session');

  // Scenario B: createSession succeeds -> simulated crash before handover -> fresh daemon recovers & completes with creates === 1
  const dirB = await mkdtemp(join(tmpdir(), 'pier-succession-p01-crash-'));
  const mockB = new SuccessionMockAdapter();
  let createCountB = 0;
  const origCreateB = mockB.create.bind(mockB);
  mockB.create = async (cwd, text) => {
    createCountB += 1;
    return origCreateB(cwd, text);
  };
  mockB.seed('coord-b1', dirB, 'P0-1 Crash Coord');

  const serviceB1 = new PierService([{ adapter: mockB, source: dirB }], () => true);
  const journalB1 = new SendJournal(dirB);
  const appB1 = buildServer({
    service: serviceB1,
    journal: journalB1,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrlB1 = await appB1.listen({ host: '127.0.0.1', port: 0 });
  const clientB1 = new PierClient({ baseUrl: baseUrlB1, token: journalB1.token });
  const mattersB1 = new MattersClient(clientB1);
  const successionB1 = new SuccessionClient(clientB1);

  t.after(async () => {
    MattersStore.prototype.handoverCoordinator = origHandover;
    await rm(dirB, { recursive: true, force: true });
  });

  const coordB1Id = (await serviceB1.list()).sessions.find((s) => s.nativeId === 'coord-b1')!.id;
  const matterB = await mattersB1.createMatter({ title: 'P0-1 Crash Track' });
  await mattersB1.assignSessionMatter(matterB.id, {
    sessionId: coordB1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Simulate createSession completing followed by immediate crash before handover commits
  let crashOnce = true;
  MattersStore.prototype.handoverCoordinator = function (...args) {
    if (crashOnce) {
      crashOnce = false;
      throw new PierError('simulated_crash', 'process crashed before handover commit', 500);
    }
    return origHandover.apply(this, args);
  };
  const crashedAttempt = await successionB1.triggerSession(coordB1Id, {
    distillBeforeCutover: false,
  });
  assert.equal(crashedAttempt.proposal.status, 'failed');
  assert.equal(createCountB, 1);
  const createdSuccessorB = crashedAttempt.proposal.toSessionId!;
  assert.ok(createdSuccessorB);

  // Force the persisted row into 'executing' (as if the process died right after createSession before marking failed)
  await appB1.close();
  journalB1.close();
  const rawStoreB = new SqliteSuccessionStore(dirB);
  rawStoreB.updateProposal(crashedAttempt.proposal.id, {
    status: 'executing',
    errorCode: null,
    errorMessage: null,
    completedAt: null,
  });
  rawStoreB.close();

  // Boot a brand-new daemon instance on the same stateDir (with handover restored)
  MattersStore.prototype.handoverCoordinator = origHandover;
  const serviceB2 = new PierService([{ adapter: mockB, source: dirB }], () => true);
  const journalB2 = new SendJournal(dirB);
  const appB2 = buildServer({
    service: serviceB2,
    journal: journalB2,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrlB2 = await appB2.listen({ host: '127.0.0.1', port: 0 });
  const clientB2 = new PierClient({ baseUrl: baseUrlB2, token: journalB2.token });
  const successionB2 = new SuccessionClient(clientB2);
  t.after(async () => {
    await appB2.close();
    journalB2.close();
  });

  // Recovered proposal is back in 'reminded' with its original executionRequestId -> execute completes handover with creates === 1!
  const recovered = await successionB2.executeProposal(crashedAttempt.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(recovered.proposal.status, 'completed');
  assert.equal(recovered.proposal.toSessionId, createdSuccessorB);
  assert.equal(recovered.proposal.verificationReceipt?.ok, true);
  assert.equal(createCountB, 1, 'post-create crash recovery must NOT create a second session');
});

test('P0-A & P0-B Daemon adversarial: backoff-expired auto-evaluation reuses failed toSessionId (creates === 1), and post-crash readSession 503 persists createdSessionId so retry never duplicates createSession', async (t) => {
  const origHandover = MattersStore.prototype.handoverCoordinator;
  t.after(() => {
    MattersStore.prototype.handoverCoordinator = origHandover;
  });

  // --- P0-A: createSession succeeds -> handover 503 db_busy -> advance +65m past backoff -> auto evaluate + due execute -> creates === 1 ---
  const dirA = await mkdtemp(join(tmpdir(), 'pier-succession-p0a-auto-'));
  let fakeNowA = Date.parse('2026-12-29T06:00:00.000Z');
  const mockA = new SuccessionMockAdapter();
  Object.defineProperty(mockA, 'agent', { value: 'agy-app', writable: false });
  Object.defineProperty(mockA, 'supportsPierMcp', { value: false, writable: false });
  let createCountA = 0;
  const origCreateA = mockA.create.bind(mockA);
  mockA.create = async (cwd, text) => {
    createCountA += 1;
    return origCreateA(cwd, text);
  };
  mockA.seed('agy-p0a-1', dirA, 'P0-A Auto Recovery Coord');

  const serviceA = new PierService([{ adapter: mockA, source: dirA }], () => true);
  const coordAId = (await serviceA.list()).sessions.find((s) => s.nativeId === 'agy-p0a-1')!.id;
  const mattersSeedA = new MattersStore(dirA);
  const matterA = mattersSeedA.createMatter({ title: 'P0-A Auto Track' });
  mattersSeedA.assignSession(matterA.id, {
    sessionId: coordAId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  mattersSeedA.close();

  const journalA = new SendJournal(dirA);
  const storeA = new SqliteSuccessionStore(dirA);
  storeA.updatePolicy({
    distillBeforeCutover: false,
    profiles: storeA.getPolicy().profiles.map((p) => ({ ...p, distillBeforeCutover: false })),
  });
  let engineA!: SuccessionEngine;
  const appA = buildServer({
    service: serviceA,
    journal: journalA,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      {
        id: 'p0a-harness',
        name: 'P0-A Harness',
        protocolVersion: 1,
        server(host) {
          const origReadCfg = host.readSessionConfiguration.bind(host);
          host.readSessionConfiguration = async (sid) => {
            const cfg = await origReadCfg(sid);
            return {
              ...cfg,
              replySelection: { ...cfg.replySelection, model: 'Gemini Neon (High)' },
            };
          };
          host.registerSessionHealthProvider?.((sid) =>
            sid === coordAId
              ? {
                  sessionId: sid,
                  level: 'retire_recommended',
                  activeContextTokens: 350_000,
                  contextWindowTokens: 1_000_000,
                  agent: 'agy-app',
                  reasons: ['context high'],
                }
              : undefined,
          );
          engineA = new SuccessionEngine(storeA, host, {
            sweepIntervalMs: 0,
            now: () => fakeNowA,
          });
        },
      },
    ],
  });
  await appA.ready();
  t.after(async () => {
    engineA?.close();
    await appA.close();
    storeA.close();
    journalA.close();
    await rm(dirA, { recursive: true, force: true });
  });

  await engineA.start();
  let failHandoverOnceA = true;
  MattersStore.prototype.handoverCoordinator = function (...args) {
    if (failHandoverOnceA) {
      failHandoverOnceA = false;
      throw new PierError('db_busy', 'SQLITE_BUSY: database is locked', 503);
    }
    return origHandover.apply(this, args);
  };

  // Auto-propose & execute -> createSession succeeds (1), handover throws 503 db_busy -> failed with toSessionId
  const createdA = await engineA.evaluateAllCandidates();
  assert.equal(createdA.length, 1);
  const origProposalId = createdA[0]!.id;
  const origReqId = createdA[0]!.executionRequestId;

  fakeNowA += 35 * 60_000;
  await engineA.processDueProposals();
  const failedA = storeA.getProposal(origProposalId);
  assert.equal(failedA?.status, 'failed');
  assert.equal(failedA?.errorCode, 'db_busy');
  assert.ok(failedA?.toSessionId, 'P0-A failed proposal must hold created toSessionId');
  assert.equal(createCountA, 1);
  const firstSuccessorA = failedA!.toSessionId!;

  // Advance +65m (past 60m transient backoff): auto-evaluation MUST reopen origProposalId in place!
  fakeNowA += 65 * 60_000;
  const reopenedA = await engineA.evaluateAllCandidates();
  assert.equal(reopenedA.length, 1);
  assert.equal(reopenedA[0]!.id, origProposalId, 'backoff expiry must reopen same proposal');
  assert.equal(
    reopenedA[0]!.executionRequestId,
    origReqId,
    'backoff expiry must preserve original executionRequestId',
  );
  assert.equal(reopenedA[0]!.toSessionId, firstSuccessorA);

  // Advance +35m (past grace) & process due -> resumes handover and completes with creates === 1!
  fakeNowA += 35 * 60_000;
  await engineA.processDueProposals();
  const doneA = storeA.getProposal(origProposalId);
  assert.equal(doneA?.status, 'completed');
  assert.equal(doneA?.toSessionId, firstSuccessorA);
  assert.equal(
    createCountA,
    1,
    'P0-A auto recovery after backoff expiry must call createSession strictly once',
  );

  // --- P0-B: process crashes after createSession (toSessionId=null) -> restart recovery hits readSession 503 -> persists toSessionId -> next retry completes with creates === 1 ---
  const dirB = await mkdtemp(join(tmpdir(), 'pier-succession-p0b-crash-503-'));
  const mockB = new SuccessionMockAdapter();
  let createCountB = 0;
  const origCreateB = mockB.create.bind(mockB);
  mockB.create = async (cwd, text) => {
    createCountB += 1;
    return origCreateB(cwd, text);
  };
  let failReadOnCreatedOnce = false;
  const origReadB = mockB.read.bind(mockB);
  mockB.read = async (nativeId) => {
    if (failReadOnCreatedOnce && nativeId.startsWith('gen-next-')) {
      failReadOnCreatedOnce = false;
      throw new PierError('db_busy', 'SQLITE_BUSY during post-crash readSession', 503);
    }
    return origReadB(nativeId);
  };
  mockB.seed('coord-p0b-1', dirB, 'P0-B Crash Read 503 Coord');

  const serviceB1 = new PierService([{ adapter: mockB, source: dirB }], () => true);
  const journalB1 = new SendJournal(dirB);
  const appB1 = buildServer({
    service: serviceB1,
    journal: journalB1,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrlB1 = await appB1.listen({ host: '127.0.0.1', port: 0 });
  const clientB1 = new PierClient({ baseUrl: baseUrlB1, token: journalB1.token });
  const mattersB1 = new MattersClient(clientB1);
  const successionB1 = new SuccessionClient(clientB1);
  t.after(async () => {
    await rm(dirB, { recursive: true, force: true });
  });

  const coordB1Id = (await serviceB1.list()).sessions.find((s) => s.nativeId === 'coord-p0b-1')!.id;
  const matterB = await mattersB1.createMatter({ title: 'P0-B Track' });
  await mattersB1.assignSessionMatter(matterB.id, {
    sessionId: coordB1Id,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Simulate createSession succeeding followed by immediate process.exit(77) before handover OR toSessionId write
  let abortHandoverOnceB = true;
  MattersStore.prototype.handoverCoordinator = function (...args) {
    if (abortHandoverOnceB) {
      abortHandoverOnceB = false;
      throw new PierError('simulated_crash', 'simulated exit(77)', 500);
    }
    return origHandover.apply(this, args);
  };
  const preCrash = await successionB1.triggerSession(coordB1Id, { distillBeforeCutover: false });
  assert.equal(createCountB, 1);
  const trueSuccessorB = preCrash.proposal.toSessionId!;
  assert.ok(trueSuccessorB);
  await appB1.close();
  journalB1.close();

  // Wipe to_session_id to NULL and set status='executing' to match a hard process.exit(77) right after createSession!
  const { DatabaseSync } = await import('node:sqlite');
  const { successionDatabaseFile } = await import('../plugins/succession/src/store-sqlite.ts');
  const rawDbB = new DatabaseSync(successionDatabaseFile(dirB));
  rawDbB
    .prepare(
      `UPDATE succession_proposals
       SET status = 'executing', to_session_id = NULL, error_code = NULL, error_message = NULL, completed_at = NULL
       WHERE id = ?`,
    )
    .run(preCrash.proposal.id);
  rawDbB.close();

  // Boot fresh daemon instance; inject 503 db_busy on readSession(trueSuccessorB) during recovery!
  MattersStore.prototype.handoverCoordinator = origHandover;
  failReadOnCreatedOnce = true;
  const serviceB2 = new PierService([{ adapter: mockB, source: dirB }], () => true);
  const journalB2 = new SendJournal(dirB);
  const appB2 = buildServer({
    service: serviceB2,
    journal: journalB2,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrlB2 = await appB2.listen({ host: '127.0.0.1', port: 0 });
  const clientB2 = new PierClient({ baseUrl: baseUrlB2, token: journalB2.token });
  const successionB2 = new SuccessionClient(clientB2);
  t.after(async () => {
    await appB2.close();
    journalB2.close();
  });

  // First recovery attempt hits 503 on readSession -> MUST land in failed WITH toSessionId persisted!
  const hit503 = await successionB2.executeProposal(preCrash.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(hit503.proposal.status, 'failed');
  assert.equal(hit503.proposal.errorCode, 'db_busy');
  assert.equal(
    hit503.proposal.toSessionId,
    trueSuccessorB,
    'P0-B readSession 503 during post-crash recovery must still persist confirmed createdSessionId',
  );
  assert.equal(createCountB, 1);

  // Second retry (readSession now healthy) -> preserves executionRequestId & completes with creates === 1!
  const finalOk = await successionB2.executeProposal(preCrash.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(finalOk.proposal.status, 'completed');
  assert.equal(finalOk.proposal.toSessionId, trueSuccessorB);
  assert.equal(finalOk.proposal.verificationReceipt?.ok, true);
  assert.equal(
    createCountB,
    1,
    'P0-B retry after post-crash readSession 503 must call createSession strictly once',
  );
});

test('R3 P0 Daemon adversarial: manual triggerSession after delivery_unknown reuses proposal/requestId (creates === 1), while create_unsupported still recovers cleanly', async (t) => {
  const { deterministicUuid } = await import('../plugins/matters/src/succession-adapter.ts');
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r3-delivery-unknown-'));
  const mock = new SuccessionMockAdapter();
  let createCountUnknown = 0;
  let createCountUnsupported = 0;
  let lostReceiptSessionId: string | undefined;
  let failCreateUnsupportedOnce = true;

  const origCreate = mock.create.bind(mock);
  mock.create = async (cwd, text) => {
    if (text.includes('R3 Unknown Track')) {
      createCountUnknown += 1;
      const created = await origCreate(cwd, text);
      lostReceiptSessionId = created.nativeId;
      // Simulate receipt loss right after native creation committed on disk!
      throw new PierError('delivery_unknown', 'create receipt lost after native commit', 502);
    }
    if (text.includes('R3 Unsupported Track')) {
      if (failCreateUnsupportedOnce) {
        failCreateUnsupportedOnce = false;
        throw new PierError('create_unsupported', 'source temporarily rejects create', 409);
      }
      createCountUnsupported += 1;
      return origCreate(cwd, text);
    }
    return origCreate(cwd, text);
  };
  mock.seed('coord-r3-unknown', dir, 'R3 Unknown Coord');
  mock.seed('coord-r3-unsupported', dir, 'R3 Unsupported Coord');

  const service = new PierService([{ adapter: mock, source: dir }], () => true);
  const journal = new SendJournal(dir);
  const app = buildServer({
    service,
    journal,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(client);
  const succession = new SuccessionClient(client);

  t.after(async () => {
    await app.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const unknownCoordId = listed.find((s) => s.nativeId === 'coord-r3-unknown')!.id;
  const unsupportedCoordId = listed.find((s) => s.nativeId === 'coord-r3-unsupported')!.id;

  const mUnknown = await matters.createMatter({ title: 'R3 Unknown Track' });
  await matters.assignSessionMatter(mUnknown.id, {
    sessionId: unknownCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const mUnsupported = await matters.createMatter({ title: 'R3 Unsupported Track' });
  await matters.assignSessionMatter(mUnsupported.id, {
    sessionId: unsupportedCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // 1. First manual triggerSession: native create succeeds (1), receipt lost -> failed/delivery_unknown
  const first = await succession.triggerSession(unknownCoordId, { distillBeforeCutover: false });
  assert.equal(first.proposal.status, 'failed');
  assert.equal(first.proposal.errorCode, 'delivery_unknown');
  assert.equal(first.proposal.toSessionId, undefined);
  assert.equal(createCountUnknown, 1);
  assert.ok(lostReceiptSessionId);

  // 2. Second manual triggerSession while journal is still unknown: MUST reuse same proposal & requestId, creates stays 1!
  const second = await succession.triggerSession(unknownCoordId, { distillBeforeCutover: false });
  assert.equal(second.proposal.id, first.proposal.id);
  assert.equal(second.proposal.executionRequestId, first.proposal.executionRequestId);
  assert.equal(second.proposal.status, 'failed');
  assert.equal(second.proposal.errorCode, 'delivery_unknown');
  assert.equal(
    createCountUnknown,
    1,
    'repeated manual triggerSession after delivery_unknown must NEVER create a second session',
  );

  // 3. Reconcile the lost create receipt in SendJournal -> third manual triggerSession finishes handover with creates === 1!
  const publicSuccessorId = (await service.list()).sessions.find(
    (s) => s.nativeId === lostReceiptSessionId,
  )!.id;
  const createReqId = deterministicUuid(
    `succession-create:${first.proposal.executionRequestId}:${unknownCoordId}`,
  );
  assert.equal(
    journal.reconcileOperation(createReqId, {
      state: 'completed',
      receipt: {
        nativeId: lostReceiptSessionId!,
        sessionId: publicSuccessorId,
        turnId: 'turn-create-1',
      },
    }),
    true,
    'journal must reconcile unknown create operation to completed',
  );

  const third = await succession.triggerSession(unknownCoordId, { distillBeforeCutover: false });
  assert.equal(third.proposal.id, first.proposal.id);
  assert.equal(third.proposal.executionRequestId, first.proposal.executionRequestId);
  assert.equal(third.proposal.status, 'completed');
  assert.equal(third.proposal.toSessionId, publicSuccessorId);
  assert.equal(third.proposal.verificationReceipt?.ok, true);
  assert.equal(
    createCountUnknown,
    1,
    'reconciled manual triggerSession must strictly keep creates === 1',
  );

  // 4. Genuine creation failure (create_unsupported): manual triggerSession creates fresh attempt & completes cleanly
  const failU = await succession.triggerSession(unsupportedCoordId, {
    distillBeforeCutover: false,
  });
  assert.equal(failU.proposal.status, 'failed');
  assert.equal(failU.proposal.errorCode, 'create_unsupported');
  assert.equal(createCountUnsupported, 0);

  const retryU = await succession.triggerSession(unsupportedCoordId, {
    distillBeforeCutover: false,
  });
  assert.equal(retryU.proposal.status, 'completed');
  assert.notEqual(retryU.proposal.id, failU.proposal.id);
  assert.notEqual(retryU.proposal.executionRequestId, failU.proposal.executionRequestId);
  assert.equal(retryU.proposal.verificationReceipt?.ok, true);
  assert.equal(createCountUnsupported, 1);
});

test('R4 P0 & P1 Daemon restart adversarial: dismiss->restart->triggerSession keeps creates===1, and journal-reconciled failed/create_unsupported exits delivery_unknown and recovers cleanly', async (t) => {
  const { deterministicUuid } = await import('../plugins/matters/src/succession-adapter.ts');
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r4-daemon-'));
  const mock = new SuccessionMockAdapter();

  let createCountDismiss = 0;
  let createCountReconcile = 0;
  let dismissLostNativeId: string | undefined;
  let reconcileFailUnknownOnce = true;

  const origCreate = mock.create.bind(mock);
  mock.create = async (cwd, text) => {
    if (text.includes('R4 Dismiss Track')) {
      createCountDismiss += 1;
      const created = await origCreate(cwd, text);
      dismissLostNativeId = created.nativeId;
      throw new PierError('delivery_unknown', 'create receipt lost after native commit', 502);
    }
    if (text.includes('R4 Reconcile Track')) {
      if (reconcileFailUnknownOnce) {
        reconcileFailUnknownOnce = false;
        // Native create did not produce a session, but outcome was initially unknown
        throw new PierError('delivery_unknown', 'create response lost before confirmation', 502);
      }
      createCountReconcile += 1;
      return origCreate(cwd, text);
    }
    return origCreate(cwd, text);
  };
  mock.seed('coord-r4-dismiss', dir, 'R4 Dismiss Coord');
  mock.seed('coord-r4-reconcile', dir, 'R4 Reconcile Coord');

  // --- Boot Daemon #1 ---
  const service1 = new PierService([{ adapter: mock, source: dir }], () => true);
  const journal1 = new SendJournal(dir);
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl1 = await app1.listen({ host: '127.0.0.1', port: 0 });
  const client1 = new PierClient({ baseUrl: baseUrl1, token: journal1.token });
  const matters1 = new MattersClient(client1);
  const succession1 = new SuccessionClient(client1);

  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const listed1 = (await service1.list()).sessions;
  const dismissCoordId = listed1.find((s) => s.nativeId === 'coord-r4-dismiss')!.id;
  const reconcileCoordId = listed1.find((s) => s.nativeId === 'coord-r4-reconcile')!.id;

  const mDismiss = await matters1.createMatter({ title: 'R4 Dismiss Track' });
  await matters1.assignSessionMatter(mDismiss.id, {
    sessionId: dismissCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const mReconcile = await matters1.createMatter({ title: 'R4 Reconcile Track' });
  await matters1.assignSessionMatter(mReconcile.id, {
    sessionId: reconcileCoordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // P0: first trigger -> delivery_unknown (creates=1) -> user clicks Dismiss ("知道了" -> skipped)
  const p0First = await succession1.triggerSession(dismissCoordId, { distillBeforeCutover: false });
  assert.equal(p0First.proposal.status, 'failed');
  assert.equal(p0First.proposal.errorCode, 'delivery_unknown');
  assert.equal(createCountDismiss, 1);
  assert.ok(dismissLostNativeId);
  const p0Dismissed = await succession1.skipProposal(p0First.proposal.id);
  assert.equal(p0Dismissed.proposal.status, 'skipped');

  // P1: first trigger -> delivery_unknown -> SendJournal authoritatively reconciles operation as failed/create_unsupported
  const p1First = await succession1.triggerSession(reconcileCoordId, {
    distillBeforeCutover: false,
  });
  assert.equal(p1First.proposal.status, 'failed');
  assert.equal(p1First.proposal.errorCode, 'delivery_unknown');
  const p1CreateReqId = deterministicUuid(
    `succession-create:${p1First.proposal.executionRequestId}:${reconcileCoordId}`,
  );
  assert.equal(
    journal1.reconcileOperation(p1CreateReqId, {
      state: 'failed',
      error: {
        code: 'create_unsupported',
        message: 'runtime confirmed create rejected',
        status: 409,
      },
    }),
    true,
  );

  // Full daemon shutdown before booting fresh instance #2
  await app1.close();
  journal1.close();

  // --- Boot Daemon #2 (fresh process state on same stateDir) ---
  const service2 = new PierService([{ adapter: mock, source: dir }], () => true);
  const journal2 = new SendJournal(dir);
  const app2 = buildServer({
    service: service2,
    journal: journal2,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl2 = await app2.listen({ host: '127.0.0.1', port: 0 });
  const client2 = new PierClient({ baseUrl: baseUrl2, token: journal2.token });
  const succession2 = new SuccessionClient(client2);
  t.after(async () => {
    await app2.close();
    journal2.close();
  });

  // P0 after restart: manual triggerSession while still unknown MUST reuse skipped proposal & requestId (creates stays 1!)
  const p0Second = await succession2.triggerSession(dismissCoordId, {
    distillBeforeCutover: false,
  });
  assert.equal(p0Second.proposal.id, p0First.proposal.id);
  assert.equal(p0Second.proposal.executionRequestId, p0First.proposal.executionRequestId);
  assert.equal(p0Second.proposal.status, 'failed');
  assert.equal(p0Second.proposal.errorCode, 'delivery_unknown');
  assert.equal(
    createCountDismiss,
    1,
    'dismiss + restart + manual trigger must never duplicate create',
  );

  // Reconcile P0's create receipt -> manual triggerSession completes handover with creates === 1!
  const p0PublicSuccessorId = (await service2.list()).sessions.find(
    (s) => s.nativeId === dismissLostNativeId,
  )!.id;
  const p0CreateReqId = deterministicUuid(
    `succession-create:${p0First.proposal.executionRequestId}:${dismissCoordId}`,
  );
  assert.equal(
    journal2.reconcileOperation(p0CreateReqId, {
      state: 'completed',
      receipt: {
        nativeId: dismissLostNativeId!,
        sessionId: p0PublicSuccessorId,
        turnId: 'turn-r4-p0',
      },
    }),
    true,
  );
  const p0Done = await succession2.triggerSession(dismissCoordId, { distillBeforeCutover: false });
  assert.equal(p0Done.proposal.id, p0First.proposal.id);
  assert.equal(p0Done.proposal.executionRequestId, p0First.proposal.executionRequestId);
  assert.equal(p0Done.proposal.status, 'completed');
  assert.equal(p0Done.proposal.toSessionId, p0PublicSuccessorId);
  assert.equal(p0Done.proposal.verificationReceipt?.ok, true);
  assert.equal(createCountDismiss, 1);

  // P1 after restart: manual retry reads reconciled journal failed/create_unsupported -> EXITS delivery_unknown!
  const p1Exited = await succession2.triggerSession(reconcileCoordId, {
    distillBeforeCutover: false,
  });
  assert.equal(p1Exited.proposal.id, p1First.proposal.id);
  assert.equal(p1Exited.proposal.status, 'failed');
  assert.equal(
    p1Exited.proposal.errorCode,
    'create_unsupported',
    'reconciled terminal failure in SendJournal must exit delivery_unknown',
  );
  assert.equal(createCountReconcile, 0);

  // Subsequent manual retry rotates executionRequestId, creates successor once, and completes handover!
  const p1Recovered = await succession2.executeProposal(p1Exited.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(p1Recovered.proposal.status, 'completed');
  assert.notEqual(
    p1Recovered.proposal.executionRequestId,
    p1First.proposal.executionRequestId,
    'retry after exiting delivery_unknown must rotate executionRequestId',
  );
  assert.equal(p1Recovered.proposal.verificationReceipt?.ok, true);
  assert.equal(createCountReconcile, 1);
});

test('R5 P0-1 & P0-2 Daemon restart adversarial: archived-matter 404 keeps delivery_unknown (creates===1), and direct execute of ordinary skipped proposal A is rejected 409', async (t) => {
  const { deterministicUuid } = await import('../plugins/matters/src/succession-adapter.ts');
  const dir = await mkdtemp(join(tmpdir(), 'pier-succession-r5-daemon-'));
  const mock = new SuccessionMockAdapter();

  let createCount = 0;
  let lostNativeId: string | undefined;
  const origCreate = mock.create.bind(mock);
  mock.create = async (cwd, text) => {
    createCount += 1;
    const created = await origCreate(cwd, text);
    lostNativeId = created.nativeId;
    throw new PierError('delivery_unknown', 'receipt lost after native commit', 502);
  };
  mock.seed('coord-r5', dir, 'R5 Guard Coord');

  const service1 = new PierService([{ adapter: mock, source: dir }], () => true);
  const journal1 = new SendJournal(dir);
  const app1 = buildServer({
    service: service1,
    journal: journal1,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl1 = await app1.listen({ host: '127.0.0.1', port: 0 });
  const client1 = new PierClient({ baseUrl: baseUrl1, token: journal1.token });
  const matters1 = new MattersClient(client1);
  const succession1 = new SuccessionClient(client1);

  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const coordId = (await service1.list()).sessions.find((s) => s.nativeId === 'coord-r5')!.id;
  const matter = await matters1.createMatter({ title: 'R5 Guard Track' });
  await matters1.assignSessionMatter(matter.id, {
    sessionId: coordId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // Seed ordinary historical skipped proposal A on coordId
  const seedStore = new SqliteSuccessionStore(dir);
  const propA = seedStore.createProposal({
    id: randomUUID(),
    sessionId: coordId,
    groupId: matter.id,
    groupTitle: matter.title,
    reason: 'auto_retirement',
    triggeredReasons: ['old notice'],
    remindedAt: '2026-12-28T01:00:00.000Z',
    autoExecuteAt: null,
    executionRequestId: randomUUID(),
    createdAt: '2026-12-28T01:00:00.000Z',
  });
  seedStore.updateProposal(propA.id, {
    status: 'skipped',
    completedAt: '2026-12-28T01:05:00.000Z',
  });
  seedStore.close();

  // Trigger proposal B -> native create succeeds (1), receipt lost -> failed/delivery_unknown -> dismiss B
  const propB = await succession1.triggerSession(coordId, { distillBeforeCutover: false });
  assert.equal(propB.proposal.status, 'failed');
  assert.equal(propB.proposal.errorCode, 'delivery_unknown');
  assert.equal(createCount, 1);
  assert.ok(lostNativeId);
  await succession1.skipProposal(propB.proposal.id);

  // P0-2: Direct execute of ordinary historical skipped proposal A MUST fail with 409 & zero new creates!
  await assert.rejects(
    () => succession1.executeProposal(propA.id, { distillBeforeCutover: false }),
    (err: unknown) =>
      Boolean(
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code?: string }).code === 'invalid_proposal_state',
      ),
    'direct executeProposal on ordinary historical skipped proposal must be rejected with 409',
  );
  assert.equal(createCount, 1);

  // P0-1: Archive matter -> retry propB hits non-authoritative 404 -> MUST keep delivery_unknown!
  await matters1.updateMatter(matter.id, { status: 'archived' });
  const archivedRetry = await succession1.executeProposal(propB.proposal.id, {
    distillBeforeCutover: false,
  });
  assert.equal(archivedRetry.proposal.id, propB.proposal.id);
  assert.equal(archivedRetry.proposal.status, 'failed');
  assert.equal(
    archivedRetry.proposal.errorCode,
    'delivery_unknown',
    'non-authoritative 404 while matter is archived must preserve delivery_unknown',
  );
  assert.equal(archivedRetry.proposal.executionRequestId, propB.proposal.executionRequestId);
  assert.equal(createCount, 1);

  // Restore matter, shut down daemon #1, and boot fresh daemon #2
  await matters1.updateMatter(matter.id, { status: 'active' });
  await app1.close();
  journal1.close();

  const service2 = new PierService([{ adapter: mock, source: dir }], () => true);
  const journal2 = new SendJournal(dir);
  const app2 = buildServer({
    service: service2,
    journal: journal2,
    plugins: [
      createMattersPlugin({ coalesceMs: 30 }),
      createSuccessionPlugin({ sweepIntervalMs: 0 }),
    ],
  });
  const baseUrl2 = await app2.listen({ host: '127.0.0.1', port: 0 });
  const client2 = new PierClient({ baseUrl: baseUrl2, token: journal2.token });
  const succession2 = new SuccessionClient(client2);
  t.after(async () => {
    await app2.close();
    journal2.close();
  });

  // Reconcile the lost create receipt -> manual triggerSession completes handover with creates === 1!
  const publicSuccessorId = (await service2.list()).sessions.find(
    (s) => s.nativeId === lostNativeId,
  )!.id;
  const createReqId = deterministicUuid(
    `succession-create:${propB.proposal.executionRequestId}:${coordId}`,
  );
  assert.equal(
    journal2.reconcileOperation(createReqId, {
      state: 'completed',
      receipt: {
        nativeId: lostNativeId!,
        sessionId: publicSuccessorId,
        turnId: 'turn-r5-p01',
      },
    }),
    true,
  );
  const recovered = await succession2.triggerSession(coordId, { distillBeforeCutover: false });
  assert.equal(recovered.proposal.id, propB.proposal.id);
  assert.equal(recovered.proposal.executionRequestId, propB.proposal.executionRequestId);
  assert.equal(recovered.proposal.status, 'completed');
  assert.equal(recovered.proposal.toSessionId, publicSuccessorId);
  assert.equal(recovered.proposal.verificationReceipt?.ok, true);
  assert.equal(createCount, 1, 'restore matter + restart + trigger must keep creates === 1');
});
