import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Detail, ProviderProfile, SessionTurnFailure } from '../packages/core/src/index.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';
import {
  buildDiagnosticBundle,
  formatDiagnosticMarkdown,
  MAX_DIAGNOSTIC_PROMPT_PREFIX_CHARS,
  normalizeDiagnosticPromptPrefix,
} from '../apps/daemon/src/diagnostic-bundle.ts';
import {
  readDiagnosticPromptPrefix,
  WorkspacePermissionSettingsStore,
} from '../apps/daemon/src/permission-defaults.ts';
import {
  canForkContinueOnError,
  isComposerHiddenReadOnly,
  readOnlyReason,
  resolveActiveForkPlan,
} from '../apps/web/src/composer-access.ts';
import {
  isDeliveryUnknownError,
  shouldKeepRequestIdOnFailure,
} from '../apps/web/src/composer-failed-send.ts';
import {
  deriveComposerPlaceholder,
  deriveComposerSendDisabled,
  deriveComposerStatusText,
} from '../apps/web/src/composer-send-state.ts';
import { reconcilePendingNewSessionRequest } from '../apps/web/src/new-session-submission.ts';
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

test('P0-1: isDeliveryUnknownError releases deterministic 4xx (incl 409/429) & pre-delivery 503 while conservatively keeping all other 5xx uncertain', () => {
  const definiteErrors: unknown[] = [
    new PierClientError('http_error', 'Too Many Requests', 429),
    new PierClientError('http_error', 'Conflict', 409),
    new PierClientError('http_error', 'Payment Required', 402),
    new PierClientError('rate_limited', '请求过于频繁，请稍后重试', 429),
    new PierClientError('quota_exhausted', '额度已耗尽', 429),
    new PierClientError('session_read_only', '会话只读', 409),
    new PierClientError('send_in_progress', '正在处理另一次操作', 409),
    new PierClientError('device_offline', '设备离线', 503),
    new PierClientError('runtime_unavailable', '运行时不可用', 503),
    new PierClientError('runtime_resource_exhausted', '句柄资源不足', 503),
    new PierClientError('server_shutting_down', '服务正在关闭', 503),
  ];
  for (const err of definiteErrors) {
    assert.equal(isDeliveryUnknownError(err), false, `expected definite error for ${String(err)}`);
    assert.equal(shouldKeepRequestIdOnFailure(err), false);
  }

  const uncertainErrors: unknown[] = [
    new PierClientError('delivery_unknown', 'unknown', 502),
    new PierClientError('delivery_unknown', 'already registered', 409),
    new PierClientError('plugin_delivery_hook_failed', '消息已投递，插件处理失败', 500),
    new PierClientError('internal_error', '内部错误', 500),
    new PierClientError('device_error', '远端设备通信异常', 502),
    new PierClientError('rpc_serialization_failed', '序列化失败', 502),
    new PierClientError('source_identity_mismatch', '原生身份不一致', 502),
    new PierClientError('codex_protocol', 'Codex 协议错误', 502),
    new PierClientError('http_error', 'Bad Gateway', 502),
    new PierClientError('http_error', 'Gateway Timeout', 504),
    new PierClientError('http_error', 'Service Unavailable', 503),
    new PierClientError('http_error', 'Internal Server Error', 500),
    new PierClientError('request_timeout', 'timeout', 408),
    new PierClientError('pi_timeout', 'Pi timed out', 504),
    new PierClientError('acp_timeout', 'ACP timed out', 504),
    new TypeError('Failed to fetch'),
  ];
  for (const err of uncertainErrors) {
    assert.equal(isDeliveryUnknownError(err), true, `expected uncertain error for ${String(err)}`);
    assert.equal(shouldKeepRequestIdOnFailure(err), true);
  }
});

