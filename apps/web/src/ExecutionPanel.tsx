import { useRef, useState } from 'react';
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
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { useLocale } from './i18n.tsx';
import { pierKeys } from './pier-cache.ts';
import { agentName, problem } from './environment.ts';

export interface RuntimeChoice {
  id: Agent;
  label: string;
  canCreate?: boolean;
  supportedWireApis?: readonly string[];
}

const effortNamesEn: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
};

const knownPermissionLabelsEn: Record<string, string> = {
  dontAsk: 'Auto Deny',
  acceptEdits: 'Auto-Accept Edits',
  'accept-edits': 'Auto-Accept Edits',
  auto: 'Auto Mode',
  default: 'Default',
  plan: 'Plan Mode',
  bypassPermissions: 'Full Access',
  'full-access': 'Full Access',
  'ask-user': 'Ask Approval',
  'auto-review': 'Auto Review',
};

const effortNames: Record<string, string> = {
  none: '无',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '超高',
};

const knownPermissionLabels: Record<string, string> = {
  dontAsk: '自动拒绝',
  acceptEdits: '自动接受编辑',
  'accept-edits': '自动接受编辑',
  auto: '自动模式',
  default: '默认（请求批准）',
  plan: '计划模式',
  bypassPermissions: '完全访问',
  'full-access': '完全访问',
  'ask-user': '请求批准',
  'auto-review': '帮我批准',
};

function wireLabel(wireApi?: string) {
  if (wireApi === 'openai-responses') return 'Responses';
  if (wireApi === 'anthropic-messages') return 'Messages';
  if (wireApi === 'openai-chat' || wireApi === 'openai-chat-completions') return 'Chat';
  return wireApi ?? '';
}

function hostFromUrl(baseUrl?: string) {
  if (!baseUrl) return '';
  try {
    const parsed = new URL(baseUrl);
    return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '');
  } catch {
    return baseUrl;
  }
}

