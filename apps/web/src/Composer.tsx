import { useEffect, useRef } from 'react';
import { PlanDock } from '@ai-pier/react';
import { ReadOnlyComposer } from './ReadOnlyComposer.tsx';
import { writeComposerDraft } from './composer-draft.ts';
import { CLEARED_REQUEST_ENVELOPE } from './draft-schema.ts';
import { PluginSlot } from './plugin-host.ts';
import {
  ComposerContextBar,
  ComposerFailedSendBanner,
  ComposerInlineErrorAlert,
  ComposerRecoveryAlert,
  PendingReconcileUnknownList,
  QueuedMessagesSummary,
} from './ComposerAuxBanners.tsx';
import { ComposerForm } from './ComposerForm.tsx';
import { SessionEscapeActions, shouldShowComposerEscapeStrip } from './SessionEscapeStrip.tsx';
import { readOnlyReason, resolveComposerReadOnlyNotice } from './composer-access.ts';
import { RunningBar } from './RunningBar.tsx';
import type { SessionQueueSendNowMode } from './SessionQueueBar.tsx';
import { SettingsConflictRecovery } from './SettingsConflictRecovery.tsx';
import { ForkProviderDialog } from './ForkProviderDialog.tsx';
import { deriveComposerStatusText } from './composer-send-state.ts';
import {
  isSameOperationInFlightRecord,
  isSendInProgressBannerRecord,
} from './send-in-progress-details.ts';
import { useReplyComposer, type ComposerProps } from './useReplyComposer.ts';
import {
  SessionGroupHandoffBanner,
  SessionGroupReadOnlyBar,
} from './session-groups/SessionGroupReadOnlyBar.tsx';
import { ExternalElementSlot } from './workspace/ExternalElementSlot.tsx';

const write = writeComposerDraft;