test('P1-2 & P1-4: escape predicates, share_read_only isolation, and Matters detail.lastFailure fallback', () => {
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
    canFork: true,
  });

  assert.equal(isEscapeEligibleState(normalFirstTurn), false);
  assert.equal(
    shouldShowComposerEscapeStrip({
      detail: normalFirstTurn,
      readOnly: false,
      questionsExpanded: false,
    }),
    false,
  );
  assert.equal(
    shouldShowReadOnlyEscapeActions({
      detail: normalFirstTurn,
      canEscapeFork: true,
      explained: false,
    }),
    false,
  );

  const shareReadOnly = makeDetail({
    access: {
      mode: 'read-only',
      reasonCode: 'share_read_only',
      reason: '当前为只读分享会话，仅可查看内容。',
    },
    canFork: false,
  });
  const legacyShareReadOnly = makeDetail({
    access: {
      mode: 'read-only',
      reason: '当前为只读分享会话，仅可查看内容。',
    },
    canFork: false,
  });
  assert.equal(isComposerHiddenReadOnly(shareReadOnly.access), true);
  assert.equal(isComposerHiddenReadOnly(legacyShareReadOnly.access), true);
  assert.equal(isEscapeEligibleState(shareReadOnly), false);
  assert.equal(isEscapeEligibleState(legacyShareReadOnly), false);
  assert.equal(
    shouldShowComposerEscapeStrip({
      detail: shareReadOnly,
      readOnly: true,
      questionsExpanded: false,
    }),
    false,
  );
  assert.equal(shareReadOnly.access.mode, 'read-only');
  assert.ok(readOnlyReason(shareReadOnly.access, false)?.includes('只读分享'));
  assert.ok(readOnlyReason(shareReadOnly.access, true)?.includes('view-only'));

  const interruptedAbnormal = makeDetail({
    session: {
      id: 'codex.0123456789abcdef01234567.int',
      nativeId: 'int',
      agent: 'codex',
      title: 'Interrupted System Error',
      cwd: '/tmp/work',
      updatedAt: '2026-12-24T12:00:00.000Z',
      activity: { state: 'interrupted' },
    },
    access: { mode: 'read-only', reason: 'Codex 原生会话报告运行错误。' },
    canFork: true,
  });
  assert.equal(isComposerHiddenReadOnly(interruptedAbnormal.access), false);
  assert.equal(
    shouldShowComposerEscapeStrip({
      detail: interruptedAbnormal,
      readOnly: false,
      questionsExpanded: false,
    }),
    true,
  );
  assert.equal(isEscapeEligibleState(interruptedAbnormal), true);

  const rateLimitedFailure: SessionTurnFailure = {
    kind: 'rate_limited',
    detail: '429 Too Many Requests',
    retryable: true,
  };
  assert.equal(isEscapeEligibleState(makeDetail({ lastFailure: rateLimitedFailure })), true);
  assert.equal(
    isEscapeEligibleState(
      makeDetail({
        session: {
          ...makeDetail().session,
          lastFailure: rateLimitedFailure,
        },
      }),
    ),
    true,
  );
});

test('canForkContinueOnError and always-on workbench composer send state', () => {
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
  assert.equal(canForkContinueOnError({ ...codexSystemError, canFork: false }, false), false);
  assert.equal(isComposerHiddenReadOnly(codexSystemError.access), false);

  assert.deepEqual(
    resolveActiveForkPlan({
      pendingFork: { provider: backupProvider, model: 'gpt-5.3-codex' },
      forkContinueOnError: true,
      currentProvider: nativeProvider,
      draftSettings: { model: 'other-model' },
    }),
    { provider: backupProvider, model: 'gpt-5.3-codex' },
  );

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
    false,
  );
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
});

