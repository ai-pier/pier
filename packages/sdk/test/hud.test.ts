import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import type { CatalogPatchEvent, PierEvent, QuotaOverviewItem, Session } from '@ai-pier/core';
import {
  classifyHudSession,
  classifyWorkPhase,
  createQuotaOverviewController,
  createSessionHudController,
  createSharedEventStream,
  deriveHudEntries,
  deriveLeadRoster,
  formatHudCooldownText,
  formatHudCountdown,
  formatHudResetText,
  matchAffectedSessions,
  PierClient,
  PLUGIN_STATE_MAX_BYTES,
  readPluginStateRequest,
  readSessionReadCursorsRequest,
  readSessionTopologyRequest,
  summarizeQuotaOverview,
  writePluginStateRequest,
  type HudScheduler,
  type HudSessionClient,
  type HudTimerHandle,
  type HudVisibility,
  type PierSubscriptionOptions,
} from '../src/index.ts';

class FakeClock implements HudScheduler {
  currentNow: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  constructor(initialIso: string) {
    this.currentNow = Date.parse(initialIso);
  }

  now(): number {
    return this.currentNow;
  }

  get activeTimerCount(): number {
    return this.timers.size;
  }

  setTimeout(fn: () => void, ms: number): HudTimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { at: this.currentNow + ms, fn });
    return id as unknown as HudTimerHandle;
  }

  clearTimeout(handle: HudTimerHandle): void {
    this.timers.delete(handle as unknown as number);
  }

  advance(ms: number): void {
    const target = this.currentNow + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentNow = entry.at;
      entry.fn();
    }
    this.currentNow = target;
  }
}

class FakeVisibility implements HudVisibility {
  visible: boolean;
  private listeners = new Set<(visible: boolean) => void>();

