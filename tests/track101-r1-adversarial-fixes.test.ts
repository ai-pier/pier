import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PierError,
  type Adapter,
  type AdapterDetailReadOptions,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { NativeObserver } from '../apps/daemon/src/observer.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  connectRuntimeBroker,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SessionDirectory } from '../apps/daemon/src/session-directory.ts';
import { createSessionSearchCoordinator } from '../apps/daemon/src/storage/session-search-backfill.ts';
import { SqliteSessionSearchIndex } from '../apps/daemon/src/storage/session-search-index.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { EventStorage, EventStoreListener } from '../apps/daemon/src/storage/event-types.ts';

test(
  'P1-1: real runtime-broker subprocess detects in-place text, phase, and tool status mutations without stale WeakMap digests',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-t101-r1-broker-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const modPath = join(root, 'mutating-broker-runtime.mjs');

    await writeFile(
      modPath,
      `const root = ${JSON.stringify(root)};
const session = {
  nativeId: 'mut-1',
  cwd: root,
  title: 'In-Place Mutation Fixture',
  updatedAt: '2026-12-30T01:00:00.000Z',
  activity: { state: 'running' },
};
// Single mutable objects reused across reads (simulating an adapter mutating cached DTOs in place).
const textMsg = {
  id: 'msg-text',
  role: 'assistant',
  turnId: 't1',
  phase: 'commentary',
  text: 'draft v1',
};
const toolMsg = {
  id: 'msg-tool',
  role: 'assistant',
  turnId: 't1',
  text: '',
  presentation: { kind: 'tool', name: 'bash', callId: 'c1', status: 'running' },
};
let readCount = 0;
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'mut-broker',
  label: 'Mutating Broker Fixture',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'mut-broker',
        async list() { return [session]; },
        async lookup() { return session; },
        async read() {
          return { session, access: { mode: 'reply' }, messages: [textMsg, toolMsg] };
        },
        async readObserved() {
          readCount += 1;
          if (readCount === 2) {
            // Mutate text & phase IN PLACE on the exact same object reference.
            textMsg.text = 'final v2';
            textMsg.phase = 'final_answer';
            session.updatedAt = '2026-12-30T01:00:01.000Z';
          } else if (readCount === 3) {
            // Mutate nested presentation.status IN PLACE on the exact same object reference.
            toolMsg.presentation.status = 'completed';
            session.updatedAt = '2026-12-30T01:00:02.000Z';
          }
          return {
            detail: { session, access: { mode: 'reply' }, messages: [textMsg, toolMsg] },
          };
        },
        async send(nativeId) { return { nativeId }; },
      },
    };
  },
};`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
    };
    const journal = new SendJournal(state);
    const rawEvents = new EventStore(state);
    const events = asEventStorage(rawEvents);
    const providers = new ProviderStore(state, env);
    let broker: Awaited<ReturnType<typeof connectRuntimeBroker>> | undefined;

    t.after(async () => {
      if (broker) {
        try {
          await broker.detachForShutdown();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          assert.ok(message.length > 0);
        }
      }
      try {
        await stopRuntimeBroker(state, { force: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ESRCH') {
          throw error;
        }
      }
      await events.close();
      journal.close();
      await rm(root, { recursive: true, force: true });
    });

    broker = await connectRuntimeBroker(cliEntry, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      providers,
      events,
      servers: () => ({}),
    });
    const service = new PierService(broker.bindings, () => true);
    const list = await service.list();
    assert.equal(list.sessions.length, 1);
    const sid = list.sessions[0]!.id;
    rawEvents.catalog(list, () => true, service.agents);

    const emitted: Array<{ type: string; messageId?: string }> = [];
    const unsub = rawEvents.subscribe(({ event }) => {
      emitted.push({ type: event.type, messageId: event.messageId });
    });
    t.after(unsub);

    // 1. Initial observation establishes baseline
    const obs1 = await service.readObserved(sid, { changedTurns: [], rewritten: false });
    rawEvents.detail(obs1.detail, obs1.history);
    emitted.length = 0;

    // 2. Broker mutates textMsg.text & phase IN PLACE -> MUST emit message.updated
    const obs2 = await service.readObserved(sid, { changedTurns: [], rewritten: false });
    rawEvents.detail(obs2.detail, obs2.history);
    assert.ok(
      emitted.some((e) => e.type === 'message.updated' && e.messageId === 'msg-text'),
      `expected message.updated after in-place text/phase mutation, got: ${JSON.stringify(emitted)}`,
    );
    emitted.length = 0;

    // 3. Broker mutates toolMsg.presentation.status IN PLACE -> MUST emit tool.completed
    const obs3 = await service.readObserved(sid, { changedTurns: [], rewritten: false });
    rawEvents.detail(obs3.detail, obs3.history);
    assert.ok(
      emitted.some((e) => e.type === 'tool.completed' && e.messageId === 'msg-tool'),
      `expected tool.completed after in-place tool status mutation, got: ${JSON.stringify(emitted)}`,
    );
    emitted.length = 0;

    // 4. Unchanged read -> zero spurious message/tool events
    const obs4 = await service.readObserved(sid, { changedTurns: [], rewritten: false });
    rawEvents.detail(obs4.detail, obs4.history);
    assert.equal(
      emitted.filter((e) => e.type.startsWith('message.') || e.type.startsWith('tool.')).length,
      0,
    );
  },
);

