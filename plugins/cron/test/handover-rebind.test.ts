import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost, SessionSuccessionVerifier } from '@ai-pier/core/plugin';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { makeDirectPluginDb } from '../../../tests/helpers/plugin-db.ts';
import {
  MATTERS_HANDOVER_EVENT_TYPE,
  MATTERS_HANDOVER_PLUGIN_ID,
  parseCoordinatorHandoverEvent,
  registerCronHandoverRebind,
} from '../src/handover-rebind.ts';
import { registerCronServer } from '../src/server.ts';
import { PostgresCronStore } from '../src/store-postgres.ts';

interface LoggedEntry {
  level: string;
  msg: string;
  fields?: Record<string, unknown>;
}

function createEventHost(stateDir: string, extra?: Partial<PierPluginServerHost>) {
  const listeners = new Set<(event: PierEvent) => void>();
  const logs: LoggedEntry[] = [];
  const verifiers: SessionSuccessionVerifier[] = [];
  let workspaceNotifyCount = 0;

  const host: PierPluginServerHost = {
    stateDir,
    options: {},
    workspace: () => ({ id: 'cron-handover-test', role: 'hub' }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => ({ id: 'admin', role: 'admin' }),
    requestAs: async () => {
      throw new Error('unused');
    },
    watchEvents: () => () => {},
    registerAgentTool() {},
    registerRoutes() {},
    registerWebSocket() {
      throw new Error('unused');
    },
    issueStreamTicket() {
      throw new Error('unused');
    },
    consumeStreamTicket() {
      return undefined;
    },
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' }),
    callDevicePlugin: async () => {
      throw new Error('unused');
    },
    openDeviceStream: async () => {
      throw new Error('unused');
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider() {},
    registerSessionSuccessionVerifier(verifier) {
      verifiers.push(verifier);
    },
    emitPluginEvent() {},
    onPluginEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {
      workspaceNotifyCount += 1;
    },
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async () => {
      throw new Error('unused');
    },
    readSessionConfiguration: async () => {
      throw new Error('unused');
    },
    creationCapabilities: () => ({ pierMcp: false }),
    permissionModes: async () => [],
    sendSystemMessage: async () => {
      throw new Error('unused');
    },
    createSession: async () => {
      throw new Error('unused');
    },
    log(level, msg, fields) {
      logs.push({ level, msg, fields });
    },
    ...extra,
  };

  return {
    host,
    listeners,
    logs,
    verifiers,
    get workspaceNotifyCount() {
      return workspaceNotifyCount;
    },
    emitPluginEventToSubscribers(event: PierEvent) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function makeHandoverEvent(overrides: Partial<PierEvent> = {}): PierEvent {
  const defaultPayload = {
    matterId: 'matter-1',
    toSessionId: 'agy-app.new-coord',
    demotedCoordinatorIds: ['agy-app.old-coord'],
    transferredDelegationIds: [],
    transferredCount: 0,
  };
  const payload = 'payload' in overrides ? overrides.payload : defaultPayload;
  const derivedMatterId =
    payload && typeof payload === 'object' && typeof payload.matterId === 'string'
      ? payload.matterId
      : 'matter-1';
  const derivedToSessionId =
    payload && typeof payload === 'object' && typeof payload.toSessionId === 'string'
      ? payload.toSessionId
      : 'agy-app.new-coord';
  return {
    cursor: 1,
    eventId: 'evt-1',
    type: MATTERS_HANDOVER_EVENT_TYPE,
    source: 'plugin',
    pluginId: MATTERS_HANDOVER_PLUGIN_ID,
    agent: MATTERS_HANDOVER_PLUGIN_ID,
    sessionId: derivedToSessionId,
    resourceId: derivedMatterId,
    observedAt: '2026-12-25T00:00:00.000Z',
    payload,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

test('parseCoordinatorHandoverEvent rejects forged sources, non-plugin events, and malformed payloads', () => {
  // Unrelated plugin event -> silently ignored
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        type: 'plugin.matters.delegation.completed',
      }),
    ),
    { kind: 'ignore' },
  );

  // Forged pluginId with matters event type -> rejected
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        pluginId: 'evil-plugin',
      }),
    ),
    { kind: 'rejected', reason: 'untrusted_source' },
  );

  // Forged plugin event with evil prefix -> rejected
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        pluginId: 'evil-plugin',
        type: 'plugin.evil-plugin.matter.coordinator_handed_over',
      }),
    ),
    { kind: 'rejected', reason: 'untrusted_source' },
  );

  // Non-plugin source -> rejected
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        source: 'native',
      }),
    ),
    { kind: 'rejected', reason: 'untrusted_source' },
  );

  // Invalid payloads: empty demoted list, self-handover cycle, missing matterId
  for (const badPayload of [
    undefined,
    {},
    { matterId: '', toSessionId: 'new-1', demotedCoordinatorIds: ['old-1'] },
    { matterId: 'm1', toSessionId: 'new-1', demotedCoordinatorIds: [] },
    { matterId: 'm1', toSessionId: 'same-1', demotedCoordinatorIds: ['same-1'] },
    { matterId: 'm1', toSessionId: 'new-1', demotedCoordinatorIds: ['old-1', 'new-1'] },
    { matterId: 'm1', toSessionId: 'new-1', demotedCoordinatorIds: [123] },
  ]) {
    assert.deepEqual(
      parseCoordinatorHandoverEvent(
        makeHandoverEvent({ payload: badPayload as Record<string, unknown> | undefined }),
      ),
      { kind: 'rejected', reason: 'invalid_payload' },
    );
  }

  // Envelope mismatch: resourceId !== payload.matterId or sessionId !== payload.toSessionId -> rejected
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        resourceId: 'other-matter',
      }),
    ),
    { kind: 'rejected', reason: 'invalid_payload' },
  );
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        sessionId: 'agy-app.other-session',
      }),
    ),
    { kind: 'rejected', reason: 'invalid_payload' },
  );
  assert.deepEqual(
    parseCoordinatorHandoverEvent(
      makeHandoverEvent({
        sessionId: '',
      }),
    ),
    { kind: 'rejected', reason: 'invalid_payload' },
  );

  // Valid event deduplicates demotedCoordinatorIds and extracts ownerId cleanly
  const valid = parseCoordinatorHandoverEvent(
    makeHandoverEvent({
      ownerId: 'alice',
      payload: {
        matterId: 'm1',
        toSessionId: 'new-coord',
        demotedCoordinatorIds: ['old-a', 'old-b', 'old-a'],
      },
    }),
  );
  assert.equal(valid.kind, 'accepted');
  if (valid.kind === 'accepted') {
    assert.equal(valid.data.ownerId, 'alice');
    assert.deepEqual(valid.data.demotedCoordinatorIds, ['old-a', 'old-b']);
  }
});

