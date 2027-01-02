import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import type { FastifyInstance } from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import type {
  Detail,
  NativeSession,
  PierEvent,
  Session,
  SessionList,
} from '../../../packages/core/src/index.ts';
import {
  pluginProtocolVersion,
  type PierPlugin,
  type PierPluginCliContext,
} from '../../../packages/core/src/plugin.ts';
import { PierService, runtimeSourcePrefix } from '../../../packages/core/src/service.ts';
import { DeviceHub } from '../../../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../../../apps/daemon/src/devices-store.ts';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../../../apps/daemon/src/storage/postgres.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import { registerCaptainOverviewCli } from '../src/cli-overview.ts';
import {
  CAPTAIN_PLUGIN_ID,
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainBootstrapResponse,
  type CaptainStore,
} from '../src/index.ts';
import { registerCaptainRoutes } from '../src/routes/index.ts';
import type {
  CaptainMattersOverviewResponse,
  CaptainRoutesOverviewResponse,
  CaptainRuntimeOverviewResponse,
} from '../src/schemas-overview.ts';
import { CaptainService } from '../src/service.ts';
import { createCaptainTools } from '../src/tools.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  waitForCondition,
} from './helpers.ts';

class OverviewTestAdapter extends TriageTestAdapter {
  readonly activeTools = new Map<string, string>();

  setRunning(nativeId: string, activeTool?: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = 'running';
    if (activeTool) this.activeTools.set(nativeId, activeTool);
    else this.activeTools.delete(nativeId);
    s.updatedAt = new Date().toISOString();
  }

  setFailed(nativeId: string, detail: string): void {
    const s = this.sessions.get(nativeId);
    if (!s) throw new Error(`Missing session ${nativeId}`);
    s.activityState = 'failed';
    s.lastFailure = {
      kind: 'unknown',
      code: 'exec_error',
      detail,
      retryable: true,
    };
    s.updatedAt = new Date().toISOString();
  }

  override async list(): Promise<NativeSession[]> {
    const base = await super.list();
    return base.map((entry) => {
      const tool = this.activeTools.get(entry.nativeId);
      return tool
        ? { ...entry, activity: { ...(entry.activity ?? { state: 'idle' }), activeTool: tool } }
        : entry;
    });
  }
}

class OverviewTestPierService extends PierService {
  readonly remoteSessions = new Map<string, Session>();
  readonly localFailureOverrides = new Map<string, NonNullable<Session['lastFailure']>>();
  readonly sessionDeviceOverrides = new Map<string, NonNullable<Session['device']>>();

  override mergeCatalog(list: SessionList): SessionList {
    const merged: Session[] = list.sessions.map((s) => {
      const failure = this.localFailureOverrides.get(s.id);
      const device = this.sessionDeviceOverrides.get(s.id);
      if (!failure && !device) return s;
      return {
        ...s,
        ...(failure && { lastFailure: failure }),
        ...(device && { device }),
      };
    });
    for (const remote of this.remoteSessions.values()) {
      merged.push(remote);
    }
    return { ...list, sessions: merged };
  }

  override async read(sessionId: string): Promise<Detail> {
    const remote = this.remoteSessions.get(sessionId);
    if (remote) {
      return {
        session: remote,
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [],
        turns: [],
        approvals: [],
        pendingQuestions: [],
        ...(remote.lastFailure && { lastFailure: remote.lastFailure }),
      };
    }
    return super.read(sessionId);
  }
}

function createOverviewMountedCaptainPlugin(): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: CAPTAIN_PLUGIN_ID,
    name: 'Captain',
    description: 'Captain test plugin with situational overview modules mounted',
    version: '0.1.0-test',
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
      const unregisterProtection = host.registerSessionProtectionProvider?.((sessionId) =>
        service.readSessionProtection(sessionId),
      );
      for (const tool of createCaptainTools(service)) {
        host.registerAgentTool(tool);
      }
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
}

async function startOverviewHub(opts: {
  dir: string;
  adapter: OverviewTestAdapter;
  pglite?: PGlite;
  policy?: HubAuthPolicy;
  enrollDevices?: Array<{ id: string; name: string; token: string; ownerId: string }>;
  beforeStart?: (ctx: { workspaceId: string }) => Promise<void>;
}) {
  const storage = opts.pglite
    ? createPostgresHubStorage({ stateDir: opts.dir, executor: opts.pglite })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(opts.dir);
  const events = storage ? storage.events : new EventStore(opts.dir);
  const devices = storage ? storage.devices : new DevicesStore(opts.dir);
  for (const dev of opts.enrollDevices ?? []) {
    await devices.enroll(dev.id, dev.name, dev.token, dev.ownerId);
  }
  const deviceHub = opts.enrollDevices?.length ? new DeviceHub(devices) : undefined;
  const workspaceId = deviceHub?.store.id ?? hostname();
  if (opts.beforeStart) {
    await opts.beforeStart({ workspaceId });
  }
  const pierService = new OverviewTestPierService(
    [{ adapter: opts.adapter, source: V2_TEST_SOURCE }],
    () => true,
  );
  const emittedEvents: PierEvent[] = [];

  const app = buildServer({
    service: pierService,
    journal,
    events,
    ...(deviceHub && { hub: deviceHub }),
    ...(storage && { storage }),
    ...(opts.policy && { policy: opts.policy }),
    plugins: [createMattersPlugin(), createOverviewMountedCaptainPlugin()],
    onEvent(ev) {
      emittedEvents.push(ev);
    },
  });
  await app.ready();
  return {
    app,
    journal,
    events,
    pierService,
    emittedEvents,
    adminHeaders: { authorization: `Bearer ${journal.token}` },
    async close() {
      await app.close();
      deviceHub?.close();
      if (!storage) (devices as DevicesStore).close();
      await storage?.close();
    },
  };
}

