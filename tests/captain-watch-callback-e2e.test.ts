import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { HubAuthPolicy } from '../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import { SqliteCaptainStore, type CaptainBootstrapResponse } from '../plugins/captain/src/index.ts';
import {
  MAX_WATCH_EVENT_LINE_CHARS,
  MAX_WATCH_EVENT_PREVIEW_CHARS,
  isCaptainWatchEventsEnvelope,
  parseCaptainWatchEventsEnvelope,
} from '../plugins/captain/src/watch-callback-format.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  startCaptainV2Hub,
  waitForCondition,
} from '../plugins/captain/tests/helpers.ts';

function watchEnvelopesFor(adapter: TriageTestAdapter, nativeId: string): string[] {
  return adapter.sentFor(nativeId).filter((text) => isCaptainWatchEventsEnvelope(text));
}

function getRwHeadersForCaptain(
  hub: Awaited<ReturnType<typeof startCaptainV2Hub>>,
  startRequestId: string,
): Record<string, string> {
  const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
  const wrapped = creds.wrap(V2_TEST_SOURCE, {
    access: () => 'read-write',
    servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
    remember: () => {},
  });
  const token = wrapped.servers('read-write', { requestId: startRequestId }).pier_sessions?.env
    ?.PIER_MCP_SESSION_CREDENTIAL;
  assert.ok(token, 'Expected Captain MCP credential');
  return { 'x-pier-mcp-session-credential': token };
}

