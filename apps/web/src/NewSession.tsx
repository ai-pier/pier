import { PluginSlot } from './plugin-host.ts';
import { nativeProviderId } from '@ai-pier/core';
import { Icon } from './Icon.tsx';
import { MarkdownEditor } from './MarkdownEditor.tsx';
import { ExecutionPanel } from './ExecutionPanel.tsx';
import { DirectoryPicker } from './DirectoryPicker.tsx';
import { SelectMenu, type SelectMenuOption } from './SelectMenu.tsx';
import {
  findActiveMentionQuery,
  SessionMentionChips,
  SessionMentionPopover,
} from './SessionMentionPicker.tsx';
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
    photos,
    setPhotos,
    mentions,
    mentionRange,
    setMentionRange,
    mentionButtonOpen,
    setMentionButtonOpen,
    mentionIndex,
    setMentionIndex,
    busy,
    error,
    promptRef,
    composerBoxRef,
    voice,
    sessionsById,
    selectedMentionIds,
    mentionTitles,
    hasMentionSupport,
    inlineCandidates,
    pickMention,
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
            className="icon-button home-mobile-menu-btn"
            data-testid="mobile-sidebar-toggle"
            aria-label={isEn ? 'Open session list' : '打开会话列表'}
            title={isEn ? 'Session list' : '会话列表'}
            onClick={onOpenSidebar}
          >
            <Icon name="list" size={16} />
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
                sessionsById={sessionsById}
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
              mentionTitles={mentionTitles}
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
              onSubmit={() => void submit()}
              onMentionKeyDown={(event) => {
                if (!mentionRange || !hasMentionSupport) return false;
                if (event.key === 'ArrowDown' && inlineCandidates.length) {
                  event.preventDefault();
                  setMentionIndex((prev) => (prev + 1) % inlineCandidates.length);
                  return true;
                }
                if (event.key === 'ArrowUp' && inlineCandidates.length) {
                  event.preventDefault();
                  setMentionIndex(
                    (prev) => (prev - 1 + inlineCandidates.length) % inlineCandidates.length,
                  );
                  return true;
                }
                if (
                  (event.key === 'Enter' || event.key === 'Tab') &&
                  !event.isComposing &&
                  inlineCandidates.length > 0
                ) {
                  event.preventDefault();
                  const picked =
                    inlineCandidates[Math.min(mentionIndex, inlineCandidates.length - 1)];
                  if (picked) pickMention(picked);
                  return true;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  setMentionRange(null);
                  return true;
                }
                return false;
              }}
            />
            {hasMentionSupport && (
              <SessionMentionPopover
                open={!!mentionRange || mentionButtonOpen}
                anchorRef={composerBoxRef}
                sessions={sessions}
                query={mentionRange?.query ?? ''}
                searchable={mentionButtonOpen && !mentionRange}
                currentCwd={cwd.trim()}
                receiverDeviceId={deviceId || undefined}
                pluginData={pluginData}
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
                {hasMentionSupport && (
                  <button
                    className={
                      'compose-attach' + (mentionButtonOpen || mentionRange ? ' is-active' : '')
                    }
                    type="button"
                    aria-label={isEn ? 'Mention session' : '提及会话'}
                    title={isEn ? 'Mention session (@)' : '提及关联会话 (@)'}
                    data-testid="new-session-mention-btn"
                    disabled={busy}
                    onClick={() => {
                      setMentionRange(null);
                      setMentionIndex(0);
                      setMentionButtonOpen((prev) => !prev);
                    }}
                  >
                    <Icon name="atSign" size={14} />
                  </button>
                )}
                {(!deviceId || hasMentionSupport) && (
                  <span className="compose-sep" aria-hidden="true" />
                )}

                <ExecutionPanel
                  mode="create"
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
                      ? proxyModel.trim()
                        ? { model: proxyModel.trim() }
                        : undefined
                      : modelSettings
                  }
                  onChangeModel={(settings) => {
                    if (usingProxy) {
                      setProxyModel(settings?.model ?? '');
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