  constructor(initial = true) {
    this.visible = initial;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  isVisible(): boolean {
    return this.visible;
  }

  onChange(listener: (visible: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setVisible(next: boolean): void {
    if (this.visible === next) return;
    this.visible = next;
    for (const listener of [...this.listeners]) listener(next);
  }
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    nativeId: overrides.id,
    title: `Session ${overrides.id}`,
    cwd: '/workspace/demo',
    updatedAt: '2026-12-25T10:00:00.000Z',
    agent: 'codex',
    activity: { state: 'idle', since: '2026-12-25T10:00:00.000Z' },
    ...overrides,
  };
}

function makeQuotaItem(resetsAt: string, remainingPercent: number): QuotaOverviewItem {
  return {
    deviceId: 'local-dev',
    status: 'ok',
    views: [
      {
        target: {
          deviceId: 'local-dev',
          sourceBindingId: 'b1',
          quotaScopeId: 's1',
          owner: { kind: 'runtime', agent: 'codex' },
        },
        freshness: 'fresh',
        connectivity: 'online',
        current: {
          kind: 'available',
          snapshot: {
            label: 'Codex Pro',
            plan: { label: 'Plus' },
            windows: [
              {
                id: '5h',
                label: '5-hour window',
                metric: {
                  kind: 'percent',
                  remainingPercent,
                  usedPercent: 100 - remainingPercent,
                },
                resetsAt,
                state: remainingPercent === 0 ? 'exhausted' : 'ok',
              },
            ],
          },
        },
      },
    ],
  } as unknown as QuotaOverviewItem;
}

test('classifyHudSession and deriveHudEntries enforce strict priority order and cooldown resolution', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const sessions: Session[] = [
    makeSession({
      id: 's-idle',
      updatedAt: '2026-12-25T11:55:00.000Z',
      lastCompletedAt: '2026-12-25T11:50:00.000Z',
    }),
    makeSession({
      id: 's-cooldown',
      agent: 'codex',
      activity: { state: 'failed', since: '2026-12-25T11:58:00.000Z' },
      lastFailure: {
        kind: 'rate_limited',
        detail: '429',
        retryable: true,
        resetsAt: '2026-12-25T12:10:00.000Z',
      },
    }),
    makeSession({
      id: 's-working',
      activity: { state: 'running', since: '2026-12-25T11:59:00.000Z' },
      lastCompletedAt: '2026-12-25T11:58:00.000Z',
    }),
    makeSession({
      id: 's-unread',
      activity: { state: 'idle', since: '2026-12-25T11:57:00.000Z' },
      lastCompletedAt: '2026-12-25T11:57:00.000Z',
    }),
    makeSession({
      id: 's-waiting',
      activity: { state: 'waiting-approval', since: '2026-12-25T11:56:00.000Z' },
    }),
    makeSession({
      id: 's-archived',
      archived: true,
      activity: { state: 'waiting-input', since: '2026-12-25T11:59:30.000Z' },
    }),
  ];

  const entries = deriveHudEntries({
    sessions,
    readCursors: { 's-idle': '2026-12-25T11:55:00.000Z' },
    quotaItems: [],
    now,
    localDeviceId: 'local-dev',
  });

  assert.deepEqual(
    entries.map((e) => [e.id, e.status]),
    [
      ['s-waiting', 'waiting'],
      ['s-unread', 'unread'],
      ['s-working', 'working'],
      ['s-cooldown', 'cooldown'],
      ['s-idle', 'idle'],
    ],
  );
  assert.equal(entries[3]?.cooldown?.source, 'failure');
  assert.equal(entries[3]?.cooldown?.until, '2026-12-25T12:10:00.000Z');

  // A running session is never classified as unread even if lastCompletedAt > readAt.
  const runningEntry = classifyHudSession(sessions[2]!);
  assert.equal(runningEntry.status, 'working');
  assert.equal(runningEntry.unread, true);
});

test('SessionHudController handles markRead optimistic update, failure rollback, SSE incremental patches, visibility pause, and zero-leak dispose', async () => {
  const clock = new FakeClock('2026-12-25T12:00:00.000Z');
  const visibility = new FakeVisibility(true);
  let sessions: Session[] = [
    makeSession({
      id: 'lead-1',
      title: 'Lead 1',
      activity: { state: 'idle', since: '2026-12-25T11:50:00.000Z' },
      lastCompletedAt: '2026-12-25T11:50:00.000Z',
    }),
    makeSession({
      id: 'lead-2',
      title: 'Lead 2',
      activity: { state: 'running', since: '2026-12-25T11:55:00.000Z' },
    }),
  ];
  let failNextMark = false;
  let listCalls = 0;
  let streamListener: ((event: PierEvent) => void) | undefined;
  let streamUnsubscribed = false;

  const client: HudSessionClient = {
    async list() {
      listCalls += 1;
      return { sessions, issues: [] };
    },
    async readSessionReadCursors() {
      return {};
    },
    async markSessionsRead(ids, opts) {
      if (failNextMark) throw new Error('network down');
      const stamp = opts?.readAt ?? new Date(clock.now()).toISOString();
      const cursors: Record<string, string> = {};
      for (const id of ids) cursors[id] = stamp;
      return { cursors, updated: cursors };
    },
  };

  const errors: Error[] = [];
  const controller = createSessionHudController({
    client,
    eventStream: {
      subscribe(onEvent) {
        streamListener = onEvent;
        streamUnsubscribed = false;
        return () => {
          streamUnsubscribed = true;
          streamListener = undefined;
        };
      },
    },
    scheduler: clock,
    visibility,
    pollIntervalMs: 30_000,
    onError: (err) => errors.push(err),
  });

  controller.start();
  await controller.refresh();
  assert.equal(controller.getSnapshot().phase, 'ready');
  assert.equal(controller.getSnapshot().counts.unread, 1);
  assert.equal(controller.getSnapshot().counts.working, 1);

  // 1. Optimistic markRead rollback on failure
  failNextMark = true;
  const failedWrite = controller.markRead('lead-1');
  // Synchronously optimistic -> unread immediately drops to 0
  assert.equal(controller.getSnapshot().counts.unread, 0);
  assert.equal(controller.getSnapshot().pendingReadIds.has('lead-1'), true);
  await assert.rejects(failedWrite, /network down/);
  // Rolled back -> unread restored to 1
  assert.equal(controller.getSnapshot().counts.unread, 1);
  assert.equal(controller.getSnapshot().pendingReadIds.has('lead-1'), false);
  assert.equal(errors.length, 1);

  // 2. Successful markRead persists cursor
  failNextMark = false;
  await controller.markRead('lead-1');
  assert.equal(controller.getSnapshot().counts.unread, 0);
  assert.equal(controller.getSnapshot().byId.get('lead-1')?.status, 'idle');

  // 3. Incremental SSE session.activity patch without refetching full catalog
  const callsBeforeEvent = listCalls;
  streamListener!({
    cursor: 1,
    agent: 'codex',
    observedAt: '2026-12-25T12:00:05.000Z',
    source: 'native',
    type: 'session.activity',
    sessionId: 'lead-2',
    activity: { state: 'waiting-approval', since: '2026-12-25T12:00:05.000Z' },
  });
  assert.equal(listCalls, callsBeforeEvent);
  assert.equal(controller.getSnapshot().byId.get('lead-2')?.status, 'waiting');
  assert.equal(controller.getSnapshot().entries[0]?.id, 'lead-2');

  // 4. Hidden page pauses all timers (zero armed timers)
  visibility.setVisible(false);
  assert.equal(controller.getSnapshot().paused, true);
  assert.equal(controller.hasPendingTimers, false);
  assert.equal(clock.activeTimerCount, 0);

  // 5. Resume after poll interval triggers refresh
  clock.advance(31_000);
  visibility.setVisible(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(controller.getSnapshot().paused, false);
  assert.ok(listCalls > callsBeforeEvent);

  // 6. Dispose cleans up stream, visibility, timers, and listeners
  const unsub = controller.subscribe(() => {});
  assert.equal(controller.listenerCount, 1);
  controller.dispose();
  assert.equal(streamUnsubscribed, true);
  assert.equal(visibility.listenerCount, 0);
  assert.equal(clock.activeTimerCount, 0);
  assert.equal(controller.listenerCount, 0);
  unsub();
});

test('QuotaOverviewController ticks reset countdowns, pauses when hidden, and refreshes after reset', async () => {
  const clock = new FakeClock('2026-12-25T12:00:00.000Z');
  const visibility = new FakeVisibility(true);
  let calls = 0;
  let remaining = 0;

  const quota = createQuotaOverviewController({
    client: {
      async readQuotaOverview() {
        calls += 1;
        return {
          items: [makeQuotaItem('2026-12-25T12:00:05.000Z', remaining)],
        };
      },
    },
    scheduler: clock,
    visibility,
    pollIntervalMs: 60_000,
    tickMs: 1_000,
    locale: 'en',
  });

  quota.start();
  await quota.refresh();
  assert.equal(quota.getSnapshot().exhaustedCount, 1);
  assert.equal(quota.getSnapshot().accounts[0]?.cooldownLabel, '5s');
  assert.equal(formatHudCountdown(65_000, 'zh'), '1分05秒');

  // Tick 2s forward -> countdown updates to 3s
  clock.advance(2_000);
  assert.equal(quota.getSnapshot().accounts[0]?.cooldownLabel, '3s');

  // Hide page -> all timers parked
  visibility.setVisible(false);
  assert.equal(quota.hasPendingTimers, false);
  assert.equal(clock.activeTimerCount, 0);

  // Resume and pass reset instant -> triggers post-reset refresh
  remaining = 100;
  visibility.setVisible(true);
  const callsBeforeReset = calls;
  clock.advance(4_000);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls > callsBeforeReset);
  assert.equal(quota.getSnapshot().exhaustedCount, 0);

  quota.dispose();
  assert.equal(clock.activeTimerCount, 0);
  assert.equal(visibility.listenerCount, 0);
});

test('deriveLeadRoster filters leads vs all sessions and preserves priority order', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const entries = deriveHudEntries({
    sessions: [
      makeSession({
        id: 'lead-a',
        activity: { state: 'running', since: '2026-12-25T11:59:00.000Z' },
      }),
      makeSession({
        id: 'worker-b',
        activity: { state: 'waiting-approval', since: '2026-12-25T11:59:00.000Z' },
      }),
      makeSession({ id: 'lead-c', lastCompletedAt: '2026-12-25T11:58:00.000Z' }),
    ],
    readCursors: {},
    quotaItems: [],
    now,
  });

  const rosterAll = deriveLeadRoster(entries, { leadIds: ['lead-a', 'lead-c'], onlyLeads: false });
  assert.deepEqual(
    rosterAll.entries.map((e) => e.id),
    ['worker-b', 'lead-c', 'lead-a'],
  );
  assert.equal(rosterAll.leadCounts.total, 2);
  assert.equal(rosterAll.allCounts.total, 3);

  const rosterLeads = deriveLeadRoster(entries, { leadIds: ['lead-a', 'lead-c'], onlyLeads: true });
  assert.deepEqual(
    rosterLeads.entries.map((e) => e.id),
    ['lead-c', 'lead-a'],
  );
  assert.deepEqual(rosterLeads.unreadIds, ['lead-c']);
});

