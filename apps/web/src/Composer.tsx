import { useEffect, useRef } from 'react';
import { ReadOnlyComposer } from './ReadOnlyComposer.tsx';
import { writeComposerDraft } from './composer-draft.ts';
import { PluginSlot } from './plugin-host.ts';
import {
  ComposerContextBar,
  ComposerFailedSendBanner,
  ComposerInlineErrorAlert,
  ComposerRecoveryAlert,
  ForkArmedBanner,
  QueuedMessagesSummary,
} from './ComposerAuxBanners.tsx';
import { SessionEscapeActions, shouldShowComposerEscapeStrip } from './SessionEscapeStrip.tsx';
import { readOnlyReason } from './composer-access.ts';

import { MarkdownEditor } from './MarkdownEditor.tsx';
import { PlanDock } from '@ai-pier/react';
import { RunningBar } from './RunningBar.tsx';
import { Icon } from './Icon.tsx';

import { acceptImages, discardImages } from './draft-images.ts';
import { DraftPhotoStrip } from './DraftPhoto.tsx';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { SettingsConflictRecovery } from './SettingsConflictRecovery.tsx';
import { ForkProviderDialog } from './ForkProviderDialog.tsx';
import { SessionMentionChips, SessionMentionPopover } from './SessionMentionPicker.tsx';
import { deriveComposerPlaceholder, deriveComposerStatusText } from './composer-send-state.ts';

