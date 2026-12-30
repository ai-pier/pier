import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import type { MatterDelegation } from '../src/model.ts';
import {
  classifyDelegationStatus,
  isSessionBusy,
  resolveCompactDelegationPresentation,
} from '../src/web/sidebar-model.ts';

function makeDelegation(overrides: Partial<MatterDelegation> = {}): MatterDelegation {
  return {
    id: 'del-1',
    matterId: 'm-1',
    supervisorSessionId: 'sup-1',
    childSessionId: 'child-1',
    goal: 'Verify presentation reconciliation',
    status: 'active',
    autoRounds: 0,
    maxAutoRounds: 5,
    escalationRevision: 0,
    inputRev: 0,
    pendingCallback: false,
    createdAt: '2026-12-30T10:00:00.000Z',
    updatedAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  };
}

function makeChild(overrides: Partial<Session> = {}): Session {
  return {
    id: 'child-1',
    nativeId: 'n-child-1',
    agent: 'codex',
    cwd: '/tmp/proj',
    title: 'Child Session',
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'idle' },
    ...overrides,
  };
}

test('resolveCompactDelegationPresentation separates active delegation relationship from native runtime execution', () => {
  const idlePresentationZh = resolveCompactDelegationPresentation(
    makeDelegation({ status: 'active' }),
    makeChild({ activity: { state: 'idle' } }),
    false,
  );
  assert.equal(idlePresentationZh.label, '托管中');
  assert.equal(idlePresentationZh.effectiveStatus, 'managed-idle');

  const waitingInputPresentationEn = resolveCompactDelegationPresentation(
    makeDelegation({ status: 'active' }),
    makeChild({ activity: { state: 'waiting-input' } }),
    true,
  );
  assert.equal(waitingInputPresentationEn.label, 'Delegated');
  assert.equal(waitingInputPresentationEn.effectiveStatus, 'waiting-input');

  const runningPresentation = resolveCompactDelegationPresentation(
    makeDelegation({ status: 'active' }),
    makeChild({
      activity: {
        state: 'idle',
        waiting: [{ id: 'w1', kind: 'subagent', label: 'helper' }],
      },
    }),
    false,
  );
  assert.equal(runningPresentation.label, '托管中');
  assert.equal(runningPresentation.effectiveStatus, 'running');
});

test('terminal failed session with leftover waiting items is not treated as busy', () => {
  const failedWithLeftoverWait = makeChild({
    activity: {
      state: 'failed',
      waiting: [{ id: 'w1', kind: 'subagent', label: 'stale' }],
    },
  });
  assert.equal(isSessionBusy(failedWithLeftoverWait), false);
  assert.equal(
    classifyDelegationStatus(makeDelegation({ status: 'active' }), failedWithLeftoverWait),
    'managed-idle',
  );
});
