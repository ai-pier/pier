import { useEffect, useMemo, useState } from 'react';
import {
  findReplyModel,
  type Detail,
  type PermissionMode,
  type Receipt,
  type SessionVisibility,
} from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { PermissionGuardBanner } from '../composer/ComposerControls.tsx';
import {
  formatEffortLabel,
  formatPermissionLabel,
  requiresPermissionConfirmation,
} from '../composer/headless.ts';
import { buildForkRequestOptions, resolveForkState, type PierForkMode } from './fork-logic.ts';
import { ForkModeControls } from './ForkModeControls.tsx';
import { PierSelect } from './PierSelect.tsx';
import { useForkDialogData } from './useForkDialogData.ts';
import {
  formatError,
  makeUuid,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';

export type { PierForkMode };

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
  /** Initial fork mode (`'normal'` or `'read-only'`). Forced to `'read-only'` if `readOnlyOnly` or source session is locked read-only. */
  defaultForkMode?: PierForkMode;
  /** Show the Normal / Read-only Fork switcher (default true). */
  allowReadOnlyFork?: boolean;
  /** Restrict dialog strictly to Read-only Fork (e.g. for `fork-readonly` collaborators). */
  readOnlyOnly?: boolean;
  /** Optional catalog visibility forwarded to `client.fork(...)`. */
  visibility?: SessionVisibility;
  /** Mark the forked session as temporary/ephemeral. */
  ephemeral?: boolean;
  /** Optional delegated owner principal ID forwarded to `client.fork(...)`. */
  delegatedOwnerId?: string;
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
  theme,
  sessionId,
  detail: providedDetail,
  open = true,
  inline = false,
  initialProviderId,
  initialModel = '',
  initialPermissionMode,
  initialText = '',
  defaultForkMode = 'normal',
  allowReadOnlyFork = true,
  readOnlyOnly = false,
  visibility,
  ephemeral,
  delegatedOwnerId,
  locale = 'zh',
  onForked,
  onClose,
  onError,
  className,
}: PierForkDialogProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);

  const [forkMode, setForkMode] = useState<PierForkMode>(
    readOnlyOnly ? 'read-only' : defaultForkMode,
  );
  const [providerId, setProviderId] = useState(initialProviderId ?? '');
  const [model, setModel] = useState(initialModel);
  const [effort, setEffort] = useState('');
  const [permissionMode, setPermissionMode] = useState<string | undefined>(initialPermissionMode);
  const [pendingPermission, setPendingPermission] = useState<PermissionMode | null>(null);
  const [text, setText] = useState(initialText);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [requestId, setRequestId] = useState(() => makeUuid());

  const {
    detail,
    loading,
    loadError,
    compatibleProviders,
    currentProvider,
    targetProvider,
    isTargetProxy,
    modelCatalog,
    permissionModes,
  } = useForkDialogData({
    client,
    sessionId,
    providedDetail,
    open,
    providerId,
    locale,
    onError,
  });

  const error = submitError || loadError;

  useEffect(() => {
    if (!open || inline || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, inline, onClose, submitting]);

  const models = modelCatalog?.models ?? [];
  const selectedModel =
    findReplyModel(models, model || modelCatalog?.current?.model) ??
    (!(model || modelCatalog?.current?.model) ? models.find((m) => m.isDefault) : undefined);
  const efforts = modelCatalog?.controls?.effort === false ? [] : (selectedModel?.efforts ?? []);
  const validEffort = effort && efforts.some((opt) => opt.id === effort) ? effort : '';

  const forkState = useMemo(
    () =>
      resolveForkState({
        detail,
        permissionModes,
        selectedForkMode: forkMode,
        readOnlyOnly,
      }),
    [detail, permissionModes, forkMode, readOnlyOnly],
  );
  const isReadOnlyFork = forkState.effectiveForkMode === 'read-only';
  const displayedPermissionModes = forkState.selectablePermissionModes;
  const activePermissionValue = isReadOnlyFork
    ? forkState.resolvedReadOnlyMode
    : (permissionMode ?? '');

  useEffect(() => {
    if (isReadOnlyFork) setPendingPermission(null);
  }, [isReadOnlyFork]);

  const requiresPrompt = detail?.forkRequiresPrompt === true;
  const canFork = Boolean(!submitting && !loading && detail && (!requiresPrompt || text.trim()));

  if (!open) return null;

  const handlePermissionChange = (nextId: string) => {
    if (isReadOnlyFork) return;
    setRequestId(makeUuid());
    if (!nextId) {
      setPendingPermission(null);
      setPermissionMode(undefined);
      return;
    }
    const target = displayedPermissionModes.find((m) => m.id === nextId);
    const currentEffective =
      permissionMode ??
      detail?.replySelection?.permissionMode ??
      displayedPermissionModes.find((m) => m.isDefault)?.id;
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
    setSubmitError('');
    try {
      const forkOptions = buildForkRequestOptions({
        targetProviderId: targetProvider.id,
        isTargetProxy,
        model,
        effort: validEffort,
        permissionMode,
        text,
        forkState,
        visibility,
        ephemeral,
        delegatedOwnerId,
      });
      const receipt = await client.fork(sessionId, requestId, forkOptions);
      setRequestId(makeUuid());
      onForked?.(receipt);
      onClose?.();
    } catch (cause) {
      if (
        cause instanceof PierClientError &&
        cause.code !== 'delivery_unknown' &&
        cause.status >= 400
      ) {
        setRequestId(makeUuid());
      }
      const err = new Error(formatError(cause, isEn ? 'Failed to fork session' : 'Fork 会话失败'));
      setSubmitError(err.message);
      onError?.(err);
    } finally {
      setSubmitting(false);
    }
  };

  const panel = (
    <section
      data-pier-ui=""
      data-pier-primitive="fork-dialog"
      data-pier-theme={theme}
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
          <ForkModeControls
            forkState={forkState}
            allowReadOnlyFork={allowReadOnlyFork}
            readOnlyOnly={readOnlyOnly}
            disabled={submitting}
            locale={locale}
            onSelectMode={(nextMode) => {
              setForkMode(nextMode);
              setRequestId(makeUuid());
            }}
          />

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
              <PierSelect
                ariaLabel={isEn ? 'Target provider' : '目标通道'}
                title={isEn ? 'Target provider' : '选择目标通道'}
                testId="pier-fork-provider"
                locale={locale}
                theme={theme}
                value={targetProvider.id}
                disabled={submitting}
                options={compatibleProviders.map((p) => ({
                  value: p.id,
                  label:
                    p.mode === 'native' ? (isEn ? 'Native (Default)' : '原生（默认）') : p.label,
                }))}
                onChange={(nextId) => {
                  const nextProv = compatibleProviders.find((p) => p.id === nextId);
                  setProviderId(nextId);
                  setModel(nextProv?.mode === 'proxy' ? (nextProv.defaultModel ?? '') : '');
                  setEffort('');
                  setRequestId(makeUuid());
                }}
              />
            </label>

            <label className="pier-field">
              <span>{isEn ? 'Target Model' : '目标模型'}</span>
              {models.length > 0 ? (
                <PierSelect
                  ariaLabel={isEn ? 'Target model' : '目标模型'}
                  title={isEn ? 'Target model' : '选择目标模型'}
                  testId="pier-fork-model"
                  locale={locale}
                  theme={theme}
                  value={model}
                  disabled={submitting}
                  options={[
                    {
                      value: '',
                      label: targetProvider.defaultModel
                        ? isEn
                          ? `Provider default (${targetProvider.defaultModel})`
                          : `通道默认（${targetProvider.defaultModel}）`
                        : isEn
                          ? 'Inherit default'
                          : '沿用默认模型',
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
                <PierSelect
                  ariaLabel={isEn ? 'Reasoning effort' : '思考深度'}
                  title={isEn ? 'Reasoning effort' : '选择思考深度'}
                  testId="pier-fork-effort"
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

            {displayedPermissionModes.length > 0 && (
              <label className="pier-field">
                <span>
                  {isReadOnlyFork
                    ? isEn
                      ? 'Permission Mode (Locked Read-only)'
                      : '权限模式（已锁定只读）'
                    : isEn
                      ? 'Permission Mode'
                      : '权限模式'}
                </span>
                <PierSelect
                  ariaLabel={isEn ? 'Permission mode' : '权限模式'}
                  title={isEn ? 'Permission mode' : '选择权限模式'}
                  testId="pier-fork-permission"
                  locked={isReadOnlyFork}
                  locale={locale}
                  theme={theme}
                  value={activePermissionValue}
                  disabled={submitting || isReadOnlyFork}
                  options={[
                    ...(!isReadOnlyFork
                      ? [
                          {
                            value: '',
                            label: isEn ? 'Inherit source session permission' : '沿用原会话权限',
                          },
                        ]
                      : []),
                    ...displayedPermissionModes.map((pm) => ({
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

          {!isReadOnlyFork && pendingPermission && (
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
                : isReadOnlyFork
                  ? text.trim()
                    ? isEn
                      ? 'Read-only Fork & Send'
                      : '确认只读 Fork 并发送'
                    : isEn
                      ? 'Confirm Read-only Fork'
                      : '确认只读 Fork'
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