test('Captain unified first-level watch callbacks E2E (all 7 real-Daemon scenarios)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-watch-e2e-'));
  const adapter = new TriageTestAdapter();

  const lead1 = adapter.addSession('Release Engineering Lead', dir);
  const workerChild = adapter.addSession('Release Worker Child', dir);
  const memberWorker = adapter.addSession('Release Member Session', dir);
  const lead2 = adapter.addSession('Multi-Route Lead', dir);
  const leadDecision = adapter.addSession('Approval Decision Lead', dir);
  const standaloneA = adapter.addSession('Standalone Code Audit', dir);
  const standaloneB = adapter.addSession('Standalone Docs Polish', dir);
  const bobStandalone = adapter.addSession('Bob Private Standalone', dir);

  const bobToken = `bob-token-${randomUUID()}`;
  const aliceToken = `alice-token-${randomUUID()}`;
  let bobAllowedSessionId = '';
  let aliceAllowedSessionId = '';

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === `Bearer ${bobToken}`) {
        return { id: 'bob', role: 'user' };
      }
      if (req.headers.authorization === `Bearer ${aliceToken}`) {
        return { id: 'alice', role: 'user' };
      }
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      if (principal.id === 'alice') {
        return Boolean(aliceAllowedSessionId) && ctx.sessionId === aliceAllowedSessionId;
      }
      if (principal.id === 'bob') {
        return Boolean(bobAllowedSessionId) && ctx.sessionId === bobAllowedSessionId;
      }
      return false;
    },
    async authorizeResource(principal, _action, ctx) {
      return principal.role === 'admin' || ctx.pluginId === 'captain' || ctx.pluginId === 'matters';
    },
  };

  let hub = await startCaptainV2Hub({
    dir,
    adapter,
    policy,
    captainOptions: { watchCallbacks: { debounceMs: 80 } },
  });

  const emitNative = async (
    sessionId: string,
    transition: Parameters<typeof hub.events.queueNative>[1],
  ) => {
    await hub.events.queueNative(sessionId, transition);
    await hub.events.publishNative();
  };

  try {
    const catalog = (
      (
        await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
      ).json() as { sessions: Array<{ id: string; nativeId: string }> }
    ).sessions;
    const pub = (nativeId: string) => {
      const found = catalog.find((s) => s.nativeId === nativeId);
      assert.ok(found, `Session ${nativeId} missing from catalog`);
      return found.id;
    };

    const lead1Pub = pub(lead1.id);
    const workerChildPub = pub(workerChild.id);
    const memberWorkerPub = pub(memberWorker.id);
    const lead2Pub = pub(lead2.id);
    const leadDecisionPub = pub(leadDecision.id);
    const standaloneAPub = pub(standaloneA.id);
    const standaloneBPub = pub(standaloneB.id);
    const bobStandalonePub = pub(bobStandalone.id);
    aliceAllowedSessionId = standaloneAPub;
    bobAllowedSessionId = bobStandalonePub;

    const createMatter = async (title: string, coordinatorSessionId: string) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.adminHeaders,
        payload: { title, summary: `${title} summary`, coordinatorSessionId },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const matter1Id = await createMatter('Release Engineering', lead1Pub);
    const matter2Id = await createMatter('Multi-Route Project', lead2Pub);
    const matterDecisionId = await createMatter('Production Release Gate', leadDecisionPub);

    // Attach memberWorker as a 'member' (non-lead) of matter1
    const attachMemberRes = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${encodeURIComponent(matter1Id)}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: memberWorkerPub, role: 'member' },
    });
    assert.equal(attachMemberRes.statusCode, 200, attachMemberRes.body);

    // Start Captain with default scope (watchStandaloneSessions defaults to true)
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-e2e',
        name: 'General Proxy Captain',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
        scope: { kind: 'all', includeDescendants: true, excludeGroupIds: [] },
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const capSessionId = (startRes.json() as { sessionId: string }).sessionId;
    const capNativeId = capSessionId.slice(V2_TEST_SOURCE.length + 1);
    const rwHeaders = getRwHeadersForCaptain(hub, startReqId);

    const callTool = (toolName: string, payload: Record<string, unknown>) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}`,
        headers: rwHeaders,
        payload,
      });

    // =========================================================================
    // Scenario 1 + Scenario 4:
    // Non-routed matter_lead with active delegation MUST NOT prematurely wake Captain;
    // Worker child (isManagedChild) & member session MUST NEVER wake Captain directly;
    // Once delegation completes & lead is idle -> wakes Captain exactly 1 time.
    // =========================================================================
    const createDelRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: matter1Id,
        supervisorSessionId: lead1Pub,
        childSessionId: workerChildPub,
        goal: 'Run background verification build',
      },
    });
    assert.equal(createDelRes.statusCode, 200, createDelRes.body);
    const delegationId = (createDelRes.json() as { id: string }).id;

    // Lead sends an interim acknowledgement while child delegation is still active
    const interimTurn = adapter.completeTurn(
      lead1.id,
      'Acknowledged, delegated verification to a child worker.',
      'turn-lead1-interim',
    );
    await emitNative(lead1Pub, { type: 'turn.completed', turnId: interimTurn });

    // Scenario 4: Child worker & member session complete and fail -> MUST NEVER wake Captain!
    const childTurn = adapter.completeTurn(
      workerChild.id,
      'Worker child finished subtask.',
      'turn-child-1',
    );
    await emitNative(workerChildPub, { type: 'turn.completed', turnId: childTurn });
    const childFail = adapter.failTurn(
      workerChild.id,
      'Worker child transient failure',
      'turn-child-fail',
      { kind: 'unknown', detail: 'Transient worker crash', retryable: true },
    );
    await emitNative(workerChildPub, { type: 'turn.failed', turnId: childFail });
    const memberTurn = adapter.completeTurn(
      memberWorker.id,
      'Member worker finished draft.',
      'turn-member-1',
    );
    await emitNative(memberWorkerPub, { type: 'turn.completed', turnId: memberTurn });

    // Wait past debounce window -> Captain MUST still have 0 watch wakeups
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      0,
      'Active delegation interim turn & worker/member turns must NOT wake Captain',
    );

    // Complete delegation and have lead finish its final summary
    const completeDelRes = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${encodeURIComponent(delegationId)}`,
      headers: hub.adminHeaders,
      payload: { status: 'completed' },
    });
    assert.equal(completeDelRes.statusCode, 200, completeDelRes.body);

    const lead1DoneTurn = adapter.completeTurn(
      lead1.id,
      'All release verification suites passed and shared doc is updated.',
      'turn-lead1-final',
    );
    await emitNative(lead1Pub, { type: 'turn.completed', turnId: lead1DoneTurn });

    const env1 = await waitForCondition(async () => watchEnvelopesFor(adapter, capNativeId)[0]);
    const parsed1 = parseCaptainWatchEventsEnvelope(env1);
    assert.equal(parsed1.items.length, 1);
    assert.equal(parsed1.items[0]?.scopeKind, 'matter_lead');
    assert.equal(parsed1.items[0]?.matterId, matter1Id);
    assert.equal(parsed1.items[0]?.outcome, 'completed');
    assert.equal(parsed1.items[0]?.routeId, undefined, 'Non-routed lead should not carry routeId');

    // =========================================================================
    // Scenario 1b (Zero Regex Text Guessing SSOT):
    // Target lead outputs prose containing "待完工后再请你拍板发版 / 请确认方案 A 或方案 B" ->
    // 0 direct Needs Me cards -> lands in daily digest AND wakes Captain via <pier-captain-watch-events> ->
    // Captain pulls captain_session_tail -> creates Needs Me card via captain_inbox_create!
    // =========================================================================
    const beforeNonL0Count = watchEnvelopesFor(adapter, capNativeId).length;
    const nonL0SignoffProse =
      '收到，正在推进收尾，待完工后再请你拍板发版；另外请确认方案 A 或方案 B（推荐方案 A）。';
    const nonL0Turn = adapter.completeTurn(lead1.id, nonL0SignoffProse, 'turn-lead1-nonl0-prose');
    await emitNative(lead1Pub, { type: 'turn.completed', turnId: nonL0Turn });

    const nonL0Env = await waitForCondition(
      async () => watchEnvelopesFor(adapter, capNativeId)[beforeNonL0Count],
    );
    const parsedNonL0 = parseCaptainWatchEventsEnvelope(nonL0Env);
    assert.equal(parsedNonL0.items[0]?.matterId, matter1Id);
    assert.equal(parsedNonL0.items[0]?.outcome, 'completed');

    const bootAfterNonL0 = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-e2e',
        headers: hub.adminHeaders,
      })
    ).json() as CaptainBootstrapResponse;
    assert.equal(
      bootAfterNonL0.decisions.length,
      0,
      'Non-L0 prose containing sign-off/option wording MUST produce 0 direct Needs Me cards',
    );
    assert.ok(
      bootAfterNonL0.digest.entries.some((e) => e.summary.includes('待完工后再请你拍板发版')),
      'Non-L0 lead reply must still land in daily digest',
    );

    const tailNonL0 = await callTool('captain_session_tail', { sessionId: lead1Pub, turns: 2 });
    assert.equal(tailNonL0.statusCode, 200, tailNonL0.body);
    assert.ok(tailNonL0.body.includes('待完工后再请你拍板发版'));

    const captainElevatedCard = await callTool('captain_inbox_create', {
      question: 'Release Engineering 交付待拍板：选择方案 A 或方案 B',
      whyNeedsUser: '船长经 captain_session_tail 语义核查确认需用户拍板。',
      evidence: ['目标主控已产出方案对比，等待确认。'],
      severity: 'decision',
      matterId: matter1Id,
      dedupeKey: 'lead1-release-signoff-v1',
      options: [
        { id: 'opt-a', label: '采用方案 A', action: 'reply', recommended: true },
        { id: 'ack', label: '暂缓处理', action: 'dismiss' },
      ],
    });
    assert.equal(captainElevatedCard.statusCode, 200, captainElevatedCard.body);
    const elevatedItemId = (captainElevatedCard.json() as { item: { itemId: string } }).item.itemId;
    const bootWithElevated = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap?captainId=cap-e2e',
        headers: hub.adminHeaders,
      })
    ).json() as CaptainBootstrapResponse;
    assert.ok(
      bootWithElevated.decisions.some((d) => d.id === elevatedItemId && d.sourceKind === 'captain'),
      'Captain semantic captain_inbox_create must surface in Needs Me',
    );
    // Dismiss temporary elevated card cleanly before continuing to subsequent scenarios
    const dismissElevated = await callTool('captain_inbox_resolve', {
      action: 'dismiss',
      itemId: elevatedItemId,
      reason: 'scenario_1b_done',
    });
    assert.equal(dismissElevated.statusCode, 200, dismissElevated.body);

    // =========================================================================
    // Scenario 2:
    // 3 rapid captain_route dispatches to the same Matter coalesce into 1 wakeup (merged=3)
    // =========================================================================
    const routeIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
      const routeRes = await callTool('captain_route', {
        action: 'dispatch_existing',
        itemKey: `batch-${i}`,
        matterId: matter2Id,
        intent: `Batch instruction #${i} for Multi-Route Project`,
      });
      assert.equal(routeRes.statusCode, 200, routeRes.body);
      const body = routeRes.json() as { routeId: string; state: string };
      assert.equal(body.state, 'delivered');
      routeIds.push(body.routeId);
    }

    const beforeMergedCount = watchEnvelopesFor(adapter, capNativeId).length;
    const lead2DoneTurn = adapter.completeTurn(
      lead2.id,
      'Completed all 3 batched instructions for Multi-Route Project.',
      'turn-lead2-merged',
    );
    await emitNative(lead2Pub, { type: 'turn.completed', turnId: lead2DoneTurn });

    const env2 = await waitForCondition(
      async () => watchEnvelopesFor(adapter, capNativeId)[beforeMergedCount],
    );
    const parsed2 = parseCaptainWatchEventsEnvelope(env2);
    const mergedItem = parsed2.items.find((i) => i.matterId === matter2Id);
    assert.ok(mergedItem, 'Expected merged matter_lead event');
    assert.equal(mergedItem.merged, 3);
    assert.equal(mergedItem.routeId, routeIds[2]);
    assert.equal(mergedItem.outcome, 'completed');
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      beforeMergedCount + 1,
      '3 rapid captain_routes must coalesce into strictly 1 wakeup',
    );

    // =========================================================================
    // Scenario 3:
    // Standalone unread batching + readCursors live-chat suppression + failure override + policy mute/toggle
    // =========================================================================
    const beforeStandaloneCount = watchEnvelopesFor(adapter, capNativeId).length;
    const saTurn1 = adapter.completeTurn(
      standaloneA.id,
      'Standalone A finished static analysis report.',
      'turn-sa-1',
    );
    const sbTurn1 = adapter.completeTurn(
      standaloneB.id,
      'Standalone B polished architecture documentation.',
      'turn-sb-1',
    );
    await hub.events.queueNative(standaloneAPub, { type: 'turn.completed', turnId: saTurn1 });
    await hub.events.queueNative(standaloneBPub, { type: 'turn.completed', turnId: sbTurn1 });
    await hub.events.publishNative();

    // Both standalone sessions finish inside debounce window -> 1 single batched envelope!
    const envStandaloneBatch = await waitForCondition(
      async () => watchEnvelopesFor(adapter, capNativeId)[beforeStandaloneCount],
    );
    const parsedBatch = parseCaptainWatchEventsEnvelope(envStandaloneBatch);
    assert.equal(parsedBatch.items.length, 2, 'Two concurrent standalone completions must batch');
    assert.ok(
      parsedBatch.items.some((i) => i.sessionId === standaloneAPub && i.scopeKind === 'standalone'),
    );
    assert.ok(
      parsedBatch.items.some((i) => i.sessionId === standaloneBPub && i.scopeKind === 'standalone'),
    );

    // Live-chat readCursor suppression: user is actively reading standaloneA -> 0 wakeup
    const afterBatchCount = watchEnvelopesFor(adapter, capNativeId).length;
    const saTurnLive = adapter.completeTurn(
      standaloneA.id,
      'Quick inline answer while user is watching live.',
      'turn-sa-live-read',
    );
    const markReadRes = await hub.app.inject({
      method: 'POST',
      url: '/api/sessions/read-cursors',
      headers: hub.adminHeaders,
      payload: {
        cursors: {
          [standaloneAPub]: new Date(Date.now() + 2_000).toISOString(),
        },
      },
    });
    assert.equal(markReadRes.statusCode, 200, markReadRes.body);
    await emitNative(standaloneAPub, { type: 'turn.completed', turnId: saTurnLive });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      afterBatchCount,
      'Live-read standalone completion must be suppressed (0 tokens burned)',
    );

    // Even when read cursor exists, turn.failed MUST still wake Captain!
    const saFailTurn = adapter.failTurn(
      standaloneA.id,
      'Compilation aborted due to missing dependency.',
      'turn-sa-fail',
      {
        kind: 'unknown',
        detail: 'Compilation aborted due to missing dependency',
        retryable: false,
      },
    );
    await emitNative(standaloneAPub, { type: 'turn.failed', turnId: saFailTurn });
    const envFail = await waitForCondition(
      async () => watchEnvelopesFor(adapter, capNativeId)[afterBatchCount],
    );
    const parsedFail = parseCaptainWatchEventsEnvelope(envFail);
    assert.equal(parsedFail.items[0]?.sessionId, standaloneAPub);
    assert.equal(parsedFail.items[0]?.outcome, 'failed');

    // Policy: mute standaloneB via captain_policy_manage -> unread completion does NOT wake
    const muteRes = await callTool('captain_policy_manage', {
      action: 'mute_session',
      sessionId: standaloneBPub,
    });
    assert.equal(muteRes.statusCode, 200, muteRes.body);

    const beforeMutedTurnCount = watchEnvelopesFor(adapter, capNativeId).length;
    const sbMutedTurn = adapter.completeTurn(
      standaloneB.id,
      'Muted standalone session output should be silent.',
      'turn-sb-muted',
    );
    await emitNative(standaloneBPub, { type: 'turn.completed', turnId: sbMutedTurn });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      beforeMutedTurnCount,
      'Muted standalone session must not wake Captain',
    );

    // =========================================================================
    // Scenario 5:
    // captain_session_tail & captain_session_diagnose on standalone + strict ACL guards
    // =========================================================================
    // 5a. Owner's unmuted standaloneA -> succeeds
    const tailOk = await callTool('captain_session_tail', { sessionId: standaloneAPub, turns: 4 });
    assert.equal(tailOk.statusCode, 200, tailOk.body);
    const diagOk = await callTool('captain_session_diagnose', {
      sessionId: standaloneAPub,
      turns: 4,
    });
    assert.equal(diagOk.statusCode, 200, diagOk.body);

    // 5b. Cross-tenant bob's standalone session -> strictly blocked (403) for non-admin tenant 'alice'
    // on BOTH captain_session_diagnose AND captain_session_tail (via alice's MCP credential)
    const aliceStore = new SqliteCaptainStore(dir);
    const adminCap = aliceStore.getCaptainById('cap-e2e');
    assert.ok(adminCap);
    const aliceCapSessionId = `${V2_TEST_SOURCE}.alice-cap`;
    aliceStore.createCaptain({
      id: 'cap-alice',
      workspaceId: adminCap.workspaceId,
      ownerId: 'alice',
      name: 'Alice Tenant Captain',
      agent: 'codex',
      cwd: dir,
      sessionId: aliceCapSessionId,
      enabled: true,
      scope: { kind: 'all', includeDescendants: true, excludeGroupIds: [], isolatedGroupIds: [] },
    });
    aliceStore.close();

    const aliceHeaders = { authorization: `Bearer ${aliceToken}` };
    const aliceOwnDiag = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(standaloneAPub)}?captainId=cap-alice`,
      headers: aliceHeaders,
    });
    assert.equal(aliceOwnDiag.statusCode, 200, aliceOwnDiag.body);
    const aliceCrossDiag = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(bobStandalonePub)}?captainId=cap-alice`,
      headers: aliceHeaders,
    });
    assert.equal(
      aliceCrossDiag.statusCode,
      403,
      `Cross-tenant user diagnose must strictly return 403: ${aliceCrossDiag.body}`,
    );

    const aliceTailRouteRes = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/context/sessions/${encodeURIComponent(bobStandalonePub)}/tail?captainId=cap-alice`,
      headers: aliceHeaders,
    });
    assert.equal(
      aliceTailRouteRes.statusCode,
      403,
      `Cross-tenant user session tail must strictly return 403: ${aliceTailRouteRes.body}`,
    );
    const aliceOwnTailRes = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/context/sessions/${encodeURIComponent(standaloneAPub)}/tail?captainId=cap-alice`,
      headers: aliceHeaders,
    });
    assert.equal(aliceOwnTailRes.statusCode, 200, aliceOwnTailRes.body);

    // Disable temporary tenant captain after Scenario 5b ACL checks
    const cleanupAliceStore = new SqliteCaptainStore(dir);
    cleanupAliceStore.updateCaptain(adminCap.workspaceId, 'alice', 'cap-alice', { enabled: false });
    cleanupAliceStore.close();

    // 5c. Muted standaloneB -> 403 blocked
    const tailMuted = await callTool('captain_session_tail', {
      sessionId: standaloneBPub,
      turns: 2,
    });
    assert.equal(tailMuted.statusCode, 403, `Muted session tail must be 403: ${tailMuted.body}`);
    const diagMuted = await callTool('captain_session_diagnose', {
      sessionId: standaloneBPub,
      turns: 2,
    });
    assert.equal(
      diagMuted.statusCode,
      403,
      `Muted session diagnose must be 403: ${diagMuted.body}`,
    );

    // 5d. Disable watchStandaloneSessions via HTTP ops endpoint -> standaloneA blocked & silent
    const disableSwRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/standalone-watch',
      headers: hub.adminHeaders,
      payload: { captainId: 'cap-e2e', enabled: false },
    });
    assert.equal(disableSwRes.statusCode, 200, disableSwRes.body);

    const tailDisabled = await callTool('captain_session_tail', {
      sessionId: standaloneAPub,
      turns: 2,
    });
    assert.equal(tailDisabled.statusCode, 403, 'Disabled standalone watch must block tail');
    const diagDisabled = await callTool('captain_session_diagnose', {
      sessionId: standaloneAPub,
      turns: 2,
    });
    assert.equal(diagDisabled.statusCode, 403, 'Disabled standalone watch must block diagnose');

    const beforeDisabledCount = watchEnvelopesFor(adapter, capNativeId).length;
    const saDisabledTurn = adapter.completeTurn(
      standaloneA.id,
      'Completed while standalone watch is disabled.',
      'turn-sa-disabled',
    );
    await emitNative(standaloneAPub, { type: 'turn.completed', turnId: saDisabledTurn });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      beforeDisabledCount,
      'Disabled standalone watch must not wake Captain',
    );

    // Re-enable standalone watch and unmute standaloneB via HTTP ops endpoints
    const enableSwRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/standalone-watch',
      headers: hub.adminHeaders,
      payload: { captainId: 'cap-e2e', enabled: true },
    });
    assert.equal(enableSwRes.statusCode, 200, enableSwRes.body);
    const unmuteRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/mute-session',
      headers: hub.adminHeaders,
      payload: { captainId: 'cap-e2e', sessionId: standaloneBPub, mode: 'unmute' },
    });
    assert.equal(unmuteRes.statusCode, 200, unmuteRes.body);

    // =========================================================================
    // Scenario 6a:
    // Decision card suppresses duplicate watch wakeup (suppressed_decision)
    // =========================================================================
    const decRouteRes = await callTool('captain_route', {
      action: 'dispatch_existing',
      itemKey: 'prod-rollout-1',
      matterId: matterDecisionId,
      intent: 'Prepare production rollout approval request',
    });
    assert.equal(decRouteRes.statusCode, 200, decRouteRes.body);
    const decRouteId = (decRouteRes.json() as { routeId: string }).routeId;

    const beforeDecisionCount = watchEnvelopesFor(adapter, capNativeId).length;
    adapter.setWaitingApproval(leadDecision.id, {
      key: 'appr-prod-1',
      title: 'Deploy to production',
      description: 'deploy --env production',
      choices: ['accept', 'decline'],
    });
    const decDetail = await adapter.read(leadDecision.id);
    decDetail.session.id = leadDecisionPub;
    await hub.events.detail(decDetail);

    // Wait for collector to triage into captain_inbox (open decision card)
    await waitForCondition(async () => {
      const boot = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap',
          headers: hub.adminHeaders,
        })
      ).json() as CaptainBootstrapResponse;
      return boot.decisions.find((d) => d.matterId === matterDecisionId);
    });

    // Even if leadDecision emits turn.completed for this decision turn, Captain MUST NOT be double-woken
    const decTurn = adapter.completeTurn(
      leadDecision.id,
      'Waiting for your production deployment approval.',
      'turn-decision-1',
    );
    await emitNative(leadDecisionPub, { type: 'turn.completed', turnId: decTurn });
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      beforeDecisionCount,
      'Decision card must suppress duplicate watch wakeup',
    );

    const checkStore = new SqliteCaptainStore(dir);
    const decRouteAfter = checkStore.getRoute(decRouteId);
    assert.equal(decRouteAfter?.watchState, 'settled');
    assert.equal(decRouteAfter?.callbackOutcome, 'suppressed_decision');
    checkStore.close();

    // =========================================================================
    // Scenario 7:
    // Full Pull-First Loop:
    // <pier-captain-watch-events> (<=220/line, preview<=100, open inbox card untouched)
    // -> captain_session_tail -> captain_inbox_create(sessionId: standaloneBPub, dedupeKey)
    // -> Needs Me card targets standaloneBPub (1-click "View Source Session") & 0 echo back
    // =========================================================================
    const longDeliverableBody = [
      'Deliverable Complete: Architecture Benchmark Report v2',
      'Detailed metrics paragraph with secret token sk-99887766554433221100aabbccdd that must be redacted.',
      'Comprehensive benchmark details that should only be read via captain_session_tail. '.repeat(
        10,
      ),
    ].join('\n');

    const sentToStandaloneBBefore = adapter.sentFor(standaloneB.id).length;
    const beforeLoopCount = watchEnvelopesFor(adapter, capNativeId).length;
    const sbDeliverableTurn = adapter.completeTurn(
      standaloneB.id,
      longDeliverableBody,
      'turn-sb-deliverable',
    );
    await emitNative(standaloneBPub, { type: 'turn.completed', turnId: sbDeliverableTurn });

    const loopEnv = await waitForCondition(
      async () => watchEnvelopesFor(adapter, capNativeId)[beforeLoopCount],
    );
    const lines = loopEnv.split('\n').filter((l) => l.trim().startsWith('- '));
    assert.ok(lines.length >= 1);
    for (const line of lines) {
      assert.ok(
        line.length <= MAX_WATCH_EVENT_LINE_CHARS,
        `Watch event line exceeded ${MAX_WATCH_EVENT_LINE_CHARS}: ${line.length}`,
      );
    }
    assert.equal(
      loopEnv.includes('Comprehensive benchmark details'),
      false,
      'Long transcript body must NOT be inlined in watch envelope',
    );
    assert.equal(loopEnv.includes('sk-99887766554433221100'), false, 'Secrets must be redacted');

    const parsedLoop = parseCaptainWatchEventsEnvelope(loopEnv);
    const sbEvent = parsedLoop.items.find((i) => i.sessionId === standaloneBPub);
    assert.ok(sbEvent);
    assert.ok((sbEvent.preview ?? '').length <= MAX_WATCH_EVENT_PREVIEW_CHARS);

    // Step 2 of pull-first: Captain calls captain_session_tail to inspect full deliverable
    const tailDelivRes = await callTool('captain_session_tail', {
      sessionId: standaloneBPub,
      turns: 2,
    });
    assert.equal(tailDelivRes.statusCode, 200, tailDelivRes.body);
    assert.ok(
      tailDelivRes.body.includes('Comprehensive benchmark details'),
      'captain_session_tail must return the full deliverable on demand',
    );

    // Step 3 of pull-first: Captain calls captain_inbox_create targeting standaloneBPub + dedupeKey
    const createCardRes = await callTool('captain_inbox_create', {
      question: 'Standalone Architecture Benchmark Report v2 is ready for review',
      whyNeedsUser: 'Completed benchmark deliverables in standalone session; ready for sign-off.',
      evidence: ['Source session completed turn-sb-deliverable cleanly.'],
      severity: 'decision',
      sessionId: standaloneBPub,
      dedupeKey: 'standalone-benchmark-v2',
      options: [
        { id: 'ack', label: 'Acknowledged', action: 'dismiss' },
        { id: 'followup', label: 'Request Follow-up', action: 'reply', recommended: true },
      ],
    });
    assert.equal(createCardRes.statusCode, 200, createCardRes.body);
    const createdCardBody = createCardRes.json() as {
      created: boolean;
      item: { itemId: string; sessionId: string; sourceKind: string; dedupeKey?: string };
    };
    assert.equal(createdCardBody.created, true);
    assert.equal(createdCardBody.item.sourceKind, 'captain');
    assert.equal(
      createdCardBody.item.sessionId,
      standaloneBPub,
      'Self-card targeting external standalone session must carry target sessionId for 1-click jump',
    );
    assert.notEqual(createdCardBody.item.sessionId, capSessionId);

    // Verify in Needs Me bootstrap that BOTH the earlier decision card AND the new self-card are open
    const bootAfterLoop = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: hub.adminHeaders,
      })
    ).json() as CaptainBootstrapResponse;
    assert.ok(
      bootAfterLoop.decisions.some((d) => d.matterId === matterDecisionId),
      'Watch envelope must never close existing open inbox cards',
    );
    assert.ok(
      bootAfterLoop.decisions.some(
        (d) => d.id === createdCardBody.item.itemId && d.sessionId === standaloneBPub,
      ),
      'Captain self-card for standalone session must appear in Needs Me',
    );

    // Verify 0 echo messages sent back to standaloneB
    assert.equal(
      adapter.sentFor(standaloneB.id).length,
      sentToStandaloneBBefore,
      'Watch callback & pull-first loop must send 0 echo messages to target session',
    );

    // =========================================================================
    // Scenario 6b:
    // Fresh Daemon restart reconciles downtime completion once and stays strictly idempotent
    // =========================================================================
    const sentBeforeRestart = watchEnvelopesFor(adapter, capNativeId).length;
    await hub.close();

    // Complete an unread turn on standaloneB during Daemon downtime
    adapter.completeTurn(
      standaloneB.id,
      'Downtime post-review addendum completed while Daemon was offline.',
      'turn-sb-downtime',
    );

    // Boot fresh Daemon instance #2 -> reconciles downtime completion once
    hub = await startCaptainV2Hub({
      dir,
      adapter,
      policy,
      captainOptions: { watchCallbacks: { debounceMs: 80 } },
    });
    const envRestart = await waitForCondition(async () => {
      return watchEnvelopesFor(adapter, capNativeId)[sentBeforeRestart];
    });
    await new Promise((r) => setTimeout(r, 180));
    const envAfterRestart = watchEnvelopesFor(adapter, capNativeId).slice(sentBeforeRestart);
    assert.equal(
      envAfterRestart.length,
      1,
      `Fresh Daemon restart must reconcile downtime completion exactly once, got ${envAfterRestart.length}: ${JSON.stringify(envAfterRestart)}`,
    );
    const parsedRestart = parseCaptainWatchEventsEnvelope(envRestart);
    assert.ok(parsedRestart.items.some((i) => i.sessionId === standaloneBPub));

    // Boot fresh Daemon instance #3 -> strictly 0 duplicate wakeups!
    const countAfterSecondBoot = watchEnvelopesFor(adapter, capNativeId).length;
    await hub.close();
    hub = await startCaptainV2Hub({
      dir,
      adapter,
      policy,
      captainOptions: { watchCallbacks: { debounceMs: 80 } },
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      watchEnvelopesFor(adapter, capNativeId).length,
      countAfterSecondBoot,
      'Repeated Daemon restart must remain strictly idempotent (0 duplicate wakeups)',
    );
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});
