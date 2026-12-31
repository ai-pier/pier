import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Receipt } from '../../../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPrincipal,
  PluginSubject,
  TrustedCallerSession,
} from '../../../packages/core/src/plugin.ts';
import type { HubAuthPolicy } from '../../../apps/daemon/src/hub-policy.ts';
import type { SessionMcpCredentials } from '../../../apps/daemon/src/storage/session-mcp-credentials.ts';
import { CaptainEventPublisher } from '../src/events.ts';
import { captureRecoverableSubject, resolveOwnerId } from '../src/identity.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainBootstrapResponse,
  type CaptainChoiceRecord,
  type CaptainRouteRecord,
  type CaptainStore,
} from '../src/index.ts';
import { CaptainInstanceService } from '../src/service-captains.ts';
import { CaptainInboxService } from '../src/service-inbox.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  startCaptainV2Hub,
} from './helpers.ts';

function makeMinimalHost(overrides: Partial<PierPluginServerHost>): PierPluginServerHost {
  return {
    stateDir: tmpdir(),
    options: {},
    workspace: () => ({ id: 'ws-unit', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    requestAs: async () => {
      throw new Error('unexpected requestAs');
    },
    watchEvents: () => () => {},
    registerAgentTool: () => {},
    registerRoutes: () => {},
    registerWebSocket: () => ({ revoke: () => 0, close: () => {}, activeCount: () => 0 }),
    issueStreamTicket: () => ({ ticket: 't', expiresAt: new Date().toISOString(), ttlMs: 30_000 }),
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('unsupported');
    },
    openDeviceStream: async () => {
      throw new Error('unsupported');
    },
    getRequestPrincipal: () => undefined,
    getTrustedCallerSession: () => undefined,
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [
      {
        agent: 'codex',
        label: 'Codex',
        rootDir: tmpdir(),
        sourcePrefix: 'codex.',
        identityNamespace: 'codex',
      },
    ],
    registerAttentionProvider: () => {},
    emitPluginEvent: () => {},
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor: () => {},
    registerSendPromptContributor: () => {},
    notifyWorkspaceChange: () => {},
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async () => {
      throw new Error('unsupported');
    },
    readSessionConfiguration: async () => {
      throw new Error('unsupported');
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'n1' }),
    createSession: async () => ({ nativeId: 'n1', sessionId: 'codex.s1', turnId: 't1' }),
    log: () => {},
    ...overrides,
  };
}

test('P0-2: identity helpers fail closed on missing principal or trusted MCP caller', () => {
  const reqObj = {};
  const bareHost = makeMinimalHost({});
  assert.throws(
    () => resolveOwnerId(bareHost, reqObj),
    (err: unknown) => err instanceof PierError && err.status === 403,
  );
  assert.throws(
    () => captureRecoverableSubject(bareHost, reqObj),
    (err: unknown) => err instanceof PierError && err.status === 403,
  );

  const trusted: TrustedCallerSession = {
    requestId: randomUUID(),
    sessionId: 'codex.cap-1',
    restrictedPluginId: 'captain',
    access: 'read-write',
  };
  const trustedHost = makeMinimalHost({
    getTrustedCallerSession: () => trusted,
    getRequestPrincipal: (): PluginPrincipal => ({ id: 'admin', role: 'admin' }),
    captureSubject: (): PluginSubject => ({ id: 'admin', role: 'admin' }),
  });
  assert.throws(
    () => resolveOwnerId(trustedHost, reqObj),
    (err: unknown) => err instanceof PierError && err.status === 403,
  );
  assert.throws(
    () => captureRecoverableSubject(trustedHost, reqObj),
    (err: unknown) => err instanceof PierError && err.status === 403,
  );
});