test('SessionHudController and QuotaOverviewController guard inflight state across stop()->start() refresh race', async () => {
  let resolveFirstList!: (val: { sessions: Session[]; issues: [] }) => void;
  let resolveSecondList!: (val: { sessions: Session[]; issues: [] }) => void;
  let listCalls = 0;

  const sessionCtrl = createSessionHudController({
    client: {
      list() {
        listCalls += 1;
        if (listCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstList = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveSecondList = resolve;
        });
      },
      async readSessionReadCursors() {
        return {};
      },
      async markSessionsRead() {
        return { cursors: {}, updated: {} };
      },
    },
    pollIntervalMs: 0,
  });

  sessionCtrl.start(); // launches list #1
  assert.equal(listCalls, 1);
  sessionCtrl.stop();
  sessionCtrl.start(); // launches list #2
  assert.equal(listCalls, 2);

  // Settle stale request #1 while #2 is still in flight; #1's finally must NOT clear #2's inflight.
  resolveFirstList({ sessions: [], issues: [] });
  await new Promise((r) => setTimeout(r, 0));

  // Calling refresh() now must join in-flight #2 rather than spawning #3.
  const joined = sessionCtrl.refresh();
  assert.equal(listCalls, 2);
  resolveSecondList({ sessions: [makeSession({ id: 's-new' })], issues: [] });
  await joined;
  assert.equal(sessionCtrl.getSnapshot().entries.length, 1);
  sessionCtrl.dispose();

  // Same race check for QuotaOverviewController
  let resolveQ1!: (val: { items: QuotaOverviewItem[] }) => void;
  let resolveQ2!: (val: { items: QuotaOverviewItem[] }) => void;
  let quotaCalls = 0;
  const quotaCtrl = createQuotaOverviewController({
    client: {
      readQuotaOverview() {
        quotaCalls += 1;
        if (quotaCalls === 1) {
          return new Promise((resolve) => {
            resolveQ1 = resolve;
          });
        }
        return new Promise((resolve) => {
          resolveQ2 = resolve;
        });
      },
    },
    pollIntervalMs: 0,
  });

  quotaCtrl.start();
  assert.equal(quotaCalls, 1);
  quotaCtrl.stop();
  quotaCtrl.start();
  assert.equal(quotaCalls, 2);

  resolveQ1({ items: [] });
  await new Promise((r) => setTimeout(r, 0));

  const joinedQ = quotaCtrl.refresh();
  assert.equal(quotaCalls, 2);
  resolveQ2({ items: [] });
  await joinedQ;
  assert.equal(quotaCtrl.getSnapshot().phase, 'ready');
  quotaCtrl.dispose();
});

test('readSessionReadCursorsRequest chunks >16KB query strings and rejects/strips prototype-pollution keys', async () => {
  const seenPaths: string[] = [];
  const longIds = Array.from(
    { length: 180 },
    (_, i) => `session-long-identifier-${String(i).padStart(4, '0')}-${'x'.repeat(90)}`,
  );

  const cursors = await readSessionReadCursorsRequest(
    async <T>(path: string): Promise<T> => {
      seenPaths.push(path);
      const url = new URL('http://localhost' + path);
      const ids = (url.searchParams.get('sessionIds') ?? '').split(',').filter(Boolean);
      const out: Record<string, string> = {};
      for (const id of ids) out[id] = '2026-12-25T10:00:00.000Z';
      // Inject a prototype-pollution key into server payload to verify sanitization
      Object.defineProperty(out, '__proto__', {
        value: '2026-12-25T10:00:00.000Z',
        enumerable: true,
      });
      Object.defineProperty(out, 'constructor', {
        value: '2026-12-25T10:00:00.000Z',
        enumerable: true,
      });
      return { cursors: out } as T;
    },
    { sessionIds: longIds },
  );

  assert.ok(seenPaths.length >= 2, `Expected chunked requests, got ${seenPaths.length}`);
  for (const path of seenPaths) {
    assert.ok(path.length <= 16_384, `Query path exceeded 16KB: ${path.length}`);
  }
  assert.equal(Object.getPrototypeOf(cursors), null);
  assert.equal(Object.keys(cursors).length, longIds.length);
  assert.equal(Object.hasOwn(cursors, '__proto__'), false);
  assert.equal(Object.hasOwn(cursors, 'constructor'), false);

  await assert.rejects(
    readSessionReadCursorsRequest(async <T>() => ({ cursors: {} }) as T, {
      sessionIds: ['__proto__'],
    }),
    /Invalid session ID/,
  );
});

test('classifyWorkPhase covers common tools, namespaces, shell disambiguation, and zh/en focus text', () => {
  assert.equal(classifyWorkPhase('read_file'), 'research');
  assert.equal(classifyWorkPhase('mcp:grep_search'), 'research');
  assert.equal(classifyWorkPhase('edit_file'), 'build');
  assert.equal(classifyWorkPhase('apply_patch'), 'build');
  assert.equal(classifyWorkPhase('vitest'), 'verify');
  assert.equal(classifyWorkPhase('playwright'), 'verify');
  assert.equal(classifyWorkPhase('run_command', 'Running unit tests'), 'verify');
  assert.equal(classifyWorkPhase('bash', '修改配置文件'), 'build');
  assert.equal(classifyWorkPhase('shell', '查看 git 日志与代码结构'), 'research');
  assert.equal(classifyWorkPhase(undefined, '执行全量回归验证与门禁'), 'verify');
  assert.equal(classifyWorkPhase(null, 'Implementing custom dock component'), 'build');
  assert.equal(classifyWorkPhase(undefined, '调研插件架构'), 'research');
  assert.equal(classifyWorkPhase(undefined, undefined), 'research');
});