test('cron server auto-rebinds enabled jobs on matters handover, skips disabled/unrelated jobs, logs safely, and unsubscribes on close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cron-handover-sqlite-'));
  const fixedNow = Date.parse('2026-12-25T01:00:00.000Z');
  const harness = createEventHost(dir);
  const server = await registerCronServer(harness.host, { now: () => fixedNow });

  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(harness.listeners.size, 1, 'cron server should register one onPluginEvent listener');

  const secretPrompt = 'CONFIDENTIAL_PROMPT_MUST_NOT_APPEAR_IN_LOGS';
  const enabledJob1 = await server.engine.createJob({
    name: 'Weekly swim check',
    enabled: true,
    kind: 'cron',
    cron: '0 10 * * 1',
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 'agy-app.old-coord-1',
    prompt: secretPrompt,
  });
  const enabledJob2 = await server.engine.createJob({
    name: 'Secondary old coord check',
    enabled: true,
    kind: 'cron',
    cron: '0 11 * * 1',
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 'agy-app.old-coord-2',
    prompt: secretPrompt,
  });
  const disabledJob = await server.engine.createJob({
    name: 'Archived paused task',
    enabled: false,
    kind: 'cron',
    cron: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 'agy-app.old-coord-1',
    prompt: secretPrompt,
  });
  const otherSessionJob = await server.engine.createJob({
    name: 'Other coordinator job',
    enabled: true,
    kind: 'cron',
    cron: '0 12 * * *',
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 'agy-app.unrelated-session',
    prompt: secretPrompt,
  });
  const newSessionJob = await server.engine.createJob({
    name: 'Spawn fresh job',
    enabled: true,
    kind: 'cron',
    cron: '0 8 * * *',
    timezone: 'Asia/Shanghai',
    targetMode: 'new-session',
    agent: 'codex',
    cwd: dir,
    prompt: secretPrompt,
  });

  const notifyBefore = harness.workspaceNotifyCount;

  // 1. Forged event from another plugin MUST NOT mutate any job
  harness.emitPluginEventToSubscribers(
    makeHandoverEvent({
      eventId: 'evt-forged',
      pluginId: 'fake-matters',
      payload: {
        matterId: 'matter-swim',
        toSessionId: 'agy-app.attacker',
        demotedCoordinatorIds: ['agy-app.old-coord-1'],
      },
    }),
  );
  await flushMicrotasks();
  assert.equal((await server.store.requireJob(enabledJob1.id)).sessionId, 'agy-app.old-coord-1');
  assert.ok(
    harness.logs.some(
      (l) =>
        l.msg === 'pier.cron.handover_event_rejected' && l.fields?.reason === 'untrusted_source',
    ),
  );

  // Verify SessionSuccessionVerifier reports remaining jobs before handover and 0 after rebind
  assert.equal(harness.verifiers.length, 1, 'cron server must register one succession verifier');
  const cronVerifier = harness.verifiers[0]!;
  const beforeChecks = await cronVerifier({
    fromSessionId: 'agy-app.old-coord-1',
    toSessionId: 'agy-app.new-coord',
  });
  assert.equal(beforeChecks.length, 1);
  assert.equal(beforeChecks[0]?.ok, false);
  assert.equal(beforeChecks[0]?.remainingCount, 1);

  // 2. Genuine matters handover rebinds BOTH enabled jobs targeting demoted coordinators
  const handoverEvent = makeHandoverEvent({
    eventId: 'evt-genuine-1',
    payload: {
      matterId: 'matter-swim',
      toSessionId: 'agy-app.new-coord',
      demotedCoordinatorIds: ['agy-app.old-coord-1', 'agy-app.old-coord-2'],
    },
  });
  harness.emitPluginEventToSubscribers(handoverEvent);
  await flushMicrotasks();

  assert.equal((await server.store.requireJob(enabledJob1.id)).sessionId, 'agy-app.new-coord');
  const afterChecks = await cronVerifier({
    fromSessionId: 'agy-app.old-coord-1',
    toSessionId: 'agy-app.new-coord',
  });
  assert.equal(afterChecks.length, 1);
  assert.equal(afterChecks[0]?.ok, true);
  assert.equal(afterChecks[0]?.remainingCount, 0);
  assert.equal((await server.store.requireJob(enabledJob1.id)).enabled, true);
  assert.equal((await server.store.requireJob(enabledJob2.id)).sessionId, 'agy-app.new-coord');
  // Disabled job stays untouched & disabled
  const disabledAfter = await server.store.requireJob(disabledJob.id);
  assert.equal(disabledAfter.sessionId, 'agy-app.old-coord-1');
  assert.equal(disabledAfter.enabled, false);
  // Unrelated & new-session jobs stay untouched
  assert.equal(
    (await server.store.requireJob(otherSessionJob.id)).sessionId,
    'agy-app.unrelated-session',
  );
  assert.equal((await server.store.requireJob(newSessionJob.id)).sessionId, null);
  assert.ok(
    harness.workspaceNotifyCount > notifyBefore,
    'rebind must notify workspace change so UI refreshes target session title',
  );

  // Verify structured audit logs contain strictly metadata and NEVER prompt content
  const reboundLogs = harness.logs.filter((l) => l.msg === 'pier.cron.handover_rebound');
  assert.equal(reboundLogs.length, 2);
  for (const log of reboundLogs) {
    assert.deepEqual(Object.keys(log.fields ?? {}).sort(), [
      'fromSessionId',
      'jobId',
      'matterId',
      'toSessionId',
    ]);
    assert.equal(JSON.stringify(log).includes(secretPrompt), false);
    assert.equal(log.fields?.matterId, 'matter-swim');
    assert.equal(log.fields?.toSessionId, 'agy-app.new-coord');
  }

  // 3. Idempotent duplicate delivery (same eventId and fresh eventId) emits zero extra logs
  harness.emitPluginEventToSubscribers(handoverEvent);
  harness.emitPluginEventToSubscribers({ ...handoverEvent, eventId: 'evt-genuine-duplicate-2' });
  await flushMicrotasks();
  assert.equal(
    harness.logs.filter((l) => l.msg === 'pier.cron.handover_rebound').length,
    2,
    'duplicate handover delivery must be idempotent',
  );

  // 4. Closing server unsubscribes cleanly and prevents leaks or post-close errors
  await server.close();
  assert.equal(harness.listeners.size, 0, 'close() must unsubscribe onPluginEvent listener');
  harness.emitPluginEventToSubscribers(
    makeHandoverEvent({
      eventId: 'evt-after-close',
      payload: {
        matterId: 'matter-swim',
        toSessionId: 'agy-app.after-close',
        demotedCoordinatorIds: ['agy-app.new-coord'],
      },
    }),
  );
  await flushMicrotasks();
});