type MobileTab = 'runtime' | 'model' | 'permission';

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
}) {
  const cache = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [mobileTab, setMobileTab] = useState<MobileTab>('model');
  const searchInput = useRef<HTMLInputElement>(null);
  const modelList = useRef<HTMLDivElement>(null);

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

  const canQueryModels =
    open &&
    !disabled &&
    !modelDisabled &&
    modelConfigurable &&
    !!agent &&
    (proxyActive || !!sessionId || !!cwd?.trim());

  const modelCatalog = useQuery({
    queryKey: proxyActive
      ? ['provider-models', deviceId ?? '', providerId]
      : sessionId
        ? [...pierKeys.session(sessionId), 'models']
        : ['create-models', deviceId ?? '', agent, cwd ?? ''],
    queryFn: ({ signal }) =>
      proxyActive
        ? client.providerModels(providerId, { deviceId, signal })
        : sessionId
          ? client.replyModels(sessionId, { signal })
          : client.createModels(agent, cwd ?? '', { deviceId, signal }),
    enabled: canQueryModels,
    staleTime: 30_000,
    retry: false,
  });

  const permissionsQuery = useQuery({
    queryKey: ['permission-modes', deviceId ?? '', agent, sessionId],
    queryFn: ({ signal }) =>
      sessionId
        ? client.sessionPermissionModes(sessionId, { signal })
        : client.permissionModes(agent, { deviceId, signal }),
    enabled: showPermissions && !disabled && !!agent,
    staleTime: 60_000,
    retry: false,
  });

  const catalogData = modelCatalog.data;
  const canSelectModel =
    modelConfigurable && !modelDisabled && catalogData?.controls?.model !== false;
  const canSelectEffort =
    modelConfigurable && !modelDisabled && !proxyActive && catalogData?.controls?.effort !== false;
  const models = catalogData?.models ?? [];
  const nativeModel = modelCurrent?.model ?? catalogData?.current?.model ?? providerDefaultModel;
  const nativeEffort = modelCurrent?.effort ?? catalogData?.current?.effort;
  const modelId = modelValue?.model ?? nativeModel;
  const selectedModel = findReplyModel(models, modelId);
  const showLastUsed =
    !modelValue && !modelCurrent?.model && !providerDefaultModel && !!lastReplyModel;
  const visibleModelId = showLastUsed ? lastReplyModel : modelId;
  const modelLabel =
    findReplyModel(models, visibleModelId)?.name ??
    (visibleModelId === 'default' ? '默认模型' : visibleModelId);
  const inheritedEffort = modelValue?.model ? selectedModel?.defaultEffort : nativeEffort;
  const effort = showLastUsed || proxyActive ? undefined : (modelValue?.effort ?? inheritedEffort);
  const { isEn } = useLocale();
  const effortMap = isEn ? effortNamesEn : effortNames;
  const permMap = isEn ? knownPermissionLabelsEn : knownPermissionLabels;
  const effortLabel = effort ? (effortMap[effort] ?? effort) : undefined;

  const effectivePermissionId = permissionMode ?? modelCurrent?.permissionMode;
  const selectedPermission = permissionsQuery.data?.find((m) => m.id === effectivePermissionId);
  const defaultPermission = permissionsQuery.data?.find((m) => m.isDefault);
  const permissionLabel = showPermissions
    ? (selectedPermission?.label ??
      (effectivePermissionId
        ? (permMap[effectivePermissionId] ?? effectivePermissionId)
        : (defaultPermission?.label ?? (isEn ? 'Default' : '默认权限'))))
    : undefined;
  const isElevatedPermission =
    effectivePermissionId === 'bypassPermissions' ||
    effectivePermissionId === 'full-access' ||
    (!effectivePermissionId &&
      (defaultPermission?.id === 'bypassPermissions' || defaultPermission?.id === 'full-access'));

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
    useDismiss(context),
    useRole(context, { role: 'dialog' }),
  ]);

  const filter = search.trim().toLocaleLowerCase();
  const matchedModels = models.filter((model) =>
    [model.name, model.id, ...(model.aliases ?? [])].some((part) =>
      part.toLocaleLowerCase().includes(filter),
    ),
  );
  const exactManualMatch =
    !!search.trim() &&
    models.some((model) => model.id.toLocaleLowerCase() === search.trim().toLocaleLowerCase());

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
          title: summaryTooltipParts.join(' · '),
        })}
      >
        <span className="exec-seg exec-seg-runtime">
          {agent && <AgentLogo agent={agent} label={agentLabel} size="sm" decorative />}
          <span>{runtimeLabel}</span>
        </span>

        {showProviderSection && (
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
              <div className="exec-panel-head">
                <div className="exec-panel-head-copy">
                  <strong>{isEn ? 'Execution Settings' : '运行配置'}</strong>
                  {showLastUsed && (
                    <span className="exec-panel-sub">
                      {isEn
                        ? `Last used · ${lastReplyModel}`
                        : `上次使用的模型 · ${lastReplyModel}`}
                    </span>
                  )}
                  {!showLastUsed && folderName && (
                    <span className="exec-panel-sub">
                      <Icon name="folder" size={11} />
                      <span>{folderName}</span>
                    </span>
                  )}
                </div>
                <div className="exec-panel-head-actions">
                  {hasAnyOverride && (
                    <button
                      type="button"
                      className="exec-reset-btn"
                      onClick={() => {
                        if (modelValue) onChangeModel?.(undefined);
                        if (permissionMode) onChangePermission?.(undefined);
                      }}
                    >
                      {mode === 'session'
                        ? isEn
                          ? 'Reset to session defaults'
                          : '恢复沿用会话设置'
                        : isEn
                          ? 'Reset to native defaults'
                          : '恢复沿用原生设置'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="exec-done-btn"
                    aria-label={isEn ? 'Done' : '完成配置'}
                    onClick={() => setOpen(false)}
                  >
                    {isEn ? 'Done' : '完成'}
                  </button>
                </div>
              </div>

              {columnCount > 1 && (
                <div className="exec-mobile-tabs" role="tablist" aria-label="配置分区">
                  {showRuntimeCol && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mobileTab === 'runtime'}
                      onClick={() => setMobileTab('runtime')}
                    >
                      运行时
                    </button>
                  )}
                  {showMiddleCol && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mobileTab === 'model'}
                      onClick={() => setMobileTab('model')}
                    >
                      {showProviderSection ? '通道与模型' : '模型'}
                    </button>
                  )}
                  {showRightCol && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mobileTab === 'permission'}
                      onClick={() => setMobileTab('permission')}
                    >
                      {canSelectEffort ? '深度与权限' : '权限模式'}
                    </button>
                  )}
                </div>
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
                      <div className="exec-block">
                        <div className="exec-col-title">
                          <span>模型通道</span>
                          {mode === 'session' && <small>切换会 Fork 新会话</small>}
                          {onManageProviders && !deviceId && (
                            <button
                              type="button"
                              className="exec-inline-action"
                              data-testid="exec-manage-providers"
                              onClick={() => {
                                setOpen(false);
                                onManageProviders();
                              }}
                            >
                              管理
                            </button>
                          )}
                        </div>
                        <div
                          className="exec-provider-list"
                          role="radiogroup"
                          aria-label="模型通道选项"
                        >
                          {(() => {
                            const hasProxyDefault = providers.some(
                              (p) => p.mode === 'proxy' && p.isDefault,
                            );
                            const orderedProviders = hasProxyDefault
                              ? [
                                  ...providers.filter((p) => p.mode === 'proxy' && p.isDefault),
                                  ...providers.filter((p) => p.mode === 'native'),
                                  ...providers.filter((p) => p.mode === 'proxy' && !p.isDefault),
                                ]
                              : providers;
                            return orderedProviders.map((profile) => {
                              const checked = providerId === profile.id;
                              const isCurrent = currentProviderId === profile.id;
                              const isProxyProfile = profile.mode === 'proxy';
                              return (
                                <button
                                  key={profile.id}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={checked}
                                  data-testid={`provider-option-${profile.id}`}
                                  className={'exec-item is-compact' + (checked ? ' is-active' : '')}
                                  onClick={() => {
                                    if (mode === 'session') setOpen(false);
                                    onSelectProvider?.(profile);
                                  }}
                                >
                                  <span className="exec-item-copy">
                                    <span className="exec-item-row">
                                      {isProxyProfile && (
                                        <span className="ctrl-dot is-proxy" aria-hidden="true" />
                                      )}
                                      <strong>
                                        {isProxyProfile
                                          ? profile.label
                                          : hasProxyDefault
                                            ? isEn
                                              ? 'Native'
                                              : '原生'
                                            : isEn
                                              ? 'Native (Default)'
                                              : '原生（默认）'}
                                      </strong>
                                      {isProxyProfile && profile.isDefault && (
                                        <span
                                          className="ctrl-micro-tag is-default"
                                          data-testid={`exec-provider-default-${profile.id}`}
                                        >
                                          {isEn ? 'Default' : '默认'}
                                        </span>
                                      )}
                                      {profile.wireApi && (
                                        <span className="ctrl-micro-tag">
                                          {wireLabel(profile.wireApi)}
                                        </span>
                                      )}
                                      {isCurrent && forkArmed && (
                                        <span className="ctrl-micro-tag">原会话</span>
                                      )}
                                    </span>
                                    {isProxyProfile && profile.baseUrl && (
                                      <small className="ctrl-mono-sub">
                                        {hostFromUrl(profile.baseUrl)}
                                      </small>
                                    )}
                                  </span>
                                  {checked && <Icon name="check" size={14} />}
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </div>
                    )}

                    {showModelSection && (
                      <div
                        className={
                          'exec-block exec-block-grow' + (showProviderSection ? ' has-divider' : '')
                        }
                      >
                        <div className="exec-col-title">
                          <span>
                            {proxyActive
                              ? `上游模型${modelCatalog.isFetching ? '…' : models.length ? ` (${models.length})` : ''}`
                              : '模型'}
                          </span>
                          <span className="exec-col-actions">
                            {proxyActive && (
                              <button
                                type="button"
                                className="exec-inline-action"
                                disabled={modelCatalog.isFetching}
                                onClick={() => {
                                  void cache.fetchQuery({
                                    queryKey: ['provider-models', deviceId ?? '', providerId],
                                    queryFn: ({ signal }) =>
                                      client.providerModels(providerId, {
                                        deviceId,
                                        refresh: true,
                                        signal,
                                      }),
                                  });
                                }}
                              >
                                刷新
                              </button>
                            )}
                            {modelValue && (
                              <button
                                type="button"
                                className="exec-inline-action"
                                onClick={() => onChangeModel?.(undefined)}
                              >
                                还原
                              </button>
                            )}
                          </span>
                        </div>

                        {modelDisabled ? (
                          <p className="exec-state">会话使用中，恢复后可切换模型。</p>
                        ) : !modelConfigurable ? (
                          <p className="exec-state">
                            {lastReplyModel
                              ? `由原生客户端管理（上次使用 ${lastReplyModel}）`
                              : '由原生客户端管理模型。'}
                          </p>
                        ) : mode === 'create' && !proxyActive && !cwd?.trim() ? (
                          <p className="exec-state">填写工作目录后读取可用模型。</p>
                        ) : (
                          <>
                            {canSelectModel && (
                              <label className="reply-model-search exec-search">
                                <Icon name="search" size={14} />
                                <input
                                  ref={searchInput}
                                  type="search"
                                  aria-label="搜索模型"
                                  placeholder={proxyActive ? '搜索或输入模型 ID…' : '搜索模型…'}
                                  value={search}
                                  onChange={(event) => setSearch(event.target.value)}
                                  onKeyDown={(event) => {
                                    if (event.key === 'ArrowDown') {
                                      const row = modelList.current?.querySelector('button');
                                      if (row) {
                                        event.preventDefault();
                                        row.focus();
                                      }
                                    } else if (
                                      event.key === 'Enter' &&
                                      proxyActive &&
                                      search.trim() &&
                                      !exactManualMatch
                                    ) {
                                      event.preventDefault();
                                      onChangeModel?.({ model: search.trim() });
                                    }
                                  }}
                                />
                              </label>
                            )}

                            {modelCatalog.isPending ? (
                              <p className="exec-state" role="status">
                                正在读取可用模型…
                              </p>
                            ) : modelCatalog.error && !proxyActive ? (
                              <p className="exec-state is-error" role="alert">
                                {problem(modelCatalog.error)}
                              </p>
                            ) : !canSelectModel ? (
                              <p className="exec-state">由原生客户端管理模型。</p>
                            ) : (
                              <div
                                className="exec-col-scroll"
                                role="group"
                                aria-label="可用模型"
                                ref={modelList}
                              >
                                {proxyActive && search.trim() && !exactManualMatch && (
                                  <button
                                    type="button"
                                    className="exec-item is-compact is-manual"
                                    onClick={() => onChangeModel?.({ model: search.trim() })}
                                  >
                                    <span>使用自定义模型：{search.trim()}</span>
                                    <Icon name="arrowRight" size={13} />
                                  </button>
                                )}
                                {matchedModels.length === 0 && !proxyActive && (
                                  <p className="exec-state">
                                    {filter ? '没有匹配的模型' : '原生客户端没有返回可选模型'}
                                  </p>
                                )}
                                {matchedModels.length === 0 && proxyActive && !search.trim() && (
                                  <p className="exec-state">
                                    {modelCatalog.error
                                      ? problem(modelCatalog.error)
                                      : '上游未返回模型，可输入模型 ID 回车'}
                                  </p>
                                )}
                                {matchedModels.map((model) => {
                                  const pressed =
                                    selectedModel?.id === model.id ||
                                    (!selectedModel && modelValue?.model === model.id);
                                  return (
                                    <button
                                      key={model.id}
                                      type="button"
                                      aria-pressed={pressed}
                                      className={
                                        'exec-item is-compact' + (pressed ? ' is-active' : '')
                                      }
                                      title={model.id}
                                      onClick={() => {
                                        if (modelValue?.model === model.id) return;
                                        onChangeModel?.({ model: model.id });
                                      }}
                                    >
                                      <span className="exec-item-name">{model.name}</span>
                                      {pressed && <Icon name="check" size={14} />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </>
                        )}
                      </div>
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
                          <span>权限模式</span>
                        </div>
                        <div className="exec-col-scroll" role="menu" aria-label="权限模式选项">
                          <button
                            role="menuitemradio"
                            type="button"
                            aria-checked={!permissionMode}
                            className={'exec-item' + (!permissionMode ? ' is-active' : '')}
                            onClick={() => onChangePermission?.(undefined)}
                          >
                            <span className="exec-item-copy">
                              <strong>{agent === 'codex' ? '沿用会话设置' : '沿用默认'}</strong>
                              <small>
                                {defaultPermission?.description ?? '沿用运行时当前的权限设置。'}
                              </small>
                            </span>
                            {!permissionMode && <Icon name="check" size={14} />}
                          </button>
                          {permissionsQuery.data?.map((item) => {
                            const active = permissionMode === item.id;
                            return (
                              <button
                                key={item.id}
                                role="menuitemradio"
                                type="button"
                                aria-checked={active}
                                className={'exec-item' + (active ? ' is-active' : '')}
                                onClick={() => {
                                  if (
                                    item.requiresConfirmation &&
                                    effectivePermissionId !== item.id &&
                                    !window.confirm(
                                      '完全访问允许 Agent 执行操作，无需逐项授权。确认使用？',
                                    )
                                  )
                                    return;
                                  onChangePermission?.(item.id);
                                }}
                              >
                                <span className="exec-item-copy">
                                  <span className="exec-item-row">
                                    <strong>{item.label}</strong>
                                    {item.requiresConfirmation && (
                                      <span className="exec-warn-dot" title="高权限模式" />
                                    )}
                                  </span>
                                  <small>{item.description}</small>
                                </span>
                                {active && <Icon name="check" size={14} />}
                              </button>
                            );
                          })}
                          {permissionsQuery.isPending && (
                            <p className="exec-state" role="status">
                              正在读取权限模式…
                            </p>
                          )}
                          {permissionsQuery.error && (
                            <p className="exec-state is-error" role="alert">
                              {problem(permissionsQuery.error)}
                            </p>
                          )}
                          {permissionsQuery.data?.length === 0 && (
                            <p className="exec-state">此来源由原生客户端管理权限。</p>
                          )}
                        </div>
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
