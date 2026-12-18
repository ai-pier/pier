import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import type { Session } from '../packages/core/src/index.ts';

function session(activity: Session['activity']): Session {
  return {
    id: 'codex.wait-demo',
    nativeId: 'wait-demo',
    cwd: '/tmp/pier-wait-demo',
    agent: 'codex',
    title: '等待事件演示',
    updatedAt: '2026-12-18T10:00:00.000Z',
    activity,
  };
}

function activityEvents(store: EventStore) {
  return store
    .page(0)
    .map((row) => row.event)
    .filter((event) => event.type === 'session.activity');
}

test('wait signature changes emit session.activity even when state stays idle', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wait-signature-'));
  const store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const idleSubagent = session({
    state: 'idle',
    waiting: [
      {
        kind: 'subagent',
        id: 'agent-1',
        label: 'Review the patch',
        since: '2026-12-18T09:59:00.000Z',
      },
    ],
  });
  store.catalog({ sessions: [idleSubagent], issues: [] }, () => true, ['codex']);
  assert.equal(activityEvents(store).length, 0);

  // Same idle state, but a second concurrent background actor appears.
  const twoWaits = session({
    state: 'idle',
    waiting: [
      {
        kind: 'subagent',
        id: 'agent-1',
        label: 'Review the patch',
        since: '2026-12-18T09:59:00.000Z',
      },
      { kind: 'task', id: 'bash-1', label: 'Run tests', since: '2026-12-18T10:00:00.000Z' },
    ],
  });
  store.catalog({ sessions: [twoWaits], issues: [] }, () => true, ['codex']);
  let events = activityEvents(store);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, 'session.activity');
  assert.deepEqual(
    events[0]?.activity?.waiting?.map((item) => item.id),
    ['agent-1', 'bash-1'],
  );

  // Identical facts must not re-emit (stable signature).
  store.catalog({ sessions: [twoWaits], issues: [] }, () => true, ['codex']);
  assert.equal(activityEvents(store).length, 1);

  // Wait closes while the main turn stays idle: a refresh must still fire.
  const cleared = session({ state: 'idle' });
  store.catalog({ sessions: [cleared], issues: [] }, () => true, ['codex']);
  events = activityEvents(store);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1]?.activity?.waiting, undefined);
});

test('wait signature survives an EventStore restart and suppresses duplicate refresh', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-wait-restart-'));
  let store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const waiting = session({
    state: 'idle',
    waiting: [{ kind: 'timer', id: 'cron_9', label: '夜间汇总' }],
  });
  store.catalog({ sessions: [waiting], issues: [] }, () => true, ['codex']);
  store.close();

  store = new EventStore(dir);
  store.catalog({ sessions: [waiting], issues: [] }, () => true, ['codex']);
  assert.equal(activityEvents(store).length, 0);

  const changed = session({
    state: 'idle',
    waiting: [{ kind: 'timer', id: 'cron_10', label: '夜间汇总' }],
  });
  store.catalog({ sessions: [changed], issues: [] }, () => true, ['codex']);
  assert.equal(activityEvents(store).length, 1);
});