test('multi-tenant ownerId isolation prevents cross-tenant and admin-vs-tenant rebinds across SQLite & Postgres', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cron-handover-mt-'));
  const fixedNow = Date.parse('2026-12-25T02:00:00.000Z');
  const pglite = new PGlite();
  const pgDb = makeDirectPluginDb(pglite, 'cron_handover_mt');
  const sqliteHarness = createEventHost(join(dir, 'sqlite'));
  const pgHarness = createEventHost(join(dir, 'pg'), { database: pgDb });

  const sqliteServer = await registerCronServer(sqliteHarness.host, { now: () => fixedNow });
  const pgServer = await registerCronServer(pgHarness.host, { now: () => fixedNow });

  t.after(async () => {
    await sqliteServer.close();
    await pgServer.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  });

  for (const [label, server, harness] of [
    ['sqlite', sqliteServer, sqliteHarness],
    ['postgres', pgServer, pgHarness],
  ] as const) {
    const sharedOldSession = 'codex.shared-old-coord';
    const aliceEnabled = await server.engine.createJob(
      {
        name: 'Alice active job',
        enabled: true,
        kind: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: sharedOldSession,
        prompt: 'alice task',
      },
      'alice',
    );
    const aliceDisabled = await server.engine.createJob(
      {
        name: 'Alice paused job',
        enabled: false,
        kind: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: sharedOldSession,
        prompt: 'alice paused',
      },
      'alice',
    );
    const bobEnabled = await server.engine.createJob(
      {
        name: 'Bob active job',
        enabled: true,
        kind: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: sharedOldSession,
        prompt: 'bob task',
      },
      'bob',
    );
    const adminEnabled = await server.engine.createJob(
      {
        name: 'Admin active job',
        enabled: true,
        kind: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: sharedOldSession,
        prompt: 'admin task',
      },
      null,
    );

    // Alice's handover event must ONLY rebind Alice's enabled job
    harness.emitPluginEventToSubscribers(
      makeHandoverEvent({
        eventId: `evt-alice-${label}`,
        ownerId: 'alice',
        payload: {
          matterId: 'matter-alice',
          toSessionId: 'codex.alice-new-coord',
          demotedCoordinatorIds: [sharedOldSession],
        },
      }),
    );
    await flushMicrotasks();

    assert.equal(
      (await server.store.requireJob(aliceEnabled.id)).sessionId,
      'codex.alice-new-coord',
      `${label}: Alice enabled job must rebind`,
    );
    assert.equal(
      (await server.store.requireJob(aliceDisabled.id)).sessionId,
      sharedOldSession,
      `${label}: Alice disabled job must stay untouched`,
    );
    assert.equal(
      (await server.store.requireJob(bobEnabled.id)).sessionId,
      sharedOldSession,
      `${label}: Bob job must never be rebound by Alice handover`,
    );
    assert.equal(
      (await server.store.requireJob(adminEnabled.id)).sessionId,
      sharedOldSession,
      `${label}: Admin job must never be rebound by Alice handover`,
    );

    // Admin handover (no ownerId) must ONLY rebind admin jobs, never Bob's job
    harness.emitPluginEventToSubscribers(
      makeHandoverEvent({
        eventId: `evt-admin-${label}`,
        ownerId: undefined,
        payload: {
          matterId: 'matter-admin',
          toSessionId: 'codex.admin-new-coord',
          demotedCoordinatorIds: [sharedOldSession],
        },
      }),
    );
    await flushMicrotasks();

    assert.equal(
      (await server.store.requireJob(adminEnabled.id)).sessionId,
      'codex.admin-new-coord',
      `${label}: Admin job must rebind on admin handover`,
    );
    assert.equal(
      (await server.store.requireJob(bobEnabled.id)).sessionId,
      sharedOldSession,
      `${label}: Bob tenant job must never be rebound by unowned admin handover`,
    );
  }
});