import { useReplyComposer, type ComposerProps } from './useReplyComposer.ts';
const write = writeComposerDraft;
export function Composer(props: ComposerProps) {
  const {
    id,
    editorMarkdown = true,
    deferRichEditor = false,
    detail,
    client,
    stale,
    offline,
    connectionDisconnected = false,
    externalForkRequestSeq = 0,
    example,
    onManageProviders,
    onSwitchRuntime,
    onPreviewSession,
    onOpenFile,
  } = props;
  const { queuedMessages, access } = detail;
  const composer = useReplyComposer(props);
  const {
    questions,
    occupied,
    isEn,
    draft,
    fileInput,
    editorRef,
    formRef,
    fileError,
    forkTarget,
    setForkTarget,
    pendingFork,
    setPendingFork,
    forkError,
    setForkError,
    forkReloadRequired,
    forkReloadDetails,
    picker,
    busy,
    awaitingReply,
    delivered,
    awaitingDelivery,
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
    dismissFailedSend,
    canConfirmUndelivered,
    receiptStatus,
    changeModel,
    changePermission,
    livePermission,
    choosing,
    setFileError,
    settingsPending,
    draftPhotos,
    attach,
    removeMention,
    canSteer,
    forkContinueOnError,
    forkMode,
    readOnly,
    updateText,
    prefillRetry,
    voice,
    queue,
    sendDisabled,
    recoveryActionDisabled,
    submit,
    resendAsInterjection,
    runtimes,
  } = composer;
  const {
    remoteDeviceId,
    canSwitchProvider,
    availableRuntimes,
    currentProviderId,
    compatibleProviders,
    currentProvider,
  } = runtimes;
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
  const showRecoveryAlert =
    !showConflict && ((errorText && draft.requestId) || awaitingReceipt || recoveryHardError);
  const showFailedSendBanner =
    !showConflict && !showRecoveryAlert && !delivered && !!draft.failedSend;
  const connectionStatusText = deriveComposerStatusText({
    busy,
    connectionDisconnected,
    offline,
    awaitingReceipt,
    receiptStatus,
    stale,
    livePermissionPending: livePermission.isPending,
    occupied,
    forkContinueOnError,
    settingsPending,
    conflictBlocked: Boolean(showConflict && conflictDecision.blocked),
    conflictHoldsSettings: Boolean(showConflict && conflictDecision.holdsSettings),
    isEn,
  });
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
            onOpenFile={onOpenFile}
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
            access.mode === 'reply' &&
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
                    requestId: undefined,
                    requestSettings: undefined,
                    requestDelivery: undefined,
                    failedSend: undefined,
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
              onRetryRecovery={() => retryRecovery()}
              onClearRequest={() =>
                write(id, {
                  ...draft,
                  requestId: undefined,
                  requestSettings: undefined,
                  requestDelivery: undefined,
                  failedSend: undefined,
                })
              }
              onUnlockRecovery={() => unlockRecovery()}
            />
          ) : showFailedSendBanner && draft.failedSend ? (
            <ComposerFailedSendBanner
              client={client}
              sessionId={id}
              failedSend={draft.failedSend}
              retryDisabled={sendDisabled}
              isEn={isEn}
              remoteDeviceId={remoteDeviceId}
              onRetry={submit}
              onDismiss={dismissFailedSend}
            />
          ) : null}
          <QueuedMessagesSummary messages={queuedMessages} />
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
                onPrefillRetry={
                  access.mode === 'reply' || forkContinueOnError ? prefillRetry : undefined
                }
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
          {readOnly ? (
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
            <form
              ref={formRef}
              onPaste={(e) => {
                const images = Array.from(e.clipboardData.files);
                if (detail.acceptsImages && images.length) {
                  e.preventDefault();
                  void attach(images);
                }
              }}
              onDragOver={(e) => {
                if (detail.acceptsImages && e.dataTransfer.types.includes('Files'))
                  e.preventDefault();
              }}
              onDrop={(e) => {
                if (detail.acceptsImages && e.dataTransfer.files.length) {
                  e.preventDefault();
                  void attach(Array.from(e.dataTransfer.files));
                }
              }}
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {pendingFork && (
                <ForkArmedBanner
                  plan={pendingFork}
                  busy={busy}
                  onCancel={() => {
                    setPendingFork(null);
                    setForkError('');
                  }}
                />
              )}
              {!delivered && !!draftPhotos?.length && (
                <DraftPhotoStrip
                  images={draftPhotos}
                  disabled={locked || choosing}
                  onRemove={(photo) => {
                    const nextImages = draft.images?.filter((i) => i.key !== photo.key);
                    write(id, {
                      ...draft,
                      images: nextImages?.length ? nextImages : undefined,
                      requestId: undefined,
                      requestSettings: undefined,
                      requestDelivery: undefined,
                      failedSend: undefined,
                    });
                    void discardImages([photo]);
                    setFileError('');
                  }}
                />
              )}
              {!delivered && !!draft.mentions?.length && (
                <SessionMentionChips
                  mentions={draft.mentions}
                  sessionsById={picker.sessionsById}
                  disabled={locked || busy}
                  onRemove={removeMention}
                  onPreview={onPreviewSession}
                />
              )}
              <label className="sr-only" htmlFor="reply">
                {isEn ? 'Reply to session' : '回复当前会话'}
              </label>
              <MarkdownEditor
                ref={editorRef}
                markdown={editorMarkdown}
                deferLoad={deferRichEditor}
                variant="composer"
                resetKey={id}
                id="reply"
                rows={2}
                ariaLabel={isEn ? 'Reply to session' : '回复当前会话'}
                testId="reply-input"
                placeholder={deriveComposerPlaceholder({
                  voiceActive: voice.active,
                  awaitingDelivery,
                  busy,
                  occupied,
                  forkContinueOnError,
                  queue,
                  canSteer,
                  running: detail.session.activity.state === 'running',
                  mentionSupported: picker.supported,
                  isEn,
                })}
                value={voice.text}
                readOnly={voice.active}
                disabled={locked}
                acceptsFiles={detail.acceptsImages}
                submitOnEnter
                mentionTitles={picker.mentionTitles}
                onChange={(nextText, caret) => {
                  updateText(nextText);
                  picker.trackQuery(nextText, caret);
                }}
                onSelectionChange={picker.trackQuery}
                onSubmit={submit}
                onMentionKeyDown={picker.onMentionKeyDown}
              />
              {picker.supported && (
                <SessionMentionPopover picker={picker.popover} anchorRef={formRef} />
              )}
              {voice.notice}
              <div className="compose-actions">
                <div className="compose-controls">
                  {detail.acceptsImages && (
                    <>
                      <input
                        hidden
                        ref={fileInput}
                        type="file"
                        accept={acceptImages}
                        multiple
                        aria-label="选择回复图片"
                        onChange={(e) => {
                          void attach(Array.from(e.currentTarget.files ?? []));
                          e.currentTarget.value = '';
                        }}
                      />
                      <button
                        className="compose-attach"
                        type="button"
                        aria-label={isEn ? 'Attach image' : '添加图片'}
                        title={isEn ? 'Attach image' : '添加图片'}
                        disabled={busy || locked || choosing}
                        onClick={() => fileInput.current?.click()}
                      >
                        <Icon name="plus" size={15} />
                      </button>
                    </>
                  )}
                  {picker.supported && (
                    <button
                      className={'compose-attach' + (picker.open ? ' is-active' : '')}
                      type="button"
                      aria-label={isEn ? 'Mention session' : '提及会话'}
                      title={isEn ? 'Mention peer session (@)' : '提及关联会话 (@)'}
                      data-testid="compose-mention-btn"
                      disabled={busy || locked}
                      onClick={picker.toggle}
                    >
                      <Icon name="atSign" size={14} />
                    </button>
                  )}
                  {(detail.acceptsImages || picker.supported) && (
                    <span className="compose-sep" aria-hidden="true" />
                  )}

                  <ExecutionPanel
                    mode="session"
                    client={client}
                    deviceId={remoteDeviceId}
                    sessionId={forkContinueOnError ? undefined : id}
                    cwd={detail.session.cwd}
                    agent={detail.session.agent}
                    agentLabel={detail.session.agentLabel}
                    deviceLabel={detail.session.device?.name}
                    runtimes={availableRuntimes}
                    onSelectRuntime={
                      onSwitchRuntime && (!detail.session.device || !offline)
                        ? (runtimeId) =>
                            onSwitchRuntime({
                              sourceSessionId: id,
                              ...(detail.session.device && { deviceId: detail.session.device.id }),
                              agent: runtimeId,
                              cwd: detail.session.cwd,
                              text: draft.text,
                              permissionMode:
                                draft.settings?.permissionMode ??
                                detail.replySelection?.permissionMode,
                            })
                        : undefined
                    }
                    providers={canSwitchProvider ? compatibleProviders : []}
                    providerId={pendingFork ? pendingFork.provider.id : currentProviderId}
                    currentProviderId={currentProviderId}
                    forkArmed={!!pendingFork}
                    onManageProviders={onManageProviders}
                    onSelectProvider={
                      canSwitchProvider
                        ? (target) => {
                            if (target.id === currentProviderId) {
                              setPendingFork(null);
                              setForkError('');
                              return;
                            }
                            setForkTarget(target);
                          }
                        : undefined
                    }
                    modelConfigurable={forkMode ? true : !!detail.canConfigureReply}
                    modelDisabled={occupied && !pendingFork}
                    useProviderModels={Boolean(
                      (pendingFork && pendingFork.provider.mode === 'proxy') ||
                      (forkContinueOnError && currentProvider.mode === 'proxy'),
                    )}
                    providerDefaultModel={
                      pendingFork
                        ? pendingFork.provider.defaultModel
                        : currentProvider.mode === 'proxy'
                          ? currentProvider.defaultModel
                          : undefined
                    }
                    modelValue={
                      pendingFork
                        ? { model: pendingFork.model, effort: pendingFork.effort }
                        : draft.settings?.model || draft.settings?.effort
                          ? { model: draft.settings.model, effort: draft.settings.effort }
                          : undefined
                    }
                    modelCurrent={pendingFork ? undefined : detail.replySelection}
                    lastReplyModel={pendingFork ? undefined : detail.lastReplyModel}
                    onChangeModel={changeModel}
                    showPermissions
                    permissionMode={pendingFork?.permissionMode ?? draft.settings?.permissionMode}
                    onChangePermission={changePermission}
                    disabled={busy || locked || stale}
                    testId="composer-exec-trigger"
                  />
                </div>

                <div className="compose-right">
                  <span role="status" className="compose-status" title={connectionStatusText}>
                    {connectionStatusText}
                  </span>
                  {voice.button ?? (
                    <button
                      type="submit"
                      data-testid="send"
                      aria-label={
                        forkMode ? (isEn ? 'Fork & Send' : 'Fork 并发送') : isEn ? 'Send' : '发送'
                      }
                      title={
                        forkMode
                          ? isEn
                            ? 'Confirm fork into new session and send'
                            : '确认 Fork 新会话并发送'
                          : isEn
                            ? 'Send'
                            : '发送'
                      }
                      className={forkMode ? 'send-icon is-fork' : 'send-icon'}
                      disabled={sendDisabled}
                    >
                      <Icon name={forkMode ? 'gitBranch' : 'up'} size={15} />
                    </button>
                  )}
                </div>
              </div>
            </form>
          )}
          <ComposerContextBar cwd={detail.session.cwd} resumesOnSend={detail.resumesOnSend} />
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
