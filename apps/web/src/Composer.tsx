import { writeComposerDraft } from './composer-draft.ts';

import { MarkdownEditor } from './MarkdownEditor.tsx';
import { PlanDock } from '@ai-pier/react';
import { RunningBar } from './RunningBar.tsx';
import { Icon } from './Icon.tsx';

import { acceptImages, discardImages } from './draft-images.ts';
import { DraftPhoto } from './DraftPhoto.tsx';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { ForkProviderDialog } from './ForkProviderDialog.tsx';
import {
  findActiveMentionQuery,
  SessionMentionChips,
  SessionMentionPopover,
} from './SessionMentionPicker.tsx';

import { useReplyComposer, type ComposerProps } from './useReplyComposer.ts';
const write = writeComposerDraft;
export function Composer(props: ComposerProps) {
  const {
    id,
    editorMarkdown = true,
    detail,
    sessions,
    client,
    stale,
    offline,
    canReview,
    example,
    onManageProviders,
    onSwitchRuntime,
    onPreviewSession,
  } = props;
  const { queuedMessages, access } = detail;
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
    mentionRange,
    setMentionRange,
    mentionButtonOpen,
    setMentionButtonOpen,
    mentionIndex,
    setMentionIndex,
    sessionsById,
    selectedMentionIds,
    mentionTitles,
    hasMentionSupport,
    inlineCandidates,
    busy,
    awaitingReply,
    delivered,
    awaitingDelivery,
    awaitingReceipt,
    locked,
    errorCode,
    errorText,
    canConfirmUndelivered,
    receiptStatus,
    readOnlyReason,
    changeModel,
    changePermission,
    choosing,
    setFileError,
    settingsPending,
    draftPhotos,
    attach,
    pickMention,
    removeMention,
    canSteer,
    readOnly,
    updateText,
    voice,
    queue,
    sendDisabled,
    submit,
    runtimes,
  } = useReplyComposer(props);
  const {
    remoteDeviceId,
    canSwitchProvider,
    availableRuntimes,
    currentProviderId,
    compatibleProviders,
    currentProvider,
  } = runtimes;
  return (
    <>
      <div className="composer">
        <div className="reading">
          <PlanDock
            sessionId={id}
            messages={detail.messages}
            turns={detail.turns}
            active={detail.session.activity.state === 'running'}
            locale={isEn ? 'en' : 'zh'}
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
                  })
                }
              >
                {example.label}
              </button>
            )}
          {(fileError || forkError) && (
            <p role="alert" className="problem">
              {fileError || forkError}
            </p>
          )}
          {((errorText && draft.requestId) || awaitingReceipt) && (
            <div role="alert" className="problem">
              <span>{errorText ?? '正在核对这条消息的送达状态。'}</span>
              {canConfirmUndelivered && (
                <div>
                  <span>请先核对原会话，确认没有收到消息后再重新发送。</span>{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      write(id, { ...draft, requestId: undefined, requestSettings: undefined })
                    }
                  >
                    已核对未送达，重新编辑
                  </button>
                </div>
              )}
              {errorCode === `${detail.session.agent}_auth_required` && (
                <div>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      write(id, { ...draft, requestId: undefined, requestSettings: undefined })
                    }
                  >
                    认证已恢复，重新编辑
                  </button>
                </div>
              )}
            </div>
          )}
          {!!queuedMessages?.length && (
            <details className="reply-queue" data-testid="reply-queue">
              <summary>
                已排队 {queuedMessages.length} 条<span>{queuedMessages[0].text || '图片'}</span>
              </summary>
              <ol>
                {queuedMessages.map((m) => (
                  <li key={m.id}>{m.text || '图片'}</li>
                ))}
              </ol>
            </details>
          )}
          {questions.panel}
          {readOnly ? (
            !questions.expanded && (
              <div className="readonly" data-testid="read-only">
                <strong>{canReview ? '暂不可续聊' : '仅可查看'}</strong>
                <span>{readOnlyReason}</span>
                {detail.lastReplyModel && (
                  <span className="readonly-model" title={detail.lastReplyModel}>
                    上次使用 · {detail.lastReplyModel}
                  </span>
                )}
              </div>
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
                <div className="fork-armed-banner" role="status" data-testid="fork-armed-banner">
                  <span>
                    <Icon name="gitBranch" size={13} />
                    <strong>已确认 Fork 切换：</strong>发送此消息将保留原会话，并新建绑定「
                    {pendingFork.provider.label}」
                    {pendingFork.model ? `（${pendingFork.model}）` : ''}的会话
                  </span>
                  <button
                    type="button"
                    className="quiet-link-btn"
                    disabled={busy}
                    onClick={() => {
                      setPendingFork(null);
                      setForkError('');
                    }}
                  >
                    取消切换
                  </button>
                </div>
              )}
              {!delivered && !!draftPhotos?.length && (
                <div className="draft-photos">
                  {draftPhotos.map((photo) => (
                    <DraftPhoto
                      key={photo.key}
                      image={photo}
                      disabled={locked || choosing}
                      remove={() => {
                        write(id, {
                          text: draft.text,
                          settings: draft.settings,
                          images: draft.images?.filter((i) => i.key !== photo.key),
                        });
                        void discardImages([photo]);
                        setFileError('');
                      }}
                    />
                  ))}
                </div>
              )}
              {!delivered && !!draft.mentions?.length && (
                <SessionMentionChips
                  mentions={draft.mentions}
                  sessionsById={sessionsById}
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
                variant="composer"
                resetKey={id}
                id="reply"
                rows={2}
                ariaLabel={isEn ? 'Reply to session' : '回复当前会话'}
                testId="reply-input"
                placeholder={
                  voice.active || awaitingDelivery
                    ? ''
                    : busy
                      ? isEn
                        ? 'Draft your next message…'
                        : '可以先写下一条消息…'
                      : occupied
                        ? isEn
                          ? 'Session is active elsewhere; you can still draft a message…'
                          : '会话正在使用中，可以先输入草稿…'
                        : queue
                          ? isEn
                            ? 'Queue a message for the next turn…'
                            : '给下一轮发送消息…'
                          : canSteer || detail.session.activity.state === 'running'
                            ? isEn
                              ? 'Add steering instructions to the active turn…'
                              : '给当前轮补充说明…'
                            : hasMentionSupport
                              ? isEn
                                ? 'What shall we work on? Type @ to mention any peer session across devices'
                                : '今天我们来做些什么？输入 @ 可提及关联会话'
                              : isEn
                                ? 'What shall we work on?'
                                : '今天我们来做些什么？'
                }
                value={voice.text}
                readOnly={voice.active}
                disabled={locked}
                acceptsFiles={detail.acceptsImages}
                submitOnEnter
                mentionTitles={mentionTitles}
                onChange={(nextText, caret) => {
                  updateText(nextText);
                  if (hasMentionSupport) {
                    const active = findActiveMentionQuery(nextText, caret);
                    setMentionRange(active);
                    if (active) {
                      setMentionButtonOpen(false);
                      setMentionIndex(0);
                    }
                  }
                }}
                onSelectionChange={(currentText, caret) => {
                  if (!hasMentionSupport) return;
                  setMentionRange(findActiveMentionQuery(currentText, caret));
                }}
                onSubmit={submit}
                onMentionKeyDown={(e) => {
                  if (!mentionRange || !hasMentionSupport) return false;
                  if (e.key === 'ArrowDown' && inlineCandidates.length) {
                    e.preventDefault();
                    setMentionIndex((prev) => (prev + 1) % inlineCandidates.length);
                    return true;
                  }
                  if (e.key === 'ArrowUp' && inlineCandidates.length) {
                    e.preventDefault();
                    setMentionIndex(
                      (prev) => (prev - 1 + inlineCandidates.length) % inlineCandidates.length,
                    );
                    return true;
                  }
                  if (
                    (e.key === 'Enter' || e.key === 'Tab') &&
                    !e.isComposing &&
                    inlineCandidates.length > 0
                  ) {
                    e.preventDefault();
                    const picked =
                      inlineCandidates[Math.min(mentionIndex, inlineCandidates.length - 1)];
                    if (picked) pickMention(picked);
                    return true;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setMentionRange(null);
                    return true;
                  }
                  return false;
                }}
              />
              {hasMentionSupport && sessions && (
                <SessionMentionPopover
                  open={!!mentionRange || mentionButtonOpen}
                  anchorRef={formRef}
                  sessions={sessions}
                  query={mentionRange?.query ?? ''}
                  searchable={mentionButtonOpen && !mentionRange}
                  excludeSessionId={id}
                  currentTitle={detail.session.title}
                  currentCwd={detail.session.cwd}
                  receiverDeviceId={remoteDeviceId}
                  selectedIds={selectedMentionIds}
                  highlightedIndex={mentionIndex}
                  onHighlightChange={setMentionIndex}
                  onPick={pickMention}
                  onClose={() => {
                    setMentionRange(null);
                    setMentionButtonOpen(false);
                  }}
                />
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
                  {hasMentionSupport && (
                    <button
                      className={
                        'compose-attach' + (mentionButtonOpen || mentionRange ? ' is-active' : '')
                      }
                      type="button"
                      aria-label={isEn ? 'Mention session' : '提及会话'}
                      title={isEn ? 'Mention peer session (@)' : '提及关联会话 (@)'}
                      data-testid="compose-mention-btn"
                      disabled={busy || locked}
                      onClick={() => {
                        setMentionRange(null);
                        setMentionIndex(0);
                        setMentionButtonOpen((prev) => !prev);
                      }}
                    >
                      <Icon name="atSign" size={14} />
                    </button>
                  )}
                  {(detail.acceptsImages || hasMentionSupport) && (
                    <span className="compose-sep" aria-hidden="true" />
                  )}

                  <ExecutionPanel
                    mode="session"
                    client={client}
                    deviceId={remoteDeviceId}
                    sessionId={id}
                    cwd={detail.session.cwd}
                    agent={detail.session.agent}
                    agentLabel={detail.session.agentLabel}
                    deviceLabel={detail.session.device?.name}
                    runtimes={availableRuntimes}
                    onSelectRuntime={
                      onSwitchRuntime && (!detail.session.device || !offline)
                        ? (runtimeId) =>
                            onSwitchRuntime({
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
                    modelConfigurable={pendingFork ? true : !!detail.canConfigureReply}
                    modelDisabled={occupied}
                    useProviderModels={!!pendingFork && pendingFork.provider.mode === 'proxy'}
                    providerDefaultModel={pendingFork?.provider.defaultModel}
                    modelValue={
                      pendingFork
                        ? pendingFork.model
                          ? { model: pendingFork.model }
                          : undefined
                        : draft.settings?.model || draft.settings?.effort
                          ? { model: draft.settings.model, effort: draft.settings.effort }
                          : undefined
                    }
                    modelCurrent={pendingFork ? undefined : detail.replySelection}
                    lastReplyModel={pendingFork ? undefined : detail.lastReplyModel}
                    onChangeModel={changeModel}
                    showPermissions
                    permissionMode={draft.settings?.permissionMode}
                    onChangePermission={changePermission}
                    disabled={busy || locked || stale}
                    testId="composer-exec-trigger"
                  />
                </div>

                <div className="compose-right">
                  <span role="status" className="compose-status">
                    {busy
                      ? ''
                      : offline
                        ? '原设备离线，可先写草稿'
                        : awaitingReceipt
                          ? receiptStatus
                          : stale
                            ? '暂时无法确认会话状态'
                            : occupied
                              ? '会话正在使用中，可先写草稿和设置下一次续聊；恢复后手动发送'
                              : settingsPending
                                ? '设置将在下一轮生效'
                                : ''}
                  </span>
                  {voice.button ?? (
                    <button
                      type="submit"
                      data-testid="send"
                      aria-label={
                        pendingFork
                          ? isEn
                            ? 'Fork & Send'
                            : 'Fork 并发送'
                          : isEn
                            ? 'Send'
                            : '发送'
                      }
                      title={
                        pendingFork
                          ? isEn
                            ? 'Confirm fork into new session and send'
                            : '确认 Fork 新会话并发送'
                          : isEn
                            ? 'Send'
                            : '发送'
                      }
                      className={pendingFork ? 'send-icon is-fork' : 'send-icon'}
                      disabled={sendDisabled}
                    >
                      <Icon name={pendingFork ? 'gitBranch' : 'up'} size={15} />
                    </button>
                  )}
                </div>
              </div>
            </form>
          )}
          {(detail.session.cwd || detail.resumesOnSend) && (
            <div className="compose-context">
              {detail.session.cwd && (
                <span className="compose-context-cwd" title={detail.session.cwd}>
                  <Icon name="folder" size={12} />
                  <span>
                    {detail.session.cwd.split(/[\\/]/).filter(Boolean).at(-1) || detail.session.cwd}
                  </span>
                </span>
              )}
              {detail.resumesOnSend && (
                <span className="compose-context-note">发送时自动恢复原会话</span>
              )}
            </div>
          )}
        </div>
      </div>
      {forkTarget && (
        <ForkProviderDialog
          client={client}
          detail={detail}
          deviceId={remoteDeviceId}
          fromProvider={currentProvider}
          targetProvider={forkTarget}
          initialPrompt={draft.text}
          close={() => setForkTarget(null)}
          onArmComposer={(plan) => {
            setPendingFork(plan);
            setForkError('');
          }}
        />
      )}
    </>
  );
}
