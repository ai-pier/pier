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
  return (
    <>
      {canCompose ? (
        hasEnhancedComposer ? (
          <footer
            className={'pier-embed-composer-rich' + (draggingFiles ? ' is-dragging' : '')}
            onPaste={(e) => {
              if (!canAttachImages) return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
            onDragOver={(e) => {
              if (!canAttachImages) return;
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                setDraggingFiles(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDraggingFiles(false);
              }
            }}
            onDrop={(e) => {
              setDraggingFiles(false);
              if (!canAttachImages) return;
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
                onRemove={(id) => setImages((prev) => prev.filter((item) => item.id !== id))}
              />
            )}

            <textarea
              ref={textareaRef}
              className="dlg-embed-input"
              data-testid="pier-embed-input"
              rows={2}
              value={draft}
              placeholder={composerPlaceholder}
              disabled={sending}
              onChange={(e) => {
                const nextText = e.target.value;
                const caret = e.currentTarget.selectionStart ?? nextText.length;
                setDraft(nextText);
                if (enableMentions) {
                  const active = findActiveMentionQuery(nextText, caret);
                  setMentionRange(active);
                  if (active) {
                    setMentionManualOpen(false);
                    setMentionIndex(0);
                    if (workspaceSessions.length === 0) void loadWorkspaceSessions();
                  }
                }
              }}
              onClick={(e) => {
                if (!enableMentions) return;
                const caret = e.currentTarget.selectionStart ?? e.currentTarget.value.length;
                setMentionRange(findActiveMentionQuery(e.currentTarget.value, caret));
              }}
              onKeyDown={(e) => {
                if (mentionPopoverOpen && enableMentions) {
                  if (e.key === 'ArrowDown' && mentionCandidates.length > 0) {
                    e.preventDefault();
                    setMentionIndex((prev) => (prev + 1) % mentionCandidates.length);
                    return;
                  }
                  if (e.key === 'ArrowUp' && mentionCandidates.length > 0) {
                    e.preventDefault();
                    setMentionIndex(
                      (prev) => (prev - 1 + mentionCandidates.length) % mentionCandidates.length,
                    );
                    return;
                  }
                  if (
                    (e.key === 'Enter' || e.key === 'Tab') &&
                    !e.nativeEvent.isComposing &&
                    mentionCandidates.length > 0
                  ) {
                    e.preventDefault();
                    const picked =
                      mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)];
                    if (picked) pickMention(picked);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionRange(null);
                    setMentionManualOpen(false);
                    return;
                  }
                }
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />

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
                      disabled={sending || !canAttachImages}
                      title={
                        canAttachImages
                          ? isEn
                            ? 'Attach images (or paste / drop)'
                            : '添加图片（支持粘贴或拖拽）'
                          : isEn
                            ? 'This session does not accept images'
                            : '当前会话不支持图片输入'
                      }
                      data-testid="pier-embed-image-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {isEn ? 'Image' : '图片'}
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
                data-delivery-mode={activeDelivery?.mode ?? 'normal'}
                disabled={sending || !canSendPayload}
                onClick={() => void handleSend()}
              >
                {sendButtonLabel}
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
