import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { matterLimits } from '../src/model.ts';
import { MattersStore } from '../src/store.ts';

test('MattersStore tracks escalationRevision across option/supervisor edits and atomically claims escalation resolution', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-resolve-store-'));
  const store = new MattersStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const matter = store.createMatter({ title: 'Escalation Safety' });
  const delegation = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'codex.src.sup-1',
    childSessionId: 'codex.src.child-1',
    goal: 'Ship substrate',
  });
  assert.equal(delegation.escalationRevision, 0);

  const raisedAt = new Date().toISOString();
  const escalated1 = store.transitionDelegation(delegation.id, {
    status: 'needs-human',
    escalation: {
      reason: 'Choose storage strategy',
      options: ['Keep SQLite', 'Use JSON file'],
      raisedBy: 'coordinator',
      raisedAt,
    },
    bumpEscalationRevision: true,
  })!;
  assert.equal(escalated1.escalationRevision, 1);
  assert.equal(escalated1.escalation?.escalationRevision, 1);

  // Reordering options while keeping raisedAt bumps escalationRevision so stale cards fail with 409
  const reordered = store.updateDelegation(delegation.id, {
    escalation: {
      reason: 'Choose storage strategy',
      options: ['Use JSON file', 'Keep SQLite'],
      raisedBy: 'coordinator',
      raisedAt,
    },
  });
  assert.equal(reordered.escalationRevision, 2);

  // Transferring supervisor while needs-human also bumps escalationRevision
  const transferred = store.updateDelegation(delegation.id, {
    supervisorSessionId: 'codex.src.sup-2',
  });
  assert.equal(transferred.escalationRevision, 3);

  const req1 = randomUUID();
  const req2 = randomUUID();

  // Reject stale revision and out-of-range option index before mutating claim
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 1,
        optionIndex: 0,
        target: 'child',
        requestId: req1,
      }),
    /升级版本已变更/,
  );
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 3,
        optionIndex: 5,
        target: 'child',
        requestId: req1,
      }),
    /拍板选项索引无效/,
  );

  // First claim succeeds, second concurrent claim with different requestId reports existing_claim for reconciliation
  const claimed = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 3,
    optionIndex: 0,
    target: 'child',
    requestId: req1,
  });
  assert.equal(claimed.kind, 'claimed');
  assert.equal(claimed.alreadyResolved, false);
  assert.equal(claimed.optionText, 'Use JSON file');

  // While a claim is active, PATCH cannot transfer supervisor or tamper with escalation options
  assert.throws(
    () =>
      store.updateDelegation(delegation.id, {
        supervisorSessionId: 'codex.src.sup-3',
      }),
    /正在拍板处理中/,
  );
  assert.throws(
    () =>
      store.updateDelegation(delegation.id, {
        escalation: {
          reason: 'Choose storage strategy',
          options: ['Tampered option'],
          raisedBy: 'coordinator',
          raisedAt,
        },
      }),
    /正在拍板处理中/,
  );
  // Clearing escalation while staying in needs-human is also rejected while claim is active
  assert.throws(
    () =>
      store.updateDelegation(delegation.id, {
        status: 'needs-human',
        escalation: null,
      }),
    /正在拍板处理中/,
  );

  const existingClaim = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 3,
    optionIndex: 1,
    target: 'child',
    requestId: req2,
  });
  assert.equal(existingClaim.kind, 'existing_claim');
  assert.equal(existingClaim.claim.requestId, req1);
  assert.equal(existingClaim.claim.optionIndex, 0);
  assert.equal(existingClaim.claim.target, 'child');

  // Reusing same requestId with different optionIndex fails with request_conflict without clearing claim
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 3,
        optionIndex: 1,
        target: 'child',
        requestId: req1,
      }),
    /该请求标识已用于不同的拍板参数/,
  );

  // Releasing claim lets a retry proceed
  store.releaseEscalationClaim(delegation.id, 3, req1, 'child', { optionIndex: 0 });
  const reclaimed = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 3,
    optionIndex: 1,
    target: 'child',
    requestId: req2,
  });
  assert.equal(reclaimed.kind, 'claimed');
  assert.equal(reclaimed.optionText, 'Keep SQLite');

  const resolvedRes = store.completeEscalationResolution(delegation.id, {
    escalationRevision: 3,
    requestId: req2,
    target: 'child',
    optionIndex: 1,
    optionText: reclaimed.optionText,
  });
  assert.equal(resolvedRes.settled, true);
  const resolved = resolvedRes.delegation;
  assert.equal(resolved.status, 'active');
  assert.equal(resolved.autoRounds, 0);
  assert.equal(resolved.escalation?.resolution, 'Keep SQLite');
  assert.equal(resolved.escalation?.resolvedRequestId, req2);
  assert.equal(resolved.pendingEscalationClaim, undefined);

  // Concurrent second completion for the exact same claim reports settled: false (must not double-advance engine state)
  const replayComplete = store.completeEscalationResolution(delegation.id, {
    escalationRevision: 3,
    requestId: req2,
    target: 'child',
    optionIndex: 1,
    optionText: reclaimed.optionText,
  });
  assert.equal(replayComplete.settled, false);
  assert.equal(replayComplete.delegation.status, 'active');

  // Idempotent replay with same requestId and matching params succeeds; mismatched params throw request_conflict
  const replay = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 3,
    optionIndex: 1,
    target: 'child',
    requestId: req2,
  });
  assert.equal(replay.kind, 'already_resolved');
  assert.equal(replay.alreadyResolved, true);

  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 3,
        optionIndex: 0,
        target: 'child',
        requestId: req2,
      }),
    /该请求标识已用于不同的拍板参数/,
  );

  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 3,
        optionIndex: 0,
        target: 'child',
        requestId: randomUUID(),
      }),
    /已处理或当前不在待拍板状态/,
  );

  // Re-escalating increments revision to 4 and clears server-owned resolution metadata
  const escalated2 = store.transitionDelegation(delegation.id, {
    status: 'needs-human',
    escalation: {
      reason: 'Second decision',
      options: ['Proceed'],
      raisedBy: 'coordinator',
      raisedAt: new Date().toISOString(),
    },
    bumpEscalationRevision: true,
  })!;
  assert.equal(escalated2.escalationRevision, 4);
  assert.equal(escalated2.escalation?.resolvedRequestId, undefined);

  // Forged server-owned fields in updateDelegation are stripped and ignored
  const forgedReqId = randomUUID();
  const afterForgedPatch = store.updateDelegation(delegation.id, {
    escalation: {
      reason: 'Second decision',
      options: ['Proceed'],
      raisedBy: 'coordinator',
      raisedAt: escalated2.escalation!.raisedAt,
      escalationRevision: 99,
      resolvedRequestId: forgedReqId,
      resolvedTarget: 'child',
      resolvedOptionIndex: 0,
    },
  });
  assert.equal(afterForgedPatch.escalationRevision, 4);
  assert.equal(afterForgedPatch.escalation?.resolvedRequestId, undefined);
  assert.equal(afterForgedPatch.escalation?.resolvedTarget, undefined);
  assert.equal(afterForgedPatch.escalation?.resolvedOptionIndex, undefined);

  // Unassigning cancels open delegations & clears pending claim; late completion cannot reactivate cancelled delegation
  const lateReq = randomUUID();
  const lateClaim = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 4,
    optionIndex: 0,
    target: 'child',
    requestId: lateReq,
  });
  assert.equal(lateClaim.kind, 'claimed');
  assert.deepEqual(store.requireDelegation(delegation.id).pendingEscalationClaim, {
    requestId: lateReq,
    escalationRevision: 4,
    target: 'child',
    optionIndex: 0,
  });
  const unassigned = store.unassignSessionWithDetails('codex.src.child-1');
  assert.equal(unassigned.unbound, true);
  assert.equal(unassigned.cancelledDelegations.length, 1);
  assert.equal(unassigned.cancelledDelegations[0].status, 'cancelled');

  assert.throws(
    () =>
      store.completeEscalationResolution(delegation.id, {
        escalationRevision: 4,
        requestId: lateReq,
        target: 'child',
        optionIndex: 0,
        optionText: 'Proceed',
      }),
    /该升级项状态已变更/,
  );
  assert.equal(store.requireDelegation(delegation.id).status, 'cancelled');
});

