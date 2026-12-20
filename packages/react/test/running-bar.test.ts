import assert from 'node:assert/strict';
import test from 'node:test';
import { elapsed } from '../src/flow/duration.ts';
import {
  runningBarPresentation,
  sectionDuration,
  workDisclosureLabel,
} from '../src/flow/run-presentation.ts';

const running = { state: 'running', since: '2026-01-02T01:00:00Z' } as const;
const turn = { id: 'active', status: 'running', startedAt: '2026-01-02T01:02:00Z' } as const;

test('without a document the running bar defaults to Chinese and keeps section time separate', () => {
  assert.deepEqual(runningBarPresentation(running), {
    state: 'running',
    label: '正在工作…',
    start: Date.parse(running.since),
  });
  assert.deepEqual(runningBarPresentation(running, [turn]), {
    state: 'running',
    label: '本轮用时',
    start: Date.parse(turn.startedAt),
  });
  assert.equal(sectionDuration(59000), '本段用时 59s');
  assert.equal(sectionDuration(3780000), '本段用时 1 小时 3 分');
  assert.equal(workDisclosureLabel(false, 90120000), '已工作 1 天 1 小时 2 分');
  assert.equal(workDisclosureLabel(true, undefined, 'Native · 执行'), 'Native · 执行');
  assert.equal(workDisclosureLabel(true), '正在工作…');
  assert.equal(elapsed(86400000, true), '1 天 0 小时 0 分');
  assert.equal(elapsed(86400000, true, 'en'), '1d 0h 0m');
});

test('only an active turn with a valid start gets a turn label, and focus owns its own time', () => {
  const completed = { ...turn, id: 'done', status: 'completed' } as const;
  const turns = [{ ...turn, id: 'previous', startedAt: running.since }, turn, completed];
  assert.deepEqual(runningBarPresentation(running, turns, undefined, undefined, 'en'), {
    state: 'running',
    label: 'Turn elapsed',
    start: Date.parse(turn.startedAt),
  });
  assert.deepEqual(runningBarPresentation(running, [completed], undefined, undefined, 'en'), {
    state: 'running',
    label: 'Working…',
    start: Date.parse(running.since),
  });
  assert.deepEqual(runningBarPresentation(running, [{ ...turn, startedAt: 'invalid' }]), {
    state: 'running',
    label: '正在工作…',
    start: undefined,
  });
  const focus = { text: '  正在工作…  ', since: '2026-01-02T01:03:00Z' };
  assert.deepEqual(runningBarPresentation({ ...running, focus }, turns, 1, { since: 2 }, 'en'), {
    state: 'running',
    label: '正在工作…',
    start: Date.parse(focus.since),
  });
});

test('reply acknowledgement takes precedence over pending time without inventing activity', () => {
  for (const state of ['idle', 'unknown'] as const) {
    assert.deepEqual(runningBarPresentation({ state }, undefined, 0), {
      state: 'awaiting-reply',
      label: '等待 Agent 回复…',
      start: 0,
    });
    assert.deepEqual(runningBarPresentation({ state }, undefined, 0, { since: 2 }, 'en'), {
      state: 'awaiting-reply',
      label: 'Waiting for agent reply…',
      start: 2,
    });
    assert.equal(runningBarPresentation({ state }), undefined);
  }
  for (const state of ['failed', 'interrupted'] as const) {
    assert.equal(runningBarPresentation({ state }, [turn], 1, { since: 2 }, 'en'), undefined);
  }
});
