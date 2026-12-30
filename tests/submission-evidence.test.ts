import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectActiveTurnIds,
  evaluateSubmissionEvidence,
  SYNC_ACTION_GRACE_MS,
  SYNC_NEEDS_REVIEW_MS,
  SYNC_UNLINKED_GRACE_MS,
  TURN_END_HISTORY_GRACE_MS,
} from '../apps/web/src/submission-evidence.ts';
import {
  buildRestoredComposerDraft,
  buildSubmissionMessageIndex,
  evaluateAttachmentsOnlySync,
  evaluateUnlinkedSubmission,
  HISTORY_WINDOW_PASSED_MS,
  matchSubmissionFromIndex,
  NEWER_USER_TURN_GRACE_MS,
} from '../apps/web/src/submission-reconcile.ts';
import { parseDraftRecord } from '../apps/web/src/draft-schema.ts';
import { stabilizeDraftSnapshot } from '../apps/web/src/draft-cache.ts';
import {
  formatServiceTierName,
  formatServiceTierShortName,
} from '../apps/web/src/execution-labels.ts';
import {
  describeDroppedServiceTierNotice,
  resolveModelChangeSettings,
  validateTargetModelSubmission,
} from '../apps/web/src/target-model-settings.ts';

const T = Date.UTC(2026, 11, 30, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

test('C21/C22: acceptedAt anchors sync progress and active target turn stays awaiting-record past 15s/30s', () => {
  // C21: send started at T, ACK arrived 18s later (T + 18s).
  // At T + 20s (2s after ACK), must NOT be unlinked and must not even offer manage yet (< 5s).
  const afterSlowAck = evaluateSubmissionEvidence({
    status: 'success',
    requestId: 'req-c21',
    clientId: 'req-c21',
    receiptTurnId: 'turn-1',
    deliveryMode: 'steer',
    submittedAt: T,
    acceptedAt: T + 18_000,
    stored: true,
    linked: false,
    activeTurnIds: new Set(['turn-1']),
    sessionActivityState: 'running',
    now: T + 20_000,
  });
  assert.equal(afterSlowAck.phase, 'awaiting-record');
  assert.equal(afterSlowAck.unlinked, false);
  assert.equal(afterSlowAck.canManage, false);
  assert.equal(afterSlowAck.nextDeadline, T + 18_000 + SYNC_ACTION_GRACE_MS);

  // C22: ACK at T, turn-1 stays active at 15s and 30s -> awaiting-record, never unlinked; canManage after 5s.
  for (const offset of [15_000, 30_000, 45_000]) {
    const decision = evaluateSubmissionEvidence({
      status: 'success',
      requestId: 'req-c22',
      clientId: 'req-c22',
      receiptTurnId: 'turn-1',
      deliveryMode: 'steer',
      submittedAt: T,
      acceptedAt: T,
      stored: true,
      linked: false,
      activeTurnIds: new Set(['turn-1']),
      sessionActivityState: 'running',
      now: T + offset,
    });
    assert.equal(decision.phase, 'awaiting-record', `at +${offset}ms must be awaiting-record`);
    assert.equal(decision.unlinked, false, `at +${offset}ms must NOT downgrade to unlinked`);
    assert.equal(decision.canManage, true, `at +${offset}ms manual actions must be available`);
    assert.equal(decision.nextDeadline, T + SYNC_NEEDS_REVIEW_MS);
  }

  // Bounded diagnostic threshold at 120s -> needs-review (not unlinked), with full controls.
  const stalled = evaluateSubmissionEvidence({
    status: 'success',
    requestId: 'req-c22',
    clientId: 'req-c22',
    receiptTurnId: 'turn-1',
    deliveryMode: 'steer',
    submittedAt: T,
    acceptedAt: T,
    stored: true,
    linked: false,
    activeTurnIds: new Set(['turn-1']),
    sessionActivityState: 'running',
    now: T + SYNC_NEEDS_REVIEW_MS,
  });
  assert.equal(stalled.phase, 'needs-review');
  assert.equal(stalled.unlinked, false);
  assert.equal(stalled.canManage, true);
});

test('C23: target turn end requires authoritative history observation (or settle grace) before unlinked', () => {
  // Immediately after turn.completed (1s after accept) BEFORE authoritative history update -> stays accepted
  const beforeHistory = evaluateSubmissionEvidence({
    status: 'success',
    requestId: 'req-c23',
    clientId: 'req-c23',
    receiptTurnId: 'turn-1',
    deliveryMode: 'steer',
    submittedAt: T,
    acceptedAt: T,
    stored: true,
    linked: false,
    activeTurnIds: new Set(),
    sessionActivityState: 'idle',
    authoritativeHistoryUpdatedAt: T - 1_000,
    now: T + 1_000,
  });
  assert.equal(beforeHistory.phase, 'accepted');
  assert.equal(beforeHistory.unlinked, false);
  assert.equal(beforeHistory.targetTurnEnded, true);
  assert.equal(beforeHistory.nextDeadline, T + TURN_END_HISTORY_GRACE_MS);

  // Once authoritative history updated AFTER acceptedAt and message is still missing -> unlinked
  const afterHistory = evaluateSubmissionEvidence({
    status: 'success',
    requestId: 'req-c23',
    clientId: 'req-c23',
    receiptTurnId: 'turn-1',
    deliveryMode: 'steer',
    submittedAt: T,
    acceptedAt: T,
    stored: true,
    linked: false,
    activeTurnIds: new Set(),
    sessionActivityState: 'idle',
    authoritativeHistoryUpdatedAt: T + 2_000,
    now: T + 2_500,
  });
  assert.equal(afterHistory.phase, 'unlinked');
  assert.equal(afterHistory.unlinked, true);
  assert.equal(afterHistory.canManage, true);
});

test('C24/C30: persisted correlation evidence round-trips without resetting acceptedAt; legacy missing timestamps degrade cleanly', () => {
  const raw = JSON.stringify({
    text: 'steer message',
    requestId: 'req-c24',
    receiptClientId: 'req-c24',
    receiptTurnId: 'turn-9',
    deliveryMode: 'steer',
    submittedAt: T,
    acceptedAt: T + 4_000,
  });
  const parsed = parseDraftRecord(raw);
  assert.ok(parsed);
  assert.equal(parsed.receiptClientId, 'req-c24');
  assert.equal(parsed.receiptTurnId, 'turn-9');
  assert.equal(parsed.deliveryMode, 'steer');
  assert.equal(parsed.submittedAt, T);
  assert.equal(parsed.acceptedAt, T + 4_000);

  // stabilizeDraftSnapshot detects changes in acceptedAt / receiptTurnId / deliveryMode
  const identical = stabilizeDraftSnapshot(parsed, { ...parsed });
  assert.equal(identical, parsed);
  const changed = stabilizeDraftSnapshot(parsed, { ...parsed, receiptTurnId: 'turn-10' });
  assert.notEqual(changed, parsed);
  assert.equal(changed.receiptTurnId, 'turn-10');

  // C30: legacy stored draft missing both submittedAt and acceptedAt -> immediately unlinked
  const legacy = evaluateSubmissionEvidence({
    status: 'success',
    requestId: 'req-legacy',
    clientId: 'req-legacy',
    stored: true,
    linked: false,
    sessionActivityState: 'running',
    now: T + 1_000,
  });
  assert.equal(legacy.phase, 'unlinked');
  assert.equal(legacy.unlinked, true);
  assert.equal(legacy.canManage, true);
});

test('C25/C26/C27/C28/C29/C31/C33: duplicate text, out-of-order commits, callbacks, provisional, images, restore, and strong-steer compaction guard', () => {
  // C25 & C26: two identical messages with different requestIds; second lands first
  const messages = [
    {
      id: 'msg-2',
      role: 'user' as const,
      sourceMessageId: 'req-dup-2',
      turnId: 'turn-1',
      text: 'same steer text',
      at: iso(T + 3_000),
    },
  ];
  const index = buildSubmissionMessageIndex(messages);
  const match2 = matchSubmissionFromIndex(index, {
    requestId: 'req-dup-2',
    text: 'same steer text',
    clientId: 'req-dup-2',
  });
  const match1 = matchSubmissionFromIndex(index, {
    requestId: 'req-dup-1',
    text: 'same steer text',
    clientId: 'req-dup-1',
  });
  assert.equal(match2.linked, true);
  assert.equal(match1.linked, false);

  const claimed = new Set(['msg-2']);
  const eval1 = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-dup-1',
      text: 'same steer text',
      imageCount: 0,
      status: 'success',
      at: T,
      acceptedAt: T + 1_000,
      clientId: 'req-dup-1',
      receiptTurnId: 'turn-1',
      deliveryMode: 'steer',
      stored: true,
    },
    messages,
    otherLocalRequestIds: new Set(['req-dup-2']),
    claimedMessageIds: claimed,
    activeTurnIds: new Set(['turn-1']),
    sessionActivityState: 'running',
    now: T + 20_000,
  });
  assert.equal(eval1.autoSettled, false);
  assert.equal(eval1.phase, 'awaiting-record');
  assert.equal(eval1.unlinked, false);

  // C27 & C33: strong-identity steer is NOT auto-evicted by history_window_passed or newer_user_turn or callbacks
  const strongSteerCompacted = evaluateUnlinkedSubmission({
    candidate: {
      requestId: 'req-steer-c33',
      text: 'important steer',
      imageCount: 0,
      status: 'success',
      at: T,
      acceptedAt: T,
      clientId: 'req-steer-c33',
      receiptTurnId: 'turn-1',
      deliveryMode: 'steer',
      stored: true,
    },
    messages: [
      {
        id: 'msg-later-summary',
        role: 'assistant',
        text: 'compacted',
        at: iso(T + HISTORY_WINDOW_PASSED_MS + 10_000),
      },
      {
        id: 'msg-later-user',
        role: 'user',
        text: 'subsequent human message',
        at: iso(T + HISTORY_WINDOW_PASSED_MS + NEWER_USER_TURN_GRACE_MS + 10_000),
      },
    ],
    otherLocalRequestIds: new Set(),
    claimedMessageIds: new Set(),
    activeTurnIds: new Set(),
    sessionActivityState: 'idle',
    authoritativeHistoryUpdatedAt: T + 90_000,
    now: T + 90_000,
  });
  assert.equal(strongSteerCompacted.autoSettled, false);
  assert.equal(strongSteerCompacted.phase, 'unlinked');
  assert.equal(strongSteerCompacted.unlinked, true);

  // C28: provisional overlay never clears durable copy
  const provIndex = buildSubmissionMessageIndex([
    { id: 'p1', role: 'user', sourceMessageId: 'req-prov', text: 'hello', provisional: true },
  ]);
  const provMatch = matchSubmissionFromIndex(provIndex, {
    requestId: 'req-prov',
    text: 'hello',
    clientId: 'req-prov',
  });
  assert.equal(provMatch.linked, false);
  assert.equal(provMatch.provisionalVisible, true);

  // C29: image attachment sync while turn active does NOT falsely downgrade at 15s
  const imgSync = evaluateAttachmentsOnlySync({
    status: 'success',
    at: T,
    acceptedAt: T + 10_000,
    requestId: 'req-img-active',
    clientId: 'req-img-active',
    receiptTurnId: 'turn-1',
    deliveryMode: 'steer',
    activeTurnIds: new Set(['turn-1']),
    sessionActivityState: 'running',
    stored: true,
    now: T + 10_000 + SYNC_UNLINKED_GRACE_MS + 5_000,
  });
  assert.equal(imgSync.phase, 'awaiting-record');
  assert.equal(imgSync.unlinked, false);
  assert.equal(imgSync.canManage, true);

  // C31: restore to composer preserves existing newer draft text
  const restored = buildRestoredComposerDraft(
    { text: 'newer user draft' },
    { requestId: 'req-old', text: 'recovered steer message' },
  );
  assert.ok(restored.text.includes('newer user draft'));
  assert.ok(restored.text.includes('recovered steer message'));

  // collectActiveTurnIds aggregates steerable/interruptible/queueable + running turns
  const active = collectActiveTurnIds({
    steerableTurnId: 'turn-a',
    interruptibleTurnId: 'turn-b',
    queueableTurnId: 'turn-c',
    turns: [
      { id: 'turn-d', status: 'running', messages: [] },
      { id: 'turn-done', status: 'completed', messages: [] },
    ] as unknown as Parameters<typeof collectActiveTurnIds>[0]['turns'],
  });
  assert.deepEqual([...active].sort(), ['turn-a', 'turn-b', 'turn-c', 'turn-d']);
});

