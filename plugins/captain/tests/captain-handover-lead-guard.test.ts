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
  Access,
  Adapter,
  Agent,
  Approval,
  Detail,
  NativeSession,
  PendingQuestion,
  Session,
  SessionTurnFailure,
} from '../../../packages/core/src/index.ts';
import { PierError } from '../../../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginCliContext,
} from '../../../packages/core/src/plugin.ts';
import { PierService } from '../../../packages/core/src/service.ts';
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
import { buildOpsAclContext } from '../src/schemas-ops.ts';
import { classifyCoordinatorQuietWindow } from '../src/schemas-ops-handover.ts';
import { evaluateQuietWindow } from '../src/service-ops-handover-guard.ts';
import { registerCaptainSuccessionAdapter } from '../src/succession-adapter.ts';
import { createCaptainTools } from '../src/tools.ts';

interface FakeSessionRecord {
  id: string;
  title: string;
  cwd: string;
  updatedAt: string;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; turnId: string }>;
  turns: Array<{ id: string; status: 'completed' | 'running' | 'failed' }>;
  activityState: Session['activity']['state'];
  activeTool?: string;
  queuedCount?: number;
  archived?: boolean;
  access?: Access;
  approvals: Approval[];
  pendingQuestions: PendingQuestion[];
  lastFailure?: SessionTurnFailure;
}

class MultiRuntimeTestAdapter implements Adapter {
  readonly agent: Agent;
  readonly source: string;
  readonly supportsPierMcp: boolean;
  readonly sessions = new Map<string, FakeSessionRecord>();
  readonly sentTexts = new Map<string, string[]>();
  createdCount = 0;
  keepCreatedSessionRunning = false;
  rejectSendWhenRunning = false;
  onSend?: (
    nativeId: string,
    text: string,
    rec: FakeSessionRecord,
    turnId: string,
  ) => void | Promise<void>;
  private seq = 0;

  constructor(agent: Agent, source: string, supportsPierMcp: boolean) {
    this.agent = agent;
    this.source = source;
    this.supportsPierMcp = supportsPierMcp;
  }

  addSession(title: string, cwd: string): FakeSessionRecord {
    const id = `native-${++this.seq}`;
    const rec: FakeSessionRecord = {
      id,
      title,
      cwd,
      updatedAt: new Date(Date.now() - 10_000 + this.seq * 50).toISOString(),
      messages: [],
      turns: [],
      activityState: 'idle',
      approvals: [],
      pendingQuestions: [],
    };
    this.sessions.set(id, rec);
    return rec;
  }

  sentFor(nativeId: string): string[] {
    return this.sentTexts.get(nativeId) ?? [];
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()].map((s) => ({
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: {
        state: s.activityState,
        ...(s.activeTool && { activeTool: s.activeTool }),
        ...(s.queuedCount && { queuedCount: s.queuedCount }),
      },
    }));
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    return {
      nativeId: s.id,
      title: s.title,
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      activity: {
        state: s.activityState,
        ...(s.activeTool && { activeTool: s.activeTool }),
        ...(s.queuedCount && { queuedCount: s.queuedCount }),
      },
    };
  }

  async read(nativeId: string): Promise<Detail> {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    return {
      session: {
        id: `${this.source}.${s.id}`,
        agent: this.agent,
        nativeId: s.id,
        title: s.title,
        cwd: s.cwd,
        updatedAt: s.updatedAt,
        ...(s.archived && { archived: true }),
        activity: {
          state: s.activityState,
          ...(s.activeTool && { activeTool: s.activeTool }),
          ...(s.queuedCount && { queuedCount: s.queuedCount }),
        },
        ...(s.lastFailure && { lastFailure: s.lastFailure }),
      },
      access: s.access ?? { mode: 'reply' },
      acceptsImages: false,
      messages: s.messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        turnId: m.turnId,
        at: s.updatedAt,
      })),
      turns: s.turns.map((t) => ({ id: t.id, status: t.status })),
      approvals: s.approvals,
      pendingQuestions: s.pendingQuestions,
      ...(s.lastFailure && { lastFailure: s.lastFailure }),
    };
  }

  async create(cwd: string, text: string) {
    this.createdCount += 1;
    const id = `created-${++this.seq}`;
    const turnId = `turn-${this.seq}`;
    const now = new Date().toISOString();
    const isRunning = this.keepCreatedSessionRunning;
    this.sessions.set(id, {
      id,
      title: text.slice(0, 40),
      cwd,
      updatedAt: now,
      messages: [{ id: `u-${this.seq}`, role: 'user', text, turnId }],
      turns: [{ id: turnId, status: isRunning ? 'running' : 'completed' }],
      activityState: isRunning ? 'running' : 'idle',
      approvals: [],
      pendingQuestions: [],
    });
    this.sentTexts.set(id, [text]);
    return { nativeId: id, turnId };
  }

  async send(nativeId: string, text: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    if (this.rejectSendWhenRunning && s.activityState === 'running') {
      throw new PierError('send_in_progress', '目标会话上一轮仍在运行中，无法并发发送。', 409);
    }
    const turnId = `turn-${++this.seq}`;
    s.messages.push({ id: `u-${this.seq}`, role: 'user', text, turnId });
    s.turns.push({ id: turnId, status: 'completed' });
    s.updatedAt = new Date().toISOString();
    const list = this.sentTexts.get(nativeId) ?? [];
    list.push(text);
    this.sentTexts.set(nativeId, list);
    if (this.onSend) {
      await this.onSend(nativeId, text, s, turnId);
    }
    return { nativeId, turnId };
  }

  creationCapabilities() {
    return { pierMcp: this.supportsPierMcp };
  }
}