test('real daemon EventStore publishPluginEvent("matters", ...) drives cron auto-rebind end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cron-handover-e2e-'));
  const events = new EventStore(dir);
  const logs: LoggedEntry[] = [];

  const harness = createEventHost(dir, {
    onPluginEvent(listener) {
      return events.subscribe(({ event }) => {
        if (event.source === 'plugin') listener(event);
      });
    },
    log(level, msg, fields) {
      logs.push({ level, msg, fields });
    },
  });

  const server = await registerCronServer(harness.host, {
    now: () => Date.parse('2026-12-25T03:00:00.000Z'),
  });

  t.after(async () => {
    await server.close();
    events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const job = await server.engine.createJob({
    name: 'Real EventStore handover job',
    enabled: true,
    kind: 'cron',
    cron: '0 10 * * 1',
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 'agy-app.ba46ab6e',
    prompt: 'check schedule',
  });

  // Publish using the exact daemon EventStore method used by plugins/matters/src/handover.ts
  events.publishPluginEvent('matters', {
    type: 'matter.coordinator_handed_over',
    resourceId: 'matter-real',
    sessionId: 'agy-app.nextgen1',
    payload: {
      matterId: 'matter-real',
      toSessionId: 'agy-app.nextgen1',
      demotedCoordinatorIds: ['agy-app.ba46ab6e'],
      transferredDelegationIds: [],
      transferredCount: 0,
    },
  });

  await flushMicrotasks();

  const updated = await server.store.requireJob(job.id);
  assert.equal(updated.sessionId, 'agy-app.nextgen1');
  assert.equal(logs.filter((l) => l.msg === 'pier.cron.handover_rebound').length, 1);

  // Verify standalone PostgresCronStore direct rebind helper handle
  const pglite = new PGlite();
  const pgStore = new PostgresCronStore(makeDirectPluginDb(pglite, 'cron_direct_rebind'));
  await pgStore.init();
  t.after(async () => {
    await pgStore.close();
    await pglite.close();
  });
  const handle = registerCronHandoverRebind({ store: pgStore, host: harness.host });
  await handle.close();
});