test('P1-2 & P1-3: admin GET /api/sessions invalidates on all 5 mutation classes and never caches concurrent stale reads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r1-catalog-'));
  const journal = new SendJournal(dir);
  const events = new EventStore(dir);
  const metaA: NativeSession = {
    nativeId: 'sess-a',
    cwd: dir,
    title: 'Original Title',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'idle' },
  };
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [metaA],
    lookup: async () => metaA,
    read: async () => ({ session: metaA, access: { mode: 'reply' }, messages: [] }),
    send: async (id) => ({ nativeId: id }),
  };

  let hubDevices: Array<{
    id: string;
    name: string;
    lastSeen: string;
    maintenance?: {
      state: 'restarting';
      kind: 'restart';
      fromVersion: string;
      targetVersion: string;
      expectedReturnSec: number;
      at: string;
    };
    sessions: Array<{
      id: string;
      nativeId: string;
      agent: string;
      cwd: string;
      title: string;
      updatedAt: string;
      activity: { state: 'idle' };
    }>;
    issues: [];
  }> = [
    {
      id: 'dev-a',
      name: 'Device A',
      lastSeen: '2026-12-30T02:00:00.000Z',
      sessions: [
        {
          id: 'claude.111111111111111111111111.ra',
          nativeId: 'ra',
          agent: 'claude',
          cwd: '/remote-a',
          title: 'Remote A',
          updatedAt: '2026-12-30T01:00:00Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    },
    {
      id: 'dev-b',
      name: 'Device B',
      lastSeen: '2026-12-30T01:00:00.000Z',
      sessions: [
        {
          id: 'claude.111111111111111111111111.rb',
          nativeId: 'rb',
          agent: 'claude',
          cwd: '/remote-b',
          title: 'Remote B',
          updatedAt: '2026-12-30T01:00:00Z',
          activity: { state: 'idle' },
        },
      ],
      issues: [],
    },
  ];
  let delayListOnce: (() => Promise<void>) | undefined;
  const fakeHub = {
    store: {
      id: 'center-id',
      name: 'Center',
      async list() {
        if (delayListOnce) {
          const hook = delayListOnce;
          delayListOnce = undefined;
          await hook();
        }
        const now = Date.now();
        return hubDevices.map((d) => ({
          ...d,
          maintenance:
            d.maintenance &&
            now < Date.parse(d.maintenance.at) + d.maintenance.expectedReturnSec * 1000
              ? d.maintenance
              : undefined,
        }));
      },
      async get(id: string) {
        return hubDevices.find((d) => d.id === id);
      },
      joined: () => undefined,
      listUplinks: () => [],
    },
    online: () => true,
    bindEvents: () => {},
    onDeviceStatusChange: () => () => {},
    onDeviceDisconnect: () => () => {},
    close: () => {},
  } as unknown as DeviceHub;

  const service = new FederatedService([{ adapter, source: dir }], () => true, fakeHub, journal);
  const app = buildServer({
    service,
    hub: fakeHub,
    journal,
    events,
    searchBackfillDelayMs: null,
  });

  t.after(async () => {
    await app.close();
    events.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  await app.ready();
  const list = await service.localList();
  const localSess = list.sessions[0]!;
  events.catalog(list, () => true, ['claude']);

  const auth = { authorization: `Bearer ${journal.token}` };
  const getSessions = (ifNoneMatch?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { ...auth, ...(ifNoneMatch && { 'if-none-match': ifNoneMatch }) },
    });

  // Prime cache
  const r0 = await getSessions();
  assert.equal(r0.statusCode, 200);
  let etag = r0.headers.etag as string;
  assert.equal((await getSessions(etag)).statusCode, 304);

  // 1. Direct journal.setSessionTitle invalidates cache
  journal.setSessionTitle(localSess.id, 'Renamed Directly');
  const rTitle = await getSessions(etag);
  assert.equal(rTitle.statusCode, 200, 'direct journal.setSessionTitle must invalidate cache');
  assert.equal(
    rTitle
      .json<{ sessions: Array<{ id: string; title: string }> }>()
      .sessions.find((s) => s.id === localSess.id)?.title,
    'Renamed Directly',
  );
  etag = rTitle.headers.etag as string;

  // 2. Direct journal.setSessionIsolation({ visibility: 'hidden' }) invalidates cache
  journal.setSessionIsolation(localSess.id, { visibility: 'hidden' });
  const rHidden = await getSessions(etag);
  assert.equal(rHidden.statusCode, 200, 'setSessionIsolation hidden must invalidate cache');
  assert.equal(
    rHidden.json<{ sessions: Array<{ id: string }> }>().sessions.some((s) => s.id === localSess.id),
    false,
  );
  journal.setSessionIsolation(localSess.id, { visibility: 'normal' });
  const rShown = await getSessions(rHidden.headers.etag as string);
  assert.equal(rShown.statusCode, 200);
  etag = rShown.headers.etag as string;

  // 2b. R2 P1-A: Changing only ephemeral=true (keeping visibility=normal) MUST invalidate cache
  journal.setSessionIsolation(localSess.id, { visibility: 'normal', ephemeral: true });
  const rEphemeral = await getSessions(etag);
  assert.equal(
    rEphemeral.statusCode,
    200,
    'setSessionIsolation ephemeral=true must invalidate cache',
  );
  assert.equal(
    rEphemeral
      .json<{ sessions: Array<{ id: string; ephemeral?: boolean }> }>()
      .sessions.find((s) => s.id === localSess.id)?.ephemeral,
    true,
  );
  etag = rEphemeral.headers.etag as string;

  // 3. Non-max device's lastSeen heartbeat advances (still < dev-a's lastSeen) -> MUST invalidate
  hubDevices[1]!.lastSeen = '2026-12-30T01:30:00.000Z';
  const rHeartbeat = await getSessions(etag);
  assert.equal(rHeartbeat.statusCode, 200, 'non-max device lastSeen change must invalidate cache');
  assert.equal(
    rHeartbeat
      .json<{ sessions: Array<{ device?: { id: string; lastSeen?: string } }> }>()
      .sessions.find((s) => s.device?.id === 'dev-b')?.device?.lastSeen,
    '2026-12-30T01:30:00.000Z',
  );
  etag = rHeartbeat.headers.etag as string;

  // 4. Device maintenance notice expires naturally by wall-clock -> MUST invalidate
  hubDevices[1]!.maintenance = {
    state: 'restarting',
    kind: 'restart',
    fromVersion: '0.16.46',
    targetVersion: '0.16.47',
    expectedReturnSec: 0.08,
    at: new Date().toISOString(),
  };
  const rMaintOn = await getSessions(etag);
  assert.equal(rMaintOn.statusCode, 200);
  assert.ok(
    rMaintOn
      .json<{ sessions: Array<{ device?: { id: string; maintenance?: unknown } }> }>()
      .sessions.find((s) => s.device?.id === 'dev-b')?.device?.maintenance,
  );
  const maintEtag = rMaintOn.headers.etag as string;
  await new Promise((r) => setTimeout(r, 120));
  const rMaintExpired = await getSessions(maintEtag);
  assert.equal(rMaintExpired.statusCode, 200, 'expired maintenance notice must invalidate cache');
  assert.equal(
    rMaintExpired
      .json<{ sessions: Array<{ device?: { id: string; maintenance?: unknown } }> }>()
      .sessions.find((s) => s.device?.id === 'dev-b')?.device?.maintenance,
    undefined,
  );
  hubDevices[1]!.maintenance = undefined;
  etag = rMaintExpired.headers.etag as string;

  // 5. Concurrent turn.completed DURING directory.read() must NOT poison cache with stale projection
  let releaseRead!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    delayListOnce = () => {
      resolve();
      return new Promise<void>((r) => {
        releaseRead = r;
      });
    };
  });
  const inFlightReq = getSessions();
  await readEntered;
  // Fire turn.completed while directory.read() is mid-flight!
  events.queueNative(localSess.id, { type: 'turn.completed', turnId: 't-race' });
  events.publishNative();
  releaseRead();
  const rRace = await inFlightReq;
  assert.equal(rRace.statusCode, 200);
  const raceEtag = rRace.headers.etag as string;
  // Subsequent request with stale ETag must NOT get a poisoned 304 if projection advanced
  const rAfterRace = await getSessions(etag);
  assert.equal(rAfterRace.statusCode, 200);
  const completedAt = rAfterRace
    .json<{
      sessions: Array<{ id: string; lastCompletedAt?: string }>;
    }>()
    .sessions.find((s) => s.id === localSess.id)?.lastCompletedAt;
  assert.ok(completedAt, 'fresh read after concurrent turn.completed must include lastCompletedAt');
  // And raceEtag (if stale) must not have poisoned the cache
  const rVerify = await getSessions(raceEtag);
  if (rVerify.statusCode === 200) {
    assert.ok(
      rVerify
        .json<{ sessions: Array<{ id: string; lastCompletedAt?: string }> }>()
        .sessions.find((s) => s.id === localSess.id)?.lastCompletedAt,
    );
  }
  etag = rAfterRace.headers.etag as string;

  // 6. service.syncBindings([]) changing bindingRevision invalidates cache
  service.syncBindings([]);
  const rBindings = await getSessions(etag);
  assert.equal(rBindings.statusCode, 200, 'syncBindings([]) must invalidate admin sessions cache');
});

