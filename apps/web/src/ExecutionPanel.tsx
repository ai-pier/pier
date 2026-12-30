import { memo, useEffect, useState } from 'react';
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
import { effectiveStagedSettings } from '@ai-pier/core/reply-settings-projection';
import type { PierClient } from '@ai-pier/sdk';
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
import {
  effortNames,
  effortNamesEn,
  formatServiceTierName,
  formatServiceTierShortName,
  resolveCatalogEffortState,
  resolveCatalogServiceTierState,
  sanitizeModelSettingsForCatalog,
} from './execution-labels.ts';
import { type RuntimeChoice } from './execution-preset-selection.ts';
import { ExecutionPresetsBar, type PresetControls } from './ExecutionPresetsBar.tsx';
import { ExecutionPanelPresets } from './ExecutionPanelPresets.tsx';
import { ExecutionPanelModels } from './ExecutionPanelModels.tsx';
import { ExecutionPanelEffort } from './ExecutionPanelEffort.tsx';
import { ExecutionPanelServiceTier } from './ExecutionPanelServiceTier.tsx';
import { ExecutionPanelProviders } from './ExecutionPanelProviders.tsx';
import { ExecutionPanelHeader } from './ExecutionPanelHeader.tsx';
import { ExecutionPanelRuntime } from './ExecutionPanelRuntime.tsx';
import { ExecutionPanelTrigger } from './ExecutionPanelTrigger.tsx';

export type { RuntimeChoice } from './execution-preset-selection.ts';

import { ExecutionPanelTabs, type MobileTab } from './ExecutionPanelTabs.tsx';