test('readSessionTopologyRequest chunks queries and controllers expose topology & quota capability meta', async () => {
  const seenPaths: string[] = [];
  const longIds = Array.from(
    { length: 160 },
    (_, i) => `topo-session-${String(i).padStart(4, '0')}-${'y'.repeat(90)}`,
  );
  const topoRes = await readSessionTopologyRequest(
    async <T>(path: string): Promise<T> => {
      seenPaths.push(path);
      const url = new URL('http://localhost' + path);
      const ids = (url.searchParams.get('sessionIds') ?? '').split(',').filter(Boolean);
      const items: Record<string, unknown> = {};
      for (const id of ids) items[id] = { groupId: 'g1', role: 'lead', badge: 'Lead' };
      Object.defineProperty(items, '__proto__', { value: { role: 'lead' }, enumerable: true });
      return { available: true, hasProvider: true, providerCount: 1, items } as T;
    },
    { sessionIds: longIds },
  );
  assert.ok(seenPaths.length >= 2);
  assert.equal(topoRes.hasProvider, true);
  assert.equal(topoRes.available, true);
  assert.equal(Object.getPrototypeOf(topoRes.items), null);
  assert.equal(Object.keys(topoRes.items).length, longIds.length);
  assert.equal(Object.hasOwn(topoRes.items, '__proto__'), false);

  const sessions = [
    makeSession({ id: 'lead-s', title: 'Lead' }),
    makeSession({ id: 'child-s', title: 'Child' }),
  ];
  const ctrl = createSessionHudController({
    client: {
      async list() {
        return { sessions, issues: [] };
      },
      async readSessionReadCursors() {
        return {};
      },
      async markSessionsRead(ids) {
        const cursors: Record<string, string> = {};
        for (const id of ids) cursors[id] = '2026-12-25T12:00:00.000Z';
        return { cursors, updated: cursors };
      },
      async readSessionTopology() {
        return {
          available: true,
          hasProvider: true,
          providerCount: 1,
          items: {
            'lead-s': { groupId: 'g1', groupTitle: 'Core', role: 'lead', badge: 'Lead' },
            'child-s': { groupId: 'g1', role: 'managed_child', isManagedChild: true },
          },
        };
      },
    },
    pollIntervalMs: 0,
  });
  await ctrl.refresh();
  const snap = ctrl.getSnapshot();
  assert.equal(snap.topologyHasProvider, true);
  assert.equal(snap.topologyAvailable, true);
  assert.equal(snap.byId.get('lead-s')?.topology?.groupTitle, 'Core');
  const roster = deriveLeadRoster(snap.entries, { onlyLeads: true });
  assert.deepEqual(
    roster.entries.map((e) => e.id),
    ['lead-s'],
  );
  ctrl.dispose();

  const qCtrl = createQuotaOverviewController({
    client: {
      async readQuotaOverview() {
        return {
          items: [],
          available: false,
          hasProvider: false,
          supportedChannelCount: 0,
          emptyReason: 'no_provider',
        };
      },
    },
    pollIntervalMs: 0,
  });
  await qCtrl.refresh();
  assert.equal(qCtrl.getSnapshot().quotaHasProvider, false);
  assert.equal(qCtrl.getSnapshot().quotaAvailable, false);
  assert.equal(qCtrl.getSnapshot().emptyReason, 'no_provider');
  qCtrl.dispose();
});

test('readPluginStateRequest and writePluginStateRequest validate pluginId, prototype keys, and 64KB limit', async () => {
  await assert.rejects(
    readPluginStateRequest(async <T>() => ({ state: null, updatedAt: null }) as T, '../bad'),
    /Invalid plugin ID/,
  );
  await assert.rejects(
    writePluginStateRequest(
      async <T>() => ({ state: null, updatedAt: null }) as T,
      'valid-plugin',
      { huge: 'z'.repeat(PLUGIN_STATE_MAX_BYTES + 1) },
    ),
    /65536/,
  );
  const polluted = JSON.parse('{"a":{"prototype":{}}}') as Record<string, unknown>;
  await assert.rejects(
    writePluginStateRequest(
      async <T>() => ({ state: null, updatedAt: null }) as T,
      'valid-plugin',
      polluted,
    ),
    /Forbidden key/,
  );
});

test('formatHudResetText and formatHudCooldownText avoid duplicate resetting wording in zh and en', () => {
  assert.equal(formatHudCountdown(0, 'zh'), '即将重置');
  assert.equal(formatHudCountdown(0, 'en'), 'resetting');

  // Zero / expired countdown must never produce "即将重置后重置" or "resets resetting"
  assert.equal(formatHudResetText({ resetInMs: 0, resetLabel: '即将重置' }, 'zh'), '即将重置');
  assert.equal(formatHudResetText({ resetInMs: 0, resetLabel: 'resetting' }, 'en'), 'resetting');
  assert.equal(formatHudResetText({ resetInMs: 0 }, 'zh'), '即将重置');
  assert.equal(formatHudResetText({ resetInMs: 0 }, 'en'), 'resetting');
  assert.equal(formatHudResetText({ resetInMs: -500 }, 'zh'), '即将重置');
  assert.equal(formatHudResetText({ resetLabel: '即将重置' }, 'zh'), '即将重置');
  assert.equal(formatHudResetText({ resetLabel: 'resetting' }, 'en'), 'resetting');

  // Positive countdown keeps standard wording
  assert.equal(
    formatHudResetText({ resetInMs: 65_000, resetLabel: '1分05秒' }, 'zh'),
    '1分05秒后重置',
  );
  assert.equal(
    formatHudResetText({ resetInMs: 65_000, resetLabel: '1m 05s' }, 'en'),
    'resets 1m 05s',
  );
  assert.equal(formatHudResetText({ resetInMs: 65_000 }, 'zh'), '1分05秒后重置');
  assert.equal(formatHudResetText({}, 'zh'), undefined);

  // Cooldown badge must never produce "冷却 即将重置" or "Reset resetting"
  assert.equal(
    formatHudCooldownText({ cooldownInMs: 0, cooldownLabel: '即将重置' }, 'zh'),
    '即将重置',
  );
  assert.equal(
    formatHudCooldownText({ cooldownInMs: 0, cooldownLabel: 'resetting' }, 'en'),
    'Resetting',
  );
  assert.equal(
    formatHudCooldownText({ cooldownInMs: 300_000, cooldownLabel: '5分00秒' }, 'zh'),
    '冷却 5分00秒',
  );
  assert.equal(
    formatHudCooldownText({ cooldownInMs: 300_000, cooldownLabel: '5m 00s' }, 'en'),
    'Reset 5m 00s',
  );
  assert.equal(formatHudCooldownText({}, 'zh'), '已耗尽');
  assert.equal(formatHudCooldownText({}, 'en'), 'Exhausted');
});

