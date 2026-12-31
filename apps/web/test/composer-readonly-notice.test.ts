import assert from 'node:assert/strict';
import test from 'node:test';
import type { Access } from '@ai-pier/core';
import { resolveComposerReadOnlyNotice } from '../src/composer-access.ts';
import { deriveComposerStatusText } from '../src/composer-send-state.ts';

const SIDECAR_REASON = '该会话由 Antigravity App 原生管理，启用 Pier Sidecar 后可支持续聊。';

test('resolveComposerReadOnlyNotice renders read-only reason in banner only, without duplicating in toolbar status', () => {
  const access: Access = { mode: 'read-only', reason: SIDECAR_REASON };
  const resolved = resolveComposerReadOnlyNotice({
    access,
    readOnly: false,
    occupied: false,
    forkContinueOnError: false,
    showConflict: false,
    questionsExpanded: false,
    isEn: false,
  });

  assert.equal(resolved.bannerNotice, SIDECAR_REASON);
  assert.equal(resolved.inlineStatusHint, undefined);

  const statusText = deriveComposerStatusText({
    busy: false,
    connectionDisconnected: false,
    offline: false,
    awaitingReceipt: false,
    receiptStatus: '',
    stale: false,
    livePermissionPending: false,
    occupied: false,
    forkContinueOnError: false,
    readOnlyHint: resolved.inlineStatusHint,
    settingsPending: false,
    canConfigureReply: false,
    isRunning: true,
    hasStagedSettings: false,
    canQueue: false,
    canInterruptSend: false,
    conflictBlocked: false,
    conflictHoldsSettings: false,
    isEn: false,
  });
  assert.equal(statusText, '');
});

test('resolveComposerReadOnlyNotice falls back to inline status only when the notice banner is hidden', () => {
  const access: Access = { mode: 'read-only', reason: SIDECAR_REASON };
  const withQuestionsOpen = resolveComposerReadOnlyNotice({
    access,
    readOnly: false,
    occupied: false,
    forkContinueOnError: false,
    showConflict: false,
    questionsExpanded: true,
    isEn: false,
  });
  assert.equal(withQuestionsOpen.bannerNotice, undefined);
  assert.equal(withQuestionsOpen.inlineStatusHint, SIDECAR_REASON);

  const statusText = deriveComposerStatusText({
    busy: false,
    connectionDisconnected: false,
    offline: false,
    awaitingReceipt: false,
    receiptStatus: '',
    stale: false,
    livePermissionPending: false,
    occupied: false,
    forkContinueOnError: false,
    readOnlyHint: withQuestionsOpen.inlineStatusHint,
    settingsPending: false,
    canConfigureReply: false,
    isRunning: true,
    hasStagedSettings: false,
    canQueue: false,
    canInterruptSend: false,
    conflictBlocked: false,
    conflictHoldsSettings: false,
    isEn: false,
  });
  assert.equal(statusText, SIDECAR_REASON);
});

test('resolveComposerReadOnlyNotice stays empty for reply, public share read-only, occupied, and fork-on-error states', () => {
  assert.deepEqual(
    resolveComposerReadOnlyNotice({
      access: { mode: 'reply' },
      readOnly: false,
      occupied: false,
      forkContinueOnError: false,
      showConflict: false,
      questionsExpanded: false,
      isEn: false,
    }),
    {},
  );
  assert.deepEqual(
    resolveComposerReadOnlyNotice({
      access: { mode: 'read-only', reasonCode: 'share_read_only', reason: 'view-only' },
      readOnly: true,
      occupied: false,
      forkContinueOnError: false,
      showConflict: false,
      questionsExpanded: false,
      isEn: false,
    }),
    {},
  );
  assert.deepEqual(
    resolveComposerReadOnlyNotice({
      access: { mode: 'read-only', reasonCode: 'session_in_use', reason: 'busy' },
      readOnly: false,
      occupied: true,
      forkContinueOnError: false,
      showConflict: false,
      questionsExpanded: false,
      isEn: false,
    }),
    {},
  );
  assert.deepEqual(
    resolveComposerReadOnlyNotice({
      access: { mode: 'read-only', reason: SIDECAR_REASON },
      readOnly: false,
      occupied: false,
      forkContinueOnError: true,
      showConflict: false,
      questionsExpanded: false,
      isEn: false,
    }),
    {},
  );
});