export const ExecutionPanel = memo(function ExecutionPanel({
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
  useCreateModels = false,
  providerDefaultModel,
  onChangeModel,
  showPermissions = true,
  permissionMode,
  onChangePermission,
  disabled = false,
  placement = 'top-start',
  testId = 'execution-panel-trigger',
  presets,
  runningTurnNotice,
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
  useCreateModels?: boolean;
  providerDefaultModel?: string;
  onChangeModel?(settings?: ReplySettings): void;
  showPermissions?: boolean;
  permissionMode?: string;
  onChangePermission?(mode?: string): void;
  disabled?: boolean;
  placement?: 'top-start' | 'bottom-start';
  testId?: string;
  presets?: PresetControls;
  runningTurnNotice?: string;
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
    {
      client,
      deviceId,
      agent,
      providerId,
      sessionId: useCreateModels ? undefined : sessionId,
      cwd,
      proxy: proxyActive,
    },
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
  const models = catalogData?.models ?? [];
  const selection = modelCurrent ?? catalogData?.current;
  const effectiveModelValue = modelConfigurable && !modelDisabled ? modelValue : undefined;
  const nativeModel = selection?.model ?? providerDefaultModel;
  const nativeEffort = selection?.effort;
  const nativeServiceTier = selection?.serviceTier;
  const modelId = effectiveModelValue?.model ?? nativeModel;
  const defaultCatalogModel = models.find((m) => m.isDefault);
  const selectedModel =
    findReplyModel(models, modelId) ?? (isProxy || proxyActive ? defaultCatalogModel : undefined);
  const implicitDefaultModelId =
    !modelId && (isProxy || proxyActive) ? selectedModel?.id : undefined;
  const showLastUsed =
    !effectiveModelValue && !modelCurrent?.model && !providerDefaultModel && !!lastReplyModel;
  const visibleModelId = showLastUsed ? lastReplyModel : (modelId ?? implicitDefaultModelId);
  const modelLabel =
    findReplyModel(models, visibleModelId)?.name ??
    (presets?.current.model === visibleModelId ? presets?.current.modelLabel : undefined) ??
    (visibleModelId === 'default' ? '默认模型' : visibleModelId);
  const { canSelectEffort, inheritedEffort, effort } = resolveCatalogEffortState({
    configurable: modelConfigurable,
    disabled: modelDisabled,
    isProxy: isProxy || proxyActive,
    catalog: catalogData,
    selectedModel,
    explicitModel: effectiveModelValue?.model,
    explicitEffort: effectiveModelValue?.effort,
    nativeEffort,
    showLastUsed,
  });
  const { canSelectServiceTier, inheritedServiceTier, serviceTier } =
    resolveCatalogServiceTierState({
      configurable: modelConfigurable,
      disabled: modelDisabled,
      isProxy: isProxy || proxyActive,
      catalog: catalogData,
      selectedModel,
      explicitModel: effectiveModelValue?.model,
      explicitServiceTier: effectiveModelValue?.serviceTier,
      nativeServiceTier,
      showLastUsed,
    });
  useEffect(() => {
    if (!catalogData || !modelCatalog.isLiveData || !onChangeModel) return;
    const isProxyMode = isProxy || proxyActive;
    if (
      mode === 'create' &&
      !isProxyMode &&
      catalogData.models.length > 0 &&
      modelValue?.model &&
      !selectedModel
    ) {
      const fallbackModel = findReplyModel(
        catalogData.models,
        catalogData.current?.model ?? catalogData.models.find((m) => m.isDefault)?.id,
      );
      const next = sanitizeModelSettingsForCatalog({
        catalog: catalogData,
        isProxy: false,
        selectedModel: fallbackModel,
        value:
          modelValue.effort || modelValue.serviceTier
            ? {
                ...(modelValue.effort && { effort: modelValue.effort }),
                ...(modelValue.serviceTier && { serviceTier: modelValue.serviceTier }),
              }
            : undefined,
      });
      onChangeModel(next);
      return;
    }
    if (!modelValue?.effort && !modelValue?.serviceTier) return;
    const sanitized = sanitizeModelSettingsForCatalog({
      catalog: catalogData,
      isProxy: isProxyMode,
      selectedModel,
      value: modelValue,
    });
    if (
      sanitized?.effort !== modelValue.effort ||
      sanitized?.serviceTier !== modelValue.serviceTier
    ) {
      onChangeModel(sanitized);
    }
  }, [
    catalogData,
    modelCatalog.isLiveData,
    isProxy,
    proxyActive,
    mode,
    selectedModel,
    modelValue,
    onChangeModel,
  ]);
  const { isEn } = useLocale();
  const effortMap = isEn ? effortNamesEn : effortNames;
  const effortLabel = effort ? (effortMap[effort] ?? effort) : undefined;
  const serviceTierLabel = serviceTier
    ? formatServiceTierName(serviceTier, selectedModel?.serviceTiers, isEn)
    : undefined;
  const serviceTierShortLabel = serviceTier
    ? formatServiceTierShortName(serviceTier, selectedModel?.serviceTiers, isEn)
    : undefined;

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
    !!effectiveModelValue ||
    !!providerDefaultModel;
  const showMiddleCol = showProviderSection || showModelSection;
  const showRightCol = showPermissions || canSelectEffort || canSelectServiceTier;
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
  const projectedOverride = effectiveStagedSettings(
    { ...(effectiveModelValue ?? {}), ...(permissionMode ? { permissionMode } : {}) },
    selection,
  );
  const hasAnyOverride = Boolean(projectedOverride);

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
        : `${modelLabel}${effortLabel ? ` · ${effortLabel}` : ''}${serviceTierLabel ? ` · ${serviceTierLabel}` : ''}`
      : '',
    permissionLabel ? `权限：${permissionLabel}` : '',
  ].filter(Boolean);

  return (
    <>
      <ExecutionPanelTrigger
        buttonRef={refs.setReference}
        testId={testId}
        panelOpen={panelOpen}
        isProxy={isProxy}
        showProviderSection={showProviderSection}
        forkArmed={forkArmed}
        canOpen={canOpen}
        mode={mode}
        agent={agent}
        agentLabel={agentLabel}
        runtimeLabel={runtimeLabel}
        providerShort={providerShort}
        modelLabel={modelLabel}
        modelConfigurable={modelConfigurable}
        modelDisabled={modelDisabled}
        effortLabel={effortLabel}
        serviceTierLabel={serviceTierShortLabel}
        permissionLabel={permissionLabel}
        isElevatedPermission={isElevatedPermission}
        isEn={isEn}
        referenceProps={getReferenceProps({
          'aria-label': '运行配置',
          onMouseEnter: modelCatalog.prefetch,
          onFocus: modelCatalog.prefetch,
          title: summaryTooltipParts.join(' · '),
        })}
      />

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
                  if (effectiveModelValue) onChangeModel?.(undefined);
                  if (permissionMode) onChangePermission?.(undefined);
                }}
                close={() => setOpen(false)}
              />
              {runningTurnNotice && (
                <p
                  className="exec-running-notice"
                  role="status"
                  data-testid="exec-running-staged-notice"
                >
                  {runningTurnNotice}
                </p>
              )}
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
                  serviceTier={canSelectServiceTier}
                />
              )}

              <div className={`exec-panel-grid cols-${columnCount}`}>
                {/* Column 1: Agent Runtime */}
                {showRuntimeCol && (
                  <ExecutionPanelRuntime
                    activeTab={mobileTab === 'runtime'}
                    mode={mode}
                    deviceLabel={deviceLabel}
                    agent={agent}
                    runtimeChoices={runtimeChoices}
                    onSelectRuntime={onSelectRuntime}
                    close={() => setOpen(false)}
                  />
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
                        modelValue={effectiveModelValue}
                        selectedModel={selectedModel}
                        search={search}
                        setSearch={setSearch}
                        onChangeModel={onChangeModel}
                      />
                    )}
                  </section>
                )}

                {/* Column 3: Effort + Speed / Service Tier + Permission Mode */}
                {showRightCol && (
                  <section
                    className={'exec-col' + (mobileTab === 'permission' ? ' is-tab-active' : '')}
                    aria-label="思考深度、速度与权限模式"
                  >
                    {canSelectEffort && (
                      <ExecutionPanelEffort
                        canSelectModel={canSelectModel}
                        selectedModel={selectedModel}
                        modelValue={effectiveModelValue}
                        inheritedEffort={inheritedEffort}
                        implicitDefaultModelId={implicitDefaultModelId}
                        onChangeModel={onChangeModel}
                      />
                    )}

                    {canSelectServiceTier && (
                      <ExecutionPanelServiceTier
                        selectedModel={selectedModel}
                        modelValue={effectiveModelValue}
                        inheritedServiceTier={inheritedServiceTier}
                        implicitDefaultModelId={implicitDefaultModelId}
                        hasDivider={canSelectEffort}
                        onChangeModel={onChangeModel}
                      />
                    )}

                    {showPermissions && (
                      <div
                        className={
                          'exec-block exec-block-grow' +
                          (canSelectEffort || canSelectServiceTier ? ' has-divider' : '')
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
});
