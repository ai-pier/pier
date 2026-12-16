import { useEffect, useMemo, useState } from 'react';
import {
  findReplyModel,
  nativeProviderId,
  type Detail,
  type PermissionMode,
  type ProviderProfile,
  type Receipt,
  type ReplyModels,
  type RuntimeSource,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { PermissionGuardBanner } from '../composer/ComposerControls.tsx';
import {
  compactReplySettings,
  formatEffortLabel,
  formatPermissionLabel,
  requiresPermissionConfirmation,
} from '../composer/headless.ts';
import {
  formatError,
  makeUuid,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';

export type PierForkDialogClient = Pick<PierClient, 'fork' | 'read'> &
  Partial<
    Pick<
      PierClient,
      | 'providers'
      | 'providerModels'
      | 'runtimes'
      | 'replyModels'
      | 'sessionPermissionModes'
      | 'permissionModes'
    >
  >;

export interface PierForkDialogProps extends PierConnectionProps<PierForkDialogClient> {
  /** Source session ID to fork from. */
  sessionId: string;
  /** Optional pre-loaded session detail (skips initial `client.read(sessionId)`). */
  detail?: Detail;
  /** Whether the dialog is open (default true). */
  open?: boolean;
  /** Render inline as an embedded panel instead of a fixed modal overlay (default false). */
  inline?: boolean;
  /** Initial target provider ID. */
  initialProviderId?: string;
  /** Initial target model ID. */
  initialModel?: string;
  /** Initial target permission mode ID. */
  initialPermissionMode?: string;
  /** Initial prompt text to send with the fork. */
  initialText?: string;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  /** Fired with the new forked session receipt. */
  onForked?: (receipt: Receipt) => void;
  /** Fired when the dialog is closed. */
  onClose?: () => void;
  /** Fired on API errors. */
  onError?: (error: Error) => void;
  className?: string;
}

export function PierForkDialog({
  client: givenClient,
  hubOrigin,
  token,
  fetch: customFetch,
  sessionId,
  detail: providedDetail,
  open = true,
  inline = false,
  initialProviderId,
  initialModel = '',
  initialPermissionMode,
  initialText = '',
  locale = 'zh',
  onForked,
  onClose,
  onError,
  className,
}: PierForkDialogProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);

  const [detail, setDetail] = useState<Detail | null>(providedDetail ?? null);
  const [runtimes, setRuntimes] = useState<RuntimeSource[]>([]);
  const [providers, setProviders] = useState<ProviderProfile[]>([]);
  const [modelCatalog, setModelCatalog] = useState<ReplyModels | undefined>(undefined);
  const [permissionModes, setPermissionModes] = useState<PermissionMode[]>([]);

  const [providerId, setProviderId] = useState(initialProviderId ?? '');
  const [model, setModel] = useState(initialModel);
  const [effort, setEffort] = useState('');
  const [permissionMode, setPermissionMode] = useState<string | undefined>(initialPermissionMode);
  const [pendingPermission, setPendingPermission] = useState<PermissionMode | null>(null);
  const [text, setText] = useState(initialText);

  const [loading, setLoading] = useState(!providedDetail);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [requestId, setRequestId] = useState(() => makeUuid());

  useEffect(() => {
    if (providedDetail) setDetail(providedDetail);
  }, [providedDetail]);

  useEffect(() => {
    if (!open || inline || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, inline, onClose, submitting]);

  // Load detail if not provided.
  useEffect(() => {
    if (!open || providedDetail) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void client
      .read(sessionId, { recentTurns: 1, signal: controller.signal })
      .then((next) => {
        if (!controller.signal.aborted) setDetail(next);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const err = new Error(formatError(cause, isEn ? 'Failed to load session' : '读取会话失败'));
        setError(err.message);
        onError?.(err);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open, providedDetail, client, sessionId, isEn, onError]);

  const deviceId = detail?.session.device?.id;
  const agent = detail?.session.agent;
  const currentProviderId = detail?.provider ?? detail?.session.provider ?? nativeProviderId;

  // Load runtimes, providers, and permission modes once detail is known.
  useEffect(() => {
    if (!open || !agent) return;
    const controller = new AbortController();
    const signal = controller.signal;

    const rtPromise = client.runtimes
      ? client.runtimes({ deviceId, signal }).catch(() => [])
      : Promise.resolve([]);
    const provPromise = client.providers
      ? client.providers({ deviceId, signal }).catch(() => [])
      : Promise.resolve([]);
    const permPromise = client.sessionPermissionModes
      ? client
          .sessionPermissionModes(sessionId, { signal })
          .catch(() =>
            client.permissionModes
              ? client.permissionModes(agent, { deviceId, signal }).catch(() => [])
              : [],
          )
      : client.permissionModes
        ? client.permissionModes(agent, { deviceId, signal }).catch(() => [])
        : Promise.resolve([]);

    void Promise.all([rtPromise, provPromise, permPromise]).then(([rts, provs, perms]) => {
      if (signal.aborted) return;
      setRuntimes(rts);
      setProviders(provs);
      setPermissionModes(perms);
    });

    return () => controller.abort();
  }, [open, client, sessionId, agent, deviceId]);

  const supportedWireApis = runtimes.find((rt) => rt.id === agent)?.supportedWireApis;
  const compatibleProviders = useMemo(() => {
    const list = providers.filter(
      (profile) =>
        profile.mode === 'native' ||
        !supportedWireApis?.length ||
        (profile.wireApi !== undefined && supportedWireApis.includes(profile.wireApi)),
    );
    if (!list.some((p) => p.id === nativeProviderId)) {
      list.unshift({
        id: nativeProviderId,
        label: isEn ? 'Native (Default)' : '原生（默认）',
        mode: 'native',
        hasCredentials: true,
      });
    }
    return list;
  }, [providers, supportedWireApis, isEn]);

  const effectiveProviderId =
    providerId && compatibleProviders.some((p) => p.id === providerId)
      ? providerId
      : (compatibleProviders.find((p) => p.id !== currentProviderId)?.id ?? currentProviderId);
  const currentProvider = compatibleProviders.find((p) => p.id === currentProviderId) ?? {
    id: currentProviderId,
    label: currentProviderId === nativeProviderId ? (isEn ? 'Native' : '原生') : currentProviderId,
    mode: currentProviderId === nativeProviderId ? ('native' as const) : ('proxy' as const),
    hasCredentials: true,
  };
  const targetProvider =
    compatibleProviders.find((p) => p.id === effectiveProviderId) ?? currentProvider;
  const isTargetProxy = targetProvider.mode === 'proxy';

  // Fetch models for target provider.
  useEffect(() => {
    if (!open || !detail) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const promise = isTargetProxy
      ? client.providerModels
        ? client.providerModels(targetProvider.id, { deviceId, signal }).catch(() => undefined)
        : Promise.resolve(undefined)
      : client.replyModels
        ? client.replyModels(sessionId, { signal }).catch(() => undefined)
        : Promise.resolve(undefined);

    void promise.then((catalog) => {
      if (!signal.aborted) setModelCatalog(catalog);
    });
    return () => controller.abort();
  }, [open, detail, isTargetProxy, targetProvider.id, client, deviceId, sessionId]);

  const models = modelCatalog?.models ?? [];
  const selectedModel = findReplyModel(models, model || modelCatalog?.current?.model);
  const efforts = isTargetProxy ? [] : (selectedModel?.efforts ?? []);

  const requiresPrompt = detail?.forkRequiresPrompt === true;
  const canFork = Boolean(!submitting && !loading && detail && (!requiresPrompt || text.trim()));

  if (!open) return null;

  const handlePermissionChange = (nextId: string) => {
    setRequestId(makeUuid());
    if (!nextId) {
      setPendingPermission(null);
      setPermissionMode(undefined);
      return;
    }
    const target = permissionModes.find((m) => m.id === nextId);
    const currentEffective =
      permissionMode ??
      detail?.replySelection?.permissionMode ??
      permissionModes.find((m) => m.isDefault)?.id;
    if (requiresPermissionConfirmation(target, currentEffective)) {
      setPendingPermission(target ?? null);
      return;
    }
    setPendingPermission(null);
    setPermissionMode(nextId);
  };

  const handleSubmit = async () => {
    if (!canFork) return;
    setSubmitting(true);
    setError('');
    try {
      const settings = compactReplySettings({
        provider: targetProvider.id,
        ...(model.trim() && { model: model.trim() }),
        ...(!isTargetProxy && effort && { effort }),
        ...(permissionMode && { permissionMode }),
      });
      const receipt = await client.fork(sessionId, requestId, {
        ...(text.trim() && { text: text.trim() }),
        ...(settings && { settings }),
      });
      setRequestId(makeUuid());
      onForked?.(receipt);
      onClose?.();
    } catch (cause) {
      const err = new Error(formatError(cause, isEn ? 'Failed to fork session' : 'Fork 会话失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setSubmitting(false);
    }
  };

  const panel = (
    <section
      data-pier-ui=""
      data-pier-primitive="fork-dialog"
      role={inline ? 'region' : 'dialog'}
      aria-modal={inline ? undefined : true}
      aria-label={isEn ? 'Fork Session' : 'Fork 分叉新会话'}
      className={
        (inline ? 'pier-card pier-dialog-inline' : 'pier-dialog-card') +
        (className ? ` ${className}` : '')
      }
    >
      <header className="pier-card-head">
        <div className="pier-card-head-title">
          <h3>{isEn ? 'Fork Session' : 'Fork 分叉会话'}</h3>
          {detail?.session.title && (
            <span className="pier-muted-text pier-truncate" title={detail.session.title}>
              {detail.session.title}
            </span>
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

      {loading && !detail ? (
        <div className="pier-empty-box">
          {isEn ? 'Loading session configuration…' : '正在读取会话配置…'}
        </div>
      ) : (
        <form
          className="pier-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="pier-fork-route" data-testid="pier-fork-route">
            <span className="pier-fork-node">
              {currentProvider.mode === 'native'
                ? isEn
                  ? 'Native'
                  : '原生（默认）'
                : currentProvider.label}
            </span>
            <span className="pier-fork-arrow" aria-hidden="true">
              →
            </span>
            <span className="pier-fork-node is-target">
              {targetProvider.mode === 'native'
                ? isEn
                  ? 'Native'
                  : '原生（默认）'
                : targetProvider.label}
            </span>
          </div>

          <div className="pier-form-grid">
            <label className="pier-field">
              <span>{isEn ? 'Target Provider' : '目标通道'}</span>
              <select
                aria-label={isEn ? 'Target provider' : '目标通道'}
                data-testid="pier-fork-provider"
                value={targetProvider.id}
                disabled={submitting}
                onChange={(e) => {
                  const nextId = e.target.value;
                  const nextProv = compatibleProviders.find((p) => p.id === nextId);
                  setProviderId(nextId);
                  setModel(nextProv?.mode === 'proxy' ? (nextProv.defaultModel ?? '') : '');
                  setEffort('');
                  setRequestId(makeUuid());
                }}
              >
                {compatibleProviders.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.mode === 'native' ? (isEn ? 'Native (Default)' : '原生（默认）') : p.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="pier-field">
              <span>{isEn ? 'Target Model' : '目标模型'}</span>
              {models.length > 0 ? (
                <select
                  aria-label={isEn ? 'Target model' : '目标模型'}
                  data-testid="pier-fork-model"
                  value={model}
                  disabled={submitting}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setEffort('');
                    setRequestId(makeUuid());
                  }}
                >
                  <option value="">
                    {targetProvider.defaultModel
                      ? isEn
                        ? `Provider default (${targetProvider.defaultModel})`
                        : `通道默认（${targetProvider.defaultModel}）`
                      : isEn
                        ? 'Inherit default'
                        : '沿用默认模型'}
                  </option>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  className="pier-input"
                  data-testid="pier-fork-model-input"
                  aria-label={isEn ? 'Model ID' : '模型 ID'}
                  placeholder={
                    targetProvider.defaultModel || (isEn ? 'Optional model ID' : '可选模型 ID')
                  }
                  value={model}
                  disabled={submitting}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setRequestId(makeUuid());
                  }}
                />
              )}
            </label>

            {efforts.length > 0 && (
              <label className="pier-field">
                <span>{isEn ? 'Reasoning Effort' : '思考深度'}</span>
                <select
                  aria-label={isEn ? 'Reasoning effort' : '思考深度'}
                  data-testid="pier-fork-effort"
                  value={effort}
                  disabled={submitting}
                  onChange={(e) => {
                    setEffort(e.target.value);
                    setRequestId(makeUuid());
                  }}
                >
                  <option value="">{isEn ? 'Default' : '默认'}</option>
                  {efforts.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {formatEffortLabel(opt.id, locale)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {permissionModes.length > 0 && (
              <label className="pier-field">
                <span>{isEn ? 'Permission Mode' : '权限模式'}</span>
                <select
                  aria-label={isEn ? 'Permission mode' : '权限模式'}
                  data-testid="pier-fork-permission"
                  value={permissionMode ?? ''}
                  disabled={submitting}
                  onChange={(e) => handlePermissionChange(e.target.value)}
                >
                  <option value="">
                    {isEn ? 'Inherit source session permission' : '沿用原会话权限'}
                  </option>
                  {permissionModes.map((pm) => (
                    <option key={pm.id} value={pm.id}>
                      {formatPermissionLabel(pm, pm.id, locale)}
                      {pm.requiresConfirmation ? (isEn ? ' (Elevated)' : '（高权限）') : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {pendingPermission && (
            <PermissionGuardBanner
              pendingMode={pendingPermission}
              locale={locale}
              onCancel={() => setPendingPermission(null)}
              onConfirm={() => {
                setPermissionMode(pendingPermission.id);
                setPendingPermission(null);
              }}
            />
          )}

          <label className="pier-field">
            <span>
              {requiresPrompt
                ? isEn
                  ? 'First Message (required by runtime)'
                  : '首条消息（当前运行时 Fork 需携带首条指令）'
                : isEn
                  ? 'First Message (optional)'
                  : '可选：Fork 后立即发送的首条消息'}
            </span>
            <textarea
              className="pier-textarea"
              rows={3}
              data-testid="pier-fork-prompt"
              placeholder={
                requiresPrompt
                  ? isEn
                    ? 'Enter instruction to continue on the forked session…'
                    : '输入在新分叉会话中继续执行的指令…'
                  : isEn
                    ? 'Leave blank to fork immediately without sending a turn'
                    : '留空将直接分叉并保留原会话不变'
              }
              value={text}
              disabled={submitting}
              onChange={(e) => {
                setText(e.target.value);
                setRequestId(makeUuid());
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
              data-testid="pier-fork-submit"
              disabled={!canFork}
            >
              {submitting
                ? isEn
                  ? 'Forking…'
                  : '正在 Fork…'
                : text.trim()
                  ? isEn
                    ? 'Fork & Send'
                    : '确认 Fork 并发送'
                  : isEn
                    ? 'Confirm Fork'
                    : '确认 Fork 新会话'}
            </button>
          </footer>
        </form>
      )}
    </section>
  );

  if (inline) return panel;

  return (
    <div
      data-pier-ui=""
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
