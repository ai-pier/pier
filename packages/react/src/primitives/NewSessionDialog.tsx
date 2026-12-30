import { useEffect, useMemo, useState } from 'react';
import {
  findReplyModel,
  isPermissionModeWithinCeiling,
  nativeProviderId,
  providerAllowsAgent,
  resolveInheritedPermissionMode,
  type Agent,
  type PermissionMode,
  type ProviderProfile,
  type Receipt,
  type ReplyModels,
  type ReplySettings,
  type RuntimeSource,
  type Session,
} from '@ai-pier/core';
import type { PierClient, WorkspaceDeviceSummary } from '@ai-pier/sdk';
import { PermissionGuardBanner } from '../composer/ComposerControls.tsx';
import {
  compactReplySettings,
  formatEffortLabel,
  formatPermissionLabel,
  requiresPermissionConfirmation,
} from '../composer/headless.ts';
import { PierDirectoryPicker } from './DirectoryPicker.tsx';
import {
  aggregateRecentDirs,
  formatDefaultModelOptionLabel,
  resolveReactNewSessionProxyModel,
} from './new-session-proxy-model.ts';
import { PierSelect } from './PierSelect.tsx';
import {
  formatError,
  formatRuntimeLabel,
  makeUuid,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';
import { useWorkspaceAccess } from './useWorkspaceAccess.ts';

export type PierNewSessionDialogClient = Pick<PierClient, 'create' | 'runtimes' | 'directories'> &
  Partial<
    Pick<
      PierClient,
      | 'createModels'
      | 'permissionModes'
      | 'providers'
      | 'providerModels'
      | 'devices'
      | 'workspaceDevices'
      | 'createWorkspaceSession'
      | 'list'
    >
  >;

export interface PierNewSessionDialogProps extends PierConnectionProps<PierNewSessionDialogClient> {
  /** Whether the dialog is open (default true). */
  open?: boolean;
  /** Render inline as an embedded panel instead of a fixed modal overlay (default false). */
  inline?: boolean;
  /** Pre-selected remote device ID (empty / omitted means local device). */
  initialDeviceId?: string;
  /** Pre-selected runtime agent ID. */
  initialAgent?: Agent;
  /** Pre-filled working directory path. */
  initialCwd?: string;
  /** Pre-filled initial prompt text. */
  initialText?: string;
  /** Preferred permission mode for symmetric cross-runtime inheritance (never silently escalates). */
  preferredPermissionMode?: string;
  /** Optional source session settings to symmetrically inherit provider/model/effort/permissionMode. */
  sourceSettings?: ReplySettings;
  /** Optional source runtime agent paired with `sourceSettings` for symmetric provider/model inheritance. */
  sourceAgent?: Agent;
  /** Optional source device ID paired with `sourceSettings`. */
  sourceDeviceId?: string;
  /** Optional session list used to populate recent directories per device. */
  sessions?: readonly Session[];
  /** Optional opaque plugin metadata forwarded on session creation. */
  pluginData?: Record<string, unknown>;
  /** Optional lineage source session for fork/runtime-switch inheritance. */
  sourceSessionId?: string;
  /** Lineage kind; defaults server-side to fork/switch-runtime when source is set. */
  lineageKind?: 'fork' | 'switch-runtime';
  /** Optional immutable server-enforced permission ceiling for newly created sessions. */
  maxPermissionMode?: string;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Fired with the server receipt once the new session is created. */
  onCreated?: (receipt: Receipt) => void;
  /** Fired when the user closes or cancels the dialog. */
  onClose?: () => void;
  /** Fired on load or creation errors. */
  onError?: (error: Error) => void;
  className?: string;
}

export function PierNewSessionDialog({
  client: givenClient,
  hubOrigin,
  token,
  fetch: customFetch,
  theme,
  open = true,
  inline = false,
  initialDeviceId = '',
  initialAgent = '',
  initialCwd = '',
  initialText = '',
  preferredPermissionMode,
  sourceSettings,
  sourceAgent,
  sourceDeviceId,
  sessions: providedSessions,
  pluginData,
  sourceSessionId,
  lineageKind,
  maxPermissionMode,
  locale = 'zh',
  onCreated,
  onClose,
  onError,
  className,
}: PierNewSessionDialogProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);
  // Device-less local runtime/directory/model routes are admin-only; gate all
  // of them on role discovery while remote deviceId queries stay owner-allowed.
  const access = useWorkspaceAccess(client);

  const [deviceId, setDeviceId] = useState(initialDeviceId);
  const [agent, setAgent] = useState<Agent>(initialAgent);
  const [cwd, setCwd] = useState(initialCwd);
  const [text, setText] = useState(initialText);
  const [providerId, setProviderId] = useState(sourceSettings?.provider ?? nativeProviderId);
  const [providerTouched, setProviderTouched] = useState(Boolean(sourceSettings?.provider));
  const [model, setModel] = useState(sourceSettings?.model ?? '');
  const [effort, setEffort] = useState(sourceSettings?.effort ?? '');
  const [permissionMode, setPermissionMode] = useState<string | undefined>(undefined);
  const [permissionTouched, setPermissionTouched] = useState(false);
  const [pendingPermission, setPendingPermission] = useState<PermissionMode | null>(null);

  const [localDeviceId, setLocalDeviceId] = useState('');
  const [localDeviceName, setLocalDeviceName] = useState('');
  const [remoteDevices, setRemoteDevices] = useState<WorkspaceDeviceSummary[]>([]);
  const [fetchedSessions, setFetchedSessions] = useState<Session[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeSource[]>([]);
  const [providers, setProviders] = useState<ProviderProfile[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ReplyModels | undefined>(undefined);
  const [modelCatalogError, setModelCatalogError] = useState(false);
  const [permissionModes, setPermissionModes] = useState<PermissionMode[]>([]);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [requestId, setRequestId] = useState(() => makeUuid());

  // Close on Escape in modal mode.
  useEffect(() => {
    if (!open || inline || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, inline, onClose, submitting]);

  // Load devices and optional session history when opened.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const signal = controller.signal;

    if (client.devices) {
      void client
        .devices({ signal })
        .then((ws) => {
          if (signal.aborted) return;
          setLocalDeviceId(ws.id);
          setLocalDeviceName(ws.name);
        })
        .catch(() => {});
    }
    if (client.workspaceDevices) {
      void client
        .workspaceDevices({ signal })
        .then((inv) => {
          if (signal.aborted || !inv.changed) return;
          setRemoteDevices(
            inv.devices.filter((d) => d.online && (d.creationAgents?.length ?? 0) > 0),
          );
        })
        .catch(() => {});
    }
    if (!providedSessions && client.list) {
      void client
        .list({ signal })
        .then((res) => {
          if (!signal.aborted) setFetchedSessions(res.sessions);
        })
        .catch(() => {});
    }

    return () => controller.abort();
  }, [open, client, providedSessions]);

  // Populate default local working directory once when opened on local device without initialCwd.
  useEffect(() => {
    if (!open || initialCwd || deviceId || !access.localAdminProbesAllowed) return;
    const controller = new AbortController();
    void client
      .directories({ signal: controller.signal })
      .then((dir) => {
        if (!controller.signal.aborted) {
          setCwd((prev) => prev || dir.current || dir.home || '');
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, client, initialCwd, deviceId, access.localAdminProbesAllowed]);

  const effectiveRemoteDevices = useMemo(
    () => remoteDevices.filter((d) => !localDeviceId || d.id !== localDeviceId),
    [remoteDevices, localDeviceId],
  );
  const selectedRemote = effectiveRemoteDevices.find((d) => d.id === deviceId);

  // Load runtimes and providers for selected device.
  useEffect(() => {
    if (!open) return;
    // Device-less local inventory is admin-only; a remote deviceId is checked
    // by the server's per-device owner contract and stays allowed.
    if (!deviceId && !access.localAdminProbesAllowed) {
      setRuntimes([]);
      setProviders([]);
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;

    void client
      .runtimes({ deviceId: deviceId || undefined, signal })
      .then((list) => {
        if (signal.aborted) return;
        const creatable = list.filter((rt) => rt.canCreate);
        setRuntimes(creatable);
        setAgent((prev) => {
          if (prev && creatable.some((rt) => rt.id === prev)) return prev;
          if (sourceAgent && creatable.some((rt) => rt.id === sourceAgent)) return sourceAgent;
          return creatable[0]?.id ?? prev;
        });
      })
      .catch(() => {
        if (signal.aborted) return;
        if (selectedRemote?.creationAgents?.length) {
          const fallback: RuntimeSource[] = selectedRemote.creationAgents.map((id) => ({
            id,
            label: formatRuntimeLabel(id, selectedRemote.creationAgentLabels?.[id]),
            canCreate: true,
          }));
          setRuntimes(fallback);
          setAgent((prev) =>
            prev && fallback.some((rt) => rt.id === prev) ? prev : fallback[0].id,
          );
        } else {
          setRuntimes([]);
        }
      });

    if (client.providers) {
      void client
        .providers({ deviceId: deviceId || undefined, signal })
        .then((list) => {
          if (!signal.aborted) setProviders(list);
        })
        .catch(() => {
          if (!signal.aborted) setProviders([]);
        });
    }

    return () => controller.abort();
  }, [open, client, deviceId, selectedRemote, sourceAgent, access.localAdminProbesAllowed]);

  const selectedRuntime = runtimes.find((rt) => rt.id === agent);
  const compatibleProviders = useMemo(() => {
    const supportedWireApis = selectedRuntime?.supportedWireApis;
    if (!supportedWireApis?.length) return [];
    return providers.filter(
      (p) =>
        (p.mode === 'native' ||
          (p.wireApi !== undefined && supportedWireApis.includes(p.wireApi))) &&
        providerAllowsAgent(p, agent || undefined),
    );
  }, [providers, selectedRuntime?.supportedWireApis, agent]);

  const defaultCompatibleProvider = useMemo(() => {
    const supportedWireApis = selectedRuntime?.supportedWireApis;
    if (!supportedWireApis?.length) return undefined;
    for (const wireApi of supportedWireApis) {
      const match = compatibleProviders.find(
        (p) => p.mode === 'proxy' && p.wireApi === wireApi && p.isDefault,
      );
      if (match) return match;
    }
    return undefined;
  }, [compatibleProviders, selectedRuntime?.supportedWireApis]);

  const preferredProviderId = providerTouched
    ? providerId
    : (defaultCompatibleProvider?.id ?? nativeProviderId);
  const activeProviderId = compatibleProviders.some((p) => p.id === preferredProviderId)
    ? preferredProviderId
    : (defaultCompatibleProvider?.id ?? nativeProviderId);
  const activeProvider = compatibleProviders.find((p) => p.id === activeProviderId);
  const usingProxy = activeProvider?.mode === 'proxy';

  // Symmetric inheritance: keep source provider/model/effort only when device & runtime match.
  useEffect(() => {
    if (!sourceSettings) return;
    const sameTarget =
      (!sourceAgent || sourceAgent === agent) && (sourceDeviceId ?? '') === (deviceId || '');
    if (!sameTarget) {
      setProviderId(nativeProviderId);
      setProviderTouched(false);
      setModel('');
      setEffort('');
    }
  }, [agent, deviceId, sourceAgent, sourceDeviceId, sourceSettings]);

  // Load models & permission modes for (deviceId, agent, cwd, providerId).
  useEffect(() => {
    if (!open || !agent) return;
    if (!deviceId && !access.localAdminProbesAllowed) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setLoadingOptions(true);
    setModelCatalog(undefined);
    setModelCatalogError(false);

    const modelsPromise: Promise<{ catalog?: ReplyModels; failed: boolean }> = usingProxy
      ? client.providerModels
        ? client
            .providerModels(activeProviderId, { deviceId: deviceId || undefined, signal })
            .then((catalog) => ({ catalog, failed: false }))
            .catch(() => ({ catalog: undefined, failed: true }))
        : Promise.resolve({ catalog: undefined, failed: false })
      : client.createModels && cwd.trim()
        ? client
            .createModels(agent, cwd.trim(), { deviceId: deviceId || undefined, signal })
            .then((catalog) => ({ catalog, failed: false }))
            .catch(() => ({ catalog: undefined, failed: true }))
        : Promise.resolve({ catalog: undefined, failed: false });

    const permsPromise = client.permissionModes
      ? client.permissionModes(agent, { deviceId: deviceId || undefined, signal }).catch(() => [])
      : Promise.resolve([]);

    void Promise.all([modelsPromise, permsPromise])
      .then(([modelResult, perms]) => {
        if (signal.aborted) return;
        setModelCatalog(modelResult.catalog);
        setModelCatalogError(modelResult.failed);
        setPermissionModes(perms);
      })
      .finally(() => {
        if (!signal.aborted) setLoadingOptions(false);
      });

    return () => controller.abort();
  }, [
    open,
    client,
    agent,
    cwd,
    deviceId,
    usingProxy,
    activeProviderId,
    access.localAdminProbesAllowed,
  ]);

  const allowedPermissionModes = useMemo(() => {
    const ceiling = maxPermissionMode?.trim();
    if (!ceiling) return permissionModes;
    return permissionModes.filter((pm) => isPermissionModeWithinCeiling(pm.id, ceiling));
  }, [permissionModes, maxPermissionMode]);

  const inheritedPermissionMode = useMemo(() => {
    const seed = preferredPermissionMode ?? sourceSettings?.permissionMode;
    if (!seed || !allowedPermissionModes.length) return undefined;
    return resolveInheritedPermissionMode(seed, allowedPermissionModes);
  }, [preferredPermissionMode, sourceSettings?.permissionMode, allowedPermissionModes]);

  const effectivePermissionMode = permissionTouched ? permissionMode : inheritedPermissionMode;
  const defaultPermission = allowedPermissionModes.find((m) => m.isDefault);

  const models = modelCatalog?.models ?? [];
  const proxyModelState = resolveReactNewSessionProxyModel({
    usingProxy: Boolean(usingProxy),
    explicitModel: model,
    providerDefaultModel: activeProvider?.defaultModel,
    catalog: modelCatalog,
    loading: loadingOptions,
    loadError: modelCatalogError,
    isEn,
  });
  const effectiveModel = proxyModelState.effectiveModel;
  const activeModel = findReplyModel(models, effectiveModel || modelCatalog?.current?.model);
  const efforts = modelCatalog?.controls?.effort === false ? [] : (activeModel?.efforts ?? []);
  const validEffort = effort && efforts.some((opt) => opt.id === effort) ? effort : undefined;

  const allSessions = providedSessions ?? fetchedSessions;
  const recentDirs = useMemo(
    () => aggregateRecentDirs(allSessions, deviceId),
    [allSessions, deviceId],
  );

  if (!open) return null;

  const canSubmit = Boolean(
    !submitting && agent && cwd.trim() && text.trim() && !proxyModelState.missingModel,
  );

  const handlePermissionChange = (nextId: string) => {
    setRequestId(makeUuid());
    if (!nextId) {
      setPendingPermission(null);
      setPermissionTouched(true);
      setPermissionMode(undefined);
      return;
    }
    const target = allowedPermissionModes.find((m) => m.id === nextId);
    const currentEffective = effectivePermissionMode ?? defaultPermission?.id;
    if (requiresPermissionConfirmation(target, currentEffective)) {
      setPendingPermission(target ?? null);
      return;
    }
    setPendingPermission(null);
    setPermissionTouched(true);
    setPermissionMode(nextId);
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      const explicitNative = !usingProxy && Boolean(defaultCompatibleProvider);
      const settings = compactReplySettings({
        ...(usingProxy
          ? { provider: activeProviderId }
          : explicitNative
            ? { provider: nativeProviderId }
            : {}),
        ...(effectiveModel && { model: effectiveModel }),
        ...(validEffort && { effort: validEffort }),
        ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
      });

      const receipt =
        deviceId && client.createWorkspaceSession
          ? await client.createWorkspaceSession({
              deviceId,
              agent,
              cwd: cwd.trim(),
              text: text.trim(),
              requestId,
              ...(settings && { settings }),
              ...(pluginData && { pluginData }),
              ...(sourceSessionId && { sourceSessionId }),
              ...(lineageKind && { lineageKind }),
            })
          : await client.create(agent, cwd.trim(), text.trim(), requestId, {
              ...(settings && { settings }),
              ...(pluginData && { pluginData }),
              ...(sourceSessionId && { sourceSessionId }),
              ...(lineageKind && { lineageKind }),
              ...(maxPermissionMode?.trim() && { maxPermissionMode: maxPermissionMode.trim() }),
            });

      setText('');
      setRequestId(makeUuid());
      onCreated?.(receipt);
      onClose?.();
    } catch (cause) {
      const err = new Error(formatError(cause, isEn ? 'Failed to create session' : '创建会话失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setSubmitting(false);
    }
  };

  const panel = (
    <section
      data-pier-ui=""
      data-pier-primitive="new-session-dialog"
      data-pier-theme={theme}
      role={inline ? 'region' : 'dialog'}
      aria-modal={inline ? undefined : true}
      aria-label={isEn ? 'New Session' : '新建会话'}
      className={
        (inline ? 'pier-card pier-dialog-inline' : 'pier-dialog-card') +
        (className ? ` ${className}` : '')
      }
    >
      <header className="pier-card-head">
        <div className="pier-card-head-title">
          <h3>{isEn ? 'New Session' : '新建会话'}</h3>
          {inheritedPermissionMode && !permissionTouched && (
            <span className="pier-pill">{isEn ? 'Inherited permission' : '已对称继承权限'}</span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            className="pier-icon-btn"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={submitting}
            onClick={onClose}
          >
            ×
          </button>
        )}
      </header>

      {error && (
        <div className="pier-alert is-danger" role="alert">
          {error}
        </div>
      )}

      <form
        className="pier-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="pier-form-grid">
          {effectiveRemoteDevices.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Device' : '目标设备'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Target device' : '目标设备'}
                title={isEn ? 'Target device' : '选择目标设备'}
                testId="pier-new-session-device"
                locale={locale}
                theme={theme}
                value={deviceId}
                disabled={submitting}
                options={[
                  {
                    value: '',
                    label: localDeviceName
                      ? isEn
                        ? `Local (${localDeviceName})`
                        : `本机（${localDeviceName}）`
                      : isEn
                        ? 'Local device'
                        : '本机',
                  },
                  ...effectiveRemoteDevices.map((dev) => ({
                    value: dev.id,
                    label: dev.name,
                  })),
                ]}
                onChange={(nextDevice) => {
                  setDeviceId(nextDevice);
                  const nextRecent = aggregateRecentDirs(allSessions, nextDevice);
                  setCwd(nextDevice ? (nextRecent[0]?.path ?? '') : initialCwd);
                  setPermissionTouched(false);
                  setPermissionMode(undefined);
                  setPendingPermission(null);
                  setModel('');
                  setEffort('');
                  if (!providerTouched) setProviderId(nativeProviderId);
                  setRequestId(makeUuid());
                }}
              />
            </label>
          )}

          <label className="pier-field">
            <span>{isEn ? 'Runtime' : '运行时'}</span>
            <PierSelect
              ariaLabel={isEn ? 'Runtime' : '运行时'}
              title={isEn ? 'Runtime' : '选择运行时'}
              testId="pier-new-session-agent"
              locale={locale}
              theme={theme}
              value={agent}
              disabled={submitting || runtimes.length === 0}
              placeholder={isEn ? 'No creatable runtimes' : '暂无可创建会话的运行时'}
              options={runtimes.map((rt) => ({
                value: rt.id,
                label: formatRuntimeLabel(rt.id, rt.label),
              }))}
              onChange={(nextAgent) => {
                setAgent(nextAgent);
                setPermissionTouched(false);
                setPermissionMode(undefined);
                setPendingPermission(null);
                setModel('');
                setEffort('');
                if (!providerTouched) setProviderId(nativeProviderId);
                setRequestId(makeUuid());
              }}
            />
          </label>
        </div>

        <div className="pier-field">
          <span>{isEn ? 'Working Directory' : '工作目录'}</span>
          <PierDirectoryPicker
            client={client}
            value={cwd}
            recent={recentDirs}
            isRemote={Boolean(deviceId)}
            disabled={submitting}
            locale={locale}
            onChange={(nextCwd) => {
              setCwd(nextCwd);
              setRequestId(makeUuid());
            }}
          />
        </div>

        <div className="pier-form-grid">
          {compatibleProviders.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Provider' : '模型通道'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Provider' : '模型通道'}
                title={isEn ? 'Provider' : '选择模型通道'}
                testId="pier-new-session-provider"
                locale={locale}
                theme={theme}
                value={activeProviderId}
                disabled={submitting}
                options={compatibleProviders.map((p) => ({
                  value: p.id,
                  label:
                    p.mode === 'native'
                      ? defaultCompatibleProvider
                        ? isEn
                          ? 'Native'
                          : '原生'
                        : isEn
                          ? 'Native (Default)'
                          : '原生（默认）'
                      : p.isDefault
                        ? `${p.label}${isEn ? ' (Default)' : '（默认）'}`
                        : p.label,
                }))}
                onChange={(nextId) => {
                  setProviderId(nextId);
                  setProviderTouched(true);
                  setModel('');
                  setEffort('');
                  setRequestId(makeUuid());
                }}
              />
            </label>
          )}

          {(models.length > 0 || usingProxy) && (
            <label className="pier-field">
              <span>{isEn ? 'Model' : '模型'}</span>
              {models.length > 0 ? (
                <PierSelect
                  ariaLabel={isEn ? 'Model' : '模型'}
                  title={isEn ? 'Model' : '选择模型'}
                  testId="pier-new-session-model"
                  locale={locale}
                  theme={theme}
                  value={model}
                  disabled={submitting || loadingOptions}
                  options={[
                    {
                      value: '',
                      label: formatDefaultModelOptionLabel({
                        usingProxy: Boolean(usingProxy),
                        explicitModel: model,
                        effectiveModel,
                        catalogCurrentModel: modelCatalog?.current?.model,
                        models,
                        isEn,
                      }),
                    },
                    ...models.map((m) => ({
                      value: m.id,
                      label: m.name,
                    })),
                  ]}
                  onChange={(nextModel) => {
                    setModel(nextModel);
                    const nextEntry = findReplyModel(
                      models,
                      nextModel || modelCatalog?.current?.model,
                    );
                    setEffort(
                      !nextEntry?.efforts.length || !effort
                        ? ''
                        : nextEntry.efforts.some((opt) => opt.id === effort)
                          ? effort
                          : (nextEntry.defaultEffort ?? ''),
                    );
                    setRequestId(makeUuid());
                  }}
                />
              ) : (
                <input
                  type="text"
                  className="pier-input"
                  aria-label={isEn ? 'Custom model ID' : '模型 ID'}
                  placeholder={activeProvider?.defaultModel || 'model-id'}
                  value={model}
                  disabled={submitting}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setRequestId(makeUuid());
                  }}
                />
              )}
            </label>
          )}

          {efforts.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Reasoning Effort' : '思考深度'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Reasoning effort' : '思考深度'}
                title={isEn ? 'Reasoning effort' : '选择思考深度'}
                testId="pier-new-session-effort"
                locale={locale}
                theme={theme}
                value={effort}
                disabled={submitting}
                options={[
                  { value: '', label: isEn ? 'Default' : '默认' },
                  ...efforts.map((opt) => ({
                    value: opt.id,
                    label: formatEffortLabel(opt.id, locale),
                  })),
                ]}
                onChange={(nextEffort) => {
                  setEffort(nextEffort);
                  setRequestId(makeUuid());
                }}
              />
            </label>
          )}

          {allowedPermissionModes.length > 0 && (
            <label className="pier-field">
              <span>{isEn ? 'Permission Mode' : '权限模式'}</span>
              <PierSelect
                ariaLabel={isEn ? 'Permission mode' : '权限模式'}
                title={isEn ? 'Permission mode' : '选择权限模式'}
                testId="pier-new-session-permission"
                locale={locale}
                theme={theme}
                value={effectivePermissionMode ?? ''}
                disabled={submitting}
                options={[
                  {
                    value: '',
                    label: defaultPermission
                      ? isEn
                        ? `Default (${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)})`
                        : `默认（${formatPermissionLabel(defaultPermission, defaultPermission.id, locale)}）`
                      : isEn
                        ? 'Runtime default'
                        : '沿用运行时默认',
                  },
                  ...allowedPermissionModes.map((pm) => ({
                    value: pm.id,
                    label: formatPermissionLabel(pm, pm.id, locale),
                    badge: pm.requiresConfirmation ? (isEn ? 'Elevated' : '高权限') : undefined,
                  })),
                ]}
                onChange={(nextMode) => handlePermissionChange(nextMode)}
              />
            </label>
          )}
        </div>

        {proxyModelState.statusMessage && (
          <div
            className={loadingOptions ? 'pier-hint' : 'pier-alert is-danger'}
            role={loadingOptions ? 'status' : 'alert'}
            data-testid="pier-new-session-proxy-model-status"
          >
            {proxyModelState.statusMessage}
          </div>
        )}

        {pendingPermission && (
          <PermissionGuardBanner
            pendingMode={pendingPermission}
            locale={locale}
            onCancel={() => setPendingPermission(null)}
            onConfirm={() => {
              setPermissionTouched(true);
              setPermissionMode(pendingPermission.id);
              setPendingPermission(null);
            }}
          />
        )}

        <label className="pier-field">
          <span>{isEn ? 'Initial Prompt' : '首条消息'}</span>
          <textarea
            className="pier-textarea"
            rows={3}
            data-testid="pier-new-session-prompt"
            placeholder={
              isEn
                ? 'Describe the task to start this session (Cmd/Ctrl + Enter to submit)…'
                : '输入要执行的任务或指令（Cmd/Ctrl + Enter 发送）…'
            }
            value={text}
            disabled={submitting}
            onChange={(e) => {
              setText(e.target.value);
              setRequestId(makeUuid());
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
        </label>

        <footer className="pier-dialog-actions">
          {onClose && (
            <button type="button" className="pier-btn" disabled={submitting} onClick={onClose}>
              {isEn ? 'Cancel' : '取消'}
            </button>
          )}
          <button
            type="submit"
            className="pier-btn is-primary"
            data-testid="pier-new-session-submit"
            disabled={!canSubmit}
          >
            {submitting ? (isEn ? 'Creating…' : '创建中…') : isEn ? 'Create Session' : '创建会话'}
          </button>
        </footer>
      </form>
    </section>
  );

  if (inline) return panel;

  return (
    <div
      data-pier-ui=""
      data-pier-theme={theme}
      className="pier-dialog-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose?.();
      }}
    >
      {panel}
    </div>
  );
}
