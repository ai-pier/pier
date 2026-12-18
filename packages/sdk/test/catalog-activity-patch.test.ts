import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierObservation } from '@ai-pier/core';
import { patchCatalogActivity } from '../src/catalog-activity-patch.ts';

function activityEvent(overrides: Partial<PierObservation> = {}): PierObservation {
  return {
    source: 'native',
    sessionId: 's1',
    type: 'session.activity',
    activity: { state: 'running' },
    ...overrides,
  } as PierObservation;
}

const catalog = {
  sessions: [
    { id: 's1', title: 'One', activity: { state: 'idle' } },
    { id: 's2', title: 'Two', activity: { state: 'idle' } },
  ],
  issues: [],
};

test('patches only the matching session activity and preserves other rows', () => {
  const next = patchCatalogActivity(catalog, activityEvent());
  assert.ok(next);
  assert.notEqual(next, catalog);
  const sessions = next!.sessions as Array<{
    id: string;
    title?: string;
    activity: { state: string };
  }>;
  assert.equal(sessions[0]!.activity.state, 'running');
  assert.equal(sessions[1]!.activity.state, 'idle');
  assert.equal(sessions[0]!.title, 'One');
});

test('preserves unrelated row references while replacing the matched row', () => {
  const other = { id: 's2', title: 'Two', activity: { state: 'idle' } };
  const current = {
    sessions: [{ id: 's1', title: 'One', activity: { state: 'idle' } }, other],
  };
  const next = patchCatalogActivity(current, activityEvent());
  assert.ok(next);
  const sessions = next!.sessions as Array<{
    id: string;
    title?: string;
    activity: { state: string };
  }>;
  assert.equal(sessions[0]!.activity.state, 'running');
  assert.equal(sessions[1], other, 'unrelated rows keep their reference for memoization');
});

test('returns undefined when the session is absent so the caller refetches', () => {
  assert.equal(patchCatalogActivity(catalog, activityEvent({ sessionId: 'missing' })), undefined);
});

test('returns undefined for non-activity events or missing payload', () => {
  assert.equal(
    patchCatalogActivity(catalog, activityEvent({ type: 'session.updated' })),
    undefined,
  );
  assert.equal(patchCatalogActivity(catalog, activityEvent({ activity: undefined })), undefined);
});

test('returns undefined for non-list catalog shapes', () => {
  assert.equal(patchCatalogActivity({ somethingElse: true }, activityEvent()), undefined);
  assert.equal(patchCatalogActivity(undefined, activityEvent()), undefined);
});