test('P1-4: observer coalesces 20 concurrent failing liveText frames to 1 resolve and blocks stale async cooldown write-back', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r1-obs-'));
  const store = new EventStore(dir);
  const ownershipDb = new DatabaseSync(join(dir, 'events.sqlite'));
  ownershipDb.exec(
    'CREATE TABLE IF NOT EXISTS session_ownership_generation (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL)',
  );
  ownershipDb
    .prepare('INSERT OR REPLACE INTO session_ownership_generation(id, generation) VALUES(1, ?)')
    .run(1);
  const setOwnershipGen = (next: number) => {
    ownershipGeneration = next;
    ownershipDb
      .prepare('INSERT OR REPLACE INTO session_ownership_generation(id, generation) VALUES(1, ?)')
      .run(next);
  };
  const warns: Array<{ fields: unknown; msg: string }> = [];
  const debugs: Array<{ fields: unknown; msg: string }> = [];
  const log = {
    warn(fields: unknown, msg: string) {
      warns.push({ fields, msg });
    },
    debug(fields: unknown, msg: string) {
      debugs.push({ fields, msg });
    },
    info() {},
    error() {},
  } as unknown as ConstructorParameters<typeof NativeObserver>[2];

  let emitChange: ((id: string, change: NativeChange) => void) | undefined;
  let resolveCalls = 0;
  let ownershipGeneration = 1;
  let mode: 'fail-deferred' | 'succeed' = 'fail-deferred';
  let releaseDeferred: (() => void) | undefined;

  const fakeService = {
    agents: ['codex'],
    ownershipEnabled: false,
    get ownershipGeneration() {
      return ownershipGeneration;
    },
    visibleRecord: () => true,
    revokedRecord: () => false,
    hasPendingVisibilityExclusion: () => false,
    observe(onChange: (id: string, change: NativeChange) => void) {
      emitChange = onChange;
      return Promise.resolve(() => {});
    },
    async resolveObservedScope(id: string) {
      resolveCalls += 1;
      if (mode === 'succeed') {
        return { id, agent: 'codex', cwd: dir };
      }
      await new Promise<void>((resolve) => {
        releaseDeferred = resolve;
      });
      throw new PierError('ownership_changed', `outside scope: ${id}`, 404);
    },
    async localCatalogScan() {
      return {
        list: {
          sessions: [
            {
              id: 'codex.111111111111111111111111.hinted',
              nativeId: 'hinted',
              agent: 'codex',
              cwd: dir,
              title: 'Hinted session',
              updatedAt: '2026-12-30T01:00:00Z',
              activity: { state: 'running' as const },
            },
          ],
          issues: [],
        },
        excludedIds: new Set<string>(),
      };
    },
  } as unknown as PierService;

  const observer = new NativeObserver(store, fakeService, log, 60_000);
  t.after(async () => {
    await observer.close();
    ownershipDb.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  observer.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(emitChange);

  const sample = {
    turnId: 't1',
    itemId: 'i1',
    observerId: 'obs1',
    fromStart: true,
    text: 'chunk',
    at: '2026-12-30T01:00:00Z',
  };

  // A. 20 concurrent failing frames -> exactly 1 resolveObservedScope + 1 debug log, 0 warns.
  for (let i = 0; i < 20; i += 1) {
    emitChange!('codex.111111111111111111111111.burst', {
      nativeId: 'burst',
      scope: 'messages',
      liveText: { ...sample, text: `chunk-${i}` },
    });
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolveCalls, 1, '20 concurrent frames must coalesce into 1 resolveObservedScope');
  releaseDeferred?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    debugs.filter((d) => d.msg === 'pier.events.live_text_unavailable').length,
    1,
    '20 coalesced failures must emit exactly 1 debug log',
  );
  assert.equal(warns.filter((w) => w.msg === 'pier.events.live_text_failed').length, 0);

  // B. Async invalidation race: ownershipGeneration changes while resolveObservedScope is in-flight.
  resolveCalls = 0;
  debugs.length = 0;
  const raceId = 'codex.111111111111111111111111.race';
  emitChange!(raceId, {
    nativeId: 'race',
    scope: 'messages',
    liveText: { ...sample, text: 'before-reclaim' },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolveCalls, 1);
  // Session is reclaimed while the old lookup is still pending!
  setOwnershipGen(ownershipGeneration + 1);
  mode = 'succeed';
  releaseDeferred?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    debugs.filter((d) => d.msg === 'pier.events.live_text_unavailable').length,
    0,
    'stale failure from old ownershipGeneration must NOT write cooldown or log',
  );

  // Subsequent frame under new generation must NOT be suppressed by stale cooldown!
  emitChange!(raceId, {
    nativeId: 'race',
    scope: 'messages',
    liveText: { ...sample, text: 'after-reclaim' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolveCalls, 2, 'frame after reclaim must not be suppressed by stale failure');

  // C. Async invalidation race via hintSession + 2,100 other session hints (R2 P1-B)
  resolveCalls = 0;
  debugs.length = 0;
  mode = 'fail-deferred';
  const hintId = 'codex.111111111111111111111111.hinted';
  emitChange!(hintId, {
    nativeId: 'hinted',
    scope: 'messages',
    liveText: { ...sample, text: 'before-hint' },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolveCalls, 1);
  observer.hintSession(hintId);
  // Flood 2,100 other session hints to ensure no bounded-map eviction can lose invalidation state.
  for (let i = 0; i < 2_100; i += 1) {
    observer.hintSession(`codex.111111111111111111111111.other-${i}`);
  }
  mode = 'succeed';
  releaseDeferred?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    debugs.filter((d) => d.msg === 'pier.events.live_text_unavailable').length,
    0,
    'stale failure invalidated by hintSession must never write cooldown even after 2,100 other hints',
  );
  emitChange!(hintId, {
    nativeId: 'hinted',
    scope: 'messages',
    liveText: { ...sample, text: 'after-hint-persisted' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolveCalls, 2, 'frame after hintSession must not be suppressed by stale failure');
  const live = store.readLive(hintId);
  assert.ok(
    live.messages.some((m) => m.text === 'after-hint-persisted'),
    'valid liveText frame after hintSession must be persisted into EventStore',
  );
});

test('P1-5: >100,000-row oversized single session avoids full 100k reload across 4 observations while preserving exact diffs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r1-100k-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sid = 'codex.111111111111111111111111.giant';
  const session = {
    id: sid,
    nativeId: 'giant',
    agent: 'codex',
    cwd: dir,
    title: 'Giant 100k session',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'running' as const },
  };
  store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);

  // Seed 100,001 marks across 1,001 turns directly into events.sqlite.
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  const turns: Array<{ id: string; revision: string }> = [];
  for (let i = 0; i <= 1000; i += 1) turns.push({ id: `t-${i}`, revision: '1' });
  db.exec('BEGIN IMMEDIATE');
  const ins = db.prepare('INSERT INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)');
  for (let i = 0; i < 100_001; i += 1) {
    ins.run(sid, `m-${i}`, '0'.repeat(64), null, `t-${Math.floor(i / 100)}`);
  }
  db.prepare('UPDATE observed SET seen=1 WHERE id=?').run(sid);
  db.exec('COMMIT');
  db.close();

  const emitted: Array<{ type: string; messageId?: string }> = [];
  const unsub = store.subscribe(({ event }) => {
    emitted.push({ type: event.type, messageId: event.messageId });
  });
  t.after(unsub);

  const durations: number[] = [];
  // 4 consecutive history-scoped observations on the latest turn t-1000 (add, update, unchanged, remove).
  const msgExisting: Message = { id: 'm-100000', role: 'assistant', turnId: 't-1000', text: 'v1' };
  const msgNew: Message = { id: 'm-100001', role: 'assistant', turnId: 't-1000', text: 'new-1' };

  const rounds: Message[][] = [
    [msgExisting, msgNew],
    [msgExisting, { ...msgNew, text: 'new-2' }],
    [msgExisting, { ...msgNew, text: 'new-2' }],
    [msgExisting],
  ];
  const expectedEvents = ['message.added', 'message.updated', null, 'message.removed'];

  for (let i = 0; i < rounds.length; i += 1) {
    emitted.length = 0;
    const t0 = performance.now();
    store.detail(
      {
        session: {
          ...session,
          updatedAt: new Date(Date.parse('2026-12-30T01:01:00Z') + i * 1000).toISOString(),
        },
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: rounds[i]!,
      },
      { turns, readTurns: ['t-1000'] },
      { checkpoint: turns, changedTurns: ['t-1000'], rewritten: false, pending: [] },
    );
    durations.push(performance.now() - t0);
    const expected = expectedEvents[i];
    if (expected) {
      assert.ok(
        emitted.some((e) => e.type === expected && e.messageId === 'm-100001'),
        `round ${i}: expected ${expected} for m-100001, got ${JSON.stringify(emitted)}`,
      );
    } else {
      assert.equal(
        emitted.filter((e) => e.messageId === 'm-100001').length,
        0,
        'unchanged round must emit zero events for m-100001',
      );
    }
  }

  const avgMs = durations.reduce((a, b) => a + b, 0) / durations.length;
  assert.ok(
    avgMs < 50,
    `expected oversized 100k-row observe avg < 50ms (avoiding 130-160ms full reload), got ${avgMs.toFixed(2)}ms (${durations.map((d) => d.toFixed(1)).join(', ')})`,
  );
});

test('Cold-start running throttle: backfillOnce seeds already-running sessions so post-restart session.updated uses 45s throttle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r1-coldrun-'));
  const readLog: Array<{ id: string; options?: AdapterDetailReadOptions }> = [];
  const meta: NativeSession = {
    nativeId: 'already-running-1',
    cwd: dir,
    title: 'Running across restart',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'running' },
  };
  const messages: Message[] = [
    { id: 'm-1', role: 'user', text: 'long task before restart', at: '2026-12-30T01:00:00Z' },
  ];
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [meta],
    lookup: async () => meta,
    read: async (id, options) => {
      readLog.push({ id, options });
      return { session: { ...meta }, access: { mode: 'reply' }, messages: [...messages] };
    },
    send: async (id) => ({ nativeId: id }),
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const rawEvents = new EventStore(dir);
  const events = asEventStorage(rawEvents);
  const listeners = new Set<EventStoreListener>();
  const observableEvents: EventStorage = {
    ...events,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const emit = (type: string, sessionId: string) => {
    for (const listener of listeners) {
      listener({
        cwd: dir,
        event: {
          cursor: 1,
          type,
          sessionId,
          agent: 'claude',
          source: 'snapshot',
          observedAt: new Date().toISOString(),
        } as unknown as Parameters<EventStoreListener>[0]['event'],
      });
    }
  };

  const shutdown = new AbortController();
  const directory = new SessionDirectory(events, service, shutdown.signal);
  const storage = new SqliteSessionSearchIndex(dir);
  const coordinator = createSessionSearchCoordinator({
    storage,
    ownsStorage: true,
    service,
    directory,
    events: observableEvents,
    initialDelayMs: null,
    debounceMs: 25,
    runningDebounceMs: 500,
    yieldMs: 0,
    searchPriorityWindowMs: 0,
  });

  t.after(async () => {
    shutdown.abort();
    await coordinator.close();
    await events.close();
    await rm(dir, { recursive: true, force: true });
  });

  const localList = await service.list();
  await events.catalog(localList, () => true, ['claude']);
  const sid = localList.sessions[0]!.id;

  // Cold-start backfill sees session already running (no turn.started event ever observed!)
  await coordinator.backfillOnce();
  coordinator.start();
  readLog.length = 0;

  for (let i = 0; i < 6; i += 1) {
    meta.updatedAt = new Date(Date.parse('2026-12-30T01:02:00Z') + i * 1_000).toISOString();
    emit('session.updated', sid);
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(
    readLog.length,
    0,
    'already-running session discovered during cold backfill must be throttled without bypassCache storm',
  );

  // Terminal event flushes promptly with bypassCache: false
  meta.activity = { state: 'idle' };
  meta.updatedAt = '2026-12-30T01:05:00Z';
  messages.push({ id: 'm-2', role: 'assistant', text: 'cold-restart-done', at: meta.updatedAt });
  emit('turn.completed', sid);
  for (let i = 0; i < 30 && readLog.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(readLog.length, 1);
  assert.equal(readLog[0]?.options?.bypassCache, false);
});

test('R2 P0: legacy events.sqlite without marks.turn_id migrates cleanly before creating marks_session_turn index', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r2-legacy-schema-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Create a legacy events.sqlite whose marks table predates the turn_id column.
  const legacyDb = new DatabaseSync(join(dir, 'events.sqlite'));
  legacyDb.exec(`
    CREATE TABLE observed (id TEXT PRIMARY KEY, cwd TEXT, agent TEXT, summary TEXT, state TEXT, seen INTEGER DEFAULT 0, pending INTEGER DEFAULT 0, fresh INTEGER DEFAULT 0);
    CREATE TABLE marks (session TEXT, id TEXT, digest TEXT, status TEXT, PRIMARY KEY(session,id));
    CREATE TABLE live_items (session TEXT NOT NULL, turn TEXT NOT NULL, item TEXT NOT NULL, observer TEXT NOT NULL, from_start INTEGER NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL, phase TEXT, PRIMARY KEY(session,turn,item));
  `);
  legacyDb
    .prepare('INSERT INTO marks(session,id,digest,status) VALUES(?,?,?,?)')
    .run('legacy-s1', 'm1', 'a'.repeat(64), null);
  legacyDb.close();

  // Opening EventStore must migrate turn_id first and then create marks_session_turn without throwing.
  const store = new EventStore(dir);
  t.after(() => store.close());

  const verifyDb = new DatabaseSync(join(dir, 'events.sqlite'));
  t.after(() => verifyDb.close());
  const hasTurnId = verifyDb
    .prepare("SELECT 1 FROM pragma_table_info('marks') WHERE name='turn_id'")
    .get();
  assert.ok(hasTurnId, 'marks.turn_id column must be added by migration');
  const hasIndex = verifyDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='marks_session_turn'")
    .get();
  assert.ok(hasIndex, 'marks_session_turn index must be created after turn_id migration');
});

