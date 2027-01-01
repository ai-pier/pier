import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Activity, Detail, NativeSession } from '../../../packages/core/src/index.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import type { MattersRoutingEvidenceResponse } from '../src/matters-client.ts';
import type { CaptainBootstrapResponse } from '../src/index.ts';
import type {
  CaptainMattersOverviewResponse,
  CaptainRuntimeOverviewResponse,
} from '../src/schemas-overview.ts';
import { TriageTestAdapter, V2_TEST_SOURCE, startCaptainV2Hub } from './helpers.ts';

class RunningStateSsotAdapter extends TriageTestAdapter {
  private readonly customActivities = new Map<string, Activity>();

  setActivity(nativeId: string, activity: Activity): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = activity.state;
    s.updatedAt = new Date().toISOString();
    this.customActivities.set(nativeId, activity);
  }

  private activityFor(nativeId: string): Activity {
    const custom = this.customActivities.get(nativeId);
    if (custom) return custom;
    const s = this.sessions.get(nativeId);
    return { state: s?.activityState ?? 'idle' };
  }

  override async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: this.activityFor(s.id),
    }));
  }

  override async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Not found ${nativeId}`);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: this.activityFor(s.id),
    };
  }

  override async read(nativeId: string): Promise<Detail> {
    const detail = await super.read(nativeId);
    detail.session.activity = this.activityFor(nativeId);
    return detail;
  }
}

async function runRunningStateSsotSuite(backend: 'sqlite' | 'postgres'): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-running-ssot-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new RunningStateSsotAdapter();
  const leads = Array.from({ length: 22 }, (_, i) =>
    adapter.addSession(`事项主控 ${String(i + 1).padStart(2, '0')}`, dir),
  );
  const childRunning = adapter.addSession('运行中托管子会话', dir);
  const childWaiting = adapter.addSession('等待子任务的托管子会话', dir);

  const hub = await startCaptainV2Hub({ dir, adapter, pglite });

  try {
    const catalogRes = await hub.app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: hub.adminHeaders,
    });
    const catalog = catalogRes.json<{ sessions: Array<{ id: string; nativeId: string }> }>()
      .sessions;
    const pub = (nativeId: string) => {
      const hit = catalog.find((s) => s.nativeId === nativeId);
      assert.ok(hit, `Expected public session for ${nativeId}`);
      return hit.id;
    };

    const matterIds: string[] = [];
    for (let i = 0; i < leads.length; i++) {
      const num = String(i + 1).padStart(2, '0');
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.adminHeaders,
        payload: {
          title: `事项 ${num}`,
          summary: `第 ${num} 号事项摘要`,
          coordinatorSessionId: pub(leads[i]!.id),
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      matterIds.push((res.json() as { matter: { id: string } }).matter.id);
    }

    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-ssot',
        name: '态势船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrappedMcp = creds.wrap(V2_TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrappedMcp.servers('read-write', {
      requestId: startReqId,
    }).pier_sessions?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred, 'Must mint restricted MCP credential for Captain');
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    const callMcp = async <T>(tool: string, payload: Record<string, unknown>): Promise<T> => {
      const res = await hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${tool}`,
        headers: mcpHeaders,
        payload,
      });
      assert.equal(res.statusCode, 200, `${tool} failed: ${res.body}`);
      return res.json<T>();
    };

    const syncCatalog = async () => {
      const refreshRes = await hub.app.inject({
        method: 'POST',
        url: '/api/sessions/refresh',
        headers: hub.adminHeaders,
      });
      assert.equal(refreshRes.statusCode, 200, refreshRes.body);
    };

    const getBootstrap = async (): Promise<CaptainBootstrapResponse> => {
      const res = await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-ssot',
        headers: hub.adminHeaders,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<CaptainBootstrapResponse>();
    };

    // --- 1. Zero running across 22 idle matters: MUST return runningMatters = [] (never 20!) ---
    const bootZero = await getBootstrap();
    assert.equal(bootZero.managedMatterCount, 22);
    assert.deepEqual(bootZero.runningMatters, []);

    const runtimeZero = await callMcp<CaptainRuntimeOverviewResponse>('captain_runtime_overview', {
      states: ['running'],
    });
    assert.equal(runtimeZero.summary.byState.running, 0);
    assert.equal(runtimeZero.summary.byDevice[0]?.running ?? 0, 0);
    assert.deepEqual(runtimeZero.sessions, []);

    const mattersZero = await callMcp<CaptainMattersOverviewResponse>('captain_matters_overview', {
      limit: 50,
    });
    assert.equal(mattersZero.total, 22);
    assert.ok(
      mattersZero.items.every(
        (m) =>
          m.leadActivity === 'idle' &&
          m.leadWaitingCount === 0 &&
          m.runningDelegationCount === 0 &&
          m.activeChildCount === 0,
      ),
    );

    // --- 2. Lead #22 (past old limit=20 cap) enters state='idle' + waiting=[subagent, subagent] ---
    const lead22 = leads[21]!;
    const pub22 = pub(lead22.id);
    const m22 = matterIds[21]!;
    adapter.setActivity(lead22.id, {
      state: 'idle',
      waiting: [
        { kind: 'subagent', label: 'Explore' },
        { kind: 'subagent', label: 'Reviewer' },
      ],
    });
    await syncCatalog();

    const ev22Res = await hub.app.inject({
      method: 'GET',
      url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(m22)}&limit=1`,
      headers: hub.adminHeaders,
    });
    assert.equal(ev22Res.statusCode, 200, ev22Res.body);
    const ev22 = ev22Res.json<MattersRoutingEvidenceResponse>().candidates[0]!;
    assert.equal(ev22.status, 'running');
    assert.equal(ev22.coordinatorWaitingCount, 2);
    assert.equal(ev22.duplicateInProgress, true);
    assert.ok(ev22.activeSessionStates.some((s) => s.sessionId === pub22 && s.state === 'running'));

    const bootWait = await getBootstrap();
    assert.equal(bootWait.managedMatterCount, 22);
    assert.equal(bootWait.runningMatters.length, 1);
    assert.equal(bootWait.runningMatters[0]!.matterId, m22);
    assert.equal(bootWait.runningMatters[0]!.state, 'running');
    assert.equal(bootWait.runningMatters[0]!.activityKind, 'lead_waiting_subtasks');
    assert.equal(bootWait.runningMatters[0]!.waitingCount, 2);

    const runtimeWait = await callMcp<CaptainRuntimeOverviewResponse>('captain_runtime_overview', {
      states: ['running'],
    });
    assert.equal(runtimeWait.summary.byState.running, 1);
    assert.equal(runtimeWait.summary.byDevice[0]?.running, 1);
    assert.equal(runtimeWait.sessions.length, 1);
    assert.equal(runtimeWait.sessions[0]!.sessionId, pub22);
    assert.equal(runtimeWait.sessions[0]!.activityState, 'running');
    assert.equal(runtimeWait.sessions[0]!.rawActivityState, 'idle');
    assert.equal(runtimeWait.sessions[0]!.waitingCount, 2);

    const runtimeWaitIdleCheck = await callMcp<CaptainRuntimeOverviewResponse>(
      'captain_runtime_overview',
      { states: ['idle'], matterId: m22 },
    );
    assert.equal(runtimeWaitIdleCheck.sessions.length, 0);

    const mattersWait = await callMcp<CaptainMattersOverviewResponse>('captain_matters_overview', {
      query: '事项 22',
    });
    assert.equal(mattersWait.items.length, 1);
    assert.equal(mattersWait.items[0]!.leadActivity, 'running');
    assert.equal(mattersWait.items[0]!.leadWaitingCount, 2);

    // --- 3. Idle leads (#1 & #2) with open running delegations (one direct running, one idle+waiting) ---
    const m1 = matterIds[0]!;
    const m2 = matterIds[1]!;
    const pub1 = pub(leads[0]!.id);
    const pub2 = pub(leads[1]!.id);
    const pubChildRunning = pub(childRunning.id);
    const pubChildWaiting = pub(childWaiting.id);

    adapter.setActivity(childRunning.id, { state: 'running', activeTool: 'run_tests' });
    adapter.setActivity(childWaiting.id, {
      state: 'idle',
      waiting: [{ kind: 'task', label: 'build', count: 1 }],
    });

    const del1Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: m1,
        supervisorSessionId: pub1,
        childSessionId: pubChildRunning,
        goal: '执行端到端回归测试',
      },
    });
    assert.equal(del1Res.statusCode, 200, del1Res.body);

    const del2Res = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: m2,
        supervisorSessionId: pub2,
        childSessionId: pubChildWaiting,
        goal: '等待构建任务完成',
      },
    });
    assert.equal(del2Res.statusCode, 200, del2Res.body);

    // Also verify blocking / terminal states with waiting[] are NOT counted as running
    adapter.setActivity(leads[2]!.id, {
      state: 'waiting-approval',
      waiting: [{ kind: 'subagent' }],
    });
    adapter.setActivity(leads[3]!.id, {
      state: 'failed',
      waiting: [{ kind: 'task' }],
    });
    await syncCatalog();

    const evChildrenRes = await hub.app.inject({
      method: 'GET',
      url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(`${m1},${m2}`)}&limit=2`,
      headers: hub.adminHeaders,
    });
    assert.equal(evChildrenRes.statusCode, 200, evChildrenRes.body);
    const evChildren = evChildrenRes.json<MattersRoutingEvidenceResponse>().candidates;
    const evM1 = evChildren.find((c) => c.matterId === m1)!;
    const evM2 = evChildren.find((c) => c.matterId === m2)!;
    assert.equal(evM1.status, 'running');
    assert.equal(evM1.activeChildCount, 1);
    assert.equal(evM1.duplicateInProgress, true);
    assert.ok(
      evM1.activeSessionStates.some(
        (s) => s.sessionId === pubChildRunning && s.state === 'running',
      ),
    );
    assert.equal(evM2.status, 'running');
    assert.equal(evM2.activeChildCount, 1);
    assert.ok(
      evM2.activeSessionStates.some(
        (s) => s.sessionId === pubChildWaiting && s.state === 'running',
      ),
    );

    const bootChildren = await getBootstrap();
    assert.equal(bootChildren.managedMatterCount, 22);
    assert.equal(bootChildren.runningMatters.length, 3);
    const rowM22 = bootChildren.runningMatters.find((r) => r.matterId === m22)!;
    const rowM1 = bootChildren.runningMatters.find((r) => r.matterId === m1)!;
    const rowM2 = bootChildren.runningMatters.find((r) => r.matterId === m2)!;
    assert.equal(rowM22.activityKind, 'lead_waiting_subtasks');
    assert.equal(rowM22.waitingCount, 2);
    assert.equal(rowM1.activityKind, 'children_running');
    assert.equal(rowM1.runningDelegationCount, 1);
    assert.equal(rowM1.activeChildCount, 1);
    assert.equal(rowM1.coordinatorSessionId, pub1);
    assert.equal(rowM2.activityKind, 'children_running');
    assert.equal(rowM2.runningDelegationCount, 1);
    assert.equal(rowM2.activeChildCount, 1);
    assert.equal(rowM2.coordinatorSessionId, pub2);

    const runtimeChildren = await callMcp<CaptainRuntimeOverviewResponse>(
      'captain_runtime_overview',
      { states: ['running'] },
    );
    assert.equal(runtimeChildren.summary.byState.running, 3);
    assert.equal(runtimeChildren.summary.byState['waiting-approval'], 1);
    assert.equal(runtimeChildren.summary.byState.failed, 1);
    assert.equal(runtimeChildren.summary.byDevice[0]?.running, 3);
    assert.equal(runtimeChildren.sessions.length, 3);
    assert.deepEqual(
      new Set(runtimeChildren.sessions.map((s) => s.sessionId)),
      new Set([pub22, pubChildRunning, pubChildWaiting]),
    );
    assert.equal(runtimeChildren.activeDelegations.length, 2);
    assert.ok(runtimeChildren.activeDelegations.every((d) => d.childActivity === 'running'));

    const mattersAll = await callMcp<CaptainMattersOverviewResponse>('captain_matters_overview', {
      limit: 50,
    });
    const ovM1 = mattersAll.items.find((m) => m.matterId === m1)!;
    const ovM2 = mattersAll.items.find((m) => m.matterId === m2)!;
    assert.equal(ovM1.leadActivity, 'idle');
    assert.equal(ovM1.activeDelegationCount, 1);
    assert.equal(ovM1.runningDelegationCount, 1);
    assert.equal(ovM1.activeChildCount, 1);
    assert.equal(ovM2.leadActivity, 'idle');
    assert.equal(ovM2.activeDelegationCount, 1);
    assert.equal(ovM2.runningDelegationCount, 1);
    assert.equal(ovM2.activeChildCount, 1);

    // --- 4. Return all active actors to idle -> runningMatters clears to [] ---
    adapter.setActivity(lead22.id, { state: 'idle' });
    adapter.setActivity(childRunning.id, { state: 'idle' });
    adapter.setActivity(childWaiting.id, { state: 'idle' });
    await syncCatalog();

    const bootIdleAgain = await getBootstrap();
    assert.equal(bootIdleAgain.managedMatterCount, 22);
    assert.deepEqual(bootIdleAgain.runningMatters, []);

    const runtimeIdleAgain = await callMcp<CaptainRuntimeOverviewResponse>(
      'captain_runtime_overview',
      { states: ['running'] },
    );
    assert.equal(runtimeIdleAgain.summary.byState.running, 0);
    assert.deepEqual(runtimeIdleAgain.sessions, []);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain running-state SSOT: 0-running empty, >20 cap, lead waiting[], & running delegations (SQLite)', async () => {
  await runRunningStateSsotSuite('sqlite');
});

test('Captain running-state SSOT: 0-running empty, >20 cap, lead waiting[], & running delegations (PGlite)', async () => {
  await runRunningStateSsotSuite('postgres');
});