export function Composer(props: ComposerProps) {
  const {
    id,
    detail,
    sessions,
    sessionGroup,
    onSelectSession,
    client,
    stale,
    offline,
    connectionDisconnected = false,
    externalForkRequestSeq = 0,
    example,
    onPreviewSession,
  } = props;
  const isInactiveGroupMember = Boolean(sessionGroup && sessionGroup.activeSessionId !== id);
  const { queuedMessages, access } = detail;
  const composer = useReplyComposer(props);
  const {
    questions,
    occupied,
    occupiedBlocked,
    hasPendingInteraction,
    isEn,
    draft,
    fileError,
    forkTarget,
    setForkTarget,
    setPendingFork,
    forkError,
    setForkError,
    forkReloadRequired,
    forkReloadDetails,
    busy,
    awaitingReply,
    delivered,
    awaitingReceipt,
    locked,
    errorCode,
    errorText,
    errorDetail,
    conflictDecision,
    recoveryHardError,
    recoveryErrorText,
    retryRecovery,
    unlockRecovery,
    forceResend,
    sendAsQueued,
    activeFailedSend,
    pendingReconcileUnknowns,
    dismissAllPendingReconcileUnknowns,
    inFlightActive,
    needsVerification,
    dismissFailedSend,
    canDaemonQueueEscape,
    canConfirmUndelivered,
    receiptStatus,
    livePermission,
    hasStagedSettings,
    settingsPending,
    canQueue,
    canInterruptSend,
    effectiveDeliveryMode,
    forkContinueOnError,
    readOnly,
    sendDisabled,
    recoveryActionDisabled,
    submit,
    resendAsInterjection,
    runtimes,
  } = composer;
  const { remoteDeviceId, currentProvider } = runtimes;
  const lastForkSeqRef = useRef(externalForkRequestSeq);
  useEffect(() => {
    if (externalForkRequestSeq === lastForkSeqRef.current) return;
    lastForkSeqRef.current = externalForkRequestSeq;
    if (detail.canFork === true && !(detail.session.device && offline)) {
      setForkTarget(currentProvider);
    }
  }, [
    externalForkRequestSeq,
    detail.canFork,
    detail.session.device,
    offline,
    currentProvider,
    setForkTarget,
  ]);
  const canEscapeFork = detail.canFork === true && !(detail.session.device && offline);
  const showComposerEscapeStrip = shouldShowComposerEscapeStrip({
    detail,
    readOnly,
    questionsExpanded: questions.expanded,
  });
  const escapeReasonText = access.mode === 'read-only' ? readOnlyReason(access, isEn) : undefined;
  const showConflict =
    conflictDecision &&
    errorDetail &&
    !!draft.requestId &&
    !recoveryHardError &&
    !awaitingReceipt &&
    !canConfirmUndelivered;
  const isSameInFlightBanner = isSameOperationInFlightRecord(activeFailedSend);
  const showSendInProgressBanner =
    !showConflict &&
    !recoveryHardError &&
    isSendInProgressBannerRecord(activeFailedSend) &&
    (isSameInFlightBanner
      ? !needsVerification && (inFlightActive || activeFailedSend?.requestId !== draft.requestId)
      : !delivered);
  const showRecoveryAlert =
    !showConflict &&
    !showSendInProgressBanner &&
    ((errorText && draft.requestId) || awaitingReceipt || recoveryHardError);
  const showFailedSendBanner =
    showSendInProgressBanner ||
    (!showConflict && !showRecoveryAlert && !delivered && !!activeFailedSend);
  const { bannerNotice: accessNoticeBanner, inlineStatusHint: nonBlockingReadOnlyStatusHint } =
    resolveComposerReadOnlyNotice({
      access,
      readOnly,
      occupied,
      forkContinueOnError,
      showConflict: Boolean(showConflict),
      questionsExpanded: questions.expanded,
      isEn,
    });
  const connectionStatusText = deriveComposerStatusText({
    busy,
    connectionDisconnected,
    offline,
    awaitingReceipt,
    receiptStatus,
    stale,
    livePermissionPending: livePermission.isPending,
    occupied: occupiedBlocked,
    forkContinueOnError,
    readOnlyHint: nonBlockingReadOnlyStatusHint,
    settingsPending,
    canConfigureReply: detail.canConfigureReply,
    isRunning: detail.session.activity.state === 'running',
    hasStagedSettings,
    canQueue,
    canInterruptSend,
    effectiveDeliveryMode,
    conflictBlocked: Boolean(showConflict && conflictDecision.blocked),
    conflictHoldsSettings: Boolean(showConflict && conflictDecision.holdsSettings),
    isEn,
  });
  const canForceResend = !busy && !stale && !connectionDisconnected && !readOnly;
  const queueSendNowMode: SessionQueueSendNowMode | undefined =
    connectionDisconnected ||
    stale ||
    (detail.session.device && offline) ||
    hasPendingInteraction ||
    (access.mode === 'read-only' &&
      (access.reasonCode === 'session_in_use' || access.reasonCode === 'share_read_only'))
      ? undefined
      : detail.session.activity.state !== 'running' &&
          detail.session.activity.state !== 'unknown' &&
          access.mode === 'reply'
        ? 'direct'
        : detail.steerableTurnId
          ? 'steer'
          : detail.interruptibleTurnId
            ? 'interrupt'
            : undefined;
  return (
    <>
      <div className="composer">
        <div className="reading">
          <PlanDock
            sessionId={id}
            messages={detail.messages}
            latestPlan={detail.latestPlan}
            turns={detail.turns}
            active={detail.session.activity.state === 'running'}
            locale={isEn ? 'en' : 'zh'}
            onOpenFile={props.onOpenFile}
          />
          <RunningBar
            detail={detail}
            client={client}
            stale={stale}
            awaitingReply={awaitingReply}
            questionOpen={questions.expanded}
          />
          {example &&
            !questions.expanded &&
            !readOnly &&
            !draft.text &&
            !draft.images?.length &&
            !locked && (
              <button
                type="button"
                className="text-button demo-starter"
                onClick={() =>
                  write(id, {
                    ...draft,
                    text: example.text,
                    forkRequestId: undefined,
                    ...CLEARED_REQUEST_ENVELOPE,
                  })
                }
              >
                {example.label}
              </button>
            )}
          {(fileError || forkError || livePermission.error) && (
            <ComposerInlineErrorAlert
              client={client}
              sessionId={id}
              message={fileError || forkError || livePermission.error}
              isEn={isEn}
              reloadRequired={forkReloadRequired && !remoteDeviceId}
              reloadDetails={forkReloadDetails}
              onReloaded={() => setForkError('')}
            />
          )}
          <PendingReconcileUnknownList
            client={client}
            sessionId={id}
            notices={pendingReconcileUnknowns}
            isEn={isEn}
            onDismissAll={dismissAllPendingReconcileUnknowns}
          />
          {showConflict ? (
            <SettingsConflictRecovery
              decision={conflictDecision}
              error={errorDetail}
              access={access}
              actionDisabled={recoveryActionDisabled}
              isEn={isEn}
              onRecover={() => resendAsInterjection()}
            />
          ) : showRecoveryAlert ? (
            <ComposerRecoveryAlert
              client={client}
              sessionId={id}
              agent={detail.session.agent}
              requestId={draft.requestId}
              message={recoveryErrorText ?? errorText ?? '正在核对这条消息的送达状态。'}
              recoveryHardError={recoveryHardError}
              canConfirmUndelivered={canConfirmUndelivered}
              errorCode={errorCode}
              awaitingReceipt={awaitingReceipt}
              canForceResend={canForceResend}
              onRetryRecovery={() => retryRecovery()}
              onClearRequest={() =>
                write(id, {
                  ...draft,
                  ...CLEARED_REQUEST_ENVELOPE,
                })
              }
              onUnlockRecovery={() => unlockRecovery()}
              onForceResend={() => forceResend()}
            />
          ) : showFailedSendBanner && activeFailedSend ? (
            <ComposerFailedSendBanner
              client={client}
              sessionId={id}
              failedSend={activeFailedSend}
              retryDisabled={sendDisabled}
              queueDisabled={busy || stale || connectionDisconnected || readOnly}
              canQueue={canDaemonQueueEscape}
              isEn={isEn}
              remoteDeviceId={remoteDeviceId}
              onRetry={submit}
              onSendAsQueued={sendAsQueued}
              onRefreshStatus={retryRecovery}
              onDismiss={dismissFailedSend}
            />
          ) : null}
          <QueuedMessagesSummary
            messages={queuedMessages}
            sessionId={id}
            client={client}
            canSendNow={Boolean(queueSendNowMode)}
            sendNowMode={queueSendNowMode}
            canInterruptNow={Boolean(detail.interruptibleTurnId)}
            steerableTurnId={detail.steerableTurnId}
            interruptibleTurnId={detail.interruptibleTurnId}
            onOpenSession={onPreviewSession}
            isEn={isEn}
          />
          {questions.panel}
          {showComposerEscapeStrip && (
            <div className="session-escape-strip" data-testid="composer-escape-strip">
              <SessionEscapeActions
                client={client}
                sessionId={id}
                detail={detail}
                runtimes={runtimes}
                draftText={draft.text}
                canFork={canEscapeFork}
                disabled={connectionDisconnected || stale}
                isEn={isEn}
                reasonText={escapeReasonText}
                onFork={() => setForkTarget(currentProvider)}
                onForkProvider={(provider) => setForkTarget(provider)}
                testIdPrefix="composer-escape"
              />
            </div>
          )}
          <PluginSlot
            name="composer.top"
            context={{
              session: detail.session,
              locale: isEn ? 'en' : 'zh',
              isEn,
              canReply: access.mode === 'reply' && !stale,
              isActive: detail.session.activity.state === 'running',
            }}
          />
          {detail.staleApproval && (
            <p role="status" className="stale-approval-hint" data-testid="stale-approval-hint">
              {isEn
                ? 'The native approval request is no longer answerable because its connection was lost. Resend the message to raise a fresh approval.'
                : '原审批请求所在连接已失效，无法继续答复；请重新发送消息以发起新的审批。'}
            </p>
          )}
          {accessNoticeBanner && (
            <p
              role="status"
              className="composer-access-notice"
              data-testid="composer-access-notice"
            >
              <span>{accessNoticeBanner}</span>
            </p>
          )}
          <ExternalElementSlot
            element={props.aboveComposerContainer}
            className="composer-above-slot"
            testId="host-session-above-composer"
          />
          <SessionGroupHandoffBanner
            group={sessionGroup}
            viewingSessionId={id}
            catalogSessions={sessions}
          />
          {isInactiveGroupMember && sessionGroup ? (
            <SessionGroupReadOnlyBar
              client={client}
              group={sessionGroup}
              viewingSessionId={id}
              catalogSessions={sessions}
              onSelectSession={onSelectSession}
            />
          ) : readOnly ? (
            !questions.expanded && (
              <ReadOnlyComposer
                {...props}
                explained={!!showConflict}
                isEn={isEn}
                permissionMode={
                  draft.settings?.permissionMode ?? detail.replySelection?.permissionMode
                }
                runtimes={runtimes}
                setForkTarget={setForkTarget}
              />
            )
          ) : (
            <ComposerForm
              props={props}
              composer={composer}
              connectionStatusText={connectionStatusText}
            />
          )}
          <ComposerContextBar
            cwd={props.hideComposerCwd ? undefined : detail.session.cwd}
            resumesOnSend={detail.resumesOnSend}
          />
        </div>
      </div>
      {forkTarget && (
        <ForkProviderDialog
          client={client}
          detail={detail}
          deviceId={remoteDeviceId}
          fromProvider={currentProvider}
          targetProvider={forkTarget}
          choices={runtimes}
          initialPrompt={draft.text}
          close={() => setForkTarget(null)}
          onArmComposer={
            canEscapeFork
              ? (plan) => {
                  setPendingFork(plan);
                  setForkError('');
                }
              : undefined
          }
        />
      )}
    </>
  );
}
