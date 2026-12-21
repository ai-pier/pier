import { PluginSlot } from './plugin-host.ts';
import { nativeProviderId } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import { MarkdownEditor } from './MarkdownEditor.tsx';
import { ExecutionPresetsBar } from './ExecutionPresetsBar.tsx';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { DirectoryPicker } from './DirectoryPicker.tsx';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import { SessionMentionChips, SessionMentionPopover } from './SessionMentionPicker.tsx';
import { acceptImages, discardImages } from './draft-images.ts';
import {
  readLastUsedCwd,
  saveLastUsedPermission,
  aggregateRecentDirs,
} from './new-session-draft.ts';

import { useNewSession, type NewSessionProps } from './useNewSession.ts';
export { type CreatedSessionHandoff, hasPendingCreation } from './new-session-draft.ts';
export function NewSession(props: NewSessionProps) {
  const {
    client,
    mode = 'home',
    editorMarkdown = true,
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
    setProviderId,
    providerTouched,
    setProviderTouched,
    proxyModel,
    setProxyModel,
    pluginData,
    pierMcp,
    setPierMcp,
    runtime,
    presets,
    photos,
    setPhotos,
    mentions,
    picker,
    busy,
    error,
    promptRef,
    composerBoxRef,
    voice,
    removeMention,
    changed,
    setScopedPluginData,
    enableMcp,
    disableMcp,
    selectRuntime,
    add,
    submit,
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
  } = runtime;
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
            void submit();
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files);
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
              variant="modal"
              id="new-session-prompt"
              ariaLabel="首条消息"
              testId="home-prompt"
              rows={3}
              value={voice.text}
              readOnly={voice.active}
              disabled={busy}
              acceptsFiles={!deviceId}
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
              onSubmit={() => void submit()}
              onMentionKeyDown={picker.onMentionKeyDown}
            />
            {picker.supported && (
              <SessionMentionPopover picker={picker.popover} anchorRef={composerBoxRef} />
            )}
            {!!photos.length && (
              <ul className="new-session-photos">
                {photos.map((photo) => (
                  <li key={photo.key}>
                    {photo.name}
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={'移除 ' + photo.name}
                      onClick={() => {
                        setPhotos(photos.filter((item) => item.key !== photo.key));
                        void discardImages([photo]);
                        changed();
                      }}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {voice.notice}
            <div className="launch-control-strip">
              <div className="compose-controls">
                {!deviceId && (
                  <label
                    className="compose-attach launch-attach-btn"
                    title={isEn ? 'Add image' : '添加图片'}
                    aria-label={isEn ? 'Add image' : '添加图片'}
                  >
                    <Icon name="plus" size={15} />
                    <input
                      type="file"
                      accept={acceptImages}
                      multiple
                      disabled={busy}
                      onChange={(event) => {
                        void add(Array.from(event.currentTarget.files ?? []));
                        event.currentTarget.value = '';
                      }}
                    />
                  </label>
                )}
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
                {(!deviceId || picker.supported) && (
                  <span className="compose-sep" aria-hidden="true" />
                )}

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
                          setProxyModel(
                            profile.mode === 'proxy' ? (profile.defaultModel ?? '') : '',
                          );
                          changed();
                        }
                      : undefined
                  }
                  modelConfigurable={canCreate}
                  useProviderModels={usingProxy}
                  providerDefaultModel={usingProxy ? activeProvider?.defaultModel : undefined}
                  modelValue={
                    usingProxy
                      ? proxyModel.trim() || modelSettings?.effort
                        ? { model: proxyModel.trim() || undefined, effort: modelSettings?.effort }
                        : undefined
                      : modelSettings
                  }
                  onChangeModel={(settings) => {
                    if (usingProxy) {
                      setProxyModel(settings?.model ?? '');
                      setModelSettings(settings?.effort ? { effort: settings.effort } : undefined);
                    } else {
                      setModelSettings(settings);
                    }
                    changed();
                  }}
                  showPermissions={canCreate}
                  permissionMode={effectivePermissionMode}
                  onChangePermission={(mode) => {
                    setPermissionMode(mode);
                    setPermissionTouched(true);
                    if (!demo && agent) saveLastUsedPermission(agent, mode);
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
                  disabled={
                    voice.active ||
                    busy ||
                    presets.applying ||
                    !canCreate ||
                    !cwd.trim() ||
                    (!text.trim() && !photos.length) ||
                    (Boolean(deviceId) && !remoteAgents?.includes(agent))
                  }
                >
                  <Icon name="up" size={15} />
                </button>
              )}
            </div>
          </div>

          <ExecutionPresetsBar {...presets} />

          <div className="home-context-row" data-testid="home-context-row">
            <div className="home-context-dir">
              <DirectoryPicker
                client={client}
                value={cwd}
                onChange={(nextCwd) => {
                  setCwdTouched(true);
                  setCwd(nextCwd);
                  setModelSettings(undefined);
                  changed();
                }}
                recent={recentDirs}
                isRemote={!!deviceId}
                ariaLabel={deviceId ? '所选设备的工作目录' : '本机工作目录'}
                placeholder={deviceId ? '选择或输入该设备工作目录…' : '选择或探测本机项目目录…'}
                disabled={busy}
              />
            </div>

            <PluginSlot
              name="home.context-pills"
              context={{
                pluginData,
                busy,
                isEn,
                locale,
                cwd: cwd.trim() || undefined,
                agent: agent || undefined,
                supportsPierMcp: capabilities.data?.pierMcp,
                deviceId: deviceId || undefined,
                text,
                enableMcp,
                disableMcp,
                setPluginData: setScopedPluginData,
              }}
            />

            {!deviceId && capabilities.data?.pierMcp && (
              <button
                type="button"
                role="switch"
                aria-checked={pierMcp}
                aria-label={isEn ? 'Cross-device Pier MCP' : '接入跨设备会话（Pier MCP）'}
                title={
                  isEn
                    ? 'Allow this session to read and collaborate with sessions across devices via Pier MCP'
                    : '允许此会话通过 Pier MCP 读写其他设备上的会话'
                }
                className={'home-mcp-pill' + (pierMcp ? ' is-active' : '')}
                data-testid="home-mcp-toggle"
                disabled={busy}
                onClick={() => {
                  setPierMcp((prev) => !prev);
                  changed();
                }}
              >
                <Icon name="network" size={13} />
                <span>{isEn ? 'Cross-device MCP' : '跨设备 MCP'}</span>
              </button>
            )}

            {(remoteDevices.length > 0 || deviceId) && (
              <SelectMenu
                variant="pill"
                leadingIcon="device"
                ariaLabel={isEn ? 'Device' : '设备'}
                testId="new-session-device-select"
                value={deviceId}
                disabled={busy || !!photos.length}
                minMenuWidth={172}
                options={
                  [
                    { value: '', label: isEn ? 'Local' : '本机', dot: 'online' },
                    ...remoteDevices.map(
                      ({ id, name }) =>
                        ({
                          value: id,
                          label: name,
                          dot: 'online',
                        }) satisfies SelectMenuOption,
                    ),
                    ...(deviceId && !remoteAgents
                      ? [
                          {
                            value: deviceId,
                            label: isEn ? 'Device unavailable' : '原设备不可用',
                            dot: 'offline' as const,
                          },
                        ]
                      : []),
                  ] satisfies SelectMenuOption[]
                }
                onChange={(nextId) => {
                  setDeviceId(nextId);
                  setCwdTouched(false);
                  const nextRecent = aggregateRecentDirs(sessions, nextId);
                  const remembered = !demo ? readLastUsedCwd(nextId) : undefined;
                  setCwd(remembered ?? nextRecent[0]?.path ?? '');
                  setPermissionMode(undefined);
                  setPermissionTouched(false);
                  setModelSettings(undefined);
                  if (!providerTouched) {
                    setProviderId(nativeProviderId);
                  }
                  setProxyModel('');
                  setAgent('');
                  changed();
                }}
              />
            )}
          </div>

          <PluginSlot
            name="new-session.fields"
            context={{
              pluginData,
              busy,
              enableMcp,
              setPluginData: setScopedPluginData,
            }}
          />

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