function createCaptainTestPlugin(): { plugin: PierPlugin; getService: () => CaptainService } {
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

async function startMultiRuntimeHub(opts: {
  dir: string;
  adapters: MultiRuntimeTestAdapter[];
  pglite?: PGlite;
}) {
  const storage = opts.pglite
    ? createPostgresHubStorage({ stateDir: opts.dir, executor: opts.pglite })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(opts.dir);
  const events = storage ? storage.events : new EventStore(opts.dir);
  const captainBundle = createCaptainTestPlugin();

  const app = buildServer({
    service: new PierService(
      opts.adapters.map((adapter) => ({ adapter, source: adapter.source })),
      () => true,
    ),
    journal,
    events,
    ...(storage && { storage }),
    plugins: [createMattersPlugin(), captainBundle.plugin],
  });
  await app.ready();
  return {
    app,
    journal,
    getCaptainService: captainBundle.getService,
    adminHeaders: { authorization: `Bearer ${journal.token}` },
    async close() {
      await app.close();
      await storage?.close();
    },
  };
}

async function runHandoverLeadGuardSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-handover-guard-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const codexAdapter = new MultiRuntimeTestAdapter('codex', 'codex.111111111111111111111111', true);
  const agyAdapter = new MultiRuntimeTestAdapter('agy', 'agy.222222222222222222222222', true);
  const agyAppAdapter = new MultiRuntimeTestAdapter(
    'agy-app',
    'agy-app.333333333333333333333333',
    false,
  );

  const busyLead = codexAdapter.addSession('运行中主控', dir);
  const delLead = codexAdapter.addSession('托管验收主控', dir);
  const delChild = codexAdapter.addSession('托管子会话', dir);
  const failedLead = codexAdapter.addSession('故障恢复主控', dir);
  const overflowLead = codexAdapter.addSession('溢出主控', dir);
  const archivedLead = codexAdapter.addSession('归档旧主控', dir);
  const readonlyLead = codexAdapter.addSession('只读损坏主控', dir);
  const distillLead = codexAdapter.addSession('自动蒸馏主控', dir);
  const asyncDistillLead = codexAdapter.addSession('异步蒸馏主控', dir);
  const timeoutLead = codexAdapter.addSession('蒸馏超时主控', dir);
  const summaryLead = codexAdapter.addSession('摘要交接主控', dir);
  const localDevLead = codexAdapter.addSession('Local设备交接主控', dir);
  const mergedPromptLead = codexAdapter.addSession('首轮合并防并发主控', dir);
  const mergedPromptChild = codexAdapter.addSession('首轮合并在途子会话', dir);
  const agyAppLead = agyAppAdapter.addSession('AgyApp原主控', dir);

  const healthyTarget1 = codexAdapter.addSession('健康目标1', dir);
  const healthyTarget2 = codexAdapter.addSession('健康目标2', dir);
  const healthyTarget3 = codexAdapter.addSession('健康目标3', dir);
  const healthyTarget4 = codexAdapter.addSession('健康目标4', dir);
  const healthyTarget5 = codexAdapter.addSession('健康目标5', dir);
  const healthyTarget6 = codexAdapter.addSession('健康目标6', dir);
  const healthyTarget7 = codexAdapter.addSession('健康目标7', dir);
  const healthyTarget8 = codexAdapter.addSession('健康目标8', dir);
  const healthyTarget9 = codexAdapter.addSession('健康目标9', dir);
  const healthyTarget10 = codexAdapter.addSession('健康目标10', dir);

  const hub = await startMultiRuntimeHub({
    dir,
    adapters: [codexAdapter, agyAdapter, agyAppAdapter],
    pglite,
  });

  try {
    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: `cap-handover-${backend}`,
        name: '换班守卫船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const { captain: startedCaptain } = startRes.json<{ captain: { id: string } }>();

    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrapped = creds.wrap(codexAdapter.source, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capRwCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capRwCred);
    const rwHeaders = { 'x-pier-mcp-session-credential': capRwCred };

    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string; agent: string }> }>().sessions;
    const pub = (adapter: MultiRuntimeTestAdapter, rec: FakeSessionRecord) => {
      const found = catalog.find((s) => s.agent === adapter.agent && s.nativeId === rec.id);
      assert.ok(found, `Session ${adapter.agent}/${rec.id} missing from catalog`);
      return found.id;
    };

    const createMatter = async (title: string, coordinatorSessionId: string) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: hub.adminHeaders,
        payload: { title, summary: title, coordinatorSessionId },
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ matter: { id: string } }>().matter.id;
    };

    const callHandoverMcp = (payload: Record<string, unknown>) =>
      hub.app.inject({
        method: 'POST',
        url: '/api/agent/tools/captain_matter_ops',
        headers: rwHeaders,
        payload: { action: 'handover_lead', ...payload },
      });

    // ------------------------------------------------------------------
    // 1. Quiet Window Guard: running / waiting / activeTool / queued -> 409 fail-closed
    // ------------------------------------------------------------------
    const busyMatterId = await createMatter('安静窗口测试事项', pub(codexAdapter, busyLead));
    const createdBeforeBlocked = codexAdapter.createdCount;

    // 1a. running
    busyLead.activityState = 'running';
    let res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '测试安静窗口拦截 running',
      createReplacement: { agent: 'codex', cwd: dir },
    });
    assert.equal(res.statusCode, 409, res.body);
    let errBody = res.json<{
      error: {
        code: string;
        message: string;
        details?: {
          status: string;
          blockedSessions: Array<{ sessionId: string; reasons: string[] }>;
          recommendations: string[];
        };
      };
    }>();
    assert.equal(errBody.error.code, 'handover_quiet_window_blocked');
    assert.equal(errBody.error.details?.status, 'blocked');
    assert.equal(errBody.error.details?.blockedSessions[0]?.sessionId, pub(codexAdapter, busyLead));
    assert.ok(errBody.error.details?.blockedSessions[0]?.reasons.includes('activity_running'));
    assert.ok(errBody.error.details?.recommendations.includes('force_emergency_handover'));
    assert.equal(
      codexAdapter.createdCount,
      createdBeforeBlocked,
      'blocked quiet window MUST NOT create an orphan replacement session',
    );

    // 1b. waiting-approval
    busyLead.activityState = 'waiting-approval';
    res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '测试安静窗口拦截 waiting-approval',
      toSessionId: pub(codexAdapter, healthyTarget1),
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(
      res.json<{ error: { code: string } }>().error.code,
      'handover_quiet_window_blocked',
    );

    // 1c. waiting-input
    busyLead.activityState = 'waiting-input';
    res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '测试安静窗口拦截 waiting-input',
      toSessionId: pub(codexAdapter, healthyTarget1),
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(
      res.json<{ error: { code: string } }>().error.code,
      'handover_quiet_window_blocked',
    );

    // 1d. activeTool while running -> reasons include both activity_running and active_tool
    busyLead.activityState = 'running';
    busyLead.activeTool = 'run_command';
    res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '测试安静窗口拦截 activeTool',
      toSessionId: pub(codexAdapter, healthyTarget1),
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.ok(
      res
        .json<{ error: { details?: { blockedSessions: Array<{ reasons: string[] }> } } }>()
        .error.details?.blockedSessions[0]?.reasons.includes('active_tool:run_command'),
    );

    // 1e. running turn while idle state lagging
    busyLead.activityState = 'idle';
    busyLead.activeTool = undefined;
    busyLead.turns.push({ id: 'turn-in-flight', status: 'running' });
    res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '测试安静窗口拦截 running turn',
      toSessionId: pub(codexAdapter, healthyTarget1),
    });
    assert.equal(res.statusCode, 409, res.body);
    const runningTurnReasons =
      res.json<{ error: { details?: { blockedSessions: Array<{ reasons: string[] }> } } }>().error
        .details?.blockedSessions[0]?.reasons ?? [];
    assert.ok(runningTurnReasons.includes('running_turns:1'));
    busyLead.turns = [];

    // 1f. force=true bypasses running + queued and records audit & note
    busyLead.activityState = 'running';
    busyLead.queuedCount = 1;
    res = await callHandoverMcp({
      matterId: busyMatterId,
      authorizationBasis: '线上故障紧急强切',
      toSessionId: pub(codexAdapter, healthyTarget1),
      force: true,
    });
    assert.equal(res.statusCode, 200, res.body);
    const forcedBody = res.json<{
      ok: boolean;
      quietWindow: { status: string; forced: boolean; skippedChecks?: string[] };
      auditEntryId: string;
    }>();
    assert.equal(forcedBody.quietWindow.status, 'forced');
    assert.equal(forcedBody.quietWindow.forced, true);
    assert.ok(forcedBody.quietWindow.skippedChecks?.some((s) => s.includes('activity_running')));
    const newLeadMsgs = codexAdapter.sentFor(healthyTarget1.id);
    assert.ok(
      newLeadMsgs.some((m) => m.includes('[强制交接]')),
      'handover card must record forced quiet-window bypass',
    );
    const digests = await hub.getCaptainService().store.listDigestEntries({
      ownerId: 'admin',
      captainId: startedCaptain.id,
      limit: 50,
    });
    const forcedAudit = digests.find((d) => d.id === forcedBody.auditEntryId);
    assert.ok(forcedAudit?.summary.includes('安静窗口=forced'));

    // ------------------------------------------------------------------
    // 2. Quiet Window Guard: active reviewing / pendingCallback delegations -> 409
    // ------------------------------------------------------------------
    const delMatterId = await createMatter('活跃托管守卫事项', pub(codexAdapter, delLead));
    const createDelRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: delMatterId,
        supervisorSessionId: pub(codexAdapter, delLead),
        childSessionId: pub(codexAdapter, delChild),
        goal: '验证活跃托管拦截',
      },
    });
    assert.equal(createDelRes.statusCode, 200, createDelRes.body);
    const delegationId = createDelRes.json<{ id: string }>().id;

    // 2a. status='reviewing'
    const patchRev = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${delegationId}`,
      headers: hub.adminHeaders,
      payload: { status: 'reviewing' },
    });
    assert.equal(patchRev.statusCode, 200, patchRev.body);
    res = await callHandoverMcp({
      matterId: delMatterId,
      authorizationBasis: '测试 reviewing 托管拦截',
      toSessionId: pub(codexAdapter, healthyTarget2),
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(
      res.json<{ error: { code: string } }>().error.code,
      'handover_quiet_window_blocked',
    );
    assert.equal(
      res.json<{ error: { details?: { blockingDelegations: Array<{ delegationId: string }> } } }>()
        .error.details?.blockingDelegations[0]?.delegationId,
      delegationId,
    );

    // Clear reviewing -> idle quiet window passes!
    const patchActive = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${delegationId}`,
      headers: hub.adminHeaders,
      payload: { status: 'active' },
    });
    assert.equal(patchActive.statusCode, 200, patchActive.body);
    res = await callHandoverMcp({
      matterId: delMatterId,
      authorizationBasis: '托管恢复活跃后正常切换',
      toSessionId: pub(codexAdapter, healthyTarget2),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json<{ quietWindow: { status: string } }>().quietWindow.status, 'quiet');

    // ------------------------------------------------------------------
    // 3. Fault-recovery states: failed / context_overflow / archived / abnormal read-only
    //    allowed WITHOUT force, AND auto-skip preDistill as skipped_unhealthy
    // ------------------------------------------------------------------
    failedLead.activityState = 'failed';
    const failedMatterId = await createMatter('失败主控恢复', pub(codexAdapter, failedLead));
    res = await callHandoverMcp({
      matterId: failedMatterId,
      authorizationBasis: '主控崩溃故障恢复',
      toSessionId: pub(codexAdapter, healthyTarget3),
      preDistill: 'auto',
    });
    assert.equal(res.statusCode, 200, res.body);
    let recoveryBody = res.json<{
      quietWindow: { status: string };
      preDistill: { status: string };
    }>();
    assert.equal(recoveryBody.quietWindow.status, 'failed_recovery');
    assert.equal(recoveryBody.preDistill.status, 'skipped_unhealthy');

    overflowLead.lastFailure = {
      kind: 'context_overflow',
      detail: 'context length exceeded',
      retryable: false,
    };
    const overflowMatterId = await createMatter('上下文溢出恢复', pub(codexAdapter, overflowLead));
    res = await callHandoverMcp({
      matterId: overflowMatterId,
      authorizationBasis: '上下文溢出换班',
      toSessionId: pub(codexAdapter, healthyTarget4),
      preDistill: 'auto',
    });
    assert.equal(res.statusCode, 200, res.body);
    recoveryBody = res.json<{
      quietWindow: { status: string };
      preDistill: { status: string };
    }>();
    assert.equal(recoveryBody.quietWindow.status, 'failed_recovery');
    assert.equal(recoveryBody.preDistill.status, 'skipped_unhealthy');

    archivedLead.archived = true;
    const archivedMatterId = await createMatter('归档主控恢复', pub(codexAdapter, archivedLead));
    res = await callHandoverMcp({
      matterId: archivedMatterId,
      authorizationBasis: '归档主控切换',
      toSessionId: pub(codexAdapter, healthyTarget5),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(
      res.json<{ quietWindow: { status: string } }>().quietWindow.status,
      'failed_recovery',
    );

    readonlyLead.access = { mode: 'read-only', reason: 'transcript_corrupted' };
    const readonlyMatterId = await createMatter('只读故障恢复', pub(codexAdapter, readonlyLead));
    res = await callHandoverMcp({
      matterId: readonlyMatterId,
      authorizationBasis: '异常只读主控切换',
      toSessionId: pub(codexAdapter, healthyTarget6),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(
      res.json<{ quietWindow: { status: string } }>().quietWindow.status,
      'failed_recovery',
    );

    // ------------------------------------------------------------------
    // 4. Pre-Handover Distillation: sync auto (success), async request, timeout fail-closed & forced
    // ------------------------------------------------------------------
    const distillMatterId = await createMatter('自动蒸馏换班事项', pub(codexAdapter, distillLead));
    codexAdapter.onSend = (nativeId, text, rec, turnId) => {
      if (nativeId !== distillLead.id || !text.includes('[主控换班前置记忆蒸馏指令]')) return;
      rec.activityState = 'running';
      const t = rec.turns.find((item) => item.id === turnId);
      if (t) t.status = 'running';
      setTimeout(async () => {
        await hub.app.inject({
          method: 'PUT',
          url: `/api/matters/${distillMatterId}/memory/handover-snapshot`,
          headers: hub.adminHeaders,
          payload: {
            title: '换班前最新现场',
            content: '已写入分支状态、测试结论与在途任务。',
          },
        });
        if (t) t.status = 'completed';
        rec.activityState = 'idle';
      }, 80);
    };

    res = await callHandoverMcp({
      matterId: distillMatterId,
      authorizationBasis: '日常热换代自动蒸馏',
      toSessionId: pub(codexAdapter, healthyTarget7),
      preDistill: 'auto',
      distillTimeoutMs: 5000,
    });
    assert.equal(res.statusCode, 200, res.body);
    const autoDistillBody = res.json<{
      ok: boolean;
      toSessionId: string;
      preDistill: { status: string; memoryUpdated: boolean; sessionIds: string[] };
    }>();
    assert.equal(autoDistillBody.toSessionId, pub(codexAdapter, healthyTarget7));
    assert.equal(autoDistillBody.preDistill.status, 'completed');
    assert.equal(autoDistillBody.preDistill.memoryUpdated, true);
    assert.ok(
      codexAdapter
        .sentFor(distillLead.id)
        .some((m) => m.includes('[主控换班前置记忆蒸馏指令]') && m.includes('replyMode="none"')),
    );
    codexAdapter.onSend = undefined;

    // 4b. preDistill='request' (async 2-step without toSessionId/createReplacement)
    const asyncMatterId = await createMatter('异步蒸馏事项', pub(codexAdapter, asyncDistillLead));
    res = await callHandoverMcp({
      matterId: asyncMatterId,
      authorizationBasis: '异步前置蒸馏后换班',
      preDistill: 'request',
    });
    assert.equal(res.statusCode, 200, res.body);
    const asyncReqBody = res.json<{
      ok: boolean;
      status: string;
      distillSessionIds: string[];
      preDistill: { status: string };
    }>();
    assert.equal(asyncReqBody.status, 'distill_requested');
    assert.deepEqual(asyncReqBody.distillSessionIds, [pub(codexAdapter, asyncDistillLead)]);
    assert.equal(asyncReqBody.preDistill.status, 'requested');
    // Confirm coordinator was NOT demoted yet
    const beforeSecondStep = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/matters/${asyncMatterId}`,
        headers: hub.adminHeaders,
      })
    ).json<{ members: Array<{ sessionId: string; role: string }> }>();
    assert.equal(
      beforeSecondStep.members.find((m) => m.sessionId === pub(codexAdapter, asyncDistillLead))
        ?.role,
      'coordinator',
    );
    // Coordinator writes memory, then second-step cutover succeeds
    await hub.app.inject({
      method: 'PUT',
      url: `/api/matters/${asyncMatterId}/memory/async-distill`,
      headers: hub.adminHeaders,
      payload: { title: '异步蒸馏完成', content: '现场已沉淀。' },
    });
    res = await callHandoverMcp({
      matterId: asyncMatterId,
      authorizationBasis: '异步蒸馏已完成，执行切班',
      toSessionId: pub(codexAdapter, healthyTarget8),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(
      res.json<{ toSessionId: string }>().toSessionId,
      pub(codexAdapter, healthyTarget8),
    );

    // 4c. preDistill='auto' timeout without memory update -> 409 pre_distill_incomplete; force=true -> timed_out_forced
    const timeoutMatterId = await createMatter('蒸馏超时测试', pub(codexAdapter, timeoutLead));
    const createdBeforeTimeout = codexAdapter.createdCount;
    res = await callHandoverMcp({
      matterId: timeoutMatterId,
      authorizationBasis: '测试蒸馏超时默认拒绝',
      createReplacement: { agent: 'codex', cwd: dir },
      preDistill: 'auto',
      distillTimeoutMs: 200,
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json<{ error: { code: string } }>().error.code, 'pre_distill_incomplete');
    assert.equal(
      codexAdapter.createdCount,
      createdBeforeTimeout,
      'timed-out preDistill MUST NOT leak an orphan replacement session',
    );

    // Retry with force=true -> succeeds with preDistill.status === 'timed_out_forced'
    res = await callHandoverMcp({
      matterId: timeoutMatterId,
      authorizationBasis: '蒸馏超时紧急强切',
      toSessionId: pub(codexAdapter, healthyTarget9),
      preDistill: 'auto',
      distillTimeoutMs: 150,
      force: true,
    });
    assert.equal(res.statusCode, 200, res.body);
    const forcedDistillBody = res.json<{
      preDistill: { status: string; memoryUpdated: boolean };
    }>();
    assert.equal(forcedDistillBody.preDistill.status, 'timed_out_forced');
    assert.equal(forcedDistillBody.preDistill.memoryUpdated, false);

    // ------------------------------------------------------------------
    // 5. Bug Fix ①: summary accepted (alone & merged with note) without 400
    // ------------------------------------------------------------------
    const summaryMatterId = await createMatter('摘要字段兼容事项', pub(codexAdapter, summaryLead));
    res = await callHandoverMcp({
      matterId: summaryMatterId,
      authorizationBasis: '验证 summary 字段不报 400',
      toSessionId: pub(codexAdapter, healthyTarget10),
      summary: '已完成核心验证，交由新主控继续收尾。',
      note: '请优先合入主干并跑可靠性门禁。',
    });
    assert.equal(res.statusCode, 200, res.body);
    const target10Msgs = codexAdapter.sentFor(healthyTarget10.id);
    assert.ok(
      target10Msgs.some(
        (m) =>
          m.includes('[交接摘要] 已完成核心验证，交由新主控继续收尾。') &&
          m.includes('请优先合入主干并跑可靠性门禁。'),
      ),
      'handover card must contain both summary and note',
    );

    // ------------------------------------------------------------------
    // 6. Bug Fix ②: createReplacement.deviceId = "local" / " LOCAL " maps to real hub device
    // ------------------------------------------------------------------
    const devicesRes = await hub.app.inject({
      method: 'GET',
      url: '/api/workspace/devices',
      headers: hub.adminHeaders,
    });
    assert.equal(devicesRes.statusCode, 200, devicesRes.body);
    const devicesPayload = devicesRes.json<{
      devices: Array<{ id: string; role: string; local?: boolean; creationAgents?: string[] }>;
    }>();
    const centerDev = devicesPayload.devices.find((d) => d.role === 'center');
    assert.ok(centerDev, 'daemon /api/workspace/devices must expose center device');
    assert.equal(centerDev.local, undefined, 'real daemon returns role=center without local flag');
    assert.ok(centerDev.creationAgents?.includes('codex'));
    assert.ok(centerDev.creationAgents?.includes('agy'));
    assert.equal(centerDev.creationAgents?.includes('agy-app'), false);

    const localMatterId = await createMatter('Local别名设备测试', pub(codexAdapter, localDevLead));
    res = await callHandoverMcp({
      matterId: localMatterId,
      authorizationBasis: '验证 deviceId=local 映射本机中心设备',
      summary: '测试 local 设备别名',
      createReplacement: { deviceId: ' LOCAL ', agent: 'codex', cwd: dir },
    });
    assert.equal(res.statusCode, 200, res.body);
    const localBody = res.json<{
      ok: boolean;
      resolvedDeviceId: string;
      resolvedAgent: string;
      toSessionId: string;
    }>();
    assert.equal(localBody.resolvedDeviceId, centerDev.id);
    assert.equal(localBody.resolvedAgent, 'codex');
    assert.ok(
      localBody.toSessionId.startsWith('codex.') && localBody.toSessionId.includes('.created-'),
    );

    // ------------------------------------------------------------------
    // 7. Bug Fix ③: agy-app origin auto-maps to agy; explicit agent="agy-app" returns clear 409
    // ------------------------------------------------------------------
    const agyAppMatterId = await createMatter('AgyApp主控换代测试', pub(agyAppAdapter, agyAppLead));

    // 7a. Explicit agent='agy-app' -> 409 pier_mcp_unavailable with actionable guidance
    res = await callHandoverMcp({
      matterId: agyAppMatterId,
      authorizationBasis: '显式传入 agy-app 应返回清晰错误',
      createReplacement: { deviceId: 'local', agent: 'agy-app', cwd: dir },
    });
    assert.equal(res.statusCode, 409, res.body);
    const explicitErr = res.json<{
      error: {
        code: string;
        message: string;
        details?: { recommendedAgent: string; availableCreationAgents: string[] };
      };
    }>();
    assert.equal(explicitErr.error.code, 'pier_mcp_unavailable');
    assert.ok(explicitErr.error.message.includes('agy-app'));
    assert.ok(explicitErr.error.message.includes('agy'));
    assert.equal(explicitErr.error.details?.recommendedAgent, 'agy');
    assert.ok(explicitErr.error.details?.availableCreationAgents.includes('agy'));

    // 7b. Omitted agent with agy-app origin lead -> auto-maps to agy!
    res = await callHandoverMcp({
      matterId: agyAppMatterId,
      authorizationBasis: 'AgyApp 主控换代自动映射 agy',
      createReplacement: { deviceId: 'local', cwd: dir },
    });
    assert.equal(res.statusCode, 200, res.body);
    const mappedBody = res.json<{
      ok: boolean;
      toSessionId: string;
      resolvedDeviceId: string;
      resolvedAgent: string;
      agentFallbackReason: string;
    }>();
    assert.equal(mappedBody.resolvedDeviceId, centerDev.id);
    assert.equal(mappedBody.resolvedAgent, 'agy');
    assert.equal(mappedBody.agentFallbackReason, 'agy_app_mcp_unsupported_mapped_to_agy');
    assert.ok(
      mappedBody.toSessionId.startsWith('agy.') && mappedBody.toSessionId.includes('.created-'),
    );

    // ------------------------------------------------------------------
    // 8. Bug Fix ④: createReplacement with prompt + notify=true merges handover metadata into
    //    turn 1 and passes notifyIncoming=false so newly running session NEVER hits send_in_progress
    // ------------------------------------------------------------------
    const mergedMatterId = await createMatter(
      '首轮合并防send_in_progress事项',
      pub(codexAdapter, mergedPromptLead),
    );
    await hub.app.inject({
      method: 'PUT',
      url: `/api/matters/${mergedMatterId}/memory/release-state`,
      headers: hub.adminHeaders,
      payload: { title: '发布状态', content: '等待 Track H1 合入主干。' },
    });
    const activeDelRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/delegations',
      headers: hub.adminHeaders,
      payload: {
        matterId: mergedMatterId,
        supervisorSessionId: pub(codexAdapter, mergedPromptLead),
        childSessionId: pub(codexAdapter, mergedPromptChild),
        goal: '在途研发子任务',
      },
    });
    assert.equal(activeDelRes.statusCode, 200, activeDelRes.body);
    const activeDelId = activeDelRes.json<{ id: string }>().id;

    // Simulate real runtime where newly created replacement immediately runs turn 1
    // and rejects concurrent second send with 409 send_in_progress.
    codexAdapter.keepCreatedSessionRunning = true;
    codexAdapter.rejectSendWhenRunning = true;
    try {
      res = await callHandoverMcp({
        matterId: mergedMatterId,
        authorizationBasis: '验证新建替代主控首轮合并交接元数据不触发 send_in_progress',
        summary: '请立即接管并核对在途子任务',
        note: '切班后优先复核最新单测结果',
        notify: true,
        createReplacement: {
          deviceId: 'local',
          agent: 'codex',
          cwd: dir,
          title: '合并首轮新主控',
          prompt: '请先检查 Track H1 改动并输出验收结论。',
        },
      });
    } finally {
      codexAdapter.keepCreatedSessionRunning = false;
      codexAdapter.rejectSendWhenRunning = false;
    }
    assert.equal(res.statusCode, 200, res.body);
    const mergedBody = res.json<{
      ok: boolean;
      toSessionId: string;
      createdReplacement: boolean;
      incomingNotificationMerged: boolean;
      demotedCoordinatorIds: string[];
      notifications: Array<{
        sessionId: string;
        role: 'from' | 'to';
        status: 'sent' | 'failed' | 'skipped';
        errorCode?: string;
      }>;
    }>();
    assert.equal(mergedBody.ok, true);
    assert.equal(mergedBody.createdReplacement, true);
    assert.equal(mergedBody.incomingNotificationMerged, true);
    assert.ok(mergedBody.demotedCoordinatorIds.includes(pub(codexAdapter, mergedPromptLead)));

    const toNotif = mergedBody.notifications.find((n) => n.role === 'to');
    const fromNotif = mergedBody.notifications.find((n) => n.role === 'from');
    assert.equal(toNotif?.sessionId, mergedBody.toSessionId);
    assert.equal(toNotif?.status, 'skipped');
    assert.equal(toNotif?.errorCode, undefined);
    assert.equal(fromNotif?.sessionId, pub(codexAdapter, mergedPromptLead));
    assert.equal(fromNotif?.status, 'sent');

    // Verify replacement session received ONLY 1 message (turn 1) containing both user prompt & handover metadata
    const replacementNativeId = mergedBody.toSessionId.split('.').at(-1)!;
    const replacementMsgs = codexAdapter.sentFor(replacementNativeId);
    assert.equal(
      replacementMsgs.length,
      1,
      'replacement session MUST NOT receive a duplicate second message while turn 1 is running',
    );
    const firstTurnText = replacementMsgs[0]!;
    assert.ok(firstTurnText.includes('请先检查 Track H1 改动并输出验收结论。'));
    assert.ok(firstTurnText.includes('[事项主控交接元数据（已合并至首轮）]'));
    assert.ok(firstTurnText.includes(mergedMatterId));
    assert.ok(firstTurnText.includes('首轮合并防send_in_progress事项'));
    assert.ok(firstTurnText.includes('验证新建替代主控首轮合并交接元数据不触发 send_in_progress'));
    assert.ok(firstTurnText.includes('请立即接管并核对在途子任务'));
    assert.ok(firstTurnText.includes('切班后优先复核最新单测结果'));
    assert.ok(firstTurnText.includes(pub(codexAdapter, mergedPromptLead)));
    assert.ok(firstTurnText.includes(activeDelId));
    assert.ok(firstTurnText.includes('release-state'));

    // Verify outgoing lead still received its stop-work notification
    const outgoingMsgs = codexAdapter.sentFor(mergedPromptLead.id);
    assert.ok(
      outgoingMsgs.some(
        (m) => m.includes('[事项主控交接通知]') && m.includes(mergedBody.toSessionId),
      ),
      'outgoing coordinator must still receive stop-work notice when notifyIncoming=false',
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('handover_lead quiet-window guard, preDistill, and 3 bug fixes on SQLite', async () => {
  await runHandoverLeadGuardSuite('sqlite');
});

test('handover_lead quiet-window guard, preDistill, and 3 bug fixes on PGlite (PostgreSQL)', async () => {
  await runHandoverLeadGuardSuite('postgres');
});

test('handover_lead falls back to first MCP creationAgent when origin is agy-app and agy is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-handover-no-agy-'));
  const codexAdapter = new MultiRuntimeTestAdapter('codex', 'codex.444444444444444444444444', true);
  const agyAppAdapter = new MultiRuntimeTestAdapter(
    'agy-app',
    'agy-app.555555555555555555555555',
    false,
  );
  const agyAppLead = agyAppAdapter.addSession('无Agy设备上的AgyApp主控', dir);
  const hub = await startMultiRuntimeHub({ dir, adapters: [codexAdapter, agyAppAdapter] });
  try {
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-no-agy',
        name: 'Fallback船长',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string; agent: string }> }>().sessions;
    const agyAppPubId = catalog.find(
      (s) => s.agent === 'agy-app' && s.nativeId === agyAppLead.id,
    )?.id;
    assert.ok(agyAppPubId, 'agy-app lead must exist in catalog');
    const matterRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: {
        title: '无Agy回退事项',
        summary: 'fallback test',
        coordinatorSessionId: agyAppPubId,
      },
    });
    assert.equal(matterRes.statusCode, 200, matterRes.body);
    const matterId = matterRes.json<{ matter: { id: string } }>().matter.id;

    const handoverRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/ops/matter',
      headers: hub.adminHeaders,
      payload: {
        captainId: 'cap-no-agy',
        action: 'handover_lead',
        matterId,
        authorizationBasis: '回退到同设备首个 MCP 运行时',
        createReplacement: { deviceId: 'local', cwd: dir },
      },
    });
    assert.equal(handoverRes.statusCode, 200, handoverRes.body);
    const body = handoverRes.json<{
      resolvedAgent: string;
      agentFallbackReason: string;
      toSessionId: string;
    }>();
    assert.equal(body.resolvedAgent, 'codex');
    assert.equal(body.agentFallbackReason, 'agy_app_mcp_unsupported_fallback_to_codex');
    assert.ok(body.toSessionId.startsWith('codex.') && body.toSessionId.includes('.created-'));
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI handover_lead forwards summary, preDistill request/auto, waitForDistill, device=local, and force', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fakeCtx = {
    client() {
      return {
        async requestJson<T>(_path: string, init?: RequestInit): Promise<T> {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          bodies.push(parsed);
          if (parsed.preDistill === 'request' || parsed.waitForDistill === false) {
            return {
              ok: true,
              action: 'handover_lead',
              status: 'distill_requested',
              distillSessionIds: ['codex.aaa.old'],
            } as T;
          }
          return { ok: true, action: 'handover_lead', toSessionId: 'agy.aaa.new' } as T;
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

  await runCli([
    'ops',
    'handover_lead',
    'm-async',
    '--auth-basis',
    'trigger async distill',
    '--pre-distill',
    'request',
    '--summary',
    'flush before cutover',
  ]);
  await runCli([
    'ops',
    'handover_lead',
    'm-sync',
    '--auth-basis',
    'hot handover',
    '--create-replacement',
    '--device',
    'local',
    '--pre-distill',
    'auto',
    '--distill-timeout-ms',
    '12000',
    '--no-wait-for-distill',
    '--force',
  ]);

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]?.preDistill, 'request');
  assert.equal(bodies[0]?.summary, 'flush before cutover');
  assert.equal(bodies[0]?.toSessionId, undefined);
  assert.equal(bodies[0]?.createReplacement, undefined);

  assert.equal(bodies[1]?.preDistill, 'auto');
  assert.equal(bodies[1]?.distillTimeoutMs, 12000);
  assert.equal(bodies[1]?.waitForDistill, false);
  assert.equal(bodies[1]?.force, true);
  assert.deepEqual(bodies[1]?.createReplacement, { deviceId: 'local' });
});

test('classifyCoordinatorQuietWindow flags queuedCount, queuedMessages, and pending distill turns', () => {
  const baseDetail: Detail = {
    session: {
      id: 'codex.111111111111111111111111.s1',
      agent: 'codex',
      nativeId: 's1',
      title: 'Lead',
      cwd: '/tmp',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
    turns: [{ id: 't-1', status: 'completed' }],
  };

  const withQueuedCount = classifyCoordinatorQuietWindow({
    ...baseDetail,
    session: { ...baseDetail.session, activity: { state: 'idle', queuedCount: 2 } },
  });
  assert.equal(withQueuedCount.classification, 'blocked');
  assert.ok(withQueuedCount.reasons.includes('queued_messages:2'));

  const withPendingDistill = classifyCoordinatorQuietWindow(baseDetail, 't-distill-pending', false);
  assert.equal(withPendingDistill.classification, 'blocked');
  assert.ok(withPendingDistill.reasons.includes('pre_distill_in_progress'));

  const withMemoryAdvanced = classifyCoordinatorQuietWindow(baseDetail, 't-distill-pending', true);
  assert.equal(withMemoryAdvanced.classification, 'quiet');
});

test('evaluateQuietWindow blocks on pendingCallback=true delegation unless force=true', async () => {
  const leadId = 'codex.111111111111111111111111.lead1';
  const idleDetail: Detail = {
    session: {
      id: leadId,
      agent: 'codex',
      nativeId: 'lead1',
      title: 'Idle Lead',
      cwd: '/tmp',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
    turns: [{ id: 't-1', status: 'completed' }],
  };
  const ctx = {
    service: {
      store: { listPolicies: async () => [] },
    } as unknown as CaptainService,
    caller: {
      captain: { id: 'cap-unit', ownerId: 'admin' } as unknown as never,
      subject: { id: 'admin', role: 'admin' as const },
    },
    acl: buildOpsAclContext(false, new Map()),
  };
  const deps = {
    assertScopeAllows() {},
    async assertMatterAccessible() {
      return { matterTitle: 'M', ancestorIds: [] };
    },
    async assertHttpSession() {},
    async readSessionDetail() {
      return idleDetail;
    },
    async requestAuto<T>() {
      return {} as T;
    },
    async recordOpsAudit() {
      return 'audit-1';
    },
  };
  const matterCtx = {
    matter: { id: 'm-cb', title: 'Pending CB', status: 'active' },
    ancestors: [],
    members: [{ matterId: 'm-cb', sessionId: leadId, role: 'coordinator', workState: 'active' }],
    delegations: [
      {
        id: 'del-cb-1',
        matterId: 'm-cb',
        supervisorSessionId: leadId,
        childSessionId: 'codex.111111111111111111111111.child1',
        status: 'active',
        pendingCallback: true,
      },
    ],
  };

  await assert.rejects(
    () =>
      evaluateQuietWindow(
        ctx,
        deps,
        {
          action: 'handover_lead',
          matterId: 'm-cb',
          authorizationBasis: 'check pendingCallback',
          toSessionId: 'codex.111111111111111111111111.next1',
        },
        matterCtx,
      ),
    (err: unknown) => {
      const e = err as {
        code?: string;
        status?: number;
        details?: { blockingDelegations?: Array<{ pendingCallback?: boolean }> };
      };
      return (
        e.code === 'handover_quiet_window_blocked' &&
        e.status === 409 &&
        e.details?.blockingDelegations?.[0]?.pendingCallback === true
      );
    },
  );

  const forced = await evaluateQuietWindow(
    ctx,
    deps,
    {
      action: 'handover_lead',
      matterId: 'm-cb',
      authorizationBasis: 'force pendingCallback',
      toSessionId: 'codex.111111111111111111111111.next1',
      force: true,
    },
    matterCtx,
  );
  assert.equal(forced.report.status, 'forced');
  assert.equal(forced.report.forced, true);
  assert.ok(forced.report.skippedChecks?.some((s) => s.includes('pendingCallback')));
});