test('P0-2: restricted Captain MCP credential gets 403 on all /api/plugins/captain/* routes while agent tools remain functional', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-p0-2-'));
  const adapter = new TriageTestAdapter();
  const lead = adapter.addSession('主控会话', dir);
  const hub = await startCaptainV2Hub({ dir, adapter });

  try {
    const catalog = (
      await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const leadPubId = catalog.find((s) => s.nativeId === lead.id)!.id;

    const matterRes = await hub.app.inject({
      method: 'POST',
      url: '/api/matters/bootstrap',
      headers: hub.adminHeaders,
      payload: { title: 'P0-2 校验事项', summary: '安全边界验证', coordinatorSessionId: leadPubId },
    });
    assert.equal(matterRes.statusCode, 200, matterRes.body);
    const matterId = (matterRes.json() as { matter: { id: string } }).matter.id;

    const startReqId = randomUUID();
    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-p0-2',
        name: '隔离船长',
        agent: 'codex',
        cwd: dir,
        requestId: startReqId,
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);

    const creds = hub.journal.sessionCredentials as SessionMcpCredentials;
    const wrapped = creds.wrap(V2_TEST_SOURCE, {
      access: () => 'read-write',
      servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
      remember: () => {},
    });
    const capCred = wrapped.servers('read-write', { requestId: startReqId }).pier_sessions?.env
      ?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(capCred, 'restricted MCP session credential must be issued');
    const mcpHeaders = { 'x-pier-mcp-session-credential': capCred };

    // Every /api/plugins/captain/* HTTP endpoint MUST reject restricted MCP credentials with 403.
    const blockedRequests: Array<{
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: 'GET', url: '/api/plugins/captain/status' },
      { method: 'GET', url: '/api/plugins/captain/bootstrap' },
      { method: 'GET', url: '/api/plugins/captain/captains' },
      {
        method: 'POST',
        url: '/api/plugins/captain/captains/start',
        payload: { id: 'cap-evil', agent: 'codex', cwd: dir },
      },
      {
        method: 'POST',
        url: '/api/plugins/captain/captains/cap-p0-2/messages',
        payload: { text: 'forged admin human turn' },
      },
      {
        method: 'PATCH',
        url: '/api/plugins/captain/captains/cap-p0-2',
        payload: { name: 'hijacked' },
      },
      { method: 'DELETE', url: '/api/plugins/captain/captains/cap-p0-2' },
      {
        method: 'POST',
        url: '/api/plugins/captain/captains/cap-p0-2/exclusions',
        payload: { matterId, mode: 'unisolate' },
      },
      { method: 'GET', url: '/api/plugins/captain/routes' },
      { method: 'GET', url: '/api/plugins/captain/choices' },
      { method: 'GET', url: '/api/plugins/captain/inbox' },
      { method: 'GET', url: '/api/plugins/captain/policies' },
      { method: 'GET', url: '/api/plugins/captain/projection' },
    ];

    for (const reqSpec of blockedRequests) {
      const res = await hub.app.inject({
        method: reqSpec.method,
        url: reqSpec.url,
        headers: mcpHeaders,
        ...(reqSpec.payload !== undefined && { payload: reqSpec.payload }),
      });
      assert.equal(
        res.statusCode,
        403,
        `${reqSpec.method} ${reqSpec.url} must return 403 for restricted MCP credential, got ${res.statusCode}: ${res.body}`,
      );
    }

    // Legitimate Captain agent tool calls via /api/agent/tools/* continue to work cleanly.
    const candidatesRes = await hub.app.inject({
      method: 'POST',
      url: '/api/agent/tools/captain_candidates',
      headers: mcpHeaders,
      payload: {},
    });
    assert.equal(candidatesRes.statusCode, 200, candidatesRes.body);
    const candidatesBody = candidatesRes.json<{
      result?: { candidates?: Array<{ matterId: string }> };
      candidates?: Array<{ matterId: string }>;
    }>();
    const list = candidatesBody.result?.candidates ?? candidatesBody.candidates ?? [];
    assert.ok(list.some((c) => c.matterId === matterId));
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-5: startCaptain rejects path traversal IDs with 0 mkdir and 0 DB writes, and rolls back on auth/createSession failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-p1-5-'));
  const pwnTarget = resolve(dir, 'plugins', 'captain', 'workspaces', '../../../pwn-p1-5-check');
  const adapter = new TriageTestAdapter();
  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer user-tok') {
        return { id: 'user-p1-5', role: 'user' };
      }
      return undefined;
    },
    async authorizeSession(principal) {
      return principal.role === 'admin';
    },
    async authorizeResource(principal, _action, ctx) {
      return principal.role === 'admin' || ctx.pluginId === 'captain';
    },
  };
  const hub = await startCaptainV2Hub({ dir, adapter, policy });

  try {
    const userHeaders = { authorization: 'Bearer user-tok' };
    const invalidIds = ['../../../tmp/pwn', '../../../pwn-p1-5-check', 'a/b', '..hidden', '-bad'];

    // 1. Both admin and regular user are rejected with 400; 0 mkdir and 0 DB writes.
    for (const headers of [hub.adminHeaders, userHeaders]) {
      for (const badId of invalidIds) {
        const res = await hub.app.inject({
          method: 'POST',
          url: '/api/plugins/captain/captains/start',
          headers,
          payload: { id: badId, name: 'Traversal', agent: 'codex' },
        });
        assert.equal(res.statusCode, 400, `Expected 400 for id=${badId}, got ${res.statusCode}`);
      }
    }
    assert.equal(existsSync(pwnTarget), false, 'Traversal target directory must NEVER be created');
    assert.equal(existsSync('/tmp/pwn'), false, '/tmp/pwn must NEVER be created');

    // 2. Valid ID submitted by unauthorized role: 'user' -> 403, ZERO workspace mkdir, ZERO zombie DB rows.
    const deniedUserRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: userHeaders,
      payload: { id: 'cap-user-no-zombie', name: '无权船长', agent: 'codex' },
    });
    assert.equal(deniedUserRes.statusCode, 403, deniedUserRes.body);
    assert.equal(
      existsSync(join(dir, 'plugins', 'captain', 'workspaces', 'cap-user-no-zombie')),
      false,
      'Unauthorized startCaptain must NOT mkdir default workspace',
    );

    const listUser = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers: userHeaders,
    });
    assert.equal((listUser.json() as { captains: unknown[] }).captains.length, 0);

    const listAdmin = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/captains',
      headers: hub.adminHeaders,
    });
    assert.equal((listAdmin.json() as { captains: unknown[] }).captains.length, 0);

    // 3. Direct service-level check: createSession throwing rolls back default dir & writes 0 DB rows.
    const store = new SqliteCaptainStore(dir);
    try {
      const failingHost = makeMinimalHost({
        stateDir: dir,
        getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
        captureSubject: () => ({ id: 'admin', role: 'admin' }),
        createSession: async () => {
          throw new PierError('runtime_down', 'simulated runtime crash', 502);
        },
      });
      const svc = new CaptainInstanceService(failingHost, store);
      await assert.rejects(
        () => svc.startCaptain({}, { id: 'cap-fail-rollback', agent: 'codex' }),
        (err: unknown) => err instanceof PierError && err.code === 'runtime_down',
      );
      assert.equal(
        existsSync(join(dir, 'plugins', 'captain', 'workspaces', 'cap-fail-rollback')),
        false,
        'Workspace dir created before failed createSession must be cleaned up',
      );
      assert.equal(store.getCaptainById('cap-fail-rollback'), undefined);
      assert.equal(store.listGenerations('cap-fail-rollback').length, 0);
    } finally {
      store.close();
    }
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runInboxClaimRecoverySuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-p1-6-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const store: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await store.init?.();

  try {
    const wsId = 'ws-p1-6';
    const ownerId = 'admin';
    const cap = await store.createCaptain({
      workspaceId: wsId,
      ownerId,
      id: 'cap-p1-6',
      name: '恢复测试船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.cap-p1-6',
    });

    // 1. Store-level CAS unlock symmetry
    const { item: storeItem } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-cas',
      matterTitle: 'CAS Matter',
      sessionId: 'codex.lead-cas',
      sourceTurnId: 't-cas',
      bucket: 'action_needed',
      priority: 'high',
      summary: 'Confirm CAS unlock?',
    });
    const reqLock = randomUUID();
    const locked = await store.claimInboxReply(storeItem.id, cap.id, storeItem.version, reqLock);
    assert.ok(locked);
    assert.equal(locked.replyRequestId, reqLock);
    // Mismatched requestId or stale version must NOT unlock.
    assert.equal(
      await store.releaseInboxReplyClaim(storeItem.id, cap.id, locked.version, randomUUID()),
      undefined,
    );
    assert.equal(
      await store.releaseInboxReplyClaim(storeItem.id, cap.id, storeItem.version, reqLock),
      undefined,
    );
    const unlocked = await store.releaseInboxReplyClaim(
      storeItem.id,
      cap.id,
      locked.version,
      reqLock,
    );
    assert.ok(unlocked);
    assert.equal(unlocked.replyRequestId, undefined);
    const reclaimed = await store.claimInboxReply(
      storeItem.id,
      cap.id,
      unlocked.version,
      randomUUID(),
    );
    assert.ok(reclaimed, 'Next claim with a fresh requestId must succeed after CAS unlock');

    // 2. Service-level: host.requestAs throws & readOperation confirms NOT delivered -> auto-unlocks and retries cleanly!
    const opByReqId = new Map<string, PluginOperationRecord>();
    let failNextRequestAs: 'none' | 'not_delivered' | 'delivered_after_throw' | 'in_flight' =
      'not_delivered';
    let deliveredCount = 0;
    const dispatchEntered = createSignal();
    const resumeDispatch = createSignal();
    const firstRequestId = randomUUID();
    let dispatchEntries = 0;
    const rejectedId = randomUUID();
    const unknownId = randomUUID();
    const receiptRecorded = createSignal();
    const returnReceipt = createSignal();

    const host = makeMinimalHost({
      stateDir: dir,
      workspace: () => ({ id: wsId, role: 'hub' }),
      getRequestPrincipal: () => ({ id: ownerId, role: 'admin' }),
      captureSubject: () => ({ id: ownerId, role: 'admin' }),
      authorizeSession: async () => true,
      readOperation: async (reqId) => opByReqId.get(reqId),
      requestAs: async <T>(_subject: PluginSubject, input: { payload?: unknown }): Promise<T> => {
        const payload = input.payload as { requestId: string; text: string };
        if (payload.requestId === rejectedId)
          throw new PierError('invalid_request', 'rejected', 400);
        if (payload.requestId === unknownId)
          throw new PierError('timeout', 'unknown delivery', 504);
        if (payload.requestId === firstRequestId && ++dispatchEntries === 1) {
          dispatchEntered.resolve();
          await resumeDispatch.promise;
        }
        if (failNextRequestAs === 'not_delivered') {
          opByReqId.set(payload.requestId, {
            requestId: payload.requestId,
            sessionId: 'codex.lead-1',
            state: 'failed',
          });
          throw new PierError('transient_upstream_error', 'transient failure', 502);
        }
        if (failNextRequestAs === 'delivered_after_throw') {
          deliveredCount += 1;
          const receipt: Receipt = {
            nativeId: 'lead-1',
            sessionId: 'codex.lead-1',
            turnId: `turn-recovered-${deliveredCount}`,
          };
          opByReqId.set(payload.requestId, {
            requestId: payload.requestId,
            sessionId: 'codex.lead-1',
            state: 'completed',
            receipt,
          });
          throw new PierError('response_lost', 'connection reset after send', 502);
        }
        if (failNextRequestAs === 'in_flight') {
          opByReqId.set(payload.requestId, {
            requestId: payload.requestId,
            sessionId: 'codex.lead-1',
            state: 'submitted',
          });
          throw new PierError('timeout', 'request timed out while submitted', 504);
        }
        deliveredCount += 1;
        const receipt: Receipt = {
          nativeId: 'lead-1',
          sessionId: 'codex.lead-1',
          turnId: `turn-ok-${deliveredCount}`,
        };
        opByReqId.set(payload.requestId, {
          requestId: payload.requestId,
          sessionId: 'codex.lead-1',
          state: 'completed',
          receipt,
        });
        if (payload.requestId === firstRequestId && dispatchEntries === 1) {
          receiptRecorded.resolve();
          await returnReceipt.promise;
        }
        return receipt as T;
      },
    });

    const events = new CaptainEventPublisher(host, store);
    const inboxSvc = new CaptainInboxService({ host, store, events });
    const fakeReq = {};

    // Case A: transient failure (not delivered) -> unlocked -> retry with brand-new requestId succeeds (no 409 deadlock!)
    const { item: itemA } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-a',
      matterTitle: 'Matter A',
      sessionId: 'codex.lead-1',
      sourceTurnId: 't-a',
      bucket: 'action_needed',
      priority: 'high',
      question: 'Proceed with release?',
      summary: 'Proceed with release?',
    });

    failNextRequestAs = 'not_delivered';
    await assert.rejects(
      () =>
        inboxSvc.decideItem(fakeReq, itemA.id, { replyText: '批准发布', requestId: randomUUID() }),
      (err: unknown) => err instanceof PierError && err.code === 'transient_upstream_error',
    );
    const afterFail = await store.getInboxItem(itemA.id);
    assert.equal(afterFail?.state, 'open');
    assert.equal(
      afterFail?.replyRequestId,
      undefined,
      'Failed non-delivered claim must be unlocked',
    );

    failNextRequestAs = 'none';
    const retryOk = await inboxSvc.decideItem(fakeReq, itemA.id, {
      replyText: '批准发布',
      requestId: randomUUID(),
    });
    assert.equal(retryOk.item.state, 'replied');
    assert.equal(deliveredCount, 1);

    // Case B: requestAs threw AFTER actual delivery completed -> idempotently advances to 'replied' without re-sending!
    const { item: itemB } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-b',
      matterTitle: 'Matter B',
      sessionId: 'codex.lead-1',
      sourceTurnId: 't-b',
      bucket: 'action_needed',
      priority: 'high',
      summary: 'Approve config?',
    });

    failNextRequestAs = 'delivered_after_throw';
    const reconciledRes = await inboxSvc.replyToItem(fakeReq, itemB.id, {
      text: '确认配置',
      expectedVersion: itemB.version,
      requestId: randomUUID(),
    });
    assert.equal(reconciledRes.item.state, 'replied');
    assert.equal((await store.getInboxItem(itemB.id))?.state, 'replied');
    assert.equal(deliveredCount, 2);

    // Case C: submitted/in-flight stays locked while uncertain, then self-heals once op fails.
    const { item: itemC } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-c',
      matterTitle: 'Matter C',
      sessionId: 'codex.lead-1',
      sourceTurnId: 't-c',
      bucket: 'action_needed',
      priority: 'high',
      summary: 'Approve migration?',
    });
    const reqC1 = randomUUID();
    failNextRequestAs = 'in_flight';
    await assert.rejects(
      () => inboxSvc.decideItem(fakeReq, itemC.id, { replyText: '执行迁移', requestId: reqC1 }),
      (err: unknown) => err instanceof PierError && err.code === 'timeout',
    );
    assert.equal((await store.getInboxItem(itemC.id))?.replyRequestId, reqC1);
    // While still submitted, a competing requestId gets 409 (no duplicate send).
    await assert.rejects(
      () =>
        inboxSvc.decideItem(fakeReq, itemC.id, { replyText: '执行迁移', requestId: randomUUID() }),
      (err: unknown) => err instanceof PierError && err.status === 409,
    );
    // Once journal transitions reqC1 to 'failed', next attempt self-heals and delivers cleanly!
    opByReqId.set(reqC1, { requestId: reqC1, sessionId: 'codex.lead-1', state: 'failed' });
    failNextRequestAs = 'none';
    const healed = await inboxSvc.decideItem(fakeReq, itemC.id, {
      replyText: '执行迁移',
      requestId: randomUUID(),
    });
    assert.equal(healed.item.state, 'replied');
    assert.equal(deliveredCount, 3);

    // Pause A after the durable claim, before the daemon has registered an operation.
    // A fresh service must not take the claim, even with the same request ID.
    const { item: concurrent } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-concurrent',
      matterTitle: 'Concurrent decisions',
      sessionId: 'codex.lead-1',
      sourceTurnId: 't-concurrent',
      bucket: 'action_needed',
      priority: 'high',
      summary: 'Approve migration?',
    });
    await assert.rejects(
      inboxSvc.decideItem(fakeReq, concurrent.id, { replyText: '测试拒绝', requestId: rejectedId }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_request',
    );
    assert.equal((await store.getInboxItem(concurrent.id))?.replyRequestId, undefined);
    const first = inboxSvc.decideItem(fakeReq, concurrent.id, {
      replyText: '同意',
      requestId: firstRequestId,
    });
    await Promise.race([dispatchEntered.promise, first]);
    const competing = new CaptainInboxService({ host, store, events });
    try {
      const held = await store.getInboxItem(concurrent.id);
      assert.ok(held);
      assert.equal(held.replyRequestId, firstRequestId);
      for (const requestId of [randomUUID(), firstRequestId]) {
        await assert.rejects(
          competing.decideItem(fakeReq, concurrent.id, { replyText: '稍后', requestId }),
          (err: unknown) => err instanceof PierError && err.code === 'version_conflict',
        );
        assert.equal(
          await store.claimInboxReply(held.id, cap.id, held.version, requestId),
          undefined,
        );
      }
      assert.deepEqual(await store.getInboxItem(held.id), held);
      assert.equal(deliveredCount, 3);
      resumeDispatch.resolve();
      await Promise.race([receiptRecorded.promise, first]);
      const reconciled = await competing.decideItem(fakeReq, concurrent.id, {
        replyText: '同意',
        requestId: firstRequestId,
      });
      assert.equal(reconciled.item.state, 'replied');
    } finally {
      resumeDispatch.resolve();
      returnReceipt.resolve();
      await first;
    }
    const confirmed = await store.getInboxItem(concurrent.id);
    assert.equal(confirmed?.state, 'replied');
    assert.equal(confirmed?.replyRequestId, firstRequestId);
    assert.deepEqual((await first).item, confirmed);
    assert.equal(dispatchEntries, 1);
    assert.equal(deliveredCount, 4);

    const { item: uncertain } = await store.createInboxItem({
      id: randomUUID(),
      captainId: cap.id,
      ownerId,
      matterId: 'm-uncertain',
      matterTitle: 'Pending delivery',
      sessionId: 'codex.lead-1',
      sourceTurnId: 't-uncertain',
      bucket: 'action_needed',
      priority: 'high',
      summary: 'Confirm?',
    });
    await assert.rejects(
      inboxSvc.decideItem(fakeReq, uncertain.id, { replyText: '同意', requestId: unknownId }),
      (err: unknown) => err instanceof PierError && err.code === 'timeout',
    );
    await assert.rejects(
      competing.decideItem(fakeReq, uncertain.id, { replyText: '稍后' }),
      (err: unknown) => err instanceof PierError && err.code === 'version_conflict',
    );
    assert.equal((await store.getInboxItem(uncertain.id))?.replyRequestId, unknownId);
    assert.equal(deliveredCount, 4);
  } finally {
    await store.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('P1-6: inbox claim failure recovery & idempotent reconciliation (SQLite)', async () => {
  await runInboxClaimRecoverySuite('sqlite');
});

test('P1-6: inbox claim failure recovery & idempotent reconciliation (PGlite / PostgreSQL)', async () => {
  await runInboxClaimRecoverySuite('postgres');
});

async function runMultiTenantPushdownAndBootstrapChoicesSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-p1-8-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const wsId = hostname();

  // Seed two tenants directly in storage: Tenant A (2 routes + 2 pending choices) and
  // Tenant B (120 newer routes + 120 newer pending choices that would starve global LIMIT 50/100!).
  const seedStore: CaptainStore = pglite
    ? new PostgresCaptainStore(createPgliteContext(pglite))
    : new SqliteCaptainStore(dir);
  await seedStore.init?.();

  const capA = await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'tenant-a',
    id: 'cap-tenant-a',
    name: '租户A船长',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.cap-tenant-a',
  });
  const capA2 = await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'tenant-a',
    id: 'cap-tenant-a-2',
    name: '租户A副船长',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.cap-tenant-a-2',
  });
  const capB = await seedStore.createCaptain({
    workspaceId: wsId,
    ownerId: 'tenant-b',
    id: 'cap-tenant-b',
    name: '租户B船长',
    agent: 'codex',
    cwd: dir,
    sessionId: 'codex.cap-tenant-b',
  });
  await seedStore.saveSubject(capA.id, { id: 'tenant-a', role: 'user' });
  await seedStore.saveSubject(capA2.id, { id: 'tenant-a', role: 'user' });
  await seedStore.saveSubject(capB.id, { id: 'tenant-b', role: 'user' });
  await seedStore.setDefaultCaptain(wsId, 'tenant-a', capA.id);

  // Tenant A creates 2 older routes & 2 older pending choices (one per captain).
  const routeA1 = await seedStore.createRoute({
    id: 'route-a-1',
    captainId: capA.id,
    generation: 1,
    sourceTurnId: 'turn-a-1',
    itemKey: 'k1',
    action: 'ask_user',
    state: 'waiting_user_confirmation',
    intentRef: 'Tenant A primary task',
  });
  const choiceA1 = await seedStore.createChoice({
    id: 'choice-a-1',
    routeId: routeA1.route.id,
    captainId: capA.id,
    sourceTurnId: 'turn-a-1',
    reason: 'ambiguous',
    options: [{ optionId: 'opt-a-create', kind: 'create_matter', label: '新建A事项', title: 'A1' }],
  });

  const routeA2 = await seedStore.createRoute({
    id: 'route-a-2',
    captainId: capA2.id,
    generation: 1,
    sourceTurnId: 'turn-a-2',
    itemKey: 'k2',
    action: 'ask_user',
    state: 'waiting_user_confirmation',
    intentRef: 'Tenant A secondary task',
  });
  const choiceA2 = await seedStore.createChoice({
    id: 'choice-a-2',
    routeId: routeA2.route.id,
    captainId: capA2.id,
    sourceTurnId: 'turn-a-2',
    reason: 'ambiguous',
    options: [
      { optionId: 'opt-a2-create', kind: 'create_matter', label: '新建A2事项', title: 'A2' },
    ],
  });

  // Small pause so Tenant B's created_at timestamps are strictly newer than Tenant A's!
  await new Promise((r) => setTimeout(r, 15));

  // Tenant B floods 120 routes and 120 pending choices (> global LIMIT 50 and > LIMIT 100).
  for (let i = 0; i < 120; i++) {
    const r = await seedStore.createRoute({
      id: `route-b-${i}`,
      captainId: capB.id,
      generation: 1,
      sourceTurnId: `turn-b-${i}`,
      itemKey: `kb-${i}`,
      action: 'ask_user',
      state: 'waiting_user_confirmation',
      intentRef: `Tenant B flood ${i}`,
    });
    await seedStore.createChoice({
      id: `choice-b-${i}`,
      routeId: r.route.id,
      captainId: capB.id,
      sourceTurnId: `turn-b-${i}`,
      reason: 'ambiguous',
      options: [
        { optionId: `opt-b-${i}`, kind: 'create_matter', label: `B-${i}`, title: `B-${i}` },
      ],
    });
  }

  // Verify empty captainIds short-circuit works cleanly in SQLite & PostgreSQL without SQL error.
  assert.deepEqual(await seedStore.listRoutes({ captainIds: [] }), []);
  assert.deepEqual(await seedStore.listChoices({ captainIds: [] }), []);

  // Verify SQL pushdown directly on store
  const storeRoutesA = await seedStore.listRoutes({
    captainIds: [capA.id, capA2.id],
    limit: 50,
  });
  assert.deepEqual(storeRoutesA.map((r) => r.id).sort(), ['route-a-1', 'route-a-2']);
  const storeChoicesA = await seedStore.listChoices({
    captainIds: [capA.id, capA2.id],
    state: 'pending',
  });
  assert.deepEqual(storeChoicesA.map((c) => c.id).sort(), [choiceA1.id, choiceA2.id]);
  await seedStore.close();

  const policy: HubAuthPolicy = {
    async resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer tok-tenant-a') {
        return { id: 'tenant-a', role: 'user' };
      }
      if (req.headers.authorization === 'Bearer tok-tenant-b') {
        return { id: 'tenant-b', role: 'user' };
      }
      return undefined;
    },
    async authorizeSession() {
      return true;
    },
    async authorizeResource() {
      return true;
    },
  };

  const hub = await startCaptainV2Hub({ dir, adapter, pglite, policy });
  try {
    const headersA = { authorization: 'Bearer tok-tenant-a' };

    // P1-8 HTTP routes: Tenant A sees BOTH of its routes despite 120 newer Tenant B routes!
    const routesRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/routes?limit=50',
      headers: headersA,
    });
    assert.equal(routesRes.statusCode, 200, routesRes.body);
    const routesA = (routesRes.json() as { routes: CaptainRouteRecord[] }).routes;
    assert.deepEqual(
      routesA.map((r) => r.id).sort(),
      ['route-a-1', 'route-a-2'],
      'Tenant A routes must not be starved by Tenant B global rows',
    );

    // P1-8 HTTP choices: Tenant A sees BOTH pending choices despite 120 newer Tenant B choices!
    const choicesRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/choices?state=pending',
      headers: headersA,
    });
    assert.equal(choicesRes.statusCode, 200, choicesRes.body);
    const choicesA = (choicesRes.json() as { choices: CaptainChoiceRecord[] }).choices;
    assert.deepEqual(
      choicesA.map((c) => c.id).sort(),
      [choiceA1.id, choiceA2.id],
      'Tenant A choices must not be starved by Tenant B global rows',
    );

    // P1-8 HTTP projection: recentRoutes must not be starved either!
    const projRes = await hub.app.inject({
      method: 'GET',
      url: '/api/plugins/captain/projection',
      headers: headersA,
    });
    assert.equal(projRes.statusCode, 200, projRes.body);
    const projRoutes = (projRes.json() as { recentRoutes: Array<{ id: string }> }).recentRoutes;
    assert.deepEqual(projRoutes.map((r) => r.id).sort(), ['route-a-1', 'route-a-2']);

    // P1-7 Backend /bootstrap: returns pending choices for default captain AND switches cleanly on ?captainId=!
    const bootDefault = (
      await hub.app.inject({
        method: 'GET',
        url: '/api/plugins/captain/bootstrap',
        headers: headersA,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootDefault.captain?.id, capA.id);
    assert.deepEqual(
      bootDefault.choices?.map((c) => c.id),
      [choiceA1.id],
    );

    const bootSecond = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/plugins/captain/bootstrap?captainId=${encodeURIComponent(capA2.id)}`,
        headers: headersA,
      })
    ).json<CaptainBootstrapResponse>();
    assert.equal(bootSecond.captain?.id, capA2.id);
    assert.deepEqual(
      bootSecond.choices?.map((c) => c.id),
      [choiceA2.id],
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('P1-8 & P1-7: multi-tenant WHERE pushdown prevents route/choice starvation and /bootstrap hydrates choices (SQLite)', async () => {
  await runMultiTenantPushdownAndBootstrapChoicesSuite('sqlite');
});

test('P1-8 & P1-7: multi-tenant WHERE pushdown prevents route/choice starvation and /bootstrap hydrates choices (PGlite / PostgreSQL)', async () => {
  await runMultiTenantPushdownAndBootstrapChoicesSuite('postgres');
});
