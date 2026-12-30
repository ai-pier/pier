import { nativeProviderId } from '@ai-pier/core';
import { DraftPhotoStrip } from './DraftPhoto.tsx';
import { AttachmentChipList } from './AttachmentChipList.tsx';
import { extractPastedFiles } from './draft-attachments.ts';
import { discardImages } from './draft-images.ts';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { ExecutionPresetsBar } from './ExecutionPresetsBar.tsx';
import { DELIVERY_UNKNOWN_CODE } from './composer-failed-send.ts';
import { problem } from './environment.ts';
import { FailedSendBanner } from './FailedSendBanner.tsx';
import { Icon } from './Icon.tsx';
import { RuntimeReloadAction } from './RuntimeReloadAction.tsx';
import { RUNTIME_RELOAD_REQUIRED_CODE } from './runtime-reload-details.ts';
import {
  extractBoundCwdFromError,
  INVALID_DIRECTORY_CODE,
  isFailedSendForTarget,
} from './bound-cwd.ts';
import { MarkdownEditor } from './MarkdownEditor.tsx';
import {
  aggregateRecentDirs,
  readLastUsedCwd,
  saveLastUsedModel,
  saveLastUsedPermission,
} from './new-session-draft.ts';
import { NewSessionEnvironment } from './NewSessionEnvironment.tsx';
import { PluginSlot } from './plugin-host.ts';
import { SessionMentionChips, SessionMentionPopover } from './SessionMentionPicker.tsx';
import { useNewSession, type NewSessionProps } from './useNewSession.ts';

export { type CreatedSessionHandoff, hasPendingCreation } from './new-session-draft.ts';

