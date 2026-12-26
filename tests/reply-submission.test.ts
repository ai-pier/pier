import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildModelSettings,
  compactReplySettings,
  isActiveTurnInput,
  resolveCurrentDelivery,
  resolveReplySubmission,
  SETTINGS_CONFLICT_CODE,
} from '../apps/web/src/reply-submission.ts';

const NEW_ID = 'req-new';

test('compactReplySettings drops empty fields', () => {
  assert.deepEqual(compactReplySettings(undefined), undefined);
  assert.deepEqual(compactReplySettings(null), undefined);
  assert.deepEqual(compactReplySettings({ model: '  ', effort: 'high', permissionMode: '' }), {
    effort: 'high',
  });
});

test('factory-blank idle send has no delivery and no settings', () => {
  const out = resolveReplySubmission({ newRequestId: NEW_ID, canConfigureReply: true });
  assert.equal(out.requestId, NEW_ID);
  assert.equal(out.delivery, undefined);
  assert.equal(out.settings, undefined);
  assert.equal(out.replay, false);
});

test('idle configurable next-turn send attaches staged settings', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'idle',
    canConfigureReply: true,
    stagedSettings: { model: 'gpt-x', effort: 'high' },
  });
  assert.deepEqual(out.settings, { model: 'gpt-x', effort: 'high' });
  assert.equal(out.delivery, undefined);
  assert.equal(out.heldSettings, undefined);
});

test('running steer with target never carries settings but keeps them held', () => {
  const staged = { model: 'gpt-x', effort: 'high' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-1',
    canConfigureReply: false,
    stagedSettings: staged,
  });
  assert.deepEqual(out.delivery, { mode: 'steer', turnId: 'turn-1' });
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, staged);
});

test('stale configurable snapshot while running without steer id withholds model', () => {
  // The exact 0.15.8 race: activity already reports running but the snapshot
  // still says canConfigureReply and no steerable id is known.
  const staged = { model: 'native-default' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.equal(out.delivery, undefined);
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, staged);
});

test('queue preference targets queue turn and withholds settings', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-1',
    queueableTurnId: 'turn-1',
    preferQueue: true,
    canConfigureReply: false,
    stagedSettings: { effort: 'max' },
  });
  assert.deepEqual(out.delivery, { mode: 'queue', turnId: 'turn-1' });
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, { effort: 'max' });
});

test('non-configurable native-managed route never sends settings', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'idle',
    canConfigureReply: false,
    stagedSettings: { model: 'some-model' },
  });
  assert.equal(out.settings, undefined);
});

test('outstanding envelope is replayed verbatim for idempotency', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    requestId: 'req-1',
    requestSettings: { model: 'gpt-x' },
    requestDelivery: { mode: 'steer', turnId: 't' },
    activityState: 'running',
  });
  assert.equal(out.requestId, 'req-1');
  assert.equal(out.replay, true);
  assert.deepEqual(out.settings, { model: 'gpt-x' });
  assert.deepEqual(out.delivery, { mode: 'steer', turnId: 't' });
});

test('definitive settings conflict rebuilds a safe fresh steer and retains settings', () => {
  const staged = { model: 'native-default' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    requestId: 'req-old',
    requestSettings: staged,
    requestDelivery: { mode: 'steer', turnId: 't-1' },
    errorCode: SETTINGS_CONFLICT_CODE,
    activityState: 'running',
    steerableTurnId: 't-1',
    canConfigureReply: false,
    stagedSettings: staged,
  });
  assert.equal(out.requestId, NEW_ID);
  assert.equal(out.replay, false);
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.delivery, { mode: 'steer', turnId: 't-1' });
  assert.deepEqual(out.heldSettings, staged);
  assert.equal(out.settingsConflictRecovery, true);
});

test('settings conflict after the turn ended sends settings as a legit next turn', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    errorCode: SETTINGS_CONFLICT_CODE,
    activityState: 'idle',
    canConfigureReply: true,
    stagedSettings: { model: 'gpt-x' },
  });
  assert.equal(out.requestId, NEW_ID);
  assert.deepEqual(out.settings, { model: 'gpt-x' });
  assert.equal(out.delivery, undefined);
});

test('settings conflict for a queue-only target rebuilds a safe queue without settings', () => {
  const staged = { effort: 'high' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    errorCode: SETTINGS_CONFLICT_CODE,
    activityState: 'running',
    queueableTurnId: 'turn-q',
    preferQueue: true,
    canConfigureReply: false,
    stagedSettings: staged,
  });
  assert.equal(out.requestId, NEW_ID);
  assert.deepEqual(out.delivery, { mode: 'queue', turnId: 'turn-q' });
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, staged);
});