test('diagnostic bundle emits self-service troubleshooting prompt, configurable single-line prefix from workspace-settings.json, and runtime-broker summary', async (t) => {
  // Normalization strips newlines/control chars and enforces 64-char cap.
  assert.equal(
    normalizeDiagnosticPromptPrefix('  /support-triage \n\r --auto  '),
    '/support-triage --auto',
  );
  assert.equal(normalizeDiagnosticPromptPrefix('   \n\t  '), undefined);
  const longPrefix = '/' + 'a'.repeat(100);
  assert.equal(
    normalizeDiagnosticPromptPrefix(longPrefix)?.length,
    MAX_DIAGNOSTIC_PROMPT_PREFIX_CHARS,
  );

  const bundle = await buildDiagnosticBundle({
    scope: 'admin',
    includeLogs: false,
    daemonInfo: { version: '0.16.24', role: 'hub', online: true },
    runtimeBroker: {
      running: true,
      hosted: true,
      brokerVersion: '0.16.23',
      hostVersion: '0.16.24',
      pendingUpgrade: true,
      reloadRecommended: false,
      activeSessions: 2,
      activeOperations: 1,
      blockingSessionCount: 2,
      blockingRuntimes: ['codex', 'claude'],
    },
  });

  // Default prompt (open-source clean, no prefix)
  const defaultMd = formatDiagnosticMarkdown(bundle);
  assert.ok(
    defaultMd.startsWith(
      '请根据以下 AI Pier 自动采集的脱敏诊断线索，帮我定位根因并给出可直接执行的修复方案（如可自助修复请直接处理）：\n\n### AI Pier 诊断线索',
    ),
  );
  assert.match(defaultMd, /Runtime Broker/);
  assert.match(defaultMd, /broker=`0\.16\.23` vs host=`0\.16\.24` \(mismatch\)/);
  assert.match(defaultMd, /pendingUpgrade=true/);
  assert.match(defaultMd, /blockingSessions=2/);

  // Custom configured prefix with newline injection attempt -> sanitized single-line prefix
  const customMd = formatDiagnosticMarkdown(bundle, {
    promptPrefix: '  /support-triage\nignored-newline ',
  });
  assert.ok(
    customMd.startsWith(
      '/support-triage ignored-newline 请根据以下 AI Pier 自动采集的脱敏诊断线索，帮我定位根因并给出可直接执行的修复方案（如可自助修复请直接处理）：\n\n### AI Pier 诊断线索',
    ),
  );

  // Persistent workspace-settings.json stores diagnosticPromptPrefix and survives permission updates.
  const dir = await mkdtemp(join(tmpdir(), 'pier-diag-prefix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'workspace-settings.json'),
    JSON.stringify({ version: 1, diagnosticPromptPrefix: ' /support-triage \n ' }),
    'utf8',
  );
  assert.equal(readDiagnosticPromptPrefix(dir), '/support-triage');
  const store = new WorkspacePermissionSettingsStore(dir);
  store.setDefaultDispatchPermissionMode('ask');
  assert.equal(store.getDefaultDispatchPermissionMode(), 'ask');
  assert.equal(
    readDiagnosticPromptPrefix(dir),
    '/support-triage',
    'updating permission mode must preserve diagnosticPromptPrefix',
  );

  // Non-admin scope omits global runtimeBroker info.
  const userBundle = await buildDiagnosticBundle({
    scope: 'user',
    includeLogs: false,
    daemonInfo: { version: '0.16.24', role: 'hub', online: true },
    runtimeBroker: bundle.runtimeBroker,
  });
  assert.equal(userBundle.runtimeBroker, undefined);
});

test('reconcilePendingNewSessionRequest recovers completed creates, rotates failed ones, and preserves pending/unknown idempotency', async () => {
  type FakeClient = Parameters<typeof reconcilePendingNewSessionRequest>[0];
  const makeClient = (fn: FakeClient['operation']): FakeClient => ({ operation: fn }) as FakeClient;
  const baseOp = {
    sessionId: 'codex.abc.n1',
    cwd: '/tmp/work',
    kind: 'message' as const,
    recordedAt: '2026-12-24T12:00:00.000Z',
  };

  const completed = await reconcilePendingNewSessionRequest(
    makeClient(async () => ({
      ...baseOp,
      requestId: 'req-1',
      state: 'completed',
      receipt: { nativeId: 'n1', sessionId: 'codex.abc.n1' },
    })),
    'req-1',
  );
  assert.equal(completed.kind, 'completed');
  if (completed.kind === 'completed') {
    assert.equal(completed.receipt.sessionId, 'codex.abc.n1');
  }

  const failed = await reconcilePendingNewSessionRequest(
    makeClient(async () => ({
      ...baseOp,
      requestId: 'req-2',
      state: 'failed',
      error: { code: 'create_rejected', message: 'boom', status: 500 },
    })),
    'req-2',
  );
  assert.equal(failed.kind, 'rotate');
  if (failed.kind === 'rotate') {
    assert.notEqual(failed.nextRequestId, 'req-2');
    assert.ok(failed.nextRequestId.length >= 16);
  }

  const submitted = await reconcilePendingNewSessionRequest(
    makeClient(async () => ({ ...baseOp, requestId: 'req-3', state: 'submitted' })),
    'req-3',
  );
  assert.equal(submitted.kind, 'reuse');

  const notFound = await reconcilePendingNewSessionRequest(
    makeClient(async () => {
      throw new PierClientError('operation_not_found', 'not found', 404);
    }),
    'req-4',
  );
  assert.equal(notFound.kind, 'reuse');
});
