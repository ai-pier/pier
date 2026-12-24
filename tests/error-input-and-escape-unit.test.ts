import assert from 'node:assert/strict';
import test from 'node:test';
import type { Detail, ProviderProfile, SessionTurnFailure } from '../packages/core/src/index.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { canForkContinueOnError, resolveActiveForkPlan } from '../apps/web/src/composer-access.ts';
import {
  isDeliveryUnknownError,
  shouldKeepRequestIdOnFailure,
} from '../apps/web/src/composer-failed-send.ts';
import {
  deriveComposerPlaceholder,
  deriveComposerSendDisabled,
  deriveComposerStatusText,
} from '../apps/web/src/composer-send-state.ts';
import {
  shouldShowComposerEscapeStrip,
  shouldShowReadOnlyEscapeActions,
} from '../apps/web/src/escape-continuation.ts';
import { isEscapeEligibleState } from '../plugins/matters/src/web/coordinator-handover-escape.ts';

function makeDetail(overrides: Partial<Detail> = {}): Detail {
  const base: Detail = {
    session: {
      id: 'codex.0123456789abcdef01234567.s1',
      nativeId: 's1',
      agent: 'codex',
      title: 'Test Session',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    messages: [],
    acceptsImages: false,
    canFork: true,
  };
  return {
    ...base,
    ...overrides,
    session: {
      ...base.session,
      ...(overrides.session ?? {}),
      activity: overrides.session?.activity ?? base.session.activity,
    },
  };
}

const nativeProvider: ProviderProfile = {
  id: 'native',
  label: '原生（默认）',
  mode: 'native',
  hasCredentials: true,
};

const backupProvider: ProviderProfile = {
  id: 'backup-proxy',
  label: 'Backup Proxy',
  mode: 'proxy',
  hasCredentials: true,
  defaultModel: 'gpt-5.3-codex',
};

test('isDeliveryUnknownError releases requestId on HTTP 429/409 and structured non-timeout 502 while keeping uncertain failures locked', () => {
  const definiteErrors: unknown[] = [
    new PierClientError('http_error', 'Too Many Requests', 429),
    new PierClientError('http_error', 'Conflict', 409),
    new PierClientError('http_error', 'Payment Required', 402),
    new PierClientError('rate_limited', '请求过于频繁，请稍后重试', 429),
    new PierClientError('quota_exhausted', '额度已耗尽', 429),
    new PierClientError('source_unavailable', '原生会话包含无法解析的记录', 502),
    new PierClientError('codex_protocol', 'Codex 协议错误', 502),
    new PierClientError('pi_command_failed', 'Pi 命令执行失败', 502),
    new PierClientError('runtime_unavailable', '运行时暂时不可用', 503),
  ];
  for (const err of definiteErrors) {
    assert.equal(isDeliveryUnknownError(err), false, `expected definite error for ${String(err)}`);
    assert.equal(shouldKeepRequestIdOnFailure(err), false);
  }

  const uncertainErrors: unknown[] = [
    new PierClientError('delivery_unknown', 'unknown', 502),
    new PierClientError('http_error', 'Bad Gateway', 502),
    new PierClientError('http_error', 'Gateway Timeout', 504),
    new PierClientError('http_error', 'Service Unavailable', 503),
    new PierClientError('http_error', 'Internal Server Error', 500),
    new PierClientError('pi_timeout', 'Pi timed out', 504),
    new PierClientError('acp_timeout', 'ACP timed out', 504),
    new PierClientError('zcode_timeout', 'ZCode timed out', 504),
    new TypeError('Failed to fetch'),
  ];
  for (const err of uncertainErrors) {
    assert.equal(isDeliveryUnknownError(err), true, `expected uncertain error for ${String(err)}`);
    assert.equal(shouldKeepRequestIdOnFailure(err), true);
  }
});

test('Matters isEscapeEligibleState and Core shouldShowComposerEscapeStrip never false-trigger on normal running session_in_use', () => {
  const normalFirstTurn = makeDetail({
    session: {
      id: 'relay.0123456789abcdef01234567.first',
      nativeId: 'first',
      agent: 'relay',
      title: '活跃主控首轮运行',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'running' },
    },
    access: {
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: '会话正在执行，请等待当前轮次结束。',
    },
  });

  assert.equal(isEscapeEligibleState(normalFirstTurn), false);
  assert.equal(
    shouldShowComposerEscapeStrip({
      detail: normalFirstTurn,
      occupied: true,
      readOnly: false,
      questionsExpanded: false,
    }),
    false,
  );
  assert.equal(
    shouldShowReadOnlyEscapeActions({
      detail: normalFirstTurn,
      canEscapeFork: false,
      explained: false,
    }),
    false,
  );

  // Transient identity_pending and viewer capability_insufficient are also non-abnormal.
  const identityPending = makeDetail({
    access: {
      mode: 'read-only',
      reasonCode: 'identity_pending',
      reason: 'Session identity verification is pending.',
    },
  });
  assert.equal(isEscapeEligibleState(identityPending), false);

  const capabilityLimited = makeDetail({
    access: { mode: 'read-only', reason: 'capability_insufficient' },
  });
  assert.equal(isEscapeEligibleState(capabilityLimited), false);

  // Occupied paired with an actual stall/failure STILL triggers escape!
  const occupiedWaitingApproval = makeDetail({
    session: {
      id: 'relay.0123456789abcdef01234567.wait',
      nativeId: 'wait',
      agent: 'relay',
      title: '等待审批',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'waiting-approval' },
    },
    access: {
      mode: 'read-only',
      reasonCode: 'session_in_use',
      reason: '会话正在使用中',
    },
  });
  assert.equal(isEscapeEligibleState(occupiedWaitingApproval), true);
  assert.equal(
    shouldShowComposerEscapeStrip({
      detail: occupiedWaitingApproval,
      occupied: true,
      readOnly: false,
      questionsExpanded: true,
    }),
    true,
  );

  // Genuine abnormal read-only (e.g. ownership_conflict or Codex systemError) triggers escape.
  const ownershipConflict = makeDetail({
    access: {
      mode: 'read-only',
      reasonCode: 'ownership_conflict',
      reason: 'Session ownership cannot currently authorize writes.',
    },
  });
  assert.equal(isEscapeEligibleState(ownershipConflict), true);

  const codexSystemError = makeDetail({
    session: {
      id: 'codex.0123456789abcdef01234567.err',
      nativeId: 'err',
      agent: 'codex',
      title: 'Codex System Error',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'failed' },
    },
    access: { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' },
  });
  assert.equal(isEscapeEligibleState(codexSystemError), true);

  const rateLimitedFailure: SessionTurnFailure = {
    kind: 'rate_limited',
    detail: '429 Too Many Requests',
    retryable: true,
  };
  assert.equal(isEscapeEligibleState(makeDetail(), rateLimitedFailure), true);
});