async function runOverviewCoreSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-overview-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  const adapter = new OverviewTestAdapter();

  const rootLeadA = adapter.addSession('Root A Lead', dir);
  const rootLeadB = adapter.addSession('Root B Lead', dir);
  const rootLeadC = adapter.addSession('Root C Lead', dir);
  const childLeadA1 = adapter.addSession('Child A1 Lead', dir);
  const failedSession = adapter.addSession('Failing Worker', dir);
  const waitingApprovalSession = adapter.addSession('Approval Worker', dir);
  const waitingInputSession = adapter.addSession('Question Worker', dir);
  const idleSession = adapter.addSession('Idle Worker', dir);
  const isolatedLead = adapter.addSession('Isolated Secret Lead', dir);
  const mutedLead = adapter.addSession('Muted Lead', dir);

  const hub = await startOverviewHub({ dir, adapter, pglite });

  try {
    // 1. Start Captain instance
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-overview',
        name: 'Overview Captain',
        agent: 'codex',
        cwd: dir,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const { sessionId: captainSessionId } = startRes.json<{ sessionId: string }>();

    const initCatalog = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: hub.adminHeaders,
      })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pub = (nativeId: string) => {
      const match = initCatalog.find((s) => s.nativeId === nativeId);
      if (!match) throw new Error(`Missing session in catalog for nativeId=${nativeId}`);
      return match.id;
    };

    // Inject cross-device remote sessions (online Mac + online Linux) into catalog
    const nowIso = new Date().toISOString();
    const remoteRunningId = 'remote.dev-mac-1.codex.aaaaaaaaaaaaaaaaaaaaaaaa.rm-run-1';
    const remoteWaitingId = 'remote.dev-linux-2.claude.bbbbbbbbbbbbbbbbbbbbbbbb.rm-wait-1';
    hub.pierService.remoteSessions.set(remoteRunningId, {
      id: remoteRunningId,
      nativeId: 'rm-run-1',
      agent: 'codex',
      title: 'Remote Mac Build',
      cwd: '/workspace/app',
      updatedAt: nowIso,
      device: { id: 'dev-mac-1', name: 'Mac Workstation', online: true },
      activity: { state: 'running', activeTool: 'run_tests' },
    });
    hub.pierService.remoteSessions.set(remoteWaitingId, {
      id: remoteWaitingId,
      nativeId: 'rm-wait-1',
      agent: 'claude',
      title: 'Remote Linux Deploy Approval',
      cwd: '/workspace/deploy',
      updatedAt: nowIso,
      device: { id: 'dev-linux-2', name: 'Linux Runner', online: true },
      activity: { state: 'waiting-approval' },
    });

    // Helper to create matters
    const createMatter = async (payload: {
      title: string;
      parentId?: string;
      summary?: string;
    }): Promise<string> => {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/matters',
        headers: hub.adminHeaders,
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ id: string }>().id;
    };

    const assignSession = async (
      matterId: string,
      sessionId: string,
      role: 'coordinator' | 'member',
    ) => {
      const res = await hub.app.inject({
        method: 'POST',
        url: `/api/matters/${matterId}/sessions`,
        headers: hub.adminHeaders,
        payload: { sessionId, role },
      });
      assert.equal(res.statusCode, 200, res.body);
    };

    // 2. Create 15 active nested parent/child matters:
    //    3 roots -> 6 children (2 per root) -> 6 grandchildren (1 per child) = 15 active matters!
    const rootA = await createMatter({ title: 'Root Alpha Platform', summary: 'Core workspace' });
    const rootB = await createMatter({ title: 'Root Beta Pipeline', summary: 'CI workspace' });
    const rootC = await createMatter({ title: 'Root Gamma Docs', summary: 'Docs workspace' });

    const roots = [rootA, rootB, rootC];
    const children: string[] = [];
    const grandchildren: string[] = [];
    for (let i = 0; i < roots.length; i += 1) {
      for (let j = 1; j <= 2; j += 1) {
        const childId = await createMatter({
          title: `Child ${i + 1}.${j}`,
          parentId: roots[i]!,
        });
        children.push(childId);
        const grandId = await createMatter({
          title: `Grandchild ${i + 1}.${j}.1`,
          parentId: childId,
        });
        grandchildren.push(grandId);
      }
    }
    const all15ActiveIds = new Set([...roots, ...children, ...grandchildren]);
    assert.equal(all15ActiveIds.size, 15);

    // Extra matters: 1 archived, 1 muted (+1 child), 1 isolated (+1 child)
    const archivedMatter = await createMatter({ title: 'Archived Legacy Task' });
    const archiveRes = await hub.app.inject({
      method: 'PATCH',
      url: `/api/matters/${archivedMatter}`,
      headers: hub.adminHeaders,
      payload: { status: 'archived' },
    });
    assert.equal(archiveRes.statusCode, 200, archiveRes.body);

    const mutedRoot = await createMatter({ title: 'Muted Noise Root' });
    const mutedChild = await createMatter({ title: 'Muted Noise Child', parentId: mutedRoot });
    const isolatedRoot = await createMatter({ title: 'Isolated Vault Root' });
    const isolatedChild = await createMatter({
      title: 'Isolated Vault Child',
      parentId: isolatedRoot,
    });

    // Apply mute & isolate exclusions on Captain
    for (const [matterId, mode] of [
      [mutedRoot, 'mute'],
      [isolatedRoot, 'isolate'],
    ] as const) {
      const exRes = await hub.app.inject({
        method: 'POST',
        url: '/api/plugins/captain/captains/cap-overview/exclusions',
        headers: hub.adminHeaders,
        payload: { matterId, mode },
      });
      assert.equal(exRes.statusCode, 200, exRes.body);
    }

    // Bind sessions (local + remote) and add sensitive memory + transcript text to test zero-leakage
    await assignSession(rootA, pub(rootLeadA.id), 'coordinator');
    await assignSession(rootB, pub(rootLeadB.id), 'coordinator');
    await assignSession(rootC, pub(rootLeadC.id), 'coordinator');
    await assignSession(children[0]!, pub(childLeadA1.id), 'coordinator');
    await assignSession(rootA, pub(failedSession.id), 'member');
    await assignSession(rootB, pub(waitingApprovalSession.id), 'member');
    await assignSession(rootB, pub(waitingInputSession.id), 'member');
    await assignSession(rootC, pub(idleSession.id), 'member');
    await assignSession(rootA, remoteRunningId, 'member');
    await assignSession(rootB, remoteWaitingId, 'member');
    await assignSession(isolatedRoot, pub(isolatedLead.id), 'coordinator');
    await assignSession(mutedRoot, pub(mutedLead.id), 'coordinator');

    // Add memory body that MUST NEVER appear in overview payloads
    const memRes = await hub.app.inject({
      method: 'PUT',
      url: `/api/matters/${rootA}/memory/secret-notes`,
      headers: hub.adminHeaders,
      payload: {
        title: 'Internal Notes',
        content: 'TOP_SECRET_MEMORY_BODY_NEVER_EXPOSE_987654',
      },
    });
    assert.equal(memRes.statusCode, 200, memRes.body);

    // Create a real active delegation under Root A with verbose goal text that MUST NOT leak
    const dispatchRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: hub.adminHeaders,
      payload: {
        matterId: rootA,
        supervisorSessionId: pub(rootLeadA.id),
        delegate: true,
        agent: 'codex',
        cwd: dir,
        text: 'Execute background verification',
        goal: 'SECRET_DELEGATION_FULL_GOAL_BODY_MUST_NOT_LEAK_42',
        acceptanceCriteria: 'SECRET_ACCEPTANCE_CRITERIA_BODY',
        worktree: 'none',
      },
    });
    assert.equal(dispatchRes.statusCode, 200, dispatchRes.body);

    // Set distinct live activity states across local sessions
    adapter.setRunning(rootLeadA.id, 'search_code');
    adapter.setFailed(
      failedSession.id,
      'Command crashed with Bearer sk-testsecret9999999999 at /home/demo-user/app/.env',
    );
    hub.pierService.localFailureOverrides.set(pub(failedSession.id), {
      kind: 'unknown',
      code: 'exec_error',
      detail: 'Command crashed with Bearer sk-testsecret9999999999 at /home/demo-user/app/.env',
      retryable: true,
    });
    adapter.setWaitingApproval(waitingApprovalSession.id, {
      key: 'appr-1',
      title: 'Run migration',
      description: 'pnpm migrate',
      choices: ['accept', 'decline'],
    });
    adapter.setWaitingInput(waitingInputSession.id, {
      key: 'q-1',
      turnId: 'turn-q-1',
      blocking: true,
      skip: 'none',
      questions: [
        {
          id: 'q1',
          title: 'Select option',
          allowCustom: false,
          options: [{ label: 'Option A', value: 'option-a', description: 'Run fast path' }],
        },
      ],
    });
    adapter.setRunning(isolatedLead.id, 'isolated_tool');

    // Sync adapter activity updates into SessionDirectory before querying overviews
    const refreshRes = await hub.app.inject({
      method: 'POST',
      url: '/api/sessions/refresh',
      headers: hub.adminHeaders,
    });
    assert.equal(refreshRes.statusCode, 200, refreshRes.body);

    // Generate 1 real L0 open decision inbox item on Root B lead (and include secret transcript body)
    const turnB = adapter.completeTurn(
      rootLeadB.id,
      '请确认方案 A 还是方案 B？TOP_SECRET_TRANSCRIPT_BODY_XYZ',
      'ov-turn-b-1',
    );
    adapter.setWaitingInput(rootLeadB.id, {
      key: 'q-ov-b-1',
      turnId: turnB,
      blocking: true,
      skip: 'none',
      questions: [
        {
          id: 'q1',
          title: '请确认方案 A 还是方案 B？',
          allowCustom: false,
          options: [
            { label: '方案 A', value: 'option-a' },
            { label: '方案 B', value: 'option-b' },
          ],
        },
      ],
    });
    await hub.events.queueNative(pub(rootLeadB.id), {
      type: 'turn.completed',
      turnId: turnB,
      activity: { state: 'waiting-input' },
    });
    await hub.events.publishNative();

    await waitForCondition(async () => {
      const boot = (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/bootstrap?captainId=cap-overview',
          headers: hub.adminHeaders,
        })
      ).json<CaptainBootstrapResponse>();
      return boot.decisions.find((d) => d.matterId === rootB);
    });

    // Helper to invoke MCP tools as Captain
    const callMcp = (
      toolName: string,
      payload: Record<string, unknown>,
      opts?: { query?: string; sessionId?: string },
    ) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}${opts?.query ?? ''}`,
        headers: {
          ...hub.adminHeaders,
          'x-pier-mcp-session-id': opts?.sessionId ?? captainSessionId,
        },
        payload,
      });

    // --- A. Verify captain_matters_overview breaks 8-item cap, supports pagination & hierarchy ---
    const candRes = await callMcp('captain_candidates', {});
    assert.equal(candRes.statusCode, 200, candRes.body);
    assert.ok(
      candRes.json<{ candidates: unknown[] }>().candidates.length <= 8,
      'captain_candidates remains capped at <= 8',
    );

    // Works on read-only MCP access (?access=read)
    const mattersRoRes = await callMcp('captain_matters_overview', {}, { query: '?access=read' });
    assert.equal(mattersRoRes.statusCode, 200, mattersRoRes.body);
    const mattersAll = mattersRoRes.json<CaptainMattersOverviewResponse>();
    assert.equal(mattersAll.total, 15);
    assert.equal(mattersAll.items.length, 15);
    assert.equal(mattersAll.hasMore, false);
    assert.equal(mattersAll.limit, 50);
    assert.equal(mattersAll.offset, 0);

    // Verify zero isolated / muted / archived leakage in default view
    const returnedIds = new Set(mattersAll.items.map((m) => m.matterId));
    assert.equal(returnedIds.size, 15);
    for (const id of all15ActiveIds) {
      assert.ok(returnedIds.has(id), `Expected active matter ${id}`);
    }
    assert.equal(returnedIds.has(isolatedRoot), false);
    assert.equal(returnedIds.has(isolatedChild), false);
    assert.equal(returnedIds.has(mutedRoot), false);
    assert.equal(returnedIds.has(mutedChild), false);
    assert.equal(returnedIds.has(archivedMatter), false);

    // Verify tree depth ordering: first 3 items are depth 0, next 6 depth 1, last 6 depth 2
    assert.deepEqual(
      mattersAll.items.slice(0, 3).map((m) => m.ancestorMatterIds.length),
      [0, 0, 0],
    );
    assert.deepEqual(
      mattersAll.items.slice(3, 9).map((m) => m.ancestorMatterIds.length),
      [1, 1, 1, 1, 1, 1],
    );
    assert.deepEqual(
      mattersAll.items.slice(9, 15).map((m) => m.ancestorMatterIds.length),
      [2, 2, 2, 2, 2, 2],
    );

    // Verify Root A & Root B enriched metadata (hierarchy, leadActivity, inbox & delegation counts)
    const itemRootA = mattersAll.items.find((m) => m.matterId === rootA)!;
    assert.equal(itemRootA.parentMatterId, null);
    assert.equal(itemRootA.childCount, 2);
    assert.equal(itemRootA.activeLeadSessionId, pub(rootLeadA.id));
    assert.equal(itemRootA.leadActivity, 'running');
    assert.ok(itemRootA.activeDelegationCount >= 1);

    const itemRootB = mattersAll.items.find((m) => m.matterId === rootB)!;
    assert.equal(itemRootB.openInboxCount, 1);
    assert.equal(itemRootB.childCount, 2);
    // Root B has openInboxCount=1 -> score 3, so it ranks #1 ahead of Root A (score 2) and Root C (score 1)
    assert.equal(mattersAll.items[0]?.matterId, rootB);

    const itemGrand0 = mattersAll.items.find((m) => m.matterId === grandchildren[0])!;
    assert.equal(itemGrand0.parentMatterId, children[0]);
    assert.deepEqual(itemGrand0.ancestorMatterIds, [children[0], rootA]);
    assert.equal(itemGrand0.childCount, 0);

    // Pagination check across 3 pages of size 5
    const page1 = (
      await callMcp('captain_matters_overview', { limit: 5, offset: 0 })
    ).json<CaptainMattersOverviewResponse>();
    const page2 = (
      await callMcp('captain_matters_overview', { limit: 5, offset: 5 })
    ).json<CaptainMattersOverviewResponse>();
    const page3 = (
      await callMcp('captain_matters_overview', { limit: 5, offset: 10 })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(page1.items.length, 5);
    assert.equal(page1.hasMore, true);
    assert.equal(page2.items.length, 5);
    assert.equal(page2.hasMore, true);
    assert.equal(page3.items.length, 5);
    assert.equal(page3.hasMore, false);
    const pagedUnion = new Set([
      ...page1.items.map((m) => m.matterId),
      ...page2.items.map((m) => m.matterId),
      ...page3.items.map((m) => m.matterId),
    ]);
    assert.equal(pagedUnion.size, 15);

    // Filters: parentMatterId, query, status, includeMuted
    const onlyRootAChildren = (
      await callMcp('captain_matters_overview', { parentMatterId: rootA })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(onlyRootAChildren.total, 2);
    assert.ok(onlyRootAChildren.items.every((m) => m.parentMatterId === rootA));

    const onlyQueryBeta = (
      await callMcp('captain_matters_overview', { query: 'Beta' })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(onlyQueryBeta.total, 1);
    assert.equal(onlyQueryBeta.items[0]?.matterId, rootB);

    const archivedOnly = (
      await callMcp('captain_matters_overview', { status: 'archived' })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(archivedOnly.total, 1);
    assert.equal(archivedOnly.items[0]?.matterId, archivedMatter);

    const withMuted = (
      await callMcp('captain_matters_overview', { includeMuted: true })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(withMuted.total, 17); // 15 active + mutedRoot + mutedChild; isolated still excluded!
    assert.ok(withMuted.items.some((m) => m.matterId === mutedRoot && m.muted === true));
    assert.ok(withMuted.items.some((m) => m.matterId === mutedChild && m.muted === true));
    assert.equal(
      withMuted.items.some((m) => m.matterId === isolatedRoot || m.matterId === isolatedChild),
      false,
    );

    // REST parity check for /overview/matters
    const restMattersRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/overview/matters?captainId=cap-overview&limit=5&offset=0',
      headers: hub.adminHeaders,
    });
    assert.equal(restMattersRes.statusCode, 200, restMattersRes.body);
    assert.equal(restMattersRes.json<CaptainMattersOverviewResponse>().total, 15);
    assert.equal(restMattersRes.json<CaptainMattersOverviewResponse>().hasMore, true);

    // --- B. Verify captain_runtime_overview across local + remote devices ---
    const runtimeRes = await callMcp('captain_runtime_overview', {}, { query: '?access=read' });
    assert.equal(runtimeRes.statusCode, 200, runtimeRes.body);
    const runtime = runtimeRes.json<CaptainRuntimeOverviewResponse>();

    // Summary counts include all states & devices (including idle, excluding captain & isolated!)
    assert.ok(runtime.summary.byState.running >= 2);
    assert.equal(runtime.summary.byState.failed, 1);
    assert.equal(runtime.summary.byState['waiting-approval'], 2);
    assert.equal(runtime.summary.byState['waiting-input'], 1);
    assert.ok(runtime.summary.byState.idle >= 1);
    assert.equal(runtime.summary.openInboxCount, 1);
    assert.ok(runtime.summary.activeDelegationsCount >= 1);

    const deviceIds = runtime.summary.byDevice.map((d) => d.deviceId);
    assert.ok(deviceIds.includes('local'));
    assert.ok(deviceIds.includes('dev-mac-1'));
    assert.ok(deviceIds.includes('dev-linux-2'));

    // Default sessions[] includes failed / waiting-approval / waiting-input / running, excludes idle, captain, isolated
    assert.equal(
      runtime.sessions.some((s) => s.activityState === 'idle'),
      false,
    );
    assert.equal(
      runtime.sessions.some((s) => s.sessionId === captainSessionId),
      false,
    );
    assert.equal(
      runtime.sessions.some((s) => s.sessionId === pub(isolatedLead.id)),
      false,
    );
    // Urgency order: failed session must appear first, with secret/path redacted!
    assert.equal(runtime.sessions[0]?.sessionId, pub(failedSession.id));
    assert.equal(runtime.sessions[0]?.activityState, 'failed');
    assert.equal(runtime.sessions[0]?.lastFailureDetail, 'Execution failed');
    // Remote Mac running session has activeTool preserved
    const macItem = runtime.sessions.find((s) => s.sessionId === remoteRunningId);
    assert.ok(macItem);
    assert.equal(macItem.deviceId, 'dev-mac-1');
    assert.equal(macItem.activeTool, 'run_tests');
    assert.equal(macItem.matterId, rootA);

    // Filter by deviceId
    const linuxOnly = (
      await callMcp('captain_runtime_overview', { deviceId: 'dev-linux-2' })
    ).json<CaptainRuntimeOverviewResponse>();
    assert.equal(linuxOnly.sessions.length, 1);
    assert.equal(linuxOnly.sessions[0]?.sessionId, remoteWaitingId);

    // Filter by states=['idle']
    const idleOnly = (
      await callMcp('captain_runtime_overview', { states: ['idle'], matterId: rootC })
    ).json<CaptainRuntimeOverviewResponse>();
    assert.ok(idleOnly.sessions.length >= 1);
    assert.ok(idleOnly.sessions.every((s) => s.activityState === 'idle' && s.matterId === rootC));

    // REST parity check for /overview/runtime
    const restRuntimeRes = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/overview/runtime?captainId=cap-overview&deviceId=dev-mac-1`,
      headers: hub.adminHeaders,
    });
    assert.equal(restRuntimeRes.statusCode, 200, restRuntimeRes.body);
    assert.equal(
      restRuntimeRes.json<CaptainRuntimeOverviewResponse>().sessions[0]?.sessionId,
      remoteRunningId,
    );

    // --- C. Verify captain_routes_list joins live targetMatterStatus & targetLeadActivity ---
    const r1 = await callMcp('captain_route', {
      action: 'dispatch_existing',
      itemKey: 'ov-route-1',
      matterId: rootA,
      intent: 'SECRET_ROUTE_INTENT_BODY_ALPHA_999',
    });
    assert.equal(r1.statusCode, 200, r1.body);

    const r2 = await callMcp('captain_route', {
      action: 'dispatch_existing',
      itemKey: 'ov-route-2',
      matterId: rootB,
      intent: 'SECRET_ROUTE_INTENT_BODY_BETA_888',
    });
    assert.equal(r2.statusCode, 200, r2.body);

    // Also route to rootC and then isolate rootC to verify isolated historical route is filtered out!
    const r3 = await callMcp('captain_route', {
      action: 'dispatch_existing',
      itemKey: 'ov-route-3',
      matterId: rootC,
      intent: 'Route before isolation',
    });
    assert.equal(r3.statusCode, 200, r3.body);

    const isoCRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-overview/exclusions',
      headers: hub.adminHeaders,
      payload: { matterId: rootC, mode: 'isolate' },
    });
    assert.equal(isoCRes.statusCode, 200, isoCRes.body);

    const routesRes = await callMcp('captain_routes_list', {}, { query: '?access=read' });
    assert.equal(routesRes.statusCode, 200, routesRes.body);
    const routesList = routesRes.json<CaptainRoutesOverviewResponse>();
    assert.equal(routesList.total, 2); // rootC route filtered out after isolation!
    assert.equal(
      routesList.items.some((r) => r.targetMatterId === rootC),
      false,
    );
    const routeToA = routesList.items.find((r) => r.targetMatterId === rootA)!;
    assert.equal(routeToA.state, 'delivered');
    assert.equal(routeToA.targetMatterStatus, 'active');
    assert.equal(routeToA.targetLeadSessionId, pub(rootLeadA.id));
    assert.equal(routeToA.targetLeadActivity, 'running');

    // Pagination & matterId filter on captain_routes_list
    const routePage1 = (
      await callMcp('captain_routes_list', { limit: 1, offset: 0 })
    ).json<CaptainRoutesOverviewResponse>();
    assert.equal(routePage1.items.length, 1);
    assert.equal(routePage1.total, 2);
    assert.equal(routePage1.hasMore, true);

    const routeOnlyB = (
      await callMcp('captain_routes_list', { matterId: rootB, state: 'delivered' })
    ).json<CaptainRoutesOverviewResponse>();
    assert.equal(routeOnlyB.total, 1);
    assert.equal(routeOnlyB.items[0]?.targetMatterId, rootB);

    // REST parity check for /overview/routes
    const restRoutesRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/overview/routes?captainId=cap-overview&state=delivered',
      headers: hub.adminHeaders,
    });
    assert.equal(restRoutesRes.statusCode, 200, restRoutesRes.body);
    assert.equal(restRoutesRes.json<CaptainRoutesOverviewResponse>().total, 2);

    // --- D. Zero sensitive body / secret / path leakage across ALL 3 overview payloads ---
    const combinedJson = JSON.stringify({ mattersAll, runtime, routesList });
    for (const forbidden of [
      'TOP_SECRET_MEMORY_BODY_NEVER_EXPOSE_987654',
      'TOP_SECRET_TRANSCRIPT_BODY_XYZ',
      'SECRET_DELEGATION_FULL_GOAL_BODY_MUST_NOT_LEAK_42',
      'SECRET_ACCEPTANCE_CRITERIA_BODY',
      'SECRET_ROUTE_INTENT_BODY_ALPHA_999',
      'SECRET_ROUTE_INTENT_BODY_BETA_888',
      'sk-testsecret9999999999',
      '/home/demo-user',
    ]) {
      assert.equal(
        combinedJson.includes(forbidden),
        false,
        `Overview payload must not contain sensitive text: ${forbidden}`,
      );
    }

    // --- E. Invalid query parameters return 400 ---
    assert.equal(
      (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/overview/matters?limit=999',
          headers: hub.adminHeaders,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/overview/runtime?states=invalid_state',
          headers: hub.adminHeaders,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await hub.app.inject({
          method: 'GET',
          url: '/api/plugins/captain/overview/routes?state=bad_state',
          headers: hub.adminHeaders,
        })
      ).statusCode,
      400,
    );

    // --- F. Verify CLI subcommands (matters, overview, overview-routes) ---
    const cliCtx = {
      program: new Command(),
      client: () => ({
        async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
          const res = await hub.app.inject({
            method: (init?.method ?? 'GET') as 'GET' | 'POST',
            url: path,
            headers: hub.adminHeaders,
          });
          assert.equal(res.statusCode, 200, res.body);
          return res.json<T>();
        },
      }),
    } as unknown as PierPluginCliContext;

    const runCli = async (argv: string[]): Promise<string> => {
      const rootCmd = new Command();
      const capCmd = rootCmd.command('captain');
      registerCaptainOverviewCli(capCmd, cliCtx);
      const lines: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      };
      try {
        await rootCmd.parseAsync(['node', 'pier', 'captain', ...argv]);
      } finally {
        console.log = origLog;
      }
      return lines.join('\n');
    };

    const mattersJsonOut = JSON.parse(
      await runCli(['matters', '--captain', 'cap-overview', '--limit', '5', '--json']),
    ) as CaptainMattersOverviewResponse;
    assert.equal(mattersJsonOut.total, 10); // rootC + 4 descendants isolated above
    assert.equal(mattersJsonOut.items.length, 5);
    assert.equal(mattersJsonOut.hasMore, true);

    const overviewJsonOut = JSON.parse(
      await runCli(['overview', '--captain', 'cap-overview', '--device', 'dev-mac-1', '--json']),
    ) as CaptainRuntimeOverviewResponse;
    assert.equal(overviewJsonOut.sessions[0]?.sessionId, remoteRunningId);

    const routesJsonOut = JSON.parse(
      await runCli(['overview-routes', '--captain', 'cap-overview', '--json']),
    ) as CaptainRoutesOverviewResponse;
    assert.equal(routesJsonOut.total, 2);

    const textOut = await runCli(['matters', '--captain', 'cap-overview', '--limit', '3']);
    assert.ok(textOut.includes('Matters: 3/'));
  } finally {
    await hub.close();
    await pglite?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function runOverviewSecurityAndAclSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-ov-acl-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  const adapter = new OverviewTestAdapter();

  const leadA = adapter.addSession('Tenant A Lead', dir);
  const leadB = adapter.addSession('Tenant B Lead', dir);
  const leadShared = adapter.addSession('Shared Team Lead', dir);
  const capARetired = adapter.addSession('Cap A Gen 1', dir);
  const capAActive = adapter.addSession('Cap A Gen 2', dir);
  const capBActive = adapter.addSession('Cap B Gen 1', dir);

  const sessionOwner = new Map<string, string>();
  let revokeSharedB = false;

  const sourcePrefix = runtimeSourcePrefix('codex', V2_TEST_SOURCE);
  const capASession = `${sourcePrefix}.${capAActive.id}`;
  const capARetiredSession = `${sourcePrefix}.${capARetired.id}`;
  const capBSession = `${sourcePrefix}.${capBActive.id}`;
  sessionOwner.set(capASession, 'user-a');
  sessionOwner.set(capARetiredSession, 'user-a');
  sessionOwner.set(capBSession, 'user-b');

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer tok-a') return { id: 'user-a', role: 'user' };
      if (req.headers.authorization === 'Bearer tok-b') return { id: 'user-b', role: 'user' };
      return undefined;
    },
    async authorizeSession(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      const owner = sessionOwner.get(ctx.sessionId);
      if (owner === principal.id) return true;
      if (owner === 'shared-b' && principal.id === 'user-b') return !revokeSharedB;
      return false;
    },
    async authorizeResource(principal, _action, ctx) {
      if (principal.role === 'admin') return true;
      if (ctx.resourceType === 'device' || ctx.pluginId === 'captain') return true;
      if (ctx.pluginId === 'matters') {
        if (ctx.ownerId === principal.id) return true;
        if (ctx.scopeKey === 'shared-b' && principal.id === 'user-b') return !revokeSharedB;
        return false;
      }
      return false;
    },
  };

  const devTenantA = randomUUID();
  const devTenantB = randomUUID();
  const hub = await startOverviewHub({
    dir,
    adapter,
    pglite,
    policy,
    enrollDevices: [
      { id: devTenantA, name: 'Tenant A Box', token: 'tok-dev-a-12345678', ownerId: 'user-a' },
      { id: devTenantB, name: 'Tenant B Box', token: 'tok-dev-b-12345678', ownerId: 'user-b' },
    ],
    async beforeStart({ workspaceId }) {
      const seedStore: CaptainStore = pglite
        ? new PostgresCaptainStore(createPgliteContext(pglite))
        : new SqliteCaptainStore(dir);
      if (seedStore.init) await seedStore.init();

      await seedStore.createCaptain({
        workspaceId,
        ownerId: 'user-a',
        id: 'cap-a',
        name: 'Captain A',
        agent: 'codex',
        cwd: dir,
        sessionId: capASession,
        generation: 2,
      });
      await seedStore.createGeneration({
        captainId: 'cap-a',
        generation: 1,
        createRequestId: randomUUID(),
        sessionId: capARetiredSession,
        state: 'retired',
      });
      await seedStore.createGeneration({
        captainId: 'cap-a',
        generation: 2,
        createRequestId: randomUUID(),
        sessionId: capASession,
        state: 'active',
      });
      await seedStore.saveSubject('cap-a', { id: 'user-a', role: 'user' });

      await seedStore.createCaptain({
        workspaceId,
        ownerId: 'user-b',
        id: 'cap-b',
        name: 'Captain B',
        agent: 'codex',
        cwd: dir,
        sessionId: capBSession,
        generation: 1,
      });
      await seedStore.createGeneration({
        captainId: 'cap-b',
        generation: 1,
        createRequestId: randomUUID(),
        sessionId: capBSession,
        state: 'active',
      });
      await seedStore.saveSubject('cap-b', { id: 'user-b', role: 'user' });
      await seedStore.close();
    },
  });

  try {
    const headersA = { authorization: 'Bearer tok-a' };
    const headersB = { authorization: 'Bearer tok-b' };
    const aclCatalog = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/sessions',
        headers: hub.adminHeaders,
      })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubA = aclCatalog.find((s) => s.nativeId === leadA.id)!.id;
    const pubB = aclCatalog.find((s) => s.nativeId === leadB.id)!.id;
    const pubShared = aclCatalog.find((s) => s.nativeId === leadShared.id)!.id;
    sessionOwner.set(pubA, 'user-a');
    sessionOwner.set(pubB, 'user-b');
    sessionOwner.set(pubShared, 'shared-b');
    hub.pierService.sessionDeviceOverrides.set(pubA, {
      id: devTenantA,
      name: 'Tenant A Box',
      online: true,
    });
    hub.pierService.sessionDeviceOverrides.set(pubB, {
      id: devTenantB,
      name: 'Tenant B Box',
      online: true,
    });
    hub.pierService.sessionDeviceOverrides.set(pubShared, {
      id: devTenantB,
      name: 'Tenant B Box',
      online: true,
    });

    const matterARes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersA,
      payload: { title: 'Tenant A Confidential', summary: 'A only', coordinatorSessionId: pubA },
    });
    assert.equal(matterARes.statusCode, 200, matterARes.body);
    const matterAId = matterARes.json<{ matter: { id: string } }>().matter.id;

    const matterBRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: headersB,
      payload: { title: 'Tenant B Workspace', summary: 'B only', coordinatorSessionId: pubB },
    });
    assert.equal(matterBRes.statusCode, 200, matterBRes.body);
    const matterBId = matterBRes.json<{ matter: { id: string } }>().matter.id;

    const matterSharedRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: hub.adminHeaders,
      payload: {
        title: 'Shared Team Matter',
        ownerId: 'team-ops',
        scopeKey: 'shared-b',
      },
    });
    assert.equal(matterSharedRes.statusCode, 200, matterSharedRes.body);
    const matterSharedId = matterSharedRes.json<{ id: string }>().id;
    const assignSharedRes = await hub.app.inject({
      method: 'POST',
      url: `/api/matters/${matterSharedId}/sessions`,
      headers: hub.adminHeaders,
      payload: { sessionId: pubShared, role: 'coordinator' },
    });
    assert.equal(assignSharedRes.statusCode, 200, assignSharedRes.body);

    const invokeAs = (
      toolName: string,
      payload: Record<string, unknown>,
      callerSessionId?: string,
    ) =>
      hub.app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}`,
        headers: {
          ...hub.adminHeaders,
          ...(callerSessionId !== undefined && { 'x-pier-mcp-session-id': callerSessionId }),
        },
        payload,
      });

    // Seed 1 route for A and 1 route for B
    const routeARes = await invokeAs(
      'captain_route',
      { action: 'dispatch_existing', itemKey: 'acl-a', matterId: matterAId, intent: 'Task A' },
      capASession,
    );
    assert.equal(routeARes.statusCode, 200, routeARes.body);
    const routeBRes = await invokeAs(
      'captain_route',
      { action: 'dispatch_existing', itemKey: 'acl-b', matterId: matterBId, intent: 'Task B' },
      capBSession,
    );
    assert.equal(routeBRes.statusCode, 200, routeBRes.body);
    const routeSharedRes = await invokeAs(
      'captain_route',
      {
        action: 'dispatch_existing',
        itemKey: 'acl-shared',
        matterId: matterSharedId,
        intent: 'Task Shared',
      },
      capBSession,
    );
    assert.equal(routeSharedRes.statusCode, 200, routeSharedRes.body);

    // Now mark tenant leads as running so default runtime overview surfaces them
    adapter.setRunning(leadA.id, 'tenant_a_tool');
    adapter.setRunning(leadB.id, 'tenant_b_tool');
    adapter.setRunning(leadShared.id, 'shared_tool');
    const aclRefresh = await hub.app.inject({
      method: 'POST',
      url: '/api/sessions/refresh',
      headers: hub.adminHeaders,
    });
    assert.equal(aclRefresh.statusCode, 200, aclRefresh.body);

    // 1. Missing callerSessionId -> 403; Non-captain session -> 403; Retired gen -> 409
    for (const tool of [
      'captain_matters_overview',
      'captain_runtime_overview',
      'captain_routes_list',
    ]) {
      assert.equal((await invokeAs(tool, {})).statusCode, 403);
      assert.equal((await invokeAs(tool, {}, pubA)).statusCode, 403);
      assert.equal((await invokeAs(tool, {}, capARetiredSession)).statusCode, 409);
    }

    // 2. Cross-tenant isolation (MCP): B sees B + shared (0 of A); A sees only A (0 of B/shared)
    const bMatters = (
      await invokeAs('captain_matters_overview', {}, capBSession)
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(bMatters.total, 2);
    assert.equal(
      bMatters.items.some((m) => m.matterId === matterAId),
      false,
    );

    const aMatters = (
      await invokeAs('captain_matters_overview', {}, capASession)
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(aMatters.total, 1);
    assert.equal(aMatters.items[0]?.matterId, matterAId);

    const bRuntime = (
      await invokeAs('captain_runtime_overview', {}, capBSession)
    ).json<CaptainRuntimeOverviewResponse>();
    assert.equal(bRuntime.sessions.length, 2);
    assert.equal(
      bRuntime.sessions.some((s) => s.sessionId === pubA),
      false,
    );

    const bRoutes = (
      await invokeAs('captain_routes_list', {}, capBSession)
    ).json<CaptainRoutesOverviewResponse>();
    assert.equal(bRoutes.total, 2);
    assert.equal(
      bRoutes.items.some((r) => r.targetMatterId === matterAId),
      false,
    );

    // 3. Cross-tenant isolation (REST): B cannot query cap-a (404) and sees B + shared (0 of A)
    for (const endpoint of ['matters', 'runtime', 'routes']) {
      const crossRes = await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/overview/${endpoint}?captainId=cap-a`,
        headers: headersB,
      });
      assert.equal(crossRes.statusCode, 404);
    }

    const restBMatters = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/overview/matters',
        headers: headersB,
      })
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(restBMatters.total, 2);

    // 4. Dynamic ACL revocation on shared-b -> shared matter/session/route immediately disappear on MCP & REST
    revokeSharedB = true;
    const bMattersRevoked = (
      await invokeAs('captain_matters_overview', {}, capBSession)
    ).json<CaptainMattersOverviewResponse>();
    assert.equal(bMattersRevoked.total, 1);
    assert.equal(bMattersRevoked.items[0]?.matterId, matterBId);

    const bRuntimeRevoked = (
      await invokeAs('captain_runtime_overview', {}, capBSession)
    ).json<CaptainRuntimeOverviewResponse>();
    assert.equal(bRuntimeRevoked.sessions.length, 1);
    assert.equal(bRuntimeRevoked.sessions[0]?.sessionId, pubB);

    const bRoutesRevoked = (
      await invokeAs('captain_routes_list', {}, capBSession)
    ).json<CaptainRoutesOverviewResponse>();
    assert.equal(bRoutesRevoked.total, 1);
    assert.equal(bRoutesRevoked.items[0]?.targetMatterId, matterBId);

    const restBRuntimeRevoked = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/overview/runtime',
        headers: headersB,
      })
    ).json<CaptainRuntimeOverviewResponse>();
    assert.equal(restBRuntimeRevoked.sessions.length, 1);
    assert.equal(restBRuntimeRevoked.sessions[0]?.sessionId, pubB);

    // 5. Isolation on User A hides A's matter, session, and historical route
    const isoARes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/cap-a/exclusions',
      headers: headersA,
      payload: { matterId: matterAId, mode: 'isolate' },
    });
    assert.equal(isoARes.statusCode, 200, isoARes.body);

    assert.equal(
      (
        await invokeAs('captain_matters_overview', { includeMuted: true }, capASession)
      ).json<CaptainMattersOverviewResponse>().total,
      0,
    );
    assert.equal(
      (
        await invokeAs('captain_runtime_overview', {}, capASession)
      ).json<CaptainRuntimeOverviewResponse>().sessions.length,
      0,
    );
    assert.equal(
      (await invokeAs('captain_routes_list', {}, capASession)).json<CaptainRoutesOverviewResponse>()
        .total,
      0,
    );
  } finally {
    await hub.close();
    await pglite?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Captain situational overview (15 nested matters, pagination, cross-device runtime, routes, CLI) — SQLite', async () => {
  await runOverviewCoreSuite('sqlite');
});

test('Captain situational overview (15 nested matters, pagination, cross-device runtime, routes, CLI) — PGlite', async () => {
  await runOverviewCoreSuite('postgres');
});

test('Captain situational overview security, owner ACL, isolation & dynamic revocation — SQLite', async () => {
  await runOverviewSecurityAndAclSuite('sqlite');
});

test('Captain situational overview security, owner ACL, isolation & dynamic revocation — PGlite', async () => {
  await runOverviewSecurityAndAclSuite('postgres');
});
