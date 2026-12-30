import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildModelSettings,
  compactReplySettings,
  effectiveStagedSettings,
  isActiveTurnInput,
  resolveCurrentDelivery,
  resolveReplySubmission,
  SETTINGS_CONFLICT_CODE,
  stripDeliveredSettings,
} from '../apps/web/src/reply-submission.ts';
import { deriveSettingsConflict } from '../apps/web/src/composer-conflict.ts';
import { deriveComposerStatusText } from '../apps/web/src/composer-send-state.ts';
import {
  CLEARED_REQUEST_ENVELOPE,
  EMPTY_REQUEST_ENVELOPE,
  parseDraftRecord,
  type Draft,
} from '../apps/web/src/draft-schema.ts';
import {
  isCriticalDraftChange,
  replySettingsEqual,
  stabilizeDraftSnapshot,
} from '../apps/web/src/draft-cache.ts';
import { buildRestoredComposerDraft } from '../apps/web/src/submission-reconcile.ts';
import {
  resolveCatalogEffortState,
  resolveCatalogServiceTierState,
  resolveServiceTierForModelChange,
  sanitizeModelSettingsForCatalog,
} from '../apps/web/src/execution-labels.ts';
import {
  compactReplySettings as compactEmbedReplySettings,
  effectiveReplySettings as effectiveEmbedReplySettings,
  isEmbedActiveTurnInput,
  stripDeliveredReplySettings as stripDeliveredEmbedReplySettings,
} from '../packages/react/src/composer/headless.ts';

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

test('P1-2: requestSendNowIfBusy is gated on requestId, tracked in draft cache, and wiped by unified clear helpers', () => {
  const orphan = parseDraftRecord(JSON.stringify({ text: 'draft', requestSendNowIfBusy: true }));
  assert.equal(orphan?.requestSendNowIfBusy, undefined);

  const locked = parseDraftRecord(
    JSON.stringify({ text: 'draft', requestId: 'req-1', requestSendNowIfBusy: true }),
  );
  assert.equal(locked?.requestSendNowIfBusy, true);

  const prev: Draft = { text: 'draft', requestId: 'req-1', requestSendNowIfBusy: true };
  const next: Draft = { text: 'draft', requestId: 'req-1', requestSendNowIfBusy: undefined };
  assert.notEqual(
    stabilizeDraftSnapshot(prev, next),
    prev,
    'stabilizeDraftSnapshot must detect requestSendNowIfBusy changes',
  );
  assert.equal(
    isCriticalDraftChange(prev, next),
    true,
    'isCriticalDraftChange must persist requestSendNowIfBusy transitions synchronously',
  );

  const restoredSame = buildRestoredComposerDraft(prev, { requestId: 'req-1', text: 'draft' });
  assert.equal(restoredSame.requestSendNowIfBusy, undefined);
  assert.equal(restoredSame.requestId, undefined);

  const restoredOther = buildRestoredComposerDraft(prev, { requestId: 'req-2', text: 'other' });
  assert.equal(restoredOther.requestSendNowIfBusy, undefined);
  assert.equal(restoredOther.requestId, undefined);

  const clearedEmpty: Draft = { ...prev, ...EMPTY_REQUEST_ENVELOPE };
  const clearedFull: Draft = { ...prev, ...CLEARED_REQUEST_ENVELOPE };
  assert.equal(clearedEmpty.requestSendNowIfBusy, undefined);
  assert.equal(clearedFull.requestSendNowIfBusy, undefined);
  assert.equal(clearedFull.failedSend, undefined);
});

test('P1-3: deriveSettingsConflict distinguishes daemon FIFO queue from native turn-bound queue', () => {
  const staged = { model: 'gpt-next', effort: 'high' };
  const daemonQueueConflict = deriveSettingsConflict({
    error: { code: SETTINGS_CONFLICT_CODE, message: 'conflict' },
    accessMode: 'reply',
    canSteer: true,
    canQueue: true,
    canNativeQueue: false,
    canDaemonQueue: true,
    preferQueue: true,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: staged,
    requestSettings: staged,
  });
  assert.ok(daemonQueueConflict);
  assert.equal(daemonQueueConflict.active, false);
  assert.equal(daemonQueueConflict.holdsSettings, false);
  assert.equal(daemonQueueConflict.appliesSettingsNextTurn, true);
  assert.equal(daemonQueueConflict.action, 'next-turn');

  const nativeQueueConflict = deriveSettingsConflict({
    error: { code: SETTINGS_CONFLICT_CODE, message: 'conflict' },
    accessMode: 'reply',
    canSteer: true,
    canQueue: true,
    canNativeQueue: true,
    canDaemonQueue: false,
    preferQueue: true,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: staged,
    requestSettings: staged,
  });
  assert.ok(nativeQueueConflict);
  assert.equal(nativeQueueConflict.active, true);
  assert.equal(nativeQueueConflict.holdsSettings, true);
  assert.equal(nativeQueueConflict.action, 'queue');
});