export function NewSession(props: NewSessionProps) {
  const {
    client,
    mode = 'home',
    seedNonce = 0,
    editorMarkdown = true,
    deferRichEditor = false,
    sessions = [],
    demo = false,
    onManageProviders,
    onOpenSidebar,
  } = props;
  const {
    locale,
    isEn,
    deviceId,
    setDeviceId,
    setAgent,
    cwd,
    setCwd,
    setCwdTouched,
    text,
    setText,
    setPermissionMode,
    setPermissionTouched,
    modelSettings,
    setModelSettings,
    setModelTouched,
    setProviderId,
    providerTouched,
    setProviderTouched,
    explicitOrRememberedProxyModel,
    proxyModelState,
    setProxyModel,
    pluginData,
    standaloneSession,
    clearStandalone,
    pierMcp,
    setPierMcp,
    runtime,
    presets,
    photos,
    setPhotos,
    attachments,
    attachmentsUploading,
    attachmentsHasError,
    readyAttachments,
    removeAttachment,
    retryAttachment,
    mentions,
    picker,
    busy,
    error,
    failedSend,
    unknownCreationVerified,
    dismissFailedSend,
    promptRef,
    composerBoxRef,
    voice,
    removeMention,
    changed,
    setScopedPluginData,
    enableMcp,
    disableMcp,
    selectRuntime,
    clearAutoBoundCwd,
    add,
    submit,
    retryFailedSubmit,
  } = useNewSession(props);
  const {
    remoteDevices,
    remote,
    remoteAgents,
    choices,
    agent,
    canCreate,
    selectedRuntime,
    supportedWireApis,
    compatibleProviders,
    activeProviderId,
    activeProvider,
    usingProxy,
    runtimeOptions,
    recentDirs,
    capabilities,
    effectivePermissionMode,
    runtimesError,
    runtimesFetching,
    retryRuntimes,
  } = runtime;
  const payloadSubmitDisabled =
    voice.active ||
    busy ||
    presets.applying ||
    !canCreate ||
    (usingProxy && proxyModelState.missingModel) ||
    attachmentsUploading ||
    attachmentsHasError ||
    (!text.trim() && !photos.length && !readyAttachments.length) ||
    (Boolean(deviceId) && !remoteAgents?.includes(agent));
  const submitDisabled = payloadSubmitDisabled || !cwd.trim();
  const visibleFailedSend =
    failedSend && isFailedSendForTarget(failedSend, { agent, deviceId }) ? failedSend : undefined;
  const recoveryBoundCwd =
    visibleFailedSend?.code === INVALID_DIRECTORY_CODE
      ? (visibleFailedSend.boundCwd ??
        extractBoundCwdFromError(visibleFailedSend.details, visibleFailedSend.message) ??
        selectedRuntime?.boundCwd)
      : undefined;

  return (
    <main
      className="home-stage"
      data-mode={mode}
      data-testid="home-composer"
      aria-label={isEn ? 'New chat' : '新对话'}
    >
      {onOpenSidebar && (
        <div className="home-mobile-bar">
          <button
            type="button"
            className="home-mobile-back"
            data-testid="mobile-sidebar-toggle"
            aria-label={isEn ? '‹ Sessions' : '‹ 会话列表'}
            onClick={onOpenSidebar}
          >
            <Icon name="chevronLeft" size={18} />
            <span>{isEn ? 'Sessions' : '会话列表'}</span>
          </button>
        </div>
      )}

      <div className="home-col">
        <PluginSlot name="home.attention" context={{ isEn, locale }} />

        <h1 className="home-title" id="new-session-title">
          {isEn ? "What's next?" : '接下来推进什么？'}
        </h1>

        <form
          className="home-form"
          onSubmit={(event) => {
            event.preventDefault();
            void (visibleFailedSend ? retryFailedSubmit() : submit());
          }}
          onPaste={(event) => {
            const files = extractPastedFiles(event.clipboardData, !deviceId);
            if (files.length) {
              event.preventDefault();
              void add(files);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDrop={(event) => {
            if (event.dataTransfer.files.length) {
              event.preventDefault();
              void add(Array.from(event.dataTransfer.files));
            }
          }}
        >
          {visibleFailedSend && (
            <FailedSendBanner
              className="home-failed-send"
              message={visibleFailedSend.message}
              retryLabel={
                recoveryBoundCwd
                  ? isEn
                    ? 'Switch to bound directory & send'
                    : '切到绑定目录并立即发送'
                  : visibleFailedSend.code === DELIVERY_UNKNOWN_CODE
                    ? unknownCreationVerified
                      ? isEn
                        ? 'Not created — send as new'
                        : '确认未创建，重新发起'
                      : isEn
                        ? 'Check & retry'
                        : '核对状态并重试'
                    : undefined
              }
              retryDisabled={recoveryBoundCwd ? payloadSubmitDisabled : submitDisabled}
              isEn={isEn}
              footer={
                visibleFailedSend.code === RUNTIME_RELOAD_REQUIRED_CODE && !deviceId ? (
                  <RuntimeReloadAction
                    client={client}
                    details={visibleFailedSend.details}
                    isEn={isEn}
                    variant="banner"
                    onReloaded={dismissFailedSend}
                  />
                ) : undefined
              }
              onRetry={() => {
                if (!isFailedSendForTarget(visibleFailedSend, { agent, deviceId })) return;
                if (recoveryBoundCwd) {
                  clearAutoBoundCwd();
                  setCwdTouched(true);
                  setCwd(recoveryBoundCwd);
                  void retryFailedSubmit({ cwd: recoveryBoundCwd });
                  return;
                }
                void retryFailedSubmit();
              }}
              onDismiss={dismissFailedSend}
            />
          )}
          <div className="launch-composer-box home-composer-box" ref={composerBoxRef}>
            {mentions.length > 0 && (
              <SessionMentionChips
                mentions={mentions}
                sessionsById={picker.sessionsById}
                disabled={busy}
                onRemove={removeMention}
              />
            )}
            <label className="sr-only" htmlFor="new-session-prompt">
              {isEn ? 'First message' : '首条消息'}
            </label>
            <MarkdownEditor
              ref={promptRef}
              markdown={editorMarkdown}
              deferLoad={deferRichEditor}
              variant="modal"
              id="new-session-prompt"
              ariaLabel="首条消息"
              testId="home-prompt"
              rows={3}
              value={voice.text}
              readOnly={voice.active}
              disabled={busy}
              acceptsFiles
              acceptsImages={!deviceId}
              submitOnEnter
              mentionTitles={picker.mentionTitles}
              placeholder={
                voice.active
                  ? ''
                  : isEn
                    ? 'Ask a question, share an idea, or describe a task. Type @ to reference sessions…'
                    : '输入问题、想法或任务，@ 可带入已有会话…'
              }
              onChange={(nextText, caret) => {
                setText(nextText);
                changed();
                picker.trackQuery(nextText, caret);
              }}
              onSelectionChange={picker.trackQuery}
              onSubmit={() => void (visibleFailedSend ? retryFailedSubmit() : submit())}
              onMentionKeyDown={picker.onMentionKeyDown}
            />
            {picker.supported && (
              <SessionMentionPopover picker={picker.popover} anchorRef={composerBoxRef} />
            )}
            {!!photos.length && (
              <DraftPhotoStrip
                images={photos}
                className="new-session-photos"
                variant="chip"
                disabled={busy}
                onRemove={(photo) => {
                  setPhotos(photos.filter((item) => item.key !== photo.key));
                  void discardImages([photo]);
                  changed();
                }}
              />
            )}
            {!!attachments.length && (
              <AttachmentChipList
                attachments={attachments}
                className="draft-attachments new-session-attachments"
                disabled={busy}
                onRemove={removeAttachment}
                onRetry={retryAttachment}
              />
            )}

            {voice.notice}
            <div className="launch-control-strip">
              <div className="compose-controls">
                <label
                  className="compose-attach launch-attach-btn"
                  title={isEn ? 'Attach images or files' : '添加图片或文件'}
                  aria-label={isEn ? 'Attach images or files' : '添加图片或文件'}
                >
                  <Icon name="plus" size={15} />
                  <input
                    type="file"
                    multiple
                    disabled={busy}
                    onChange={(event) => {
                      void add(Array.from(event.currentTarget.files ?? []));
                      event.currentTarget.value = '';
                    }}
                  />
                </label>
                {picker.supported && (
                  <button
                    className={'compose-attach' + (picker.open ? ' is-active' : '')}
                    type="button"
                    aria-label={isEn ? 'Mention session' : '提及会话'}
                    title={isEn ? 'Mention session (@)' : '提及关联会话 (@)'}
                    data-testid="new-session-mention-btn"
                    disabled={busy}
                    onClick={picker.toggle}
                  >
                    <Icon name="atSign" size={14} />
                  </button>
                )}
                <span className="compose-sep" aria-hidden="true" />

                <ExecutionPanel
                  mode="create"
                  presets={presets}
                  client={client}
                  deviceId={deviceId || undefined}
                  deviceLabel={remote?.name}
                  cwd={cwd.trim()}
                  agent={agent}
                  agentLabel={
                    selectedRuntime?.label ??
                    (deviceId ? remote?.creationAgentLabels?.[agent] : undefined)
                  }
                  runtimes={runtimeOptions}
                  onSelectRuntime={selectRuntime}
                  providers={
                    supportedWireApis?.length
                      ? compatibleProviders.length
                        ? compatibleProviders
                        : [
                            {
                              id: nativeProviderId,
                              label: isEn ? 'Native (default)' : '原生（默认）',
                              mode: 'native',
                              hasCredentials: true,
                            },
                          ]
                      : []
                  }
                  providerId={activeProviderId}
                  onManageProviders={deviceId ? undefined : onManageProviders}
                  onSelectProvider={
                    supportedWireApis?.length
                      ? (profile) => {
                          setProviderId(profile.id);
                          setProviderTouched(true);
                          setModelSettings(undefined);
                          setProxyModel('');
                          setModelTouched(false);
                          changed();
                        }
                      : undefined
                  }
                  modelConfigurable={canCreate}
                  useProviderModels={usingProxy}
                  providerDefaultModel={usingProxy ? proxyModelState.pickerDefaultModel : undefined}
                  modelValue={
                    usingProxy
                      ? explicitOrRememberedProxyModel ||
                        modelSettings?.effort ||
                        modelSettings?.serviceTier
                        ? {
                            model: explicitOrRememberedProxyModel || undefined,
                            effort: modelSettings?.effort,
                            serviceTier: modelSettings?.serviceTier,
                          }
                        : undefined
                      : modelSettings
                  }
                  onChangeModel={(settings) => {
                    setModelTouched(true);
                    if (usingProxy) {
                      setProxyModel(settings?.model ?? '');
                      const nextProxySettings = {
                        ...(settings?.effort && { effort: settings.effort }),
                        ...(settings?.serviceTier && { serviceTier: settings.serviceTier }),
                      };
                      setModelSettings(
                        Object.keys(nextProxySettings).length > 0 ? nextProxySettings : undefined,
                      );
                    } else {
                      setModelSettings(settings);
                    }
                    if (!demo && agent) saveLastUsedModel(agent, settings, activeProviderId);
                    changed();
                  }}
                  showPermissions={canCreate}
                  permissionMode={effectivePermissionMode}
                  onChangePermission={(nextMode) => {
                    setPermissionMode(nextMode);
                    setPermissionTouched(true);
                    if (!demo && agent) saveLastUsedPermission(agent, nextMode);
                    changed();
                  }}
                  disabled={busy || !choices.length}
                  testId="new-session-exec-trigger"
                />
              </div>

              {voice.button ?? (
                <button
                  type="submit"
                  className="send-icon"
                  data-testid="home-send"
                  aria-label={busy ? '正在创建…' : '创建并发送'}
                  title={busy ? '正在创建…' : '创建并发送'}
                  disabled={submitDisabled}
                >
                  <Icon name="up" size={15} />
                </button>
              )}
            </div>
          </div>

          <ExecutionPresetsBar {...presets} />

          <NewSessionEnvironment
            client={client}
            isEn={isEn}
            locale={locale}
            busy={busy}
            seedNonce={seedNonce}
            deviceId={deviceId}
            remote={remote}
            remoteDevices={remoteDevices}
            remoteAgents={remoteAgents}
            cwd={cwd}
            boundCwd={selectedRuntime?.boundCwd}
            recentDirs={recentDirs}
            agent={agent}
            supportsPierMcp={capabilities.data?.pierMcp}
            pierMcp={pierMcp}
            text={text}
            photosCount={photos.length}
            pluginData={pluginData}
            standalone={standaloneSession}
            onClearStandalone={clearStandalone}
            onChangeCwd={(nextCwd) => {
              clearAutoBoundCwd();
              setCwdTouched(true);
              setCwd(nextCwd);
              setModelSettings(undefined);
              setProxyModel('');
              setModelTouched(false);
              changed();
            }}
            onChangeDevice={(nextId) => {
              setDeviceId(nextId);
              setCwdTouched(false);
              const nextRecent = aggregateRecentDirs(sessions, nextId);
              const remembered = !demo ? readLastUsedCwd(nextId) : undefined;
              setCwd(remembered ?? nextRecent[0]?.path ?? '');
              setPermissionMode(undefined);
              setPermissionTouched(false);
              setModelSettings(undefined);
              setModelTouched(false);
              if (!providerTouched) {
                setProviderId(nativeProviderId);
              }
              setProxyModel('');
              setAgent('');
              changed();
            }}
            onToggleMcp={() => {
              setPierMcp((prev) => !prev);
              changed();
            }}
            enableMcp={enableMcp}
            disableMcp={disableMcp}
            setPluginData={setScopedPluginData}
          />

          {!choices.length && !runtimesFetching && Boolean(runtimesError) && (
            <div className="problem home-error" role="alert" data-testid="runtimes-load-error">
              <span>
                {isEn
                  ? `Failed to load runtimes: ${problem(runtimesError, 'en')}`
                  : `加载可用运行时失败：${problem(runtimesError, 'zh')}`}
              </span>{' '}
              <button
                type="button"
                className="failed-send-retry"
                data-testid="runtimes-load-retry"
                onClick={retryRuntimes}
              >
                {isEn ? 'Retry' : '重试加载'}
              </button>
            </div>
          )}

          {usingProxy && proxyModelState.statusMessage && (
            <p
              className={proxyModelState.catalogLoading ? 'share-panel-sub' : 'problem home-error'}
              role={proxyModelState.catalogLoading ? 'status' : 'alert'}
              data-testid="new-session-proxy-model-status"
            >
              {proxyModelState.statusMessage}
            </p>
          )}

          {error && (
            <p className="problem home-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </div>
    </main>
  );
}