test('summarizeQuotaOverview filters empty unsupported views while keeping failed and windowed views', async () => {
  const now = Date.parse('2026-12-26T00:30:00.000Z');
  const observedAt = '2026-12-26T00:25:00.000Z';
  const items: QuotaOverviewItem[] = [
    {
      deviceId: 'dev-1',
      status: 'ready',
      views: [
        // 1. Unsupported + empty unavailable -> MUST be filtered
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'b-unsup-1',
            quotaScopeId: 'scope-unsup-1',
            accountGeneration: 'g1',
            owner: { kind: 'provider', providerId: 'custom-gateway-1' },
          },
          capabilities: { passive: false, active: 'unsupported' },
          current: { kind: 'unavailable', reason: 'unsupported' },
          freshness: 'stale',
          connectivity: 'online',
        },
        // 2. Unsupported + available with 0 windows -> MUST be filtered
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'b-unsup-2',
            quotaScopeId: 'scope-unsup-2',
            accountGeneration: 'g2',
            owner: { kind: 'provider', providerId: 'custom-gateway-2' },
          },
          capabilities: { passive: false, active: 'unsupported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'b-unsup-2',
                quotaScopeId: 'scope-unsup-2',
                accountGeneration: 'g2',
                owner: { kind: 'provider', providerId: 'custom-gateway-2' },
              },
              label: 'Empty Gateway',
              observedAt,
              completeness: 'partial',
              windows: [],
            },
          },
          freshness: 'stale',
          connectivity: 'online',
        },
        // 3. Unsupported + failed -> MUST be kept (error signal)
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'b-failed',
            quotaScopeId: 'scope-failed',
            accountGeneration: 'g3',
            owner: { kind: 'provider', providerId: 'gateway-failed' },
          },
          capabilities: { passive: false, active: 'unsupported' },
          current: { kind: 'failed', code: 'upstream-error' },
          freshness: 'stale',
          connectivity: 'online',
        },
        // 4. Unsupported active, but passive observation populated windows -> MUST be kept
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'b-passive',
            quotaScopeId: 'scope-passive',
            accountGeneration: 'g4',
            owner: { kind: 'provider', providerId: 'gateway-passive' },
          },
          capabilities: { passive: true, active: 'unsupported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'b-passive',
                quotaScopeId: 'scope-passive',
                accountGeneration: 'g4',
                owner: { kind: 'provider', providerId: 'gateway-passive' },
              },
              label: 'Passive Gateway',
              observedAt,
              completeness: 'partial',
              windows: [
                {
                  id: 'w-passive',
                  label: 'Daily',
                  modelMatch: { kind: 'all' },
                  metric: { kind: 'percent', remainingPercent: 40, usedPercent: 60 },
                  observedAt,
                  source: 'event',
                },
              ],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
        },
        // 5. Supported + empty -> MUST be kept
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'b-supported-empty',
            quotaScopeId: 'scope-supported-empty',
            accountGeneration: 'g5',
            owner: { kind: 'runtime', agent: 'claude' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
        },
      ],
    },
  ];

  const summary = summarizeQuotaOverview(items, now, 'zh');
  assert.equal(summary.unsupportedCount, 2);
  assert.equal(summary.accounts.length, 3);
  assert.deepEqual(
    summary.accounts.map((a) => a.label),
    ['gateway-failed', 'Passive Gateway', 'claude'],
  );

  // When every view is an empty unsupported view, QuotaOverviewController reports no_supported_channel
  const onlyUnsupportedCtrl = createQuotaOverviewController({
    client: {
      async readQuotaOverview() {
        return {
          items: [
            {
              deviceId: 'dev-1',
              status: 'ready',
              views: items[0]!.views.slice(0, 2),
            },
          ],
        };
      },
    },
    pollIntervalMs: 0,
  });
  await onlyUnsupportedCtrl.refresh();
  const snap = onlyUnsupportedCtrl.getSnapshot();
  assert.equal(snap.accounts.length, 0);
  assert.equal(snap.unsupportedCount, 2);
  assert.equal(snap.supportedChannelCount, 0);
  assert.equal(snap.emptyReason, 'no_supported_channel');
  onlyUnsupportedCtrl.dispose();
});