test('concurrent close() calls share one closePromise and wait until in-flight rebind drains', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cron-handover-close-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  let markStarted!: () => void;
  let releaseRebind!: () => void;
  let rebindFinished = false;
  const rebindStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const delayedStore = {
    isClosed: () => false,
    rebindEnabledJobsForSessions: async () => {
      markStarted();
      await new Promise<void>((resolve) => {
        releaseRebind = resolve;
      });
      rebindFinished = true;
      return [
        {
          jobId: 'job-1',
          fromSessionId: 'agy-app.old-coord',
          toSessionId: 'agy-app.new-coord',
        },
      ];
    },
  } as unknown as Parameters<typeof registerCronHandoverRebind>[0]['store'];

  const harness = createEventHost(dir, {
    onPluginEvent: () => () => {
      throw new Error('unsubscribe failed');
    },
  });
  const handle = registerCronHandoverRebind({ store: delayedStore, host: harness.host });
  const inFlight = handle.handleEvent(makeHandoverEvent({ eventId: 'evt-slow' }));
  await rebindStarted;

  let firstClosedEarly = false;
  let secondClosedEarly = false;
  const c1 = handle.close().then(() => {
    if (!rebindFinished) firstClosedEarly = true;
  });
  const c2 = handle.close().then(() => {
    if (!rebindFinished) secondClosedEarly = true;
  });

  await flushMicrotasks();
  assert.equal(firstClosedEarly, false, 'first close() must wait for in-flight queue');
  assert.equal(secondClosedEarly, false, 'concurrent close() must also await shared closePromise');

  releaseRebind();
  await Promise.all([c1, c2, inFlight]);
  assert.equal(rebindFinished, true);
  assert.equal(
    harness.logs.filter((l) => l.msg === 'pier.cron.handover_unsubscribe_failed').length,
    1,
  );
});