test('settings conflict with no delivery id but running activity stays settings-free', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    errorCode: SETTINGS_CONFLICT_CODE,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: { model: 'gpt-x' },
  });
  assert.equal(out.requestId, NEW_ID);
  assert.equal(out.delivery, undefined);
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, { model: 'gpt-x' });
});

test('uncertain replay keeps the original envelope settings even if staging changed', () => {
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    requestId: 'req-1',
    requestSettings: { permissionMode: 'default' },
    requestDelivery: { mode: 'steer', turnId: 't' },
    stagedSettings: { model: 'new-model' },
    activityState: 'running',
  });
  assert.equal(out.requestId, 'req-1');
  assert.equal(out.replay, true);
  assert.deepEqual(out.settings, { permissionMode: 'default' });
  assert.deepEqual(out.delivery, { mode: 'steer', turnId: 't' });
});

test('resolveCurrentDelivery precedence', () => {
  assert.deepEqual(resolveCurrentDelivery({ steerableTurnId: 's', queueableTurnId: 'q' }), {
    mode: 'steer',
    turnId: 's',
  });
  assert.deepEqual(
    resolveCurrentDelivery({ steerableTurnId: 's', queueableTurnId: 'q', preferQueue: true }),
    { mode: 'queue', turnId: 'q' },
  );
  assert.deepEqual(resolveCurrentDelivery({ queueableTurnId: 'q' }), {
    mode: 'queue',
    turnId: 'q',
  });
  assert.equal(resolveCurrentDelivery({}), undefined);
});

test('isActiveTurnInput treats running without id as active', () => {
  assert.equal(isActiveTurnInput({ activityState: 'running' }), true);
  assert.equal(isActiveTurnInput({ activityState: 'idle' }), false);
  assert.equal(isActiveTurnInput({ steerableTurnId: 's' }), true);
  assert.equal(isActiveTurnInput({}), false);
});

test('buildModelSettings drops a choice identical to the inherited model', () => {
  const out = buildModelSettings({
    next: { model: 'native-default' },
    retainedPermissionMode: 'default',
    effective: { model: 'native-default', permissionMode: 'default' },
  });
  assert.deepEqual(out, { permissionMode: 'default' });
});

test('buildModelSettings keeps a genuinely different model', () => {
  const out = buildModelSettings({
    next: { model: 'gpt-x' },
    effective: { model: 'native-default' },
  });
  assert.deepEqual(out, { model: 'gpt-x' });
});

test('buildModelSettings keeps a different effort even when model matches', () => {
  const out = buildModelSettings({
    next: { model: 'native-default', effort: 'max' },
    effective: { model: 'native-default', effort: 'medium' },
  });
  assert.deepEqual(out, { effort: 'max' });
});

test('buildModelSettings clears overrides when reset to inherited values', () => {
  const out = buildModelSettings({
    next: { model: 'native-default', effort: 'medium' },
    effective: { model: 'native-default', effort: 'medium' },
  });
  assert.equal(out, undefined);
});

test('normal send forwards canDaemonQueue so daemon-queued message emits delivery.mode=queue and keeps next-turn settings', () => {
  const staged = { model: 'gpt-next', effort: 'high' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-live',
    canDaemonQueue: true,
    preferQueue: true,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.deepEqual(out.delivery, { mode: 'queue' });
  assert.deepEqual(out.settings, staged);
  assert.equal(out.heldSettings, undefined);
  assert.equal(out.sendNowIfBusy, undefined);
});

test('normal send with preferQueue=false and steerableTurnId emits steer even when canDaemonQueue is true', () => {
  const staged = { model: 'gpt-next' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-live',
    canDaemonQueue: true,
    preferQueue: false,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.deepEqual(out.delivery, { mode: 'steer', turnId: 'turn-live' });
  assert.equal(out.settings, undefined);
  assert.deepEqual(out.heldSettings, staged);
});

test('sendNowIfBusy clears delivery=queue, marks sendNowIfBusy, and allows next-turn settings when configurable', () => {
  const staged = { model: 'gpt-next', effort: 'medium' };
  const out = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    canDaemonQueue: true,
    preferQueue: false,
    sendNowIfBusy: true,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.equal(out.delivery, undefined);
  assert.equal(out.sendNowIfBusy, true);
  assert.deepEqual(out.settings, staged);
  assert.equal(out.heldSettings, undefined);
  assert.equal(
    isActiveTurnInput({ activityState: 'running', canDaemonQueue: true, sendNowIfBusy: true }),
    false,
  );

  // Idempotent replay preserves sendNowIfBusy flag
  const replay = resolveReplySubmission({
    newRequestId: 'req-other',
    requestId: NEW_ID,
    requestSendNowIfBusy: true,
    requestSettings: staged,
    activityState: 'running',
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.requestId, NEW_ID);
  assert.equal(replay.sendNowIfBusy, true);
  assert.deepEqual(replay.settings, staged);
});