test('MattersStore resolves a legacy bare needs-human row (no escalation, revision 0) via custom text and backfills revision on reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-legacy-custom-'));
  const store = new MattersStore(dir);
  const matter = store.createMatter({ title: 'Legacy escalation' });
  const delegation = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'codex.src.sup-legacy',
    childSessionId: 'codex.src.child-legacy',
    goal: 'Old circuit breaker stop',
  });
  store.close();

  // Simulate a pre-fix production row: direct status transition with no escalation payload, rev 0.
  const raw = new DatabaseSync(join(dir, 'matters.sqlite'));
  raw
    .prepare(
      `UPDATE matter_delegations
         SET status = 'needs-human',
             escalation_json = NULL,
             escalation_revision = 0,
             last_summary = 'auto rounds exhausted'
       WHERE id = ?`,
    )
    .run(delegation.id);
  raw.close();

  const reopened = new MattersStore(dir);
  t.after(async () => {
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  });

  const legacy = reopened.requireDelegation(delegation.id);
  assert.equal(legacy.status, 'needs-human');
  assert.equal(legacy.escalation, undefined);
  assert.equal(
    legacy.escalationRevision,
    1,
    'legacy bare needs-human row must be backfilled to revision 1',
  );

  const req = randomUUID();
  const customText = '先补齐回归测试再继续，不要跳过校验。';
  const claimed = reopened.claimEscalationResolution(delegation.id, {
    escalationRevision: 1,
    customText,
    target: 'child',
    requestId: req,
  });
  assert.equal(claimed.kind, 'claimed');
  assert.equal(claimed.optionText, customText);
  assert.deepEqual(reopened.requireDelegation(delegation.id).pendingEscalationClaim, {
    requestId: req,
    escalationRevision: 1,
    target: 'child',
    customText,
  });

  const settled = reopened.completeEscalationResolution(delegation.id, {
    escalationRevision: 1,
    requestId: req,
    target: 'child',
    customText,
    optionText: customText,
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.delegation.status, 'active');
  assert.equal(settled.delegation.escalation?.resolution, customText);
  assert.equal(settled.delegation.escalation?.resolvedOptionIndex, undefined);
  assert.equal(settled.delegation.pendingEscalationClaim, undefined);

  const replay = reopened.claimEscalationResolution(delegation.id, {
    escalationRevision: 1,
    customText,
    target: 'child',
    requestId: req,
  });
  assert.equal(replay.kind, 'already_resolved');
});