test('serviceTier: compactReplySettings, buildModelSettings dedupe, running steer/queue/sendNow, draft cache & React helpers', () => {
  assert.deepEqual(
    compactReplySettings({ model: 'gpt-5.4', effort: 'high', serviceTier: ' fast ' }),
    { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
  );
  assert.equal(compactReplySettings({ serviceTier: '   ' }), undefined);

  // Deduplicate serviceTier matching effective selection on the SAME model; retain genuinely changed tier
  assert.equal(
    buildModelSettings({
      next: { model: 'gpt-5.4', serviceTier: 'fast' },
      effective: { model: 'gpt-5.4', serviceTier: 'fast' },
    }),
    undefined,
  );
  assert.deepEqual(
    buildModelSettings({
      next: { model: 'gpt-5.4', serviceTier: 'fast' },
      effective: { model: 'gpt-5.4', serviceTier: 'flex' },
      retainedPermissionMode: 'default',
    }),
    { serviceTier: 'fast', permissionMode: 'default' },
  );

  // P1-3: Switching to a DIFFERENT model must NEVER strip explicit effort or serviceTier even when values match the old model!
  assert.deepEqual(
    buildModelSettings({
      next: { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' },
      effective: { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
    }),
    { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' },
  );

  // P2-1: When configurable=false (externally managed), stale explicit effort & serviceTier are ignored
  assert.deepEqual(
    resolveCatalogEffortState({
      configurable: false,
      isProxy: false,
      explicitEffort: 'high',
      nativeEffort: undefined,
    }),
    { canSelectEffort: false, inheritedEffort: undefined, effort: undefined },
  );
  assert.deepEqual(
    resolveCatalogServiceTierState({
      configurable: false,
      isProxy: false,
      explicitServiceTier: 'fast',
      nativeServiceTier: undefined,
    }),
    { canSelectServiceTier: false, inheritedServiceTier: undefined, serviceTier: undefined },
  );

  // Running with canConfigureReply=true: steer withholds serviceTier; daemon-queue & sendNowIfBusy carry it
  const staged = { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' };
  const steerOut = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-live',
    canDaemonQueue: true,
    preferQueue: false,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.deepEqual(steerOut.delivery, { mode: 'steer', turnId: 'turn-live' });
  assert.equal(steerOut.settings, undefined);
  assert.deepEqual(steerOut.heldSettings, staged);

  const queueOut = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    steerableTurnId: 'turn-live',
    canDaemonQueue: true,
    preferQueue: true,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.deepEqual(queueOut.delivery, { mode: 'queue' });
  assert.deepEqual(queueOut.settings, staged);
  assert.equal(queueOut.heldSettings, undefined);

  const interruptOut = resolveReplySubmission({
    newRequestId: NEW_ID,
    activityState: 'running',
    canDaemonQueue: true,
    sendNowIfBusy: true,
    canConfigureReply: true,
    stagedSettings: staged,
  });
  assert.equal(interruptOut.delivery, undefined);
  assert.equal(interruptOut.sendNowIfBusy, true);
  assert.deepEqual(interruptOut.settings, staged);
  assert.equal(interruptOut.heldSettings, undefined);

  // Draft schema + cache equality detect serviceTier
  const parsedDraft = parseDraftRecord(
    JSON.stringify({ text: 'hi', settings: { model: 'gpt-5.4', serviceTier: 'fast' } }),
  );
  assert.deepEqual(parsedDraft?.settings, { model: 'gpt-5.4', serviceTier: 'fast' });
  assert.equal(replySettingsEqual({ serviceTier: 'fast' }, { serviceTier: 'flex' }), false);
  assert.equal(replySettingsEqual({ serviceTier: 'fast' }, { serviceTier: 'fast' }), true);

  // Conflict derivation recognizes serviceTier
  const tierConflict = deriveSettingsConflict({
    error: {
      code: SETTINGS_CONFLICT_CODE,
      details: { reason: 'serviceTier', fields: ['serviceTier'] },
    },
    accessMode: 'reply',
    canSteer: true,
    canQueue: false,
    activityState: 'running',
    canConfigureReply: true,
    stagedSettings: { serviceTier: 'fast' },
  });
  assert.equal(tierConflict?.reason, 'serviceTier');
  assert.deepEqual(tierConflict?.fields, ['serviceTier']);

  // Catalog serviceTier resolution & zero-noise hiding when model omits serviceTiers
  const fastModel = {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    efforts: [],
    serviceTiers: [
      { id: 'fast', name: 'Fast' },
      { id: 'flex', name: 'Flex' },
    ],
    defaultServiceTier: 'fast',
  };
  const plainModel = { id: 'plain', name: 'Plain', efforts: [] };
  assert.equal(resolveServiceTierForModelChange('fast', fastModel), 'fast');
  assert.equal(resolveServiceTierForModelChange('fast', plainModel), undefined);
  assert.deepEqual(
    resolveCatalogServiceTierState({
      configurable: true,
      isProxy: false,
      catalog: { controls: { model: true, effort: true, serviceTier: true } },
      selectedModel: fastModel,
      explicitServiceTier: 'flex',
    }),
    { canSelectServiceTier: true, inheritedServiceTier: 'fast', serviceTier: 'flex' },
  );
  assert.deepEqual(
    resolveCatalogServiceTierState({
      configurable: true,
      isProxy: false,
      catalog: { controls: { model: true, effort: true, serviceTier: true } },
      selectedModel: plainModel,
      explicitServiceTier: 'fast',
    }),
    { canSelectServiceTier: false, inheritedServiceTier: undefined, serviceTier: undefined },
  );
  assert.equal(
    sanitizeModelSettingsForCatalog({
      catalog: {
        controls: { model: true, effort: true, serviceTier: true },
        models: [plainModel],
      },
      isProxy: false,
      selectedModel: plainModel,
      value: { serviceTier: 'fast' },
    }),
    undefined,
  );

  // React embed headless helpers
  assert.deepEqual(compactEmbedReplySettings({ model: 'gpt-5.4', serviceTier: ' fast ' }), {
    model: 'gpt-5.4',
    serviceTier: 'fast',
  });
  assert.equal(isEmbedActiveTurnInput({ isRunning: true }), true);
  assert.equal(
    isEmbedActiveTurnInput({ isRunning: true, activeDelivery: { mode: 'steer', turnId: 't1' } }),
    true,
  );
  assert.equal(
    isEmbedActiveTurnInput({ isRunning: true, activeDelivery: { mode: 'queue' } }),
    false,
  );
  assert.equal(isEmbedActiveTurnInput({ isRunning: false }), false);

  // P2: externally managed (canConfigureReply=false) suppresses staged status text even while running
  assert.equal(
    deriveComposerStatusText({
      busy: false,
      connectionDisconnected: false,
      offline: false,
      awaitingReceipt: false,
      receiptStatus: '',
      stale: false,
      livePermissionPending: false,
      forkContinueOnError: false,
      occupied: false,
      conflictBlocked: false,
      conflictHoldsSettings: false,
      settingsPending: true,
      hasStagedSettings: true,
      canConfigureReply: false,
      isRunning: true,
      canQueue: true,
      canInterruptSend: false,
      isEn: false,
    }),
    '',
  );
});

test('staged settings clear once delivered or already applied while preserving steer and cross-model overrides', () => {
  // Already applied on the same model -> no longer staged (prevents sticky "新设置已暂存" hint)
  assert.equal(
    effectiveStagedSettings(
      { model: 'gemini-neon', effort: 'xhigh', permissionMode: 'full-access' },
      { model: 'gemini-neon', effort: 'xhigh', permissionMode: 'full-access' },
    ),
    undefined,
  );
  // Cross-model switch preserves explicit effort/serviceTier even if old model shared the same effort
  assert.deepEqual(
    effectiveStagedSettings(
      { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' },
      { model: 'gpt-5.4', effort: 'high', serviceTier: 'fast' },
    ),
    { model: 'gpt-5.4-pro', effort: 'high', serviceTier: 'fast' },
  );
  // Delivered settings (idle / queue / interrupt) strip matching staged fields
  assert.equal(
    stripDeliveredSettings(
      { model: 'gemini-neon', effort: 'xhigh' },
      { model: 'gemini-neon', effort: 'xhigh' },
    ),
    undefined,
  );
  // Mid-flight edit differing from delivered requestSettings is preserved
  assert.deepEqual(
    stripDeliveredSettings(
      { model: 'gemini-neon', effort: 'medium' },
      { model: 'gemini-neon', effort: 'xhigh' },
    ),
    { effort: 'medium' },
  );
  // Steer send (no delivered settings) keeps staged settings untouched for the next turn
  assert.deepEqual(stripDeliveredSettings({ model: 'gpt-5.4-pro', effort: 'high' }, undefined), {
    model: 'gpt-5.4-pro',
    effort: 'high',
  });

  // React EmbedComposer parity
  assert.equal(
    effectiveEmbedReplySettings(
      { model: 'gemini-neon', effort: 'xhigh' },
      { model: 'gemini-neon', effort: 'xhigh' },
    ),
    undefined,
  );
  assert.equal(
    stripDeliveredEmbedReplySettings(
      { model: 'gemini-neon', effort: 'xhigh' },
      { model: 'gemini-neon', effort: 'xhigh' },
    ),
    undefined,
  );
});