test('D3/D4: Ultra Fast localization, unknown tier passthrough, and target model settings validation', async () => {
  const tiers = [
    { id: 'default', name: 'default' },
    { id: 'fast', name: 'fast' },
    { id: 'ultrafast', name: 'ultrafast' },
    { id: 'ultra-fast', name: 'ultra-fast' },
    { id: 'priority', name: 'priority' },
    { id: 'flex', name: 'flex' },
    { id: 'future-speed', name: 'Future Speed' },
  ];
  assert.equal(formatServiceTierName('ultrafast', tiers, false), '极速');
  assert.equal(formatServiceTierName('ultrafast', tiers, true), 'Ultra Fast');
  assert.equal(formatServiceTierShortName('ultrafast', tiers, false), '极速');
  assert.equal(formatServiceTierShortName('ultrafast', tiers, true), 'Ultra');
  assert.equal(formatServiceTierName('ultra-fast', tiers, true), 'Ultra Fast');
  assert.equal(formatServiceTierName('fast', tiers, false), '快速');
  assert.equal(formatServiceTierName('default', tiers, true), 'Standard');
  assert.equal(formatServiceTierShortName('default', tiers, true), 'Std');
  assert.equal(formatServiceTierName('flex', tiers, false), '弹性');
  assert.equal(formatServiceTierName('future-speed', tiers, false), 'Future Speed');
  assert.equal(formatServiceTierShortName('future-speed', tiers, true), 'Future Speed');

  // Switching to a model without serviceTiers clears serviceTier and produces capability notice
  const modelNoTier = { id: 'model-b', name: 'Model B', efforts: [] };
  const changed = resolveModelChangeSettings(
    { model: 'model-a', effort: 'high', serviceTier: 'ultrafast' },
    modelNoTier,
  );
  assert.deepEqual(changed, { model: 'model-b' });
  const noticeZh = describeDroppedServiceTierNotice({
    inheritedServiceTier: 'ultrafast',
    selectedModel: modelNoTier,
    catalogAllowsServiceTier: true,
    isEn: false,
  });
  assert.match(noticeZh ?? '', /Model B.*极速/);

  // Explicit unsupported serviceTier fails closed on submission
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'model-b', serviceTier: 'ultrafast' },
        provider: { id: 'native' },
        canListModels: true,
        isEn: true,
        loadCatalog: async () => ({
          controls: { model: true, effort: true, serviceTier: true },
          models: [modelNoTier],
        }),
      }),
    /not supported/,
  );

  // Explicit revoked serviceTier MUST NOT be silently substituted by target model's defaultServiceTier
  const modelWithDefaultFast = {
    id: 'model-a',
    name: 'Model A',
    efforts: [],
    serviceTiers: [{ id: 'fast', name: 'Fast' }],
    defaultServiceTier: 'fast',
  };
  await assert.rejects(
    () =>
      validateTargetModelSubmission({
        settings: { model: 'model-a', serviceTier: 'ultrafast' },
        provider: { id: 'native' },
        canListModels: true,
        isEn: true,
        loadCatalog: async () => ({
          controls: { model: true, effort: true, serviceTier: true },
          models: [modelWithDefaultFast],
        }),
      }),
    /not supported/,
  );
});