test('summarizeQuotaOverview merges same-device runtime views sharing quotaScopeId and matchAffectedSessions matches all merged owners', () => {
  const now = Date.parse('2026-12-26T00:30:00.000Z');
  const resetsAt = '2026-12-26T00:45:00.000Z';

  const makeWindow = (remainingPercent: number, observedAt: string) => ({
    id: '5h',
    label: '5h window',
    modelMatch: { kind: 'all' as const },
    metric: { kind: 'percent' as const, remainingPercent, usedPercent: 100 - remainingPercent },
    resetsAt,
    observedAt,
    source: 'active' as const,
    state: remainingPercent === 0 ? ('exhausted' as const) : ('allowed' as const),
  });

  const items: QuotaOverviewItem[] = [
    {
      deviceId: 'dev-1',
      status: 'ready',
      views: [
        // Older agy-app view sharing scope-agy-shared
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy-app.b1',
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-1',
            owner: { kind: 'runtime', agent: 'agy-app' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy-app.b1',
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-1',
                owner: { kind: 'runtime', agent: 'agy-app' },
              },
              label: 'Agy App',
              observedAt: '2026-12-26T00:20:00.000Z',
              completeness: 'complete',
              windows: [makeWindow(0, '2026-12-26T00:20:00.000Z')],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:20:00.000Z',
        },
        // Newer agy view sharing the exact same quotaScopeId -> wins as primary, both owners kept
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'agy.b2',
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-1',
            owner: { kind: 'runtime', agent: 'agy' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'agy.b2',
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-1',
                owner: { kind: 'runtime', agent: 'agy' },
              },
              label: 'Agy CLI',
              observedAt: '2026-12-26T00:25:00.000Z',
              completeness: 'complete',
              windows: [makeWindow(0, '2026-12-26T00:25:00.000Z')],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: '2026-12-26T00:25:00.000Z',
        },
        // Two independent proxy gateways sharing a scope string -> MUST NOT merge (different providerId)
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'gw-a.b1',
            quotaScopeId: 'shared-gw-scope',
            accountGeneration: 'gen-2',
            owner: { kind: 'provider', providerId: 'gw-alpha' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'gw-a.b1',
                quotaScopeId: 'shared-gw-scope',
                accountGeneration: 'gen-2',
                owner: { kind: 'provider', providerId: 'gw-alpha' },
              },
              label: 'Gateway Alpha',
              observedAt: '2026-12-26T00:24:00.000Z',
              completeness: 'complete',
              windows: [makeWindow(60, '2026-12-26T00:24:00.000Z')],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
        },
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'gw-b.b1',
            quotaScopeId: 'shared-gw-scope',
            accountGeneration: 'gen-3',
            owner: { kind: 'provider', providerId: 'gw-beta' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'gw-b.b1',
                quotaScopeId: 'shared-gw-scope',
                accountGeneration: 'gen-3',
                owner: { kind: 'provider', providerId: 'gw-beta' },
              },
              label: 'Gateway Beta',
              observedAt: '2026-12-26T00:24:00.000Z',
              completeness: 'complete',
              windows: [makeWindow(80, '2026-12-26T00:24:00.000Z')],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
        },
        // Empty quotaScopeId views -> MUST NOT merge
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'empty-1',
            quotaScopeId: '',
            accountGeneration: 'gen-4',
            owner: { kind: 'runtime', agent: 'codex' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
        },
        {
          target: {
            deviceId: 'dev-1',
            sourceBindingId: 'empty-2',
            quotaScopeId: '   ',
            accountGeneration: 'gen-5',
            owner: { kind: 'runtime', agent: 'claude' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: { kind: 'unavailable', reason: 'not-observed' },
          freshness: 'stale',
          connectivity: 'online',
        },
      ],
    },
    // Different device with same quotaScopeId -> MUST stay separate
    {
      deviceId: 'dev-2',
      status: 'ready',
      views: [
        {
          target: {
            deviceId: 'dev-2',
            sourceBindingId: 'agy.remote',
            quotaScopeId: 'scope-agy-shared',
            accountGeneration: 'gen-1',
            owner: { kind: 'runtime', agent: 'agy' },
          },
          capabilities: { passive: false, active: 'supported' },
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target: {
                deviceId: 'dev-2',
                sourceBindingId: 'agy.remote',
                quotaScopeId: 'scope-agy-shared',
                accountGeneration: 'gen-1',
                owner: { kind: 'runtime', agent: 'agy' },
              },
              label: 'Remote Agy',
              observedAt: '2026-12-26T00:25:00.000Z',
              completeness: 'complete',
              windows: [makeWindow(50, '2026-12-26T00:25:00.000Z')],
            },
          },
          freshness: 'fresh',
          connectivity: 'online',
        },
      ],
    },
  ];

  const summary = summarizeQuotaOverview(items, now, 'zh');
  // 1 merged Agy + 2 distinct gateways + 2 empty-scope runtimes + 1 remote Agy = 6
  assert.equal(summary.accounts.length, 6);
  assert.equal(summary.exhaustedCount, 1);

  const mergedAgy = summary.accounts[0]!;
  assert.equal(mergedAgy.label, 'Agy CLI');
  assert.deepEqual(mergedAgy.owner, { kind: 'runtime', agent: 'agy' });
  assert.deepEqual(mergedAgy.owners, [
    { kind: 'runtime', agent: 'agy' },
    { kind: 'runtime', agent: 'agy-app' },
  ]);

  // Verify matchAffectedSessions highlights cooldown sessions for BOTH agy and agy-app
  const hudEntries = deriveHudEntries({
    sessions: [
      makeSession({ id: 's-agy-app', agent: 'agy-app', title: 'Agy App Session' }),
      makeSession({ id: 's-agy-cli', agent: 'agy', title: 'Agy CLI Session' }),
      makeSession({
        id: 's-agy-proxy',
        agent: 'agy',
        provider: 'gw-alpha',
        title: 'Agy via Gateway',
      }),
      makeSession({
        id: 's-agy-remote',
        agent: 'agy',
        device: { id: 'dev-2', name: 'Remote', online: true },
        title: 'Remote Agy Session',
      }),
      makeSession({ id: 's-codex', agent: 'codex', title: 'Codex Session' }),
    ],
    readCursors: {},
    quotaItems: items,
    now,
    localDeviceId: 'dev-1',
  });

  const matched = matchAffectedSessions(mergedAgy, hudEntries, 'dev-1');
  assert.deepEqual(matched.map((entry) => entry.id).sort(), ['s-agy-app', 's-agy-cli']);

  // P2-3: Without localDeviceId, local sessions (missing session.device) fail closed and never leak onto remote accounts,
  // while sessions carrying an explicit session.device.id still match their exact device account.
  const remoteAgyAccount = summary.accounts.find((a) => a.deviceId === 'dev-2')!;
  const remoteCooldownEntries = [
    classifyHudSession(makeSession({ id: 's-local-cool', agent: 'agy', title: 'Local Cooldown' }), {
      cooldown: { source: 'failure', until: resetsAt },
    }),
    classifyHudSession(
      makeSession({
        id: 's-remote-cool',
        agent: 'agy',
        device: { id: 'dev-2', name: 'Remote', online: true },
        title: 'Remote Cooldown',
      }),
      { cooldown: { source: 'failure', until: resetsAt } },
    ),
  ];
  assert.deepEqual(matchAffectedSessions(mergedAgy, remoteCooldownEntries, undefined), []);
  assert.deepEqual(
    matchAffectedSessions(remoteAgyAccount, remoteCooldownEntries, undefined).map((e) => e.id),
    ['s-remote-cool'],
  );
  assert.deepEqual(
    matchAffectedSessions(remoteAgyAccount, remoteCooldownEntries, 'dev-1').map((e) => e.id),
    ['s-remote-cool'],
  );
  assert.deepEqual(
    matchAffectedSessions(mergedAgy, remoteCooldownEntries, 'dev-1').map((e) => e.id),
    ['s-local-cool'],
  );
});