test('MattersStore custom-text claims coexist with option claims and round-trip through existing_claim/release', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-custom-coexist-'));
  const store = new MattersStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const matter = store.createMatter({ title: 'Custom reply' });
  const delegation = store.createDelegation({
    matterId: matter.id,
    supervisorSessionId: 'codex.src.sup-c',
    childSessionId: 'codex.src.child-c',
    goal: 'Choose approach',
  });
  store.transitionDelegation(delegation.id, {
    status: 'needs-human',
    escalation: {
      reason: 'Pick a path',
      options: ['Path A', 'Path B'],
      raisedBy: 'coordinator',
      raisedAt: new Date().toISOString(),
    },
    bumpEscalationRevision: true,
  });

  const customReq = randomUUID();
  const customText = '用路径 C，但先写测试。';
  const claimed = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 1,
    customText,
    target: 'supervisor',
    requestId: customReq,
  });
  assert.equal(claimed.kind, 'claimed');
  assert.equal(claimed.optionText, customText);

  // A concurrent different decision sees the custom claim and its full text for reconciliation.
  const otherReq = randomUUID();
  const existing = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 1,
    optionIndex: 0,
    target: 'child',
    requestId: otherReq,
  });
  assert.equal(existing.kind, 'existing_claim');
  if (existing.kind !== 'existing_claim') throw new Error('unreachable');
  assert.equal(existing.claim.requestId, customReq);
  assert.equal(existing.claim.customText, customText);
  assert.equal(existing.claim.optionIndex, undefined);
  assert.equal(existing.claim.target, 'supervisor');

  // Same requestId with a conflicting decision is rejected.
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 1,
        optionIndex: 1,
        target: 'supervisor',
        requestId: customReq,
      }),
    /该请求标识已用于不同的拍板参数/,
  );

  store.releaseEscalationClaim(delegation.id, 1, customReq, 'supervisor', { customText });
  const reclaimed = store.claimEscalationResolution(delegation.id, {
    escalationRevision: 1,
    optionIndex: 0,
    target: 'child',
    requestId: otherReq,
  });
  assert.equal(reclaimed.kind, 'claimed');
  assert.equal(reclaimed.optionText, 'Path A');

  // Validation boundaries at the store boundary.
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 1,
        optionIndex: 0,
        customText,
        target: 'child',
        requestId: randomUUID(),
      }),
    /只能二选一/,
  );
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 1,
        customText: '   ',
        target: 'child',
        requestId: randomUUID(),
      }),
    /自定义拍板意见不能为空/,
  );
  assert.throws(
    () =>
      store.claimEscalationResolution(delegation.id, {
        escalationRevision: 1,
        customText: 'x'.repeat(matterLimits.escalationCustomReplyChars + 1),
        target: 'child',
        requestId: randomUUID(),
      }),
    /不能超过/,
  );
});