test('canForkContinueOnError keeps composer open in Fork-and-Send mode for forkable errored/interrupted read-only sessions without faking unrecoverable read-only', () => {
  const codexSystemError = makeDetail({
    session: {
      id: 'codex.0123456789abcdef01234567.err',
      nativeId: 'err',
      agent: 'codex',
      title: 'Codex System Error',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'failed' },
    },
    access: { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' },
    canFork: true,
  });
  assert.equal(canForkContinueOnError(codexSystemError, false), true);

  // Interrupted abnormal read-only + canFork also keeps composer open for Fork-and-Send.
  const interruptedError = makeDetail({
    session: {
      ...codexSystemError.session,
      activity: { state: 'interrupted' },
    },
    access: { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' },
    canFork: true,
  });
  assert.equal(canForkContinueOnError(interruptedError, false), true);

  // Unrecoverable read-only (canFork=false, capability_insufficient, remote offline) stays read-only.
  assert.equal(canForkContinueOnError({ ...codexSystemError, canFork: false }, false), false);
  assert.equal(
    canForkContinueOnError(
      {
        ...codexSystemError,
        access: { mode: 'read-only', reason: 'capability_insufficient' },
      },
      false,
    ),
    false,
  );
  assert.equal(
    canForkContinueOnError(
      {
        ...codexSystemError,
        session: {
          ...codexSystemError.session,
          device: { id: 'remote-1', name: 'Remote', online: false },
        },
      },
      true,
    ),
    false,
  );

  // Normal running session_in_use and waiting-approval do NOT enter fork-continue-on-error.
  const runningOccupied = makeDetail({
    session: { ...codexSystemError.session, activity: { state: 'running' } },
    access: { mode: 'read-only', reasonCode: 'session_in_use', reason: 'running' },
    canFork: true,
  });
  assert.equal(canForkContinueOnError(runningOccupied, false), false);

  const waitingApproval = makeDetail({
    session: { ...codexSystemError.session, activity: { state: 'waiting-approval' } },
    access: { mode: 'read-only', reason: '等待审批' },
    canFork: true,
  });
  assert.equal(canForkContinueOnError(waitingApproval, false), false);

  // Fork plan resolution respects explicit pendingFork first, then error fork-continue settings.
  assert.deepEqual(
    resolveActiveForkPlan({
      pendingFork: { provider: backupProvider, model: 'gpt-5.3-codex' },
      forkContinueOnError: true,
      currentProvider: nativeProvider,
      draftSettings: { model: 'other-model' },
    }),
    { provider: backupProvider, model: 'gpt-5.3-codex' },
  );
  assert.deepEqual(
    resolveActiveForkPlan({
      pendingFork: null,
      forkContinueOnError: true,
      currentProvider: nativeProvider,
      draftSettings: { model: 'gpt-5.4', effort: 'high' },
      replySelection: { permissionMode: 'full-access' },
    }),
    {
      provider: nativeProvider,
      model: 'gpt-5.4',
      effort: 'high',
      permissionMode: 'full-access',
    },
  );
  assert.equal(
    resolveActiveForkPlan({
      pendingFork: null,
      forkContinueOnError: false,
      currentProvider: nativeProvider,
    }),
    null,
  );
});

test('composer status text, placeholder, and send-disabled state surface fork-continue mode clearly while preserving running-state mutual exclusion', () => {
  assert.match(
    deriveComposerStatusText({
      busy: false,
      connectionDisconnected: false,
      offline: false,
      awaitingReceipt: false,
      receiptStatus: '',
      stale: false,
      livePermissionPending: false,
      occupied: false,
      forkContinueOnError: true,
      settingsPending: false,
      conflictBlocked: false,
      conflictHoldsSettings: false,
      isEn: false,
    }),
    /Fork 新会话继续/,
  );
  assert.match(
    deriveComposerPlaceholder({
      voiceActive: false,
      awaitingDelivery: false,
      busy: false,
      occupied: false,
      forkContinueOnError: true,
      queue: false,
      canSteer: false,
      running: false,
      mentionSupported: true,
      isEn: true,
    }),
    /forked session/i,
  );
  // Running occupied session without explicit pendingFork still blocks direct send.
  assert.equal(
    deriveComposerSendDisabled({
      voiceActive: false,
      hasPayload: true,
      stale: false,
      busy: false,
      locked: false,
      occupied: true,
      choosing: false,
      connectionDisconnected: false,
      imagesNotAccepted: false,
    }),
    true,
  );
});
