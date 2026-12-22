import { useState } from 'react';
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  size,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import {
  findReplyModel,
  nativeProviderId,
  type Agent,
  type ProviderProfile,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { isEventInsideConfirmDialog } from './ConfirmDialog.tsx';
import { useLocale } from './i18n.tsx';
import { agentName, problem } from './environment.ts';
import {
  isElevatedPermissionId,
  permissionDisplayName,
  PermissionModeMenu,
  usePermissionModesQuery,
} from './PermissionModePicker.tsx';

import { useModelCatalog } from './model-catalog-cache.ts';
import { effortNames, effortNamesEn } from './execution-labels.ts';
import { type RuntimeChoice } from './execution-preset-selection.ts';
import { ExecutionPresetsBar, type PresetControls } from './ExecutionPresetsBar.tsx';
import { ExecutionPanelPresets } from './ExecutionPanelPresets.tsx';
import { ExecutionPanelModels } from './ExecutionPanelModels.tsx';
import { ExecutionPanelProviders } from './ExecutionPanelProviders.tsx';
import { ExecutionPanelHeader } from './ExecutionPanelHeader.tsx';

export type { RuntimeChoice } from './execution-preset-selection.ts';

import { ExecutionPanelTabs, type MobileTab } from './ExecutionPanelTabs.tsx';

export function ExecutionPanel({
  mode,
  client,
  deviceId,
  sessionId,
  cwd,
  agent,
  agentLabel,
  deviceLabel,
  runtimes = [],
  onSelectRuntime,
  providers = [],
  providerId = nativeProviderId,
  currentProviderId,
  forkArmed = false,
  onSelectProvider,
  onManageProviders,
  modelConfigurable = false,
  modelDisabled = false,
  modelValue,
  modelCurrent,
  lastReplyModel,
  useProviderModels = false,
  providerDefaultModel,
  onChangeModel,
  showPermissions = true,
  permissionMode,
  onChangePermission,
  disabled = false,
  placement = 'top-start',
  testId = 'execution-panel-trigger',
  presets,
}: {
  mode: 'session' | 'create';
  client: PierClient;
  deviceId?: string;
  sessionId?: string;
  cwd?: string;
  agent: Agent;
  agentLabel?: string;
  deviceLabel?: string;
  runtimes?: readonly RuntimeChoice[];
  onSelectRuntime?(runtimeId: Agent): void;
  providers?: readonly ProviderProfile[];
  providerId?: string;
  currentProviderId?: string;
  forkArmed?: boolean;
  onSelectProvider?(profile: ProviderProfile): void;
  onManageProviders?(): void;
  modelConfigurable?: boolean;
  modelDisabled?: boolean;
  modelValue?: ReplySettings;
  modelCurrent?: ReplySettings;
  lastReplyModel?: string;
  useProviderModels?: boolean;
  providerDefaultModel?: string;
  onChangeModel?(settings?: ReplySettings): void;
  showPermissions?: boolean;
  permissionMode?: string;
  onChangePermission?(mode?: string): void;
  disabled?: boolean;
  placement?: 'top-start' | 'bottom-start';
  testId?: string;
  presets?: PresetControls;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [mobileTab, setMobileTab] = useState<MobileTab>('model');

  const runtimeChoices = mode === 'session' ? runtimes.filter((rt) => rt.canCreate) : runtimes;
  const showRuntimeCol =
    !!onSelectRuntime &&
    (mode === 'create' ? runtimeChoices.length > 0 : runtimeChoices.some((rt) => rt.id !== agent));

  const showProviderSection = !!onSelectProvider && providers.length > 0;
  const activeProvider =
    providers.find((p) => p.id === providerId) ??
    ({
      id: providerId || nativeProviderId,
      label: providerId === nativeProviderId || !providerId ? '原生（默认）' : providerId,
      mode: providerId === nativeProviderId || !providerId ? 'native' : 'proxy',
      hasCredentials: true,
    } satisfies ProviderProfile);
  const isProxy = activeProvider.mode === 'proxy';
  const proxyActive = useProviderModels && providerId !== nativeProviderId;

  // Presets omit cwd to use the server's discovery directory. An empty input is still pending.
  const needsCwd = mode === 'create' && !proxyActive && cwd?.trim() === '';
  const canQueryModels = !disabled && !modelDisabled && modelConfigurable && !!agent && !needsCwd;
  const modelCatalog = useModelCatalog(
    { client, deviceId, agent, providerId, sessionId, cwd, proxy: proxyActive },
    canQueryModels,
    open,
  );

  const permissionsQuery = usePermissionModesQuery({
    client,
    deviceId,
    sessionId,
    agent,
    enabled: showPermissions && !disabled && !!agent,
  });

  const catalogData = modelCatalog.data;
  const canSelectModel =
    modelConfigurable && !modelDisabled && catalogData?.controls?.model !== false;
  const canSelectEffort =
    modelConfigurable && !modelDisabled && !proxyActive && catalogData?.controls?.effort !== false;
  const models = catalogData?.models ?? [];
  const selection = modelCurrent ?? catalogData?.current;
  const nativeModel = selection?.model ?? providerDefaultModel;
  const nativeEffort = selection?.effort;
  const modelId = modelValue?.model ?? nativeModel;
  const selectedModel = findReplyModel(models, modelId);
  const showLastUsed =
    !modelValue && !modelCurrent?.model && !providerDefaultModel && !!lastReplyModel;
  const visibleModelId = showLastUsed ? lastReplyModel : modelId;
  const modelLabel =
    findReplyModel(models, visibleModelId)?.name ??
    (presets?.current.model === visibleModelId ? presets?.current.modelLabel : undefined) ??
    (visibleModelId === 'default' ? '默认模型' : visibleModelId);
  const inheritedEffort = modelValue?.model ? selectedModel?.defaultEffort : nativeEffort;
  const effort = showLastUsed ? undefined : (modelValue?.effort ?? inheritedEffort);
  const { isEn } = useLocale();
  const effortMap = isEn ? effortNamesEn : effortNames;
  const effortLabel = effort ? (effortMap[effort] ?? effort) : undefined;

  const effectivePermissionId = permissionMode ?? modelCurrent?.permissionMode;
  const hasSwitchablePermissions =
    !permissionsQuery.isSuccess || (permissionsQuery.data?.length ?? 0) > 0;
  const permissionLabel =
    showPermissions && hasSwitchablePermissions
      ? permissionDisplayName(effectivePermissionId, permissionsQuery.data, isEn, agent)
      : undefined;
  const isElevatedPermission = isElevatedPermissionId(effectivePermissionId, permissionsQuery.data);

  const showModelSection =
    modelConfigurable ||
    !!modelCurrent ||
    !!lastReplyModel ||
    !!modelValue ||
    !!providerDefaultModel;
  const showMiddleCol = showProviderSection || showModelSection;
  const showRightCol = showPermissions || canSelectEffort;
  const columnCount = (showRuntimeCol ? 1 : 0) + (showMiddleCol ? 1 : 0) + (showRightCol ? 1 : 0);

  const canOpen = !disabled && columnCount > 0;
  const panelOpen = open && canOpen;

  const { refs, floatingStyles, context } = useFloating({
    open: panelOpen,
    onOpenChange(next) {
      setOpen(next);
      if (next) {
        setSearch('');
        setMobileTab(showMiddleCol ? 'model' : showRuntimeCol ? 'runtime' : 'permission');
      }
    },
    strategy: 'fixed',
    placement,
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ availableHeight, availableWidth, elements }) {
          elements.floating.style.setProperty('--exec-panel-max-h', `${availableHeight}px`);
          elements.floating.style.setProperty('--exec-panel-max-w', `${availableWidth}px`);
        },
      }),
    ],
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([
    useClick(context),
    useDismiss(context, { outsidePress: (event) => !isEventInsideConfirmDialog(event) }),
    useRole(context, { role: 'dialog' }),
  ]);

  const runtimeLabel = agent ? agentName(agent, agentLabel) : isEn ? 'Runtime' : '选择运行时';
  const providerShort =
    activeProvider.mode === 'native' ? (isEn ? 'Native' : '原生') : activeProvider.label;
  const folderName = cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd : undefined;
  const hasAnyOverride = Boolean(modelValue || permissionMode);

  const summaryTooltipParts = [
    runtimeLabel,
    showProviderSection
      ? forkArmed
        ? `Fork → ${activeProvider.label}`
        : activeProvider.label
      : '',
    modelLabel
      ? showLastUsed
        ? `上次使用：${lastReplyModel}`
        : `${modelLabel}${effortLabel ? ` · ${effortLabel}` : ''}`
      : '',
    permissionLabel ? `权限：${permissionLabel}` : '',
  ].filter(Boolean);

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        data-testid={testId}
        className={
          'exec-trigger' +
          (panelOpen ? ' is-open' : '') +
          (isProxy && showProviderSection ? ' is-proxy' : '') +
          (forkArmed ? ' is-armed' : '')
        }
        disabled={!canOpen}
        {...getReferenceProps({
          'aria-label': '运行配置',
          onMouseEnter: modelCatalog.prefetch,
          onFocus: modelCatalog.prefetch,
          title: summaryTooltipParts.join(' · '),
        })}
      >
        <span className="exec-seg exec-seg-runtime">
          {agent && <AgentLogo agent={agent} label={agentLabel} size="sm" decorative />}
          <span>{runtimeLabel}</span>
        </span>

        {showProviderSection && (mode !== 'create' || isProxy || forkArmed) && (
          <>
            <span className="exec-dot-sep" aria-hidden="true">
              ·
            </span>
            <span
              className={
                'exec-seg exec-seg-provider' +
                (isProxy ? ' is-proxy' : '') +
                (forkArmed ? ' is-armed' : '')
              }
            >
              {forkArmed && <Icon name="gitBranch" size={12} />}
              {isProxy && !forkArmed && <span className="ctrl-dot is-proxy" aria-hidden="true" />}
              <span className="exec-provider-name">
                {forkArmed ? `Fork → ${providerShort}` : providerShort}
              </span>
            </span>
          </>
        )}

        {(modelLabel || (modelConfigurable && !modelDisabled)) && (
          <>
            <span className="exec-dot-sep" aria-hidden="true">
              ·
            </span>
            <span className="exec-seg exec-seg-model">
              <span className="exec-model-name">
                {modelLabel ?? (isEn ? 'Default Model' : '默认模型')}
              </span>
              {effortLabel && <span className="exec-effort-tag">{effortLabel}</span>}
            </span>
          </>
        )}

        {permissionLabel && (
          <>
            <span className="exec-dot-sep" aria-hidden="true">
              ·
            </span>
            <span
              className={'exec-seg exec-seg-perm' + (isElevatedPermission ? ' is-elevated' : '')}
            >
              <Icon name="shield" size={12} />
              <span>{permissionLabel}</span>
            </span>
          </>
        )}

        <Icon name="chevronDown" size={12} />
      </button>

      {panelOpen && (
        <FloatingPortal
          root={refs.domReference.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined}
        >
          <FloatingFocusManager context={context} modal={false} initialFocus={-1}>
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className={`exec-panel cols-${columnCount}`}
              data-testid="execution-panel"
              {...getFloatingProps({ 'aria-label': '运行配置' })}
            >
              <ExecutionPanelHeader
                isEn={isEn}
                mode={mode}
                showLastUsed={showLastUsed}
                lastReplyModel={lastReplyModel}
                folderName={folderName}
                hasAnyOverride={hasAnyOverride}
                catalog={modelCatalog}
                reset={() => {
                  if (modelValue) onChangeModel?.(undefined);
                  if (permissionMode) onChangePermission?.(undefined);
                }}
                close={() => setOpen(false)}
              />
              {!!modelCatalog.refreshError && (
                <p className="exec-state is-error" role="alert">
                  {problem(modelCatalog.refreshError)}
                </p>
              )}
              {mode === 'create' && presets && (
                <ExecutionPresetsBar
                  {...presets}
                  apply={async (preset) => {
                    const applied = await presets.apply(preset);
                    if (applied) setOpen(false);
                    return applied;
                  }}
                />
              )}
              {mode === 'session' && (
                <ExecutionPanelPresets
                  client={client}
                  current={{
                    agent,
                    agentLabel,
                    providerId,
                    providerLabel: providerId === nativeProviderId ? undefined : providerShort,
                    model: modelId,
                    modelLabel: selectedModel?.name,
                    effort,
                    permissionMode: effectivePermissionId,
                  }}
                  configurable={modelConfigurable && !modelDisabled && !forkArmed}
                  canModel={canSelectModel}
                  canEffort={canSelectEffort}
                  modes={permissionsQuery.data}
                  changeModel={onChangeModel}
                  changePermission={onChangePermission}
                  close={() => setOpen(false)}
                />
              )}

              {columnCount > 1 && (
                <ExecutionPanelTabs
                  selected={mobileTab}
                  select={setMobileTab}
                  runtime={showRuntimeCol}
                  model={showMiddleCol}
                  permission={showRightCol}
                  switchablePermission={hasSwitchablePermissions}
                  provider={showProviderSection}
                  effort={canSelectEffort}
                />
              )}

              <div className={`exec-panel-grid cols-${columnCount}`}>
                {/* Column 1: Agent Runtime */}
                {showRuntimeCol && (
                  <section
                    className={'exec-col' + (mobileTab === 'runtime' ? ' is-tab-active' : '')}
                    aria-label="Agent 运行时"
                  >
                    <div className="exec-col-title">
                      <span>Runtime</span>
                      {mode === 'session' && (
                        <small title={deviceLabel ? `在 ${deviceLabel} 新建` : '切换将新建会话'}>
                          {deviceLabel ?? '切换新建'}
                        </small>
                      )}
                    </div>
                    <div className="exec-col-scroll" role="radiogroup" aria-label="Agent">
                      {runtimeChoices.map((rt) => {
                        const active = rt.id === agent;
                        return (
                          <button
                            key={rt.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            data-testid={`exec-runtime-${rt.id}`}
                            className={'exec-item' + (active ? ' is-active' : '')}
                            onClick={() => {
                              if (mode === 'session') {
                                setOpen(false);
                                if (!active) onSelectRuntime?.(rt.id);
                              } else {
                                onSelectRuntime?.(rt.id);
                              }
                            }}
                          >
                            <span className="exec-item-lead">
                              <AgentLogo agent={rt.id} label={rt.label} size="sm" decorative />
                              <span className="exec-item-copy">
                                <span className="exec-item-row">
                                  <strong>{rt.label}</strong>
                                </span>
                                <small>
                                  {rt.supportedWireApis?.length ? '原生 · 代理' : '原生模式'}
                                </small>
                              </span>
                            </span>
                            {active && <Icon name="check" size={14} />}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* Column 2: Provider -> Model Cascade */}
                {showMiddleCol && (
                  <section
                    className={'exec-col' + (mobileTab === 'model' ? ' is-tab-active' : '')}
                    aria-label="模型通道与模型"
                  >
                    {showProviderSection && (
                      <ExecutionPanelProviders
                        mode={mode}
                        providers={providers}
                        providerId={providerId}
                        currentProviderId={currentProviderId}
                        forkArmed={forkArmed}
                        isEn={isEn}
                        onSelectProvider={onSelectProvider}
                        onManageProviders={deviceId ? undefined : onManageProviders}
                        close={() => setOpen(false)}
                      />
                    )}

                    {showModelSection && (
                      <ExecutionPanelModels
                        needsCwd={needsCwd}
                        showProviderSection={showProviderSection}
                        proxyActive={proxyActive}
                        modelDisabled={modelDisabled}
                        modelConfigurable={modelConfigurable}
                        canSelectModel={canSelectModel}
                        lastReplyModel={lastReplyModel}
                        modelCatalog={modelCatalog}
                        models={models}
                        modelValue={modelValue}
                        selectedModel={selectedModel}
                        search={search}
                        setSearch={setSearch}
                        onChangeModel={onChangeModel}
                      />
                    )}
                  </section>
                )}

                {/* Column 3: Effort + Permission Mode */}
                {showRightCol && (
                  <section
                    className={'exec-col' + (mobileTab === 'permission' ? ' is-tab-active' : '')}
                    aria-label="思考深度与权限模式"
                  >
                    {canSelectEffort && (
                      <div className="exec-block">
                        <div className="exec-col-title">
                          <span>思考深度</span>
                        </div>
                        {!selectedModel ? (
                          <p className="exec-state">
                            {canSelectModel
                              ? '选择模型后查看可用深度。'
                              : '当前模型没有报告可用深度。'}
                          </p>
                        ) : !selectedModel.efforts.length ? (
                          <p className="exec-state">该模型没有可选的思考深度。</p>
                        ) : (
                          <div className="exec-effort-pills" role="group" aria-label="思考深度">
                            <button
                              type="button"
                              aria-pressed={!modelValue?.effort}
                              className={'exec-pill' + (!modelValue?.effort ? ' is-active' : '')}
                              onClick={() =>
                                onChangeModel?.(
                                  modelValue?.model ? { model: modelValue.model } : undefined,
                                )
                              }
                            >
                              {inheritedEffort
                                ? `默认 (${effortNames[inheritedEffort] ?? inheritedEffort})`
                                : '默认'}
                            </button>
                            {selectedModel.efforts.map((opt) => {
                              const active = modelValue?.effort === opt.id;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  aria-pressed={active}
                                  title={opt.description || undefined}
                                  className={'exec-pill' + (active ? ' is-active' : '')}
                                  onClick={() =>
                                    onChangeModel?.({
                                      ...(modelValue?.model && { model: modelValue.model }),
                                      effort: opt.id,
                                    })
                                  }
                                >
                                  {effortNames[opt.id] ?? opt.id}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {showPermissions && (
                      <div
                        className={
                          'exec-block exec-block-grow' + (canSelectEffort ? ' has-divider' : '')
                        }
                      >
                        <div className="exec-col-title">
                          <span>{isEn ? 'Permission' : '权限模式'}</span>
                        </div>
                        <PermissionModeMenu
                          modes={permissionsQuery.data}
                          isPending={permissionsQuery.isPending}
                          error={permissionsQuery.error}
                          agent={agent}
                          permissionMode={permissionMode}
                          effectivePermissionId={effectivePermissionId}
                          onSelect={onChangePermission}
                        />
                      </div>
                    )}
                  </section>
                )}
              </div>
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}
