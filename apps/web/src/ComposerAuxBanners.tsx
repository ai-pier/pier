import { parsePromptEnvelopes, type Detail } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { DiagnosticCopyButton, ProblemDiagnosticAlert } from './DiagnosticCopyButton.tsx';
import { FailedSendBanner } from './FailedSendBanner.tsx';
import { Icon } from './Icon.tsx';
import { RuntimeReloadAction } from './RuntimeReloadAction.tsx';
import { RUNTIME_RELOAD_REQUIRED_CODE } from './runtime-reload-details.ts';
import type { FailedSendRecord } from './environment.ts';
import type { ComposerForkPlan } from './useComposerFork.ts';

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

export function QueuedMessagesSummary({ messages }: { messages?: Detail['queuedMessages'] }) {
  if (!messages?.length) return null;
  return (
    <details className="reply-queue" data-testid="reply-queue">
      <summary>
        已排队 {messages.length} 条
        <span>{parsePromptEnvelopes(messages[0].text).text || '图片'}</span>
      </summary>
      <ol>
        {messages.map((m) => (
          <li key={m.id}>{parsePromptEnvelopes(m.text).text || '图片'}</li>
        ))}
      </ol>
    </details>
  );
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
  if (!cwd && !resumesOnSend) return null;
  const folder = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd : '';
  return (
    <div className="compose-context">
      {cwd && (
        <span className="compose-context-cwd" title={cwd}>
          <Icon name="folder" size={12} />
          <span>{folder}</span>
        </span>
      )}
      {resumesOnSend && <span className="compose-context-note">发送时自动恢复原会话</span>}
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

export function ComposerFailedSendBanner({
  client,
  sessionId,
  failedSend,
  retryDisabled,
  isEn,
  remoteDeviceId,
  onRetry,
  onDismiss,
}: {
  client: PierClient;
  sessionId: string;
  failedSend: FailedSendRecord;
  retryDisabled: boolean;
  isEn: boolean;
  remoteDeviceId?: string;
  onRetry(): void;
  onDismiss(): void;
}) {
  return (
    <FailedSendBanner
      message={failedSend.message}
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
        <DiagnosticCopyButton
          client={client}
          sessionId={sessionId}
          errorMessage={failedSend.message}
          variant="inline"
          showDownload={false}
          testId="failed-send-diagnostic-copy"
        />
      }
      onRetry={onRetry}
      onDismiss={onDismiss}
    />
  );
}