test('R2 Perf: oversized non-history full observation falls back to single sequential scan without 100k point-lookup regression', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-t101-r2-nonhist-100k-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sid = 'codex.111111111111111111111111.full100k';
  const session = {
    id: sid,
    nativeId: 'full100k',
    agent: 'codex',
    cwd: dir,
    title: 'Full 100k non-history session',
    updatedAt: '2026-12-30T01:00:00Z',
    activity: { state: 'running' as const },
  };
  store.catalog({ sessions: [session], issues: [] }, () => true, ['codex']);

  // Seed 100,001 marks and build a matching 100,001-message non-history full snapshot.
  const messages: Message[] = [];
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  db.exec('BEGIN IMMEDIATE');
  const ins = db.prepare('INSERT INTO marks(session,id,digest,status,turn_id) VALUES(?,?,?,?,?)');
  for (let i = 0; i < 100_001; i += 1) {
    const id = `m-${i}`;
    ins.run(sid, id, '0'.repeat(64), null, null);
    messages.push({ id, role: 'assistant', text: 'x' });
  }
  db.prepare('UPDATE observed SET seen=1 WHERE id=?').run(sid);
  db.exec('COMMIT');
  db.close();

  // First observation primes digests on the oversized non-history full snapshot (no crash, exact diff).
  // Keep only 2,005 messages (still > OVERSIZED_POINT_LOOKUP_MAX_MESSAGES) to exercise sequential scan + removals cleanly.
  const subset = messages.slice(0, 2_005);
  const emitted: Array<{ type: string; messageId?: string }> = [];
  const unsub = store.subscribe(({ event }) => {
    if (event.messageId === 'm-2004' || event.messageId === 'm-100000') {
      emitted.push({ type: event.type, messageId: event.messageId });
    }
  });
  t.after(unsub);

  store.detail({
    session,
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: subset,
  });
  assert.ok(
    emitted.some((e) => e.type === 'message.updated' && e.messageId === 'm-2004'),
    'oversized non-history sequential scan must detect updated messages',
  );
  assert.ok(
    emitted.some((e) => e.type === 'message.removed' && e.messageId === 'm-100000'),
    'oversized non-history sequential scan must detect removed messages',
  );
});
