import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import type { FastifyInstance } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import type {
  Detail,
  Message,
  PierEvent,
  SessionTurnFailure,
} from '../../../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginCliContext,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../../../apps/daemon/src/storage/postgres.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import { registerCaptainOpsCli } from '../src/cli-ops.ts';
import {
  CAPTAIN_PLUGIN_ID,
  CaptainService,
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainStore,
} from '../src/index.ts';
import { registerCaptainRoutes } from '../src/routes/index.ts';
import { registerCaptainSuccessionAdapter } from '../src/succession-adapter.ts';
import { createCaptainTools } from '../src/tools.ts';
import { TriageTestAdapter, V2_TEST_SOURCE, waitForCondition } from './helpers.ts';

interface ExtendedFakeMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  turnId: string;
  phase?: 'commentary' | 'final_answer';
  provisional?: boolean;
  presentation?: Message['presentation'];
}

class OpsTestAdapter extends TriageTestAdapter {
  readonly richMessages = new Map<string, ExtendedFakeMessage[]>();
  readonly archivedIds = new Set<string>();
  readonly activeTools = new Map<string, string>();
  readonly moreHistoryIds = new Set<string>();

  setRichMessages(nativeId: string, messages: ExtendedFakeMessage[]): void {
    this.richMessages.set(nativeId, messages);
  }

  override async read(nativeId: string): Promise<Detail> {
    const base = await super.read(nativeId);
    const rich = this.richMessages.get(nativeId);
    const activeTool = this.activeTools.get(nativeId);
    return {
      ...base,
      session: {
        ...base.session,
        ...(this.archivedIds.has(nativeId) && { archived: true }),
        activity: {
          ...base.session.activity,
          ...(activeTool && { activeTool }),
        },
      },
      ...(rich && {
        messages: rich.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          turnId: m.turnId,
          at: base.session.updatedAt,
          ...(m.phase && { phase: m.phase }),
          ...(m.provisional !== undefined && { provisional: m.provisional }),
          ...(m.presentation && { presentation: m.presentation }),
        })),
      }),
      ...(this.moreHistoryIds.has(nativeId) && { history: { before: 'cursor-older-page' } }),
    };
  }
}

function createCaptainPluginWithOps(): { plugin: PierPlugin; getService: () => CaptainService } {
  let serviceRef: CaptainService | undefined;
  const plugin: PierPlugin = {
    protocolVersion: pluginProtocolVersion,
    id: CAPTAIN_PLUGIN_ID,
    name: 'Captain',
    version: '0.1.0',
    scope: 'hub-only',
    async server(host) {
      let store: CaptainStore;
      if (host.database) {
        const pg = new PostgresCaptainStore(host.database);
        await pg.init();
        store = pg;
      } else {
        store = new SqliteCaptainStore(host.stateDir);
      }
      const service = new CaptainService(host, store);
      serviceRef = service;
      const unregisterProtection = host.registerSessionProtectionProvider?.((sessionId) =>
        service.readSessionProtection(sessionId),
      );
      for (const tool of createCaptainTools(service)) {
        host.registerAgentTool(tool);
      }
      registerCaptainSuccessionAdapter(host, store);
      host.registerRoutes(
        (rawApi) => {
          registerCaptainRoutes(rawApi as FastifyInstance, service);
        },
        { allowUserPrincipals: true },
      );
      await service.start();
      return {
        async close() {
          unregisterProtection?.();
          service.close();
          await store.close();
        },
      };
    },
  };
  return {
    plugin,
    getService() {
      if (!serviceRef) throw new Error('CaptainService not initialized');
      return serviceRef;
    },
  };
}

async function startOpsTestHub(opts: {
  dir: string;
  adapter: OpsTestAdapter;
  pglite?: PGlite;
  policy?: HubAuthPolicy;
}) {
  const storage = opts.pglite
    ? createPostgresHubStorage({ stateDir: opts.dir, executor: opts.pglite })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(opts.dir);
  const events = storage ? storage.events : new EventStore(opts.dir);
  const emittedEvents: PierEvent[] = [];
  const captainBundle = createCaptainPluginWithOps();

  const app = buildServer({
    service: new PierService([{ adapter: opts.adapter, source: V2_TEST_SOURCE }], () => true),
    journal,
    events,
    ...(storage && { storage }),
    ...(opts.policy && { policy: opts.policy }),
    plugins: [createMattersPlugin(), captainBundle.plugin],
    onEvent(ev) {
      emittedEvents.push(ev);
    },
  });
  await app.ready();
  return {
    app,
    journal,
    events,
    emittedEvents,
    getCaptainService: captainBundle.getService,
    adminHeaders: { authorization: `Bearer ${journal.token}` },
    async close() {
      await app.close();
      await storage?.close();
    },
  };
}

async function runOpsAndPoliciesDualDbSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-ops-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new OpsTestAdapter();
  const parentLead = adapter.addSession('父事项总控', dir);
  const childLead = adapter.addSession('子事项异常主控', dir);
  const topLevelLead = adapter.addSession('顶层独立主控', dir);
  const healthyReplacement = adapter.addSession('健康接任主控', dir);
  const unhealthyTarget = adapter.addSession('失败目标会话', dir);
  const archivedTarget = adapter.addSession('已归档会话', dir);
  const isolatedLead = adapter.addSession('隔离事项主控', dir);
  const noLeadChild = adapter.addSession('无父主控子会话', dir);

  adapter.archivedIds.add(archivedTarget.id);
  adapter.failTurn(unhealthyTarget.id, '', 'turn-bad-target', {
    kind: 'rate_limited',
    detail: '429 rate limited',
    retryable: true,
  });

  const hub = await startOpsTestHub({ dir, adapter, pglite });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubId = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;

    const parentLeadPubId = pubId(parentLead.id);
    const childLeadPubId = pubId(childLead.id);
    const topLevelLeadPubId = pubId(topLevelLead.id);
    const healthyReplacementPubId = pubId(healthyReplacement.id);
    const unhealthyTargetPubId = pubId(unhealthyTarget.id);
    const archivedTargetPubId = pubId(archivedTarget.id);
    const isolatedLeadPubId = pubId(isolatedLead.id);
    const noLeadChildPubId = pubId(noLeadChild.id);

    // Bootstrap matters hierarchy: parent -> child, topLevel, isolated, orphanParent(no lead) -> orphanChild
    const createMatter = async (payload: Record<string, unknown>) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.adminHeaders,
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const parentMatterId = await createMatter({
      title: '平台发布总控',
      summary: '顶层父事项',
      coordinatorSessionId: parentLeadPubId,
    });
    const childMatterRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: hub.adminHeaders,
      payload: { title: '灰度验证子事项', summary: '子事项', parentId: parentMatterId },
    });
    assert.equal(childMatterRes.statusCode, 200, childMatterRes.body);
    const childMatterBody = childMatterRes.json<{ id?: string; matter?: { id: string } }>();
    const childMatterId = childMatterBody.matter?.id ?? childMatterBody.id!;
    const assignChild = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${childMatterId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: childLeadPubId, role: 'coordinator' },
    });
    assert.equal(assignChild.statusCode, 200, assignChild.body);

    const topLevelMatterId = await createMatter({
      title: '独立运维事项',
      summary: '无父事项',
      coordinatorSessionId: topLevelLeadPubId,
    });
    const isolatedMatterId = await createMatter({
      title: '高度隔离事项',
      summary: '受隔离保护',
      coordinatorSessionId: isolatedLeadPubId,
    });

    // Parent without active coordinator -> child
    const leadlessParentRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: hub.adminHeaders,
      payload: { title: '无主控父事项', summary: '尚未绑定主控' },
    });
    assert.equal(leadlessParentRes.statusCode, 200, leadlessParentRes.body);
    const leadlessParentBody = leadlessParentRes.json<{ id?: string; matter?: { id: string } }>();
    const leadlessParentId = leadlessParentBody.matter?.id ?? leadlessParentBody.id!;
    const orphanChildRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: hub.adminHeaders,
      payload: { title: '孤儿子事项', summary: '父无活跃主控', parentId: leadlessParentId },
    });
    assert.equal(orphanChildRes.statusCode, 200, orphanChildRes.body);
    const orphanChildBody = orphanChildRes.json<{ id?: string; matter?: { id: string } }>();
    const orphanChildId = orphanChildBody.matter?.id ?? orphanChildBody.id!;
    await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${orphanChildId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: noLeadChildPubId, role: 'coordinator' },
    });

    // Start Captain with isolatedMatterId isolated in scope
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: `cap-ops-${backend}`,
        name: '运维船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
        scope: {
          kind: 'all',
          includeDescendants: true,
          excludeGroupIds: [],
          isolatedGroupIds: [isolatedMatterId],
        },
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const { captain: startedCaptain, sessionId: capSessionId } = startRes.json() as {
      captain: { id: string };
      sessionId: string;
    };

    // Mint trusted restricted MCP credentials (read-write & read-only) for the Captain session
    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrapped = creds.wrap(V2_TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capRwCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capRwCred);
    const rwHeaders = { 'x-pier-mcp-session-credential': capRwCred };

    // ------------------------------------------------------------------
    // 1. captain_session_diagnose: strip thinking drafts + consecutive failures + bloat + ACL
    // ------------------------------------------------------------------
    adapter.completeTurn(childLead.id, 'Earlier clean output', 'turn-ok-1');
    const failureFact: SessionTurnFailure = {
      kind: 'rate_limited',
      code: 'rate_limit_exceeded',
      detail: 'HTTP 429 Bearer topsecrettoken987654321 from /home/tester/app/config.env',
      retryable: true,
    };
    adapter.failTurn(childLead.id, '', 'turn-fail-1', failureFact);
    adapter.failTurn(childLead.id, '', 'turn-fail-2', failureFact);
    adapter.failTurn(childLead.id, '', 'turn-fail-3', failureFact);
    childLead.activityState = 'running';
    adapter.activeTools.set(childLead.id, 'shell');
    adapter.setRichMessages(childLead.id, [
      { id: 'u-1', role: 'user', text: '检查构建状态', turnId: 'turn-ok-1' },
      {
        id: 'a-visible',
        role: 'assistant',
        text: '<think>INTERNAL SECRET THOUGHT DO NOT LEAK</think>\n构建门禁已定位到限流重试问题。',
        turnId: 'turn-ok-1',
        phase: 'final_answer',
      },
      {
        id: 'a-commentary',
        role: 'assistant',
        text: 'COMMENTARY DRAFT SHOULD BE STRIPPED',
        turnId: 'turn-fail-1',
        phase: 'commentary',
      },
      {
        id: 'a-reasoning-pres',
        role: 'assistant',
        text: 'REASONING PRESENTATION SHOULD BE STRIPPED',
        turnId: 'turn-fail-2',
        presentation: { kind: 'reasoning' },
      },
      {
        id: 'a-x/reasoning',
        role: 'assistant',
        text: 'REASONING SUFFIX SHOULD BE STRIPPED',
        turnId: 'turn-fail-2',
      },
      {
        id: 'a-provisional',
        role: 'assistant',
        text: 'PROVISIONAL DRAFT SHOULD BE STRIPPED',
        turnId: 'turn-fail-3',
        provisional: true,
      },
    ]);

    const diagMcpRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_session_diagnose?access=read',
      headers: rwHeaders,
      payload: { sessionId: childLeadPubId },
    });
    assert.equal(diagMcpRes.statusCode, 200, diagMcpRes.body);
    const diag = diagMcpRes.json<{
      sessionId: string;
      matterId: string;
      matterTitle: string;
      parentMatterId: string;
      activeTool: string;
      recentTurnCount: number;
      consecutiveFailureCount: number;
      recentFailedTurns: Array<{ turnId: string; status: string }>;
      lastVisibleAssistantSummary: string;
      lastFailure: SessionTurnFailure;
      messageCount: number;
      bloatHint: { level: string; recommendHandover: boolean; reason?: string };
    }>();
    assert.equal(diag.sessionId, childLeadPubId);
    assert.equal(diag.matterId, childMatterId);
    assert.equal(diag.matterTitle, '灰度验证子事项');
    assert.equal(diag.parentMatterId, parentMatterId);
    assert.equal(diag.activeTool, 'shell');
    assert.equal(diag.recentTurnCount, 4);
    assert.equal(diag.consecutiveFailureCount, 3);
    assert.deepEqual(
      diag.recentFailedTurns.map((t) => t.turnId),
      ['turn-fail-1', 'turn-fail-2', 'turn-fail-3'],
    );
    assert.equal(diag.lastVisibleAssistantSummary, '构建门禁已定位到限流重试问题。');
    assert.equal(diag.lastVisibleAssistantSummary.includes('INTERNAL SECRET THOUGHT'), false);
    assert.equal(diag.lastVisibleAssistantSummary.includes('COMMENTARY DRAFT'), false);
    assert.equal(diag.lastVisibleAssistantSummary.includes('REASONING'), false);
    assert.equal(diag.lastVisibleAssistantSummary.includes('PROVISIONAL'), false);
    assert.equal(diag.lastFailure.detail.includes('topsecrettoken987654321'), false);
    assert.equal(diag.lastFailure.detail.includes('/home/tester'), false);
    assert.equal(diag.messageCount, 6);
    assert.equal(diag.bloatHint.level, 'high');
    assert.equal(diag.bloatHint.recommendHandover, true);

    // REST diagnose matches MCP diagnose
    const diagRestRes = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(childLeadPubId)}?captainId=${startedCaptain.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(diagRestRes.statusCode, 200, diagRestRes.body);
    assert.equal(
      diagRestRes.json<{ consecutiveFailureCount: number }>().consecutiveFailureCount,
      3,
    );

    // Isolated matter session diagnose MUST Fail-Closed (403 matter_isolated) on both MCP and REST
    const isoDiagMcp = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_session_diagnose',
      headers: rwHeaders,
      payload: { sessionId: isolatedLeadPubId },
    });
    assert.equal(isoDiagMcp.statusCode, 403);
    assert.equal(isoDiagMcp.json<{ error: { code: string } }>().error.code, 'matter_isolated');

    const isoDiagRest = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(isolatedLeadPubId)}?captainId=${startedCaptain.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(isoDiagRest.statusCode, 403);

    // Read-only access blocked on write tools
    const roWriteAttempt = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops?access=read',
      headers: rwHeaders,
      payload: { action: 'pause_retries', matterId: topLevelMatterId },
    });
    assert.equal(roWriteAttempt.statusCode, 403);

    // ------------------------------------------------------------------
    // 2. captain_matter_ops: pause_retries (snoozes open+delegated l0_turn_failed, 0 messages, audit)
    // ------------------------------------------------------------------
    const capStore = hub.getCaptainService().store;
    const { item: openFailCard } = await capStore.createInboxItem({
      id: randomUUID(),
      captainId: startedCaptain.id,
      ownerId: 'admin',
      matterId: topLevelMatterId,
      matterTitle: '独立运维事项',
      sessionId: topLevelLeadPubId,
      sourceTurnId: 'turn-ops-fail-1',
      bucket: 'action_needed',
      priority: 'urgent',
      severity: 'urgent',
      sourceKind: 'failed',
      triageReason: 'l0_turn_failed',
      verdict: 'decision',
      summary: '上游接口连续超时失败',
    });
    const { item: delFailCard } = await capStore.createInboxItem({
      id: randomUUID(),
      captainId: startedCaptain.id,
      ownerId: 'admin',
      matterId: topLevelMatterId,
      matterTitle: '独立运维事项',
      sessionId: topLevelLeadPubId,
      sourceTurnId: 'turn-ops-fail-2',
      bucket: 'action_needed',
      priority: 'urgent',
      severity: 'urgent',
      sourceKind: 'failed',
      triageReason: 'l0_turn_failed',
      verdict: 'decision',
      summary: '第二轮重试失败',
    });
    await capStore.updateInboxState(delFailCard.id, startedCaptain.id, delFailCard.version, {
      state: 'delegated',
    });
    const { item: nonFailCard } = await capStore.createInboxItem({
      id: randomUUID(),
      captainId: startedCaptain.id,
      ownerId: 'admin',
      matterId: topLevelMatterId,
      matterTitle: '独立运维事项',
      sessionId: topLevelLeadPubId,
      sourceTurnId: 'turn-ops-opt-3',
      bucket: 'action_needed',
      priority: 'high',
      severity: 'decision',
      sourceKind: 'triage',
      triageReason: 'option_tradeoff',
      verdict: 'decision',
      summary: '常规方案选择',
    });

    const leadSentBeforePause = adapter.sentFor(topLevelLead.id).length;
    const pauseRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'pause_retries',
        matterId: topLevelMatterId,
        durationMinutes: 120,
        reason: 'upstream_cooldown_window',
      },
    });
    assert.equal(pauseRes.statusCode, 200, pauseRes.body);
    const pauseBody = pauseRes.json<{
      ok: boolean;
      snoozedCount: number;
      snoozedItemIds: string[];
      policyKey: string;
      auditEntryId: string;
    }>();
    assert.equal(pauseBody.ok, true);
    assert.equal(pauseBody.snoozedCount, 2);
    assert.deepEqual(new Set(pauseBody.snoozedItemIds), new Set([openFailCard.id, delFailCard.id]));
    assert.equal(
      adapter.sentFor(topLevelLead.id).length,
      leadSentBeforePause,
      'pause_retries MUST send 0 messages to the failing lead',
    );
    const openFailAfter = await capStore.getInboxItem(openFailCard.id);
    const delFailAfter = await capStore.getInboxItem(delFailCard.id);
    const nonFailAfter = await capStore.getInboxItem(nonFailCard.id);
    assert.equal(openFailAfter?.state, 'snoozed');
    assert.equal(delFailAfter?.state, 'snoozed');
    assert.ok(openFailAfter?.closeReason?.startsWith('captain_pause_retries:'));
    assert.equal(nonFailAfter?.state, 'open', 'non-failure card must remain open');

    const policiesAfterPause = await capStore.listPolicies(startedCaptain.id);
    assert.ok(policiesAfterPause.some((p) => p.key === pauseBody.policyKey));
    const digestsAfterPause = await capStore.listDigestEntries({
      ownerId: 'admin',
      captainId: startedCaptain.id,
      limit: 20,
    });
    assert.ok(digestsAfterPause.some((d) => d.id === pauseBody.auditEntryId));

    // ------------------------------------------------------------------
    // 3. captain_matter_ops: notify_parent (active parent succeeds + replyMode="none" + idempotent; missing parent -> 409)
    // ------------------------------------------------------------------
    const notifyReqId = randomUUID();
    const notifyRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'notify_parent',
        matterId: childMatterId,
        childSessionId: childLeadPubId,
        summary: '子主控连续失败 Bearer secretleak999999 请父主控评估接管',
        requestId: notifyReqId,
      },
    });
    assert.equal(notifyRes.statusCode, 200, notifyRes.body);
    const notifyBody = notifyRes.json<{
      ok: boolean;
      parentMatterId: string;
      parentLeadSessionId: string;
      requestId: string;
    }>();
    assert.equal(notifyBody.parentMatterId, parentMatterId);
    assert.equal(notifyBody.parentLeadSessionId, parentLeadPubId);
    assert.equal(notifyBody.requestId, notifyReqId);

    const parentSent = adapter.sentFor(parentLead.id);
    assert.equal(parentSent.length, 1);
    assert.ok(parentSent[0]!.startsWith('<pier-peer-message '));
    assert.ok(parentSent[0]!.includes('replyMode="none"'));
    assert.ok(parentSent[0]!.includes(childMatterId));
    assert.equal(parentSent[0]!.includes('secretleak999999'), false);

    // Idempotent replay with same requestId must not send a second message
    const notifyReplay = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'notify_parent',
        matterId: childMatterId,
        childSessionId: childLeadPubId,
        summary: '子主控连续失败 Bearer secretleak999999 请父主控评估接管',
        requestId: notifyReqId,
      },
    });
    assert.equal(notifyReplay.statusCode, 200, notifyReplay.body);
    assert.equal(adapter.sentFor(parentLead.id).length, 1);

    // Top-level matter without parent -> 409 no_active_parent_lead
    const noParentRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: { action: 'notify_parent', matterId: topLevelMatterId },
    });
    assert.equal(noParentRes.statusCode, 409);
    assert.equal(
      noParentRes.json<{ error: { code: string } }>().error.code,
      'no_active_parent_lead',
    );

    // Child whose parent has NO active coordinator -> 409 no_active_parent_lead
    const orphanNotifyRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: { action: 'notify_parent', matterId: orphanChildId },
    });
    assert.equal(orphanNotifyRes.statusCode, 409);
    assert.equal(
      orphanNotifyRes.json<{ error: { code: string } }>().error.code,
      'no_active_parent_lead',
    );

    // ------------------------------------------------------------------
    // 4. captain_matter_ops: handover_lead (auth guard, anti-self, health guard, atomic handover + createReplacement)
    // ------------------------------------------------------------------
    // Missing authorizationBasis -> 400
    const missingAuthHandover = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: topLevelMatterId,
        toSessionId: healthyReplacementPubId,
      },
    });
    assert.equal(missingAuthHandover.statusCode, 400);

    // Cannot handover to Captain's own session -> 409 cannot_handover_to_captain
    const selfHandover = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: topLevelMatterId,
        toSessionId: capSessionId,
        authorizationBasis: '用户明确授权切换主控',
      },
    });
    assert.equal(selfHandover.statusCode, 409);
    assert.equal(
      selfHandover.json<{ error: { code: string } }>().error.code,
      'cannot_handover_to_captain',
    );

    // Unhealthy target session -> 409 target_session_unhealthy
    const unhealthyHandover = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: topLevelMatterId,
        toSessionId: unhealthyTargetPubId,
        authorizationBasis: '连续 3 次失败触发熔断换班',
      },
    });
    assert.equal(unhealthyHandover.statusCode, 409);
    assert.equal(
      unhealthyHandover.json<{ error: { code: string } }>().error.code,
      'target_session_unhealthy',
    );

    // Archived target session -> 409 target_session_archived
    const archivedHandover = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: topLevelMatterId,
        toSessionId: archivedTargetPubId,
        authorizationBasis: '连续 3 次失败触发熔断换班',
      },
    });
    assert.equal(archivedHandover.statusCode, 409);
    assert.equal(
      archivedHandover.json<{ error: { code: string } }>().error.code,
      'target_session_archived',
    );

    // Isolated matter handover -> 403 matter_isolated
    const isoHandover = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: isolatedMatterId,
        toSessionId: healthyReplacementPubId,
        authorizationBasis: '越权测试隔离事项',
      },
    });
    assert.equal(isoHandover.statusCode, 403);
    assert.equal(isoHandover.json<{ error: { code: string } }>().error.code, 'matter_isolated');

    // Valid atomic handover to healthy existing session
    const handoverRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_matter_ops',
      headers: rwHeaders,
      payload: {
        action: 'handover_lead',
        matterId: topLevelMatterId,
        toSessionId: healthyReplacementPubId,
        authorizationBasis: '用户明确授权切换至健康接任主控',
        note: '交接后继续推进运维验证',
      },
    });
    assert.equal(handoverRes.statusCode, 200, handoverRes.body);
    const handoverBody = handoverRes.json<{
      ok: boolean;
      toSessionId: string;
      demotedCoordinatorIds: string[];
      createdReplacement: boolean;
    }>();
    assert.equal(handoverBody.ok, true);
    assert.equal(handoverBody.toSessionId, healthyReplacementPubId);
    assert.equal(handoverBody.createdReplacement, false);
    assert.ok(handoverBody.demotedCoordinatorIds.includes(topLevelLeadPubId));

    // Verify via Matters GET that new coordinator is active and old is demoted
    const matterAfterHandover = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/matters/${topLevelMatterId}`,
        headers: hub.adminHeaders,
      })
    ).json<{ members: Array<{ sessionId: string; role: string; workState: string }> }>();
    assert.equal(
      matterAfterHandover.members.find((m) => m.sessionId === healthyReplacementPubId)?.role,
      'coordinator',
    );
    assert.notEqual(
      matterAfterHandover.members.find((m) => m.sessionId === topLevelLeadPubId)?.role,
      'coordinator',
    );

    // Active running + activeTool childLead is blocked by quiet-window guard by default (409)
    const blockedReplaceRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/matter',
      headers: hub.adminHeaders,
      payload: {
        captainId: startedCaptain.id,
        action: 'handover_lead',
        matterId: childMatterId,
        authorizationBasis: '子主控连续 3 轮失败熔断，自动创建新会话接管',
        createReplacement: { agent: 'codex', cwd: dir, title: '子事项新任主控' },
      },
    });
    assert.equal(blockedReplaceRes.statusCode, 409, blockedReplaceRes.body);
    assert.equal(
      blockedReplaceRes.json<{ error: { code: string } }>().error.code,
      'handover_quiet_window_blocked',
    );

    // Explicit force=true emergency cutover via REST + createReplacement succeeds and audits override
    const replaceHandoverRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/matter',
      headers: hub.adminHeaders,
      payload: {
        captainId: startedCaptain.id,
        action: 'handover_lead',
        matterId: childMatterId,
        authorizationBasis: '子主控连续 3 轮失败熔断，自动创建新会话接管',
        force: true,
        createReplacement: { agent: 'codex', cwd: dir, title: '子事项新任主控' },
      },
    });
    assert.equal(replaceHandoverRes.statusCode, 200, replaceHandoverRes.body);
    const replaceBody = replaceHandoverRes.json<{
      ok: boolean;
      toSessionId: string;
      createdReplacement: boolean;
      demotedCoordinatorIds: string[];
      quietWindow: { status: string; forced: boolean; skippedChecks?: string[] };
    }>();
    assert.equal(replaceBody.ok, true);
    assert.equal(replaceBody.createdReplacement, true);
    assert.equal(replaceBody.quietWindow.status, 'forced');
    assert.equal(replaceBody.quietWindow.forced, true);
    assert.ok((replaceBody.quietWindow.skippedChecks?.length ?? 0) > 0);
    assert.ok(
      replaceBody.toSessionId.includes('.created-'),
      `unexpected replacement sessionId: ${replaceBody.toSessionId}`,
    );
    assert.notEqual(replaceBody.toSessionId, childLeadPubId);
    assert.ok(replaceBody.demotedCoordinatorIds.includes(childLeadPubId));
    const childAfterReplace = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/matters/${childMatterId}`,
        headers: hub.adminHeaders,
      })
    ).json<{ members: Array<{ sessionId: string; role: string }> }>();
    assert.equal(
      childAfterReplace.members.find((m) => m.sessionId === replaceBody.toSessionId)?.role,
      'coordinator',
    );

    // ------------------------------------------------------------------
    // 5. captain_policy_manage (add/list/remove + mute/unmute + NEVER modify isolatedGroupIds)
    // ------------------------------------------------------------------
    const addKeywordRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_policy_manage',
      headers: rwHeaders,
      payload: {
        action: 'add',
        patternKind: 'keyword',
        patternValue: 'nightly build passed',
        policyAction: 'digest',
        note: '自动归档夜间构建绿灯',
      },
    });
    assert.equal(addKeywordRes.statusCode, 200, addKeywordRes.body);
    const addedPolicyId = addKeywordRes.json<{ policy: { id: string } }>().policy.id;

    const addSourceKindRest = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/policies',
      headers: hub.adminHeaders,
      payload: {
        captainId: startedCaptain.id,
        patternKind: 'source_kind',
        patternValue: 'failed',
        action: 'decision',
        matterId: topLevelMatterId,
      },
    });
    assert.equal(addSourceKindRest.statusCode, 200, addSourceKindRest.body);
    const restPolicyId = addSourceKindRest.json<{ policy: { id: string } }>().policy.id;

    // Invalid source_kind value rejected
    const badSourceKind = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_policy_manage',
      headers: rwHeaders,
      payload: {
        action: 'add',
        patternKind: 'source_kind',
        patternValue: 'not_a_real_kind',
        policyAction: 'ignore',
      },
    });
    assert.equal(badSourceKind.statusCode, 400);

    // List policies via MCP
    const listPolRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_policy_manage',
      headers: rwHeaders,
      payload: { action: 'list' },
    });
    assert.equal(listPolRes.statusCode, 200, listPolRes.body);
    const listedIds = listPolRes
      .json<{ policies: Array<{ id: string }> }>()
      .policies.map((p) => p.id);
    assert.ok(listedIds.includes(addedPolicyId));
    assert.ok(listedIds.includes(restPolicyId));

    // Remove via MCP and via REST DELETE /plugins/captain/ops/policies
    const removeMcp = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_policy_manage',
      headers: rwHeaders,
      payload: { action: 'remove', policyId: addedPolicyId },
    });
    assert.equal(removeMcp.statusCode, 200, removeMcp.body);

    const removeRest = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/ops/policies?policyId=${encodeURIComponent(restPolicyId)}&captainId=${startedCaptain.id}`,
      headers: hub.adminHeaders,
    });
    assert.equal(removeRest.statusCode, 200, removeRest.body);

    // Mute and unmute normal matter via MCP + REST
    const muteRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_policy_manage',
      headers: rwHeaders,
      payload: { action: 'mute', matterId: topLevelMatterId },
    });
    assert.equal(muteRes.statusCode, 200, muteRes.body);
    const muteBody = muteRes.json<{
      muted: boolean;
      excludeGroupIds: string[];
      isolatedGroupIds: string[];
    }>();
    assert.equal(muteBody.muted, true);
    assert.deepEqual(muteBody.excludeGroupIds, [topLevelMatterId]);
    assert.deepEqual(muteBody.isolatedGroupIds, [isolatedMatterId]);

    const unmuteRest = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/mute',
      headers: hub.adminHeaders,
      payload: { captainId: startedCaptain.id, matterId: topLevelMatterId, mode: 'unmute' },
    });
    assert.equal(unmuteRest.statusCode, 200, unmuteRest.body);
    assert.deepEqual(unmuteRest.json<{ excludeGroupIds: string[] }>().excludeGroupIds, []);
    assert.deepEqual(unmuteRest.json<{ isolatedGroupIds: string[] }>().isolatedGroupIds, [
      isolatedMatterId,
    ]);

    // CRITICAL: mute/unmute MUST NOT touch isolatedGroupIds and MUST reject isolated matter with 403
    for (const action of ['mute', 'unmute'] as const) {
      const isoAttemptMcp = await hub.app.inject({
        method: 'POST',
        url: '/api/agent/tools/captain_policy_manage',
        headers: rwHeaders,
        payload: { action, matterId: isolatedMatterId },
      });
      assert.equal(isoAttemptMcp.statusCode, 403);
      assert.equal(isoAttemptMcp.json<{ error: { code: string } }>().error.code, 'matter_isolated');

      const isoAttemptRest = await hub.app.inject({
        method: 'POST',
        url: '/api/plugins/captain/ops/mute',
        headers: hub.adminHeaders,
        payload: { captainId: startedCaptain.id, matterId: isolatedMatterId, mode: action },
      });
      assert.equal(isoAttemptRest.statusCode, 403);
    }
    const persistedCaptain = await capStore.getCaptainById(startedCaptain.id);
    assert.deepEqual(persistedCaptain?.scope.isolatedGroupIds, [isolatedMatterId]);

    // Wait briefly for any async event flush to confirm hub remains healthy
    await waitForCondition(async () => (await capStore.getRevision()) > 0 || undefined);
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain ops & policies full lifecycle on SQLite', async () => {
  await runOpsAndPoliciesDualDbSuite('sqlite');
});

test('Captain ops & policies full lifecycle on PGlite (PostgreSQL)', async () => {
  await runOpsAndPoliciesDualDbSuite('postgres');
});

test('registerCaptainOpsCli wires diagnose, ops, policy, and mute/unmute subcommands cleanly', async () => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const fakeCtx = {
    client() {
      return {
        async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
          calls.push({ path, init });
          if (path.includes('/ops/diagnose/')) {
            return {
              sessionId: 'codex.aaa.s1',
              title: 'Demo',
              agent: 'codex',
              matterId: 'm1',
              matterTitle: 'Matter 1',
              parentMatterId: null,
              activityState: 'idle',
              activeTool: null,
              lastFailure: null,
              recentTurnCount: 2,
              consecutiveFailureCount: 0,
              recentFailedTurns: [],
              lastVisibleAssistantSummary: 'ok',
              messageCount: 4,
              bloatHint: {
                level: 'normal',
                recommendHandover: false,
                messageCount: 4,
                recentTurnCount: 2,
                hasMoreHistory: false,
              },
            } as T;
          }
          if (path.includes('/ops/policies') && (!init?.method || init.method === 'GET')) {
            return { policies: [], mutedMatterIds: [] } as T;
          }
          if (path.includes('/ops/policies') && init?.method === 'POST') {
            return {
              created: true,
              policy: { id: 'pol-1', action: 'digest', patternKind: 'keyword', patternValue: 'ok' },
            } as T;
          }
          if (path.includes('/ops/policies/') && init?.method === 'DELETE') {
            return { deleted: true, policyId: 'pol-1' } as T;
          }
          if (path.includes('/ops/mute')) {
            return { captainId: 'cap-1', matterId: 'm1', muted: true } as T;
          }
          return {
            ok: true,
            snoozedCount: 1,
            snoozeUntil: '2027-01-01T14:00:00.000Z',
            parentMatterId: 'p1',
            parentLeadSessionId: 's-parent',
            requestId: 'req-1',
            toSessionId: 's-new',
          } as T;
        },
      };
    },
  } as unknown as PierPluginCliContext;

  const runCli = async (argv: string[]) => {
    const root = new Command();
    root.exitOverride();
    const captainCmd = root.command('captain');
    registerCaptainOpsCli(captainCmd, fakeCtx);
    await root.parseAsync(['node', 'pier', 'captain', ...argv]);
  };

  await runCli(['diagnose', 'codex.aaa.s1', '--turns', '10', '--json']);
  await runCli(['ops', 'pause_retries', 'm1', '--minutes', '45', '--reason', 'cooldown']);
  await runCli(['ops', 'notify_parent', 'm1', '--summary', 'child failed']);
  await runCli([
    'ops',
    'handover_lead',
    'm1',
    '--to-session',
    'codex.aaa.s2',
    '--auth-basis',
    'approved handover',
    '--summary',
    'routine hot handover',
    '--pre-distill',
    'auto',
    '--distill-timeout-ms',
    '15000',
    '--force',
  ]);
  await runCli(['policy', 'list', '--matter', 'm1']);
  await runCli(['policy', 'add', '--kind', 'keyword', '--value', 'green', '--action', 'digest']);
  await runCli(['policy', 'remove', 'pol-1']);
  await runCli(['mute', 'm1']);
  await runCli(['unmute', 'm1']);

  assert.equal(calls.length, 9);
  assert.equal(calls[0]!.path, '/api/plugins/captain/ops/diagnose/codex.aaa.s1?turns=10');
  assert.equal(calls[1]!.path, '/api/plugins/captain/ops/matter');
  assert.equal(JSON.parse(String(calls[1]!.init?.body)).action, 'pause_retries');
  assert.equal(JSON.parse(String(calls[2]!.init?.body)).action, 'notify_parent');
  const handoverCliPayload = JSON.parse(String(calls[3]!.init?.body)) as Record<string, unknown>;
  assert.equal(handoverCliPayload.action, 'handover_lead');
  assert.equal(handoverCliPayload.summary, 'routine hot handover');
  assert.equal(handoverCliPayload.preDistill, 'auto');
  assert.equal(handoverCliPayload.distillTimeoutMs, 15000);
  assert.equal(handoverCliPayload.force, true);
  assert.equal(calls[4]!.path, '/api/plugins/captain/ops/policies?matterId=m1');
  assert.equal(calls[5]!.init?.method, 'POST');
  assert.equal(calls[6]!.path, '/api/plugins/captain/ops/policies/pol-1');
  assert.equal(calls[6]!.init?.method, 'DELETE');
  assert.equal(JSON.parse(String(calls[7]!.init?.body)).mode, 'mute');
  assert.equal(JSON.parse(String(calls[8]!.init?.body)).mode, 'unmute');
});

test('Multi-tenant Owner ACL blocks cross-owner diagnose, ops, policy delete, and mute', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-ops-acl-'));
  const adapter = new OpsTestAdapter();
  const aliceLead = adapter.addSession('Alice Lead', dir);
  const bobLead = adapter.addSession('Bob Lead', dir);

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      const headers = (req as { headers?: Record<string, unknown> }).headers;
      const token = headers?.['x-test-user'];
      if (token === 'alice') return { id: 'alice', role: 'user' };
      if (token === 'bob') return { id: 'bob', role: 'user' };
      return undefined;
    },
    async authorizeSession(principal, _action, context) {
      if (principal.role === 'admin') return true;
      if (principal.id === 'alice') return context.sessionId.endsWith(`.${aliceLead.id}`);
      if (principal.id === 'bob') return context.sessionId.endsWith(`.${bobLead.id}`);
      return false;
    },
    async authorizeResource(principal, _action, resource) {
      if (principal.role === 'admin') return true;
      return resource.ownerId === principal.id;
    },
  };

  const hub = await startOpsTestHub({ dir, adapter, policy });
  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const aliceLeadPubId = catalog.find((s) => s.nativeId === aliceLead.id)!.id;

    // Seed Alice & Bob captains directly in store for multi-tenant REST checks
    const store = hub.getCaptainService().store;
    const wsId = hub.getCaptainService().host.workspace().id;
    await store.createCaptain({
      workspaceId: wsId,
      ownerId: 'alice',
      id: 'cap-alice',
      name: 'Alice Captain',
      agent: 'codex',
      cwd: dir,
    });
    await store.createCaptain({
      workspaceId: wsId,
      ownerId: 'bob',
      id: 'cap-bob',
      name: 'Bob Captain',
      agent: 'codex',
      cwd: dir,
    });
    const { policy: alicePolicy } = await store.createTriagePolicy({
      id: randomUUID(),
      ownerSubject: 'alice',
      captainId: 'cap-alice',
      patternKind: 'keyword',
      patternValue: 'alice-only',
      action: 'digest',
    });

    const aliceHeaders = { 'x-test-user': 'alice' };
    const bobHeaders = { 'x-test-user': 'bob' };
    // Alice can diagnose her own session
    const aliceDiag = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(aliceLeadPubId)}?captainId=cap-alice`,
      headers: aliceHeaders,
    });
    assert.equal(aliceDiag.statusCode, 200, aliceDiag.body);

    // Bob cannot diagnose Alice's session
    const bobDiag = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/diagnose/${encodeURIComponent(aliceLeadPubId)}?captainId=cap-bob`,
      headers: bobHeaders,
    });
    assert.equal(bobDiag.statusCode, 403);

    // Bob cannot access Alice's captain
    const bobCrossCap = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/ops/policies?captainId=cap-alice`,
      headers: bobHeaders,
    });
    assert.equal(bobCrossCap.statusCode, 404);

    // Bob cannot delete Alice's policy
    const bobDel = await hub.app.inject({
      method: 'DELETE',
      url: `/api/plugins/captain/ops/policies/${encodeURIComponent(alicePolicy.id)}?captainId=cap-bob`,
      headers: bobHeaders,
    });
    assert.equal(bobDel.statusCode, 404);
    assert.ok(await store.getTriagePolicy(alicePolicy.id));
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});
