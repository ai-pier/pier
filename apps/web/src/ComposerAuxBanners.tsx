import { useState } from 'react';
import type { Detail } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { DiagnosticCopyButton, ProblemDiagnosticAlert } from './DiagnosticCopyButton.tsx';
import { FailedSendBanner } from './FailedSendBanner.tsx';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { RuntimeReloadAction } from './RuntimeReloadAction.tsx';
import { SessionQueueBar, type SessionQueueBarProps } from './SessionQueueBar.tsx';
import { RUNTIME_RELOAD_REQUIRED_CODE } from './runtime-reload-details.ts';
import {
  formatSendInProgressSummary,
  isSameOperationInFlightRecord,
  isSendInProgressBannerRecord,
  resolveLiveElapsedMs,
} from './send-in-progress-details.ts';
import type { FailedSendRecord } from './environment.ts';
import type { ComposerForkPlan } from './useComposerFork.ts';
import type { PendingReconcileUnknownNotice } from './usePendingReconcile.ts';

export function ComposerRecoveryAlert({
  client,
  sessionId,
  agent,
  requestId,
  message,
  recoveryHardError,
  canConfirmUndelivered,
  errorCode,
  awaitingReceipt,
  canForceResend = false,
  onRetryRecovery,
  onClearRequest,
  onUnlockRecovery,
  onForceResend,
}: {
  client: PierClient;
  sessionId: string;
  agent: string;
  requestId?: string;
  message: string;
  recoveryHardError: boolean;
  canConfirmUndelivered: boolean;
  errorCode?: string;
  awaitingReceipt: boolean;
  canForceResend?: boolean;
  onRetryRecovery(): void;
  onClearRequest(): void;
  onUnlockRecovery(): void;
  onForceResend?(): void;
}) {
  const showDiagnostic = recoveryHardError || Boolean(errorCode);
  return (
    <div role="alert" className="problem" data-testid="recovery-alert">
      <div className="problem-with-diagnostic">
        <span>{message}</span>
        {showDiagnostic && (
          <DiagnosticCopyButton
            client={client}
            sessionId={sessionId}
            requestId={requestId}
            errorMessage={message}
            variant="inline"
            showDownload={false}
            testId="recovery-diagnostic-copy"
          />
        )}
      </div>
      {recoveryHardError && (
        <div data-testid="recovery-hard-error-actions">
          <button
            type="button"
            className="text-button"
            data-testid="recovery-retry-query"
            onClick={onRetryRecovery}
          >
            重试查询
          </button>
        </div>
      )}
      {canConfirmUndelivered && (
        <div>
          <span>请先核对原会话，确认没有收到消息后再重新发送。</span>{' '}
          <button type="button" className="text-button" onClick={onClearRequest}>
            已核对未送达，重新编辑
          </button>
        </div>
      )}
      {errorCode === `${agent}_auth_required` && (
        <div>
          <button type="button" className="text-button" onClick={onClearRequest}>
            认证已恢复，重新编辑
          </button>
        </div>
      )}
      {awaitingReceipt && requestId && (
        <div className="recovery-inline-actions">
          <button
            type="button"
            className="text-button"
            data-testid="recovery-unlock-edit"
            onClick={onUnlockRecovery}
          >
            取消核对，重新编辑
          </button>
          {canForceResend && onForceResend && (
            <button
              type="button"
              className="text-button"
              data-testid="recovery-force-resend"
              onClick={onForceResend}
            >
              强制作为新消息发送
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function QueuedMessagesSummary(
  props: { messages?: Detail['queuedMessages'] } & Omit<SessionQueueBarProps, 'messages'>,
) {
  return <SessionQueueBar {...props} />;
}

export function ForkArmedBanner({
  plan,
  busy,
  onCancel,
}: {
  plan: ComposerForkPlan;
  busy: boolean;
  onCancel(): void;
}) {
  return (
    <div className="fork-armed-banner" role="status" data-testid="fork-armed-banner">
      <span>
        <Icon name="gitBranch" size={13} />
        <strong>已确认 Fork 切换：</strong>发送此消息将保留原会话，并新建绑定「
        {plan.provider.label}」{plan.model ? `（${plan.model}）` : ''}的会话
      </span>
      <button type="button" className="quiet-link-btn" disabled={busy} onClick={onCancel}>
        取消切换
      </button>
    </div>
  );
}

export function ComposerContextBar({
  cwd,
  resumesOnSend,
}: {
  cwd?: string;
  resumesOnSend?: boolean;
}) {
  const { isEn } = useLocale();
  if (!cwd && !resumesOnSend) return null;
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd : '';
  const cwdLabel = isEn ? `Dir · ${folder}` : `目录 · ${folder}`;
  const cwdTooltip = isEn ? `Working directory · ${cwd}` : `工作目录 · ${cwd}`;
  return (
    <div className="compose-context">
      {cwd && (
        <span
          className="compose-context-cwd"
          data-testid="composer-cwd"
          data-cwd={cwd}
          title={cwdTooltip}
          aria-label={cwdTooltip}
        >
          <Icon name="folder" size={12} />
          <span className="compose-context-cwd-label">{cwdLabel}</span>
        </span>
      )}
      {resumesOnSend && (
        <span className="compose-context-note">
          {isEn ? 'Auto-resumes session on send' : '发送时自动恢复原会话'}
        </span>
      )}
    </div>
  );
}

export function ComposerInlineErrorAlert({
  client,
  sessionId,
  message,
  isEn,
  reloadRequired,
  reloadDetails,
  onReloaded,
}: {
  client: PierClient;
  sessionId: string;
  message: string;
  isEn: boolean;
  reloadRequired: boolean;
  reloadDetails?: unknown;
  onReloaded(): void;
}) {
  return (
    <>
      <ProblemDiagnosticAlert
        client={client}
        sessionId={sessionId}
        message={message}
        testId="composer-error"
        buttonTestId="composer-diagnostic-copy"
      />
      {reloadRequired && (
        <RuntimeReloadAction
          client={client}
          details={reloadDetails}
          isEn={isEn}
          variant="inline"
          onReloaded={onReloaded}
        />
      )}
    </>
  );
}

export function PendingReconcileUnknownAlert({
  client,
  sessionId,
  notice,
  isEn,
}: {
  client: PierClient;
  sessionId: string;
  notice: PendingReconcileUnknownNotice;
  isEn: boolean;
}) {
  const shortId = notice.requestId.slice(0, 8);
  const summary = isEn
    ? `Previously cancelled send needs verification (request ${shortId}): ${notice.message}. Please check the transcript — your current draft is untouched.`
    : `此前取消的发送结果待核对（请求 ${shortId}）：${notice.message}。请先核对原会话记录，当前输入框中的新草稿不受影响。`;
  return (
    <div
      role="alert"
      className="problem"
      data-testid="pending-reconcile-unknown-alert"
      data-request-id={notice.requestId}
    >
      <div className="problem-with-diagnostic">
        <span>{summary}</span>
        <DiagnosticCopyButton
          client={client}
          sessionId={sessionId}
          requestId={notice.requestId}
          errorMessage={summary}
          variant="inline"
          showDownload={false}
          testId="pending-reconcile-diagnostic-copy"
        />
      </div>
      <div className="recovery-inline-actions">
        <button
          type="button"
          className="text-button"
          data-testid="pending-reconcile-check"
          onClick={notice.onRefresh}
        >
          {isEn ? 'Check status' : '检查状态'}
        </button>
        <button
          type="button"
          className="text-button"
          data-testid="pending-reconcile-dismiss"
          onClick={notice.onDismiss}
        >
          {isEn ? 'Acknowledge & dismiss' : '已知晓并关闭'}
        </button>
      </div>
    </div>
  );
}

export function PendingReconcileUnknownList({
  client,
  sessionId,
  notices,
  isEn,
  onDismissAll,
}: {
  client: PierClient;
  sessionId: string;
  notices: readonly PendingReconcileUnknownNotice[];
  isEn: boolean;
  onDismissAll(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (notices.length === 0) return null;
  if (notices.length === 1) {
    return (
      <div
        className="pending-reconcile-unknown-panel"
        data-testid="pending-reconcile-unknown-panel"
      >
        <div className="pending-reconcile-unknown-scroll">
          <PendingReconcileUnknownAlert
            client={client}
            sessionId={sessionId}
            notice={notices[0]!}
            isEn={isEn}
          />
        </div>
      </div>
    );
  }
  const summaryLabel = isEn
    ? `${notices.length} cancelled sends need verification (draft untouched)`
    : `共 ${notices.length} 条待核对记录（新草稿不受影响）`;
  return (
    <div className="pending-reconcile-unknown-panel" data-testid="pending-reconcile-unknown-panel">
      <div
        role="alert"
        className="problem pending-reconcile-unknown-summary"
        data-testid="pending-reconcile-unknown-summary"
      >
        <span className="pending-reconcile-unknown-summary-text">{summaryLabel}</span>
        <div className="pending-reconcile-unknown-summary-actions">
          <button
            type="button"
            className="text-button"
            data-testid="pending-reconcile-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开查看'}
          </button>
          <button
            type="button"
            className="text-button"
            data-testid="pending-reconcile-dismiss-all"
            onClick={onDismissAll}
          >
            {isEn ? 'Acknowledge all' : '全部已知晓并关闭'}
          </button>
        </div>
      </div>
      {expanded && (
        <div
          className="pending-reconcile-unknown-scroll"
          data-testid="pending-reconcile-unknown-scroll"
        >
          {notices.map((notice) => (
            <PendingReconcileUnknownAlert
              key={notice.requestId}
              client={client}
              sessionId={sessionId}
              notice={notice}
              isEn={isEn}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function ComposerFailedSendBanner({
  client,
  sessionId,
  failedSend,
  retryDisabled,
  queueDisabled = false,
  canQueue = false,
  isEn,
  remoteDeviceId,
  onRetry,
  onSendAsQueued,
  onRefreshStatus,
  onDismiss,
}: {
  client: PierClient;
  sessionId: string;
  failedSend: FailedSendRecord;
  retryDisabled: boolean;
  queueDisabled?: boolean;
  canQueue?: boolean;
  isEn: boolean;
  remoteDeviceId?: string;
  onRetry(): void;
  onSendAsQueued?(): void;
  onRefreshStatus?(): void;
  onDismiss(): void;
}) {
  const isSendInProgress = isSendInProgressBannerRecord(failedSend);
  const sendInProgress = failedSend.sendInProgress;
  const sameOperation = isSameOperationInFlightRecord(failedSend);
  const liveElapsedMs = isSendInProgress
    ? resolveLiveElapsedMs(sendInProgress, failedSend.at)
    : undefined;
  const summaryOverride = isSendInProgress
    ? formatSendInProgressSummary(sendInProgress, isEn, {
        fromCancelledPending: failedSend.fromCancelledPending,
        elapsedMs: liveElapsedMs,
      })
    : undefined;
  const primaryAction = sameOperation
    ? onRefreshStatus
      ? {
          label: isEn ? 'Refresh status' : '刷新状态',
          onClick: onRefreshStatus,
          testId: 'failed-send-refresh-status',
        }
      : undefined
    : isSendInProgress && canQueue && onSendAsQueued
      ? {
          label: isEn ? 'Send queued' : '改为排队发送',
          onClick: onSendAsQueued,
          disabled: queueDisabled,
          testId: 'failed-send-queue',
        }
      : undefined;
  const retryLabel =
    isSendInProgress && !sameOperation ? (isEn ? 'Retry later' : '稍后重试') : undefined;

  return (
    <FailedSendBanner
      message={failedSend.message}
      summaryOverride={summaryOverride}
      tone={sameOperation ? 'info' : 'danger'}
      primaryAction={primaryAction}
      hideRetry={sameOperation}
      retryLabel={retryLabel}
      retryDisabled={retryDisabled}
      isEn={isEn}
      footer={
        failedSend.code === RUNTIME_RELOAD_REQUIRED_CODE && !remoteDeviceId ? (
          <RuntimeReloadAction
            client={client}
            details={failedSend.details}
            isEn={isEn}
            onReloaded={onDismiss}
          />
        ) : undefined
      }
      diagnosticAction={
        sameOperation ? undefined : (
          <DiagnosticCopyButton
            client={client}
            sessionId={sessionId}
            errorMessage={failedSend.message}
            variant="inline"
            showDownload={false}
            testId="failed-send-diagnostic-copy"
          />
        )
      }
      onRetry={onRetry}
      onDismiss={onDismiss}
    />
  );
}
