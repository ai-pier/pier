import { useLayoutEffect, useRef } from 'react';
import { Icon } from './sidebar/Icon.tsx';
import { ACCEPT_COMPOSER_IMAGES, findActiveMentionQuery } from './composer/headless.ts';
import {
  ComposerImageStrip,
  ComposerMentionChips,
  ComposerMentionPopover,
  ComposerReplyControlsDrawer,
  ComposerReplyControlsTrigger,
} from './composer/ComposerControls.tsx';
import type { PierSessionEmbedProps } from './SessionEmbed.tsx';
import type { useEmbedSession } from './useEmbedSession.ts';
import type { useEmbedActions } from './useEmbedActions.ts';
import { EmbedReadOnlyRecovery } from './EmbedReadOnlyRecovery.tsx';
import { ReadOnlyLastModelChip } from './ReadOnlyRecoveryActions.tsx';
export function EmbedComposer({
  options,
  session,
  actions,
  onNavigateSession,
}: {
  options: PierSessionEmbedProps;
  session: ReturnType<typeof useEmbedSession>;
  actions: ReturnType<typeof useEmbedActions>;
  onNavigateSession: (sessionId: string, reason: 'fork' | 'runtime') => void;
}) {
  const {
    composerEditor,
    enableMentions = false,
    enableImages = false,
    enableReplyControls = false,
    locale = 'zh',
    onOpenMention,
  } = options;
  const { isEn, detail, workspaceSessions, mentionsLoading, loadWorkspaceSessions } = session;
  const {
    draft,
    setDraft,
    sending,
    textareaRef,
    editorRef,
    readingImages,
    composerError,
    setComposerError,
    fileInputRef,
    mentions,
    setMentions,
    setMentionRange,
    setMentionManualOpen,
    mentionIndex,
    setMentionIndex,
    images,
    setImages,
    draggingFiles,
    setDraggingFiles,
    replyCatalog,
    permissionModes,
    controlsLoading,
    controlsOpen,
    setControlsOpen,
    replySettings,
    setReplySettings,
    setDeliveryMode,
    canSteer,
    canQueue,
    activeDelivery,
    pendingQuestions,
    canCompose,
    canAttachImages,
    hasEnhancedComposer,
    selectedMentionIds,
    mentionPopoverOpen,
    mentionQuery,
    mentionSearching,
    mentionRanks,
    mentionGroups,
    mentionCandidates,
    toggleMentionGroup,
    pickMention,
    attachFiles,
    canSendPayload,
    handleSend,
    runningTurnNotice,
    stagedSettingsStatusText,
    composerPlaceholder,
    sendButtonLabel,
  } = actions;
  const imageLabel = canAttachImages
    ? isEn
      ? 'Attach images (or paste / drop)'
      : '添加图片（支持粘贴或拖拽）'
    : isEn
      ? 'This session does not accept images'
      : '当前会话不支持图片输入';
  const ariaLabel = isEn ? 'Reply to session' : '回复当前会话';
  const warning = enableImages && images.length && !canAttachImages ? imageLabel : composerError;
  const trackMention = (text: string, caret: number) => {
    if (!enableMentions) return;
    const active = findActiveMentionQuery(text, caret);
    setMentionRange(active);
    if (active) {
      setMentionManualOpen(false);
      setMentionIndex(0);
      if (workspaceSessions.length === 0) void loadWorkspaceSessions();
    }
  };
  const changeText = (text: string, caret: number) => {
    setDraft(text);
    trackMention(text, caret);
  };
  const handleMentionKey = (event: KeyboardEvent) => {
    if (!mentionPopoverOpen) return false;
    const count = mentionCandidates.length;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setMentionIndex((prev) => (prev + step + count) % count);
    } else if ((event.key === 'Enter' || event.key === 'Tab') && count) {
      pickMention(mentionCandidates[Math.min(mentionIndex, count - 1)]);
    } else if (event.key === 'Escape') {
      setMentionRange(null);
      setMentionManualOpen(false);
    } else return false;
    event.preventDefault();
    return true;
  };
  const editorHost = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!composerEditor || !editorHost.current) return;
    const editor = composerEditor.mount(editorHost.current);
    editorRef.current = editor;
    return () => {
      editorRef.current = null;
      editor.dispose();
    };
  }, [composerEditor, canCompose, editorRef]);
  useLayoutEffect(() => {
    editorRef.current?.update({
      value: draft,
      ariaLabel,
      testId: 'pier-embed-input',
      placeholder: composerPlaceholder,
      disabled: sending,
      acceptsImages: canAttachImages,
      onChange: changeText,
      onSelectionChange: enableMentions ? trackMention : undefined,
      onMentionKeyDown: enableMentions ? handleMentionKey : undefined,
      onSubmit: handleSend,
    });
  });
  return (
    <>
      {warning && (
        <div className="dlg-embed-error" role="alert">
          {warning}
        </div>
      )}
      {canCompose ? (
        hasEnhancedComposer ? (
          <footer
            className={'pier-embed-composer-rich' + (draggingFiles ? ' is-dragging' : '')}
            onPaste={(e) => {
              if (!enableImages || (!canAttachImages && e.clipboardData.getData('text/plain')))
                return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
            onDragOver={(e) => {
              if (!enableImages) return;
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                setDraggingFiles(canAttachImages && !sending);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDraggingFiles(false);
              }
            }}
            onDrop={(e) => {
              setDraggingFiles(false);
              if (!enableImages) return;
              const files = Array.from(e.dataTransfer.files);
              if (files.length) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
          >
            {enableMentions && (
              <ComposerMentionPopover
                open={mentionPopoverOpen}
                candidates={mentionCandidates}
                groups={mentionGroups}
                ranks={mentionRanks}
                searching={mentionSearching}
                selectedIds={selectedMentionIds}
                highlightedIndex={mentionIndex}
                loading={mentionsLoading}
                query={mentionQuery}
                locale={locale}
                onToggleGroup={toggleMentionGroup}
                onHighlight={setMentionIndex}
                onPick={pickMention}
                onClose={() => {
                  setMentionRange(null);
                  setMentionManualOpen(false);
                }}
              />
            )}

            {enableMentions && (
              <ComposerMentionChips
                mentions={mentions}
                locale={locale}
                disabled={sending}
                onOpenMention={onOpenMention}
                onRemove={(id) =>
                  setMentions((prev) => prev.filter((item) => item.sessionId !== id))
                }
              />
            )}

            {enableImages && (
              <ComposerImageStrip
                images={images}
                locale={locale}
                disabled={sending}
                onRemove={(id) => {
                  setComposerError('');
                  setImages((prev) => prev.filter((item) => item.id !== id));
                }}
              />
            )}

            {composerEditor ? (
              <div ref={editorHost} className="pier-embed-editor" />
            ) : (
              <textarea
                ref={textareaRef}
                className="dlg-embed-input"
                data-testid="pier-embed-input"
                aria-label={ariaLabel}
                rows={2}
                value={draft}
                placeholder={composerPlaceholder}
                disabled={sending}
                onChange={(e) => changeText(e.target.value, e.currentTarget.selectionStart)}
                onClick={(e) => trackMention(e.currentTarget.value, e.currentTarget.selectionStart)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (handleMentionKey(e.nativeEvent)) return;
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
            )}
            {readingImages && (
              <span role="status">{isEn ? 'Loading images…' : '正在读取图片…'}</span>
            )}
            <div className="pier-composer-toolbar">
              <div className="pier-composer-tools">
                {enableImages && (
                  <>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept={ACCEPT_COMPOSER_IMAGES}
                      multiple
                      hidden
                      data-testid="pier-embed-image-input"
                      onChange={(e) => {
                        const files = Array.from(e.currentTarget.files ?? []);
                        if (files.length) void attachFiles(files);
                        e.currentTarget.value = '';
                      }}
                    />
                    <button
                      type="button"
                      className="pier-tool-btn"
                      disabled={sending || readingImages || !canAttachImages}
                      aria-label={imageLabel}
                      title={imageLabel}
                      data-testid="pier-embed-image-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {composerEditor ? <Icon name="plus" size={15} /> : isEn ? 'Image' : '图片'}
                    </button>
                  </>
                )}

                {enableMentions && (
                  <button
                    type="button"
                    className={'pier-tool-btn' + (mentionPopoverOpen ? ' is-active' : '')}
                    disabled={sending}
                    title={isEn ? 'Mention workspace session (@)' : '提及同工作区会话 (@)'}
                    data-testid="pier-embed-mention-btn"
                    onClick={() => {
                      setMentionRange(null);
                      setMentionIndex(0);
                      setMentionManualOpen((prev) => {
                        const next = !prev;
                        if (next && workspaceSessions.length === 0) void loadWorkspaceSessions();
                        return next;
                      });
                    }}
                  >
                    @ {isEn ? 'Session' : '会话'}
                  </button>
                )}

                {enableReplyControls && (
                  <ComposerReplyControlsTrigger
                    catalog={replyCatalog}
                    permissionModes={permissionModes}
                    currentSettings={detail?.replySelection}
                    value={replySettings}
                    configurable={detail?.canConfigureReply !== false}
                    open={controlsOpen}
                    disabled={sending}
                    locale={locale}
                    onToggle={() => setControlsOpen((prev) => !prev)}
                  />
                )}

                {activeDelivery &&
                  (canSteer && canQueue ? (
                    <div
                      className="pier-delivery-switch"
                      role="group"
                      aria-label={isEn ? 'In-flight delivery mode' : '运行中发送模式'}
                      data-testid="pier-embed-delivery-switch"
                    >
                      <button
                        type="button"
                        className={
                          'pier-delivery-opt' +
                          (activeDelivery.mode === 'steer' ? ' is-active' : '')
                        }
                        aria-pressed={activeDelivery.mode === 'steer'}
                        disabled={sending}
                        title={
                          isEn
                            ? 'Insert guidance directly into the active turn'
                            : '直接插入当前轮次引导'
                        }
                        data-testid="pier-embed-delivery-steer"
                        onClick={() => setDeliveryMode('steer')}
                      >
                        {isEn ? 'Insert' : '直接插入'}
                      </button>
                      <button
                        type="button"
                        className={
                          'pier-delivery-opt' +
                          (activeDelivery.mode === 'queue' ? ' is-active' : '')
                        }
                        aria-pressed={activeDelivery.mode === 'queue'}
                        disabled={sending}
                        title={
                          isEn
                            ? 'Queue to send after this turn finishes'
                            : '加入排队，当前轮次结束后自动发送'
                        }
                        data-testid="pier-embed-delivery-queue"
                        onClick={() => setDeliveryMode('queue')}
                      >
                        {isEn ? 'Queue' : '排队'}
                      </button>
                    </div>
                  ) : (
                    <span
                      className="pier-delivery-badge"
                      data-testid="pier-embed-delivery-badge"
                      data-delivery-mode={activeDelivery.mode}
                      title={
                        activeDelivery.mode === 'queue'
                          ? isEn
                            ? 'Messages will be queued until this turn finishes'
                            : '当前仅支持排队，轮次结束后自动发送'
                          : isEn
                            ? 'Messages will insert directly into the active turn'
                            : '当前支持直接插入，将立即补充到当前轮次'
                      }
                    >
                      {activeDelivery.mode === 'queue'
                        ? isEn
                          ? 'Queue'
                          : '排队'
                        : isEn
                          ? 'Insert'
                          : '直接插入'}
                    </span>
                  ))}
              </div>

              <button
                type="button"
                className="dlg-embed-btn is-primary"
                data-testid="pier-embed-send-btn"
                aria-label={sendButtonLabel}
                title={sendButtonLabel}
                data-delivery-mode={activeDelivery?.mode ?? 'normal'}
                disabled={sending || !canSendPayload}
                onClick={() => void handleSend()}
              >
                {composerEditor && !sending && !activeDelivery ? (
                  <Icon name="up" size={15} />
                ) : (
                  sendButtonLabel
                )}
              </button>
            </div>

            {stagedSettingsStatusText && !controlsOpen && (
              <p
                className="pier-reply-staged-hint"
                role="status"
                data-testid="pier-embed-staged-status"
              >
                {stagedSettingsStatusText}
              </p>
            )}

            {enableReplyControls && controlsOpen && (
              <ComposerReplyControlsDrawer
                catalog={replyCatalog}
                permissionModes={permissionModes}
                currentSettings={detail?.replySelection}
                value={replySettings}
                configurable={detail?.canConfigureReply !== false}
                runningTurnNotice={runningTurnNotice}
                loading={controlsLoading}
                disabled={sending}
                locale={locale}
                onChange={setReplySettings}
                onClose={() => setControlsOpen(false)}
              />
            )}
          </footer>
        ) : (
          <footer className="dlg-embed-composer">
            <textarea
              ref={textareaRef}
              className="dlg-embed-input"
              data-testid="pier-embed-input"
              rows={2}
              value={draft}
              placeholder={composerPlaceholder}
              disabled={sending}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <button
              type="button"
              className="dlg-embed-btn is-primary"
              data-testid="pier-embed-send-btn"
              disabled={sending || !draft.trim()}
              onClick={() => void handleSend()}
            >
              {sending ? (isEn ? 'Sending…' : '发送中…') : isEn ? 'Send' : '发送'}
            </button>
          </footer>
        )
      ) : (
        detail &&
        pendingQuestions.length === 0 && (
          <footer className="dlg-embed-readonly" data-testid="read-only">
            {detail.access.mode === 'read-only' ? (
              <>
                <strong>
                  {detail.canReview
                    ? isEn
                      ? 'Reply unavailable'
                      : '暂不可续聊'
                    : isEn
                      ? 'View only'
                      : '仅可查看'}
                </strong>
                <span className="dlg-embed-readonly-reason">{detail.access.reason}</span>
              </>
            ) : (
              <span className="dlg-embed-readonly-reason">
                {isEn ? 'Read-only embedded mode.' : '当前处于只读嵌入模式，仅可查看会话进展。'}
              </span>
            )}
            {detail.lastReplyModel && (
              <ReadOnlyLastModelChip model={detail.lastReplyModel} locale={locale} />
            )}
            <EmbedReadOnlyRecovery
              options={options}
              session={session}
              onNavigateSession={onNavigateSession}
            />
          </footer>
        )
      )}
    </>
  );
}