test('R1 P1-1 & P2-1: quotaMergeKey isolates generation mismatch, scope-unverified, placeholder scopes, and filters reason=unsupported without capabilities', () => {
  const now = Date.parse('2026-12-26T00:30:00.000Z');
  const observedAt = '2026-12-26T00:25:00.000Z';
  const sampleWindow = {
    id: '5h',
    label: '5h window',
    modelMatch: { kind: 'all' as const },
    metric: { kind: 'percent' as const, remainingPercent: 70, usedPercent: 30 },
    observedAt,
    source: 'active' as const,
  };

  const makeAvailableView = (
    agent: 'agy' | 'agy-app' | 'codex' | 'claude',
    opts: {
      deviceId?: string;
      binding: string;
      scopeId: string;
      generation: string;
      label: string;
    },
  ) => ({
    target: {
      deviceId: opts.deviceId ?? 'dev-1',
      sourceBindingId: opts.binding,
      quotaScopeId: opts.scopeId,
      accountGeneration: opts.generation,
      owner: { kind: 'runtime' as const, agent },
    },
    capabilities: { passive: false, active: 'supported' as const },
    current: {
      kind: 'available' as const,
      snapshot: {
        version: 1 as const,
        target: {
          deviceId: opts.deviceId ?? 'dev-1',
          sourceBindingId: opts.binding,
          quotaScopeId: opts.scopeId,
          accountGeneration: opts.generation,
          owner: { kind: 'runtime' as const, agent },
        },
        label: opts.label,
        observedAt,
        completeness: 'complete' as const,
        windows: [sampleWindow],
      },
    },
    freshness: 'fresh' as const,
    connectivity: 'online' as const,
  });

  // 1. Different accountGeneration on same device + quotaScopeId must NOT merge
  const diffGen = summarizeQuotaOverview(
    [
      {
        deviceId: 'dev-1',
        status: 'ready',
        views: [
          makeAvailableView('agy-app', {
            binding: 'b1',
            scopeId: 'opaque-pool-1',
            generation: 'gen-A',
            label: 'Agy App Gen A',
          }),
          makeAvailableView('agy', {
            binding: 'b2',
            scopeId: 'opaque-pool-1',
            generation: 'gen-B',
            label: 'Agy CLI Gen B',
          }),
        ],
      },
    ],
    now,
    'zh',
  );
  assert.equal(diffGen.accounts.length, 2);
  assert.deepEqual(diffGen.accounts[0]?.owners, [{ kind: 'runtime', agent: 'agy-app' }]);
  assert.deepEqual(diffGen.accounts[1]?.owners, [{ kind: 'runtime', agent: 'agy' }]);

  // 2. Missing / blank accountGeneration must NOT merge different runtimes
  const missingGen = summarizeQuotaOverview(
    [
      {
        deviceId: 'dev-1',
        status: 'ready',
        views: [
          makeAvailableView('codex', {
            binding: 'b1',
            scopeId: 'opaque-pool-2',
            generation: '',
            label: 'Codex No Gen',
          }),
          makeAvailableView('claude', {
            binding: 'b2',
            scopeId: 'opaque-pool-2',
            generation: '   ',
            label: 'Claude No Gen',
          }),
        ],
      },
    ],
    now,
    'zh',
  );
  assert.equal(missingGen.accounts.length, 2);

  // 3. scope-unverified view (even with matching scope+generation & stale lastSnapshot) stays isolated and never pollutes owners
  const unverifiedIsolation = summarizeQuotaOverview(
    [
      {
        deviceId: 'dev-1',
        status: 'ready',
        views: [
          makeAvailableView('agy-app', {
            binding: 'b-verified',
            scopeId: 'opaque-pool-3',
            generation: 'gen-3',
            label: 'Verified Agy App',
          }),
          {
            target: {
              deviceId: 'dev-1',
              sourceBindingId: 'b-unverified',
              quotaScopeId: 'opaque-pool-3',
              accountGeneration: 'gen-3',
              owner: { kind: 'runtime', agent: 'agy' },
            },
            capabilities: { passive: false, active: 'supported' },
            current: { kind: 'unavailable', reason: 'scope-unverified' },
            lastSnapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'b-unverified',
                quotaScopeId: 'opaque-pool-3',
                accountGeneration: 'gen-3',
                owner: { kind: 'runtime', agent: 'agy' },
              },
              label: 'Stale Unverified Agy',
              observedAt: '2026-12-26T00:01:00.000Z',
              completeness: 'complete',
              windows: [sampleWindow],
            },
            freshness: 'stale',
            connectivity: 'online',
          },
        ],
      },
    ],
    now,
    'zh',
  );
  assert.equal(unverifiedIsolation.accounts.length, 2);
  assert.deepEqual(unverifiedIsolation.accounts[0]?.owners, [
    { kind: 'runtime', agent: 'agy-app' },
  ]);
  assert.deepEqual(unverifiedIsolation.accounts[1]?.owners, [{ kind: 'runtime', agent: 'agy' }]);

  // 4. Non-opaque placeholder quotaScopeIds (case-insensitive) must NEVER merge unrelated runtimes
  for (const placeholder of [
    'default',
    'Default',
    'native',
    'LOCAL',
    'unknown',
    'unverified',
    'none',
  ]) {
    const res = summarizeQuotaOverview(
      [
        {
          deviceId: 'dev-1',
          status: 'ready',
          views: [
            makeAvailableView('codex', {
              binding: 'b-codex',
              scopeId: placeholder,
              generation: 'gen-1',
              label: 'Codex',
            }),
            makeAvailableView('claude', {
              binding: 'b-claude',
              scopeId: placeholder,
              generation: 'gen-1',
              label: 'Claude',
            }),
          ],
        },
      ],
      now,
      'zh',
    );
    assert.equal(res.accounts.length, 2, `Placeholder scope "${placeholder}" must not merge`);
  }

  // 5. Pipe delimiter in deviceId/scopeId cannot collide
  const delimiterCheck = summarizeQuotaOverview(
    [
      {
        deviceId: 'a|b',
        status: 'ready',
        views: [
          makeAvailableView('codex', {
            deviceId: 'a|b',
            binding: 'b1',
            scopeId: 'c',
            generation: 'gen-1',
            label: 'Dev AB',
          }),
        ],
      },
      {
        deviceId: 'a',
        status: 'ready',
        views: [
          makeAvailableView('claude', {
            deviceId: 'a',
            binding: 'b2',
            scopeId: 'b|c',
            generation: 'gen-1',
            label: 'Dev A',
          }),
        ],
      },
    ],
    now,
    'zh',
  );
  assert.equal(delimiterCheck.accounts.length, 2);

  // 6. P2-1: Omitted capabilities + current.reason === 'unsupported' with 0 windows is filtered, while lastSnapshot with windows is kept
  const reasonUnsupported = summarizeQuotaOverview(
    [
      {
        deviceId: 'dev-1',
        status: 'ready',
        views: [
          {
            target: {
              deviceId: 'dev-1',
              sourceBindingId: 'b-no-cap-empty',
              quotaScopeId: 'scope-no-cap-1',
              accountGeneration: 'g1',
              owner: { kind: 'provider', providerId: 'legacy-gw-1' },
            },
            current: { kind: 'unavailable', reason: 'unsupported' },
            freshness: 'stale',
            connectivity: 'online',
          },
          {
            target: {
              deviceId: 'dev-1',
              sourceBindingId: 'b-no-cap-windowed',
              quotaScopeId: 'scope-no-cap-2',
              accountGeneration: 'g2',
              owner: { kind: 'provider', providerId: 'legacy-gw-2' },
            },
            current: { kind: 'unavailable', reason: 'unsupported' },
            lastSnapshot: {
              version: 1,
              target: {
                deviceId: 'dev-1',
                sourceBindingId: 'b-no-cap-windowed',
                quotaScopeId: 'scope-no-cap-2',
                accountGeneration: 'g2',
                owner: { kind: 'provider', providerId: 'legacy-gw-2' },
              },
              label: 'Legacy Cached Gateway',
              observedAt,
              completeness: 'partial',
              windows: [sampleWindow],
            },
            freshness: 'stale',
            connectivity: 'online',
          },
        ],
      },
    ],
    now,
    'zh',
  );
  assert.equal(reasonUnsupported.unsupportedCount, 1);
  assert.equal(reasonUnsupported.accounts.length, 1);
  assert.equal(reasonUnsupported.accounts[0]?.label, 'Legacy Cached Gateway');
});

