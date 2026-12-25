import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierEvent, QuotaOverviewItem, Session } from '@ai-pier/core';
import {
  classifyHudSession,
  createQuotaOverviewController,
  createSessionHudController,
  deriveHudEntries,
  deriveLeadRoster,
  formatHudCountdown,
  type HudScheduler,
  type HudSessionClient,
  type HudTimerHandle,
  type HudVisibility,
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
