import { useCallback, useMemo } from 'react';
import type { Agent, ProviderProfile } from '@ai-pier/core';
import { discardImages } from './draft-images.ts';
import { AttachmentChipList } from './AttachmentChipList.tsx';
import { extractPastedFiles } from './draft-attachments.ts';
import { loadDraftSnapshot } from './environment.ts';
import { DraftPhotoStrip } from './DraftPhoto.tsx';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { ForkArmedBanner } from './ComposerAuxBanners.tsx';
import { Icon } from './Icon.tsx';
import { MarkdownEditor } from './MarkdownEditor.tsx';
import { SessionMentionChips, SessionMentionPopover } from './SessionMentionPicker.tsx';
import { ComposerDeliveryControl } from './SessionQueueBar.tsx';
import { deriveComposerPlaceholder, deriveComposerSendButtonMeta } from './composer-send-state.ts';
import type { ComposerProps } from './composer-types.ts';
import type { useReplyComposer } from './useReplyComposer.ts';

const EMPTY_PROVIDERS: readonly ProviderProfile[] = [];

interface ComposerFormProps {
  props: ComposerProps;
  composer: ReturnType<typeof useReplyComposer>;
  connectionStatusText: string;
}

export function ComposerForm({ props, composer, connectionStatusText }: ComposerFormProps) {
  const {
    id,
    editorMarkdown = true,
    deferRichEditor = false,
    detail,
    client,
    stale,
    offline,
    onManageProviders,
    onSwitchRuntime,
    onPreviewSession,
  } = props;
  const {
    occupiedBlocked,
    isEn,
    draft,
    fileInput,
    editorRef,
    formRef,
    pendingFork,
    setPendingFork,
    setForkTarget,
    setForkError,
    picker,
    busy,
    delivered,
    awaitingDelivery,
    locked,
    changeModel,
    changePermission,
    stagedSettings,
    choosing,
    draftPhotos,
    draftAttachments,
    attach,
    removeMention,
    removePhoto,
    removeAttachment,
    retryAttachment,
    canSteer,
    canQueue,
    canInterruptSend,
    effectiveDeliveryMode,
    selectDeliveryMode,
    forkContinueOnError,
    forkMode,
    runningTurnNotice,
    updateText,
    voice,
    queue,
    sendDisabled,
    submit,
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

  const canSwitchRuntime = Boolean(onSwitchRuntime && (!detail.session.device || !offline));
  const handleSelectRuntime = useCallback(
    (runtimeId: Agent) => {
      if (!onSwitchRuntime) return;
      const latest = loadDraftSnapshot(id);
      onSwitchRuntime({
        sourceSessionId: id,
        ...(detail.session.device && { deviceId: detail.session.device.id }),
        agent: runtimeId,
        cwd: detail.session.cwd,
        text: latest.text,
        permissionMode: latest.settings?.permissionMode ?? detail.replySelection?.permissionMode,
      });
    },
    [
      onSwitchRuntime,
      id,
      detail.session.device,
      detail.session.cwd,
      detail.replySelection?.permissionMode,
    ],
  );
  const handleSelectProvider = useCallback(
    (target: ProviderProfile) => {
      if (target.id === currentProviderId) {
        setPendingFork(null);
        setForkError('');
        return;
      }
      setForkTarget(target);
    },
    [currentProviderId, setPendingFork, setForkError, setForkTarget],
  );
  const executionModelValue = useMemo(() => {
    if (pendingFork) {
      return {
        model: pendingFork.model,
        effort: pendingFork.effort,
        ...(pendingFork.serviceTier && { serviceTier: pendingFork.serviceTier }),
      };
    }
    if (stagedSettings?.model || stagedSettings?.effort || stagedSettings?.serviceTier) {
      return {
        model: stagedSettings.model,
        effort: stagedSettings.effort,
        ...(stagedSettings.serviceTier && { serviceTier: stagedSettings.serviceTier }),
      };
    }
    return undefined;
  }, [pendingFork, stagedSettings?.model, stagedSettings?.effort, stagedSettings?.serviceTier]);

  const sendButtonMeta = deriveComposerSendButtonMeta({
    pendingFork: forkMode,
    effectiveDeliveryMode,
    queue,
    isEn,
  });

  return (
    <form
      ref={formRef}
      onPaste={(e) => {
        const files = extractPastedFiles(e.clipboardData, detail.acceptsImages);
        if (files.length) {
          e.preventDefault();
          void attach(files);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length) {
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
          disabled={choosing}
          onRemove={(photo) => removePhoto(draft, photo, discardImages)}
        />
      )}
      {!delivered && !!draftAttachments.length && (
        <AttachmentChipList
          attachments={draftAttachments}
          disabled={busy || locked}
          onRemove={removeAttachment}
          onRetry={retryAttachment}
        />
      )}
      {!delivered && !!draft.mentions?.length && (
        <SessionMentionChips
          mentions={draft.mentions}
          sessionsById={picker.sessionsById}
          disabled={busy}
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
        placeholder={
          !voice.active && !awaitingDelivery && props.composerPlaceholder
            ? props.composerPlaceholder
            : deriveComposerPlaceholder({
                voiceActive: voice.active,
                awaitingDelivery,
                busy,
                occupied: occupiedBlocked,
                forkContinueOnError,
                effectiveDeliveryMode,
                queue,
                canSteer,
                running: detail.session.activity.state === 'running',
                mentionSupported: picker.supported,
                isEn,
              })
        }
        value={voice.text}
        readOnly={voice.active}
        disabled={false}
        acceptsFiles
        acceptsImages={detail.acceptsImages}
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
      {picker.supported && <SessionMentionPopover picker={picker.popover} anchorRef={formRef} />}
      {voice.notice}
      <div className="compose-actions">
        <div className="compose-controls">
          <input
            hidden
            ref={fileInput}
            type="file"
            multiple
            aria-label={isEn ? 'Choose images or files' : '选择图片或文件'}
            onChange={(e) => {
              void attach(Array.from(e.currentTarget.files ?? []));
              e.currentTarget.value = '';
            }}
          />
          <button
            className="compose-attach"
            type="button"
            aria-label={isEn ? 'Attach images or files' : '添加图片或文件'}
            title={isEn ? 'Attach images or files' : '添加图片或文件'}
            disabled={busy || locked || choosing}
            onClick={() => fileInput.current?.click()}
          >
            <Icon name="plus" size={15} />
          </button>
          {picker.supported && (
            <button
              className={'compose-attach' + (picker.open ? ' is-active' : '')}
              type="button"
              aria-label={isEn ? 'Mention session' : '提及会话'}
              title={isEn ? 'Mention peer session (@)' : '提及关联会话 (@)'}
              data-testid="compose-mention-btn"
              disabled={busy}
              onClick={picker.toggle}
            >
              <Icon name="atSign" size={14} />
            </button>
          )}
          <span className="compose-sep" aria-hidden="true" />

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
            onSelectRuntime={canSwitchRuntime ? handleSelectRuntime : undefined}
            providers={canSwitchProvider ? compatibleProviders : EMPTY_PROVIDERS}
            providerId={pendingFork ? pendingFork.provider.id : currentProviderId}
            currentProviderId={currentProviderId}
            forkArmed={!!pendingFork}
            onManageProviders={onManageProviders}
            onSelectProvider={canSwitchProvider ? handleSelectProvider : undefined}
            modelConfigurable={forkMode ? true : !!detail.canConfigureReply}
            modelDisabled={occupiedBlocked && !pendingFork}
            useProviderModels={Boolean(
              (pendingFork && pendingFork.provider.mode === 'proxy') ||
              (forkContinueOnError && currentProvider.mode === 'proxy'),
            )}
            useCreateModels={forkMode}
            providerDefaultModel={
              pendingFork
                ? pendingFork.provider.defaultModel
                : currentProvider.mode === 'proxy'
                  ? currentProvider.defaultModel
                  : undefined
            }
            modelValue={executionModelValue}
            modelCurrent={pendingFork ? undefined : detail.replySelection}
            lastReplyModel={pendingFork ? undefined : detail.lastReplyModel}
            onChangeModel={changeModel}
            showPermissions
            permissionMode={pendingFork?.permissionMode ?? stagedSettings?.permissionMode}
            onChangePermission={changePermission}
            disabled={busy || stale}
            testId="composer-exec-trigger"
            runningTurnNotice={forkMode ? undefined : runningTurnNotice}
          />
        </div>

        <div className="compose-right">
          <span role="status" className="compose-status" title={connectionStatusText}>
            {connectionStatusText}
          </span>
          {!forkMode && (
            <ComposerDeliveryControl
              canSteer={canSteer}
              canInterruptSend={canInterruptSend}
              canQueue={canQueue}
              effectiveDeliveryMode={effectiveDeliveryMode}
              onSelectMode={selectDeliveryMode}
              disabled={busy || locked}
              isEn={isEn}
            />
          )}
          {voice.button ?? (
            <button
              type="submit"
              data-testid="send"
              aria-label={sendButtonMeta.label}
              title={sendButtonMeta.title}
              className={
                forkMode
                  ? 'send-icon is-fork'
                  : effectiveDeliveryMode === 'interrupt'
                    ? 'send-icon is-interrupt'
                    : 'send-icon'
              }
              disabled={sendDisabled}
            >
              <Icon name={forkMode ? 'gitBranch' : 'up'} size={15} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