test('R1 P1-14: SessionHudController receives catalog updates from catalog.patch-only SSE via both SharedEventStream and PierClient', async (t) => {
  // 1. Via SharedEventStream (emits only onCatalogPatch, zero onCatalog)
  let underlyingOptions: PierSubscriptionOptions | undefined;
  const sharedStream = createSharedEventStream({
    subscribe(_onEvent, options) {
      underlyingOptions = options;
      options?.onReady?.(1, false, { catalogRevision: 1 });
      return () => {};
    },
  });
  t.after(() => sharedStream.close());

  let listCount = 0;
  const clock = new FakeClock('2026-12-31T10:00:00.000Z');
  const visibility = new FakeVisibility(true);
  const hudViaShared = createSessionHudController({
    client: {
      async list() {
        listCount += 1;
        return {
          sessions: [
            makeSession({
              id: 'codex:hud-patch-1',
              title: listCount === 1 ? 'Initial Title' : 'Updated After Catalog Patch',
              activity: {
                state: listCount === 1 ? 'idle' : 'running',
                since: '2026-12-31T10:00:00.000Z',
              },
            }),
          ],
          issues: [],
        };
      },
      async readSessionReadCursors() {
        return {};
      },
      async markSessionsRead() {
        return { cursors: {}, updated: {} };
      },
    },
    eventStream: sharedStream,
    scheduler: clock,
    visibility,
    pollIntervalMs: 0,
    refreshDebounceMs: 50,
  });
  t.after(() => hudViaShared.stop());
  hudViaShared.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(listCount, 1);
  assert.equal(hudViaShared.getSnapshot().entries[0]?.session.title, 'Initial Title');

  const patchEvent: CatalogPatchEvent = {
    baseRevision: 1,
    revision: 2,
    changes: [
      {
        revision: 2,
        op: 'upsert',
        sessionId: 'codex:hud-patch-1',
        session: makeSession({
          id: 'codex:hud-patch-1',
          title: 'Updated After Catalog Patch',
          activity: { state: 'running', since: '2026-12-31T10:00:05.000Z' },
        }),
        recordedAt: '2026-12-31T10:00:05.000Z',
      },
    ],
  };
  underlyingOptions!.onCatalogPatch!(patchEvent);
  clock.advance(60);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(
    listCount,
    2,
    'SessionHudController must refresh on SharedEventStream catalog.patch',
  );
  assert.equal(hudViaShared.getSnapshot().entries[0]?.session.title, 'Updated After Catalog Patch');

  // 2. Via real PierClient SSE HTTP stream emitting ONLY `event: catalog.patch` (no `event: catalog`)
  let httpListCalls = 0;
  let sendSsePatch!: () => void;
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/sessions/read-cursors') {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ cursors: {} }));
      return;
    }
    if (pathname === '/api/sessions/topology') {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ available: false, hasProvider: false, items: {} }));
      return;
    }
    if (pathname === '/api/sessions') {
      httpListCalls += 1;
      const body = JSON.stringify({
        catalog: { revision: httpListCalls },
        sessions: [
          makeSession({
            id: 'codex:hud-sse-1',
            title: httpListCalls === 1 ? 'SSE Initial' : 'SSE Refreshed Via Patch',
          }),
        ],
        issues: [],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
      return;
    }
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      req.on('close', () => res.end());
      res.write(`id: 1\nevent: ready\ndata: {"catalogRevision":1}\n\n`);
      sendSsePatch = () => {
        res.write(
          `event: catalog.patch\ndata: ${JSON.stringify({
            baseRevision: 1,
            revision: 2,
            changes: [
              {
                revision: 2,
                op: 'upsert',
                sessionId: 'codex:hud-sse-1',
                session: makeSession({
                  id: 'codex:hud-sse-1',
                  title: 'SSE Refreshed Via Patch',
                }),
                recordedAt: '2026-12-31T10:01:00.000Z',
              },
            ],
          } satisfies CatalogPatchEvent)}\n\n`,
        );
      };
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const client = new PierClient({ baseUrl: `http://127.0.0.1:${addr.port}`, token: 'hud-tok' });
  const hudViaClient = createSessionHudController({
    client,
    visibility: new FakeVisibility(true),
    pollIntervalMs: 0,
    refreshDebounceMs: 15,
  });
  t.after(() => hudViaClient.stop());
  hudViaClient.start();

  const deadline = Date.now() + 5_000;
  while (
    (!sendSsePatch ||
      httpListCalls < 1 ||
      hudViaClient.getSnapshot().entries[0]?.session.title !== 'SSE Initial') &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(httpListCalls, 1);
  assert.ok(sendSsePatch, 'SSE stream should connect');
  sendSsePatch();

  while (
    (httpListCalls < 2 ||
      hudViaClient.getSnapshot().entries[0]?.session.title !== 'SSE Refreshed Via Patch') &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(
    httpListCalls,
    2,
    'SessionHudController subscribed via PierClient must refresh when server emits only catalog.patch',
  );
  assert.equal(hudViaClient.getSnapshot().entries[0]?.session.title, 'SSE Refreshed Via Patch');
});
