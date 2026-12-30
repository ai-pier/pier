import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  findReplyModel,
  isPermissionModeWithinCeiling,
  nativeProviderId,
  permissionPrivilegeRank,
  resolveInheritedPermissionMode,
  type Detail,
  type ExecutionPreset,
  type ProviderProfile,
} from '@ai-pier/core';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { RuntimeReloadAction } from './RuntimeReloadAction.tsx';
import { RUNTIME_RELOAD_REQUIRED_CODE } from './runtime-reload-details.ts';
import { ExecutionPresetsBar } from './ExecutionPresetsBar.tsx';
import {
  confirmPresetPermission,
  presetSelection,
  supportsPresetProvider,
} from './execution-preset-selection.ts';
import { useConfirm } from './ConfirmDialog.tsx';
import type { ComposerForkPlan } from './useComposerFork.ts';
import { useExecutionPresets } from './useExecutionPresets.ts';
import { useCreationProxyModel } from './useCreationProxyModel.ts';
import { useLocale } from './i18n.tsx';
import type { useReplyRuntimes } from './useReplyRuntimes.ts';
import { ReplyModelPicker } from './ReplyModelPicker.tsx';
import { resolveValidatedForkSettings } from './execution-labels.ts';
import {
  normalizeTargetModelSettings,
  validateTargetModelSubmission,
} from './target-model-settings.ts';
import { isPathWithinBoundCwd } from './bound-cwd.ts';
import { loadModelCatalog } from './model-catalog-cache.ts';
import { navigate, problem } from './environment.ts';
import { pierKeys } from './pier-cache.ts';
import { newForkRequestId, shouldRotateForkRequestId } from './fork-request-id.ts';

export function ForkProviderDialog({
  client,
  detail,
  deviceId,
  fromProvider,
  targetProvider: initialProvider,
  choices,
  initialPrompt = '',
  close,
  onArmComposer,
}: {
  client: PierClient;
  detail: Detail;
  deviceId?: string;
  fromProvider: ProviderProfile;
  targetProvider: ProviderProfile;
  choices: ReturnType<typeof useReplyRuntimes>;
  initialPrompt?: string;
  close(): void;
  onArmComposer?(plan: ComposerForkPlan): void;
}) {
  const cache = useQueryClient();
  const confirm = useConfirm();
  const { isEn } = useLocale();
  const presets = useExecutionPresets(client);
  const [applyingPreset, setApplyingPreset] = useState(false);
  const [presetError, setPresetError] = useState('');
  const [targetProvider, setTargetProvider] = useState(initialProvider);
  const [agent, setAgent] = useState(detail.session.agent);
  const [effort, setEffort] = useState<string>();
  const [serviceTier, setServiceTier] = useState<string>();
  const [permissionMode, setPermissionMode] = useState<string>();
  const targetRuntime = choices.availableRuntimes.find((runtime) => runtime.id === agent);
  const agentLabel = targetRuntime?.label;

  const isTargetProxy = targetProvider.id !== nativeProviderId;
  const isCrossRuntime = agent !== detail.session.agent;
  const targetBoundCwd = isCrossRuntime ? targetRuntime?.boundCwd?.trim() || undefined : undefined;
  const cwdAlignedToBound = Boolean(
    targetBoundCwd && !isPathWithinBoundCwd(detail.session.cwd, targetBoundCwd),
  );
  const effectiveCwd = cwdAlignedToBound && targetBoundCwd ? targetBoundCwd : detail.session.cwd;
  const modelConfigurable = isTargetProxy || targetRuntime?.canListModels !== false;
  const [model, setModel] = useState('');
  const [text, setText] = useState(initialPrompt);
  const [requestId, setRequestId] = useState(() => newForkRequestId());
  const rotateRequestId = () => setRequestId(newForkRequestId());

  const proxyModelState = useCreationProxyModel({
    client,
    deviceId,
    agent,
    providerId: targetProvider.id,
    cwd: effectiveCwd,
    isProxy: isTargetProxy,
    explicitModel: model,
    providerDefaultModel: targetProvider.defaultModel,
    isEn,
  });

  // Cross-runtime fork builds a handoff prompt automatically, so prompt input is only
  // mandatory for same-runtime forks when the source runtime requires it.
  const requiresPrompt = !isCrossRuntime && detail.forkRequiresPrompt === true;
  const trimmedText = text.trim();
  const trimmedModel = model.trim();
  const effectiveModel = isTargetProxy ? proxyModelState.effectiveModel : trimmedModel;
  const explicitModelUnlisted = Boolean(
    isTargetProxy &&
    trimmedModel &&
    proxyModelState.catalog &&
    proxyModelState.catalog.models.length > 0 &&
    !findReplyModel(proxyModelState.catalog.models, trimmedModel),
  );
  const selection = presetSelection(client, deviceId, { agent, agentLabel }, targetProvider, {
    model: effectiveModel || undefined,
    effort,
    permissionMode,
  });
  const plan: ComposerForkPlan = {
    provider: targetProvider,
    agent,
    agentLabel,
    canListModels: targetRuntime?.canListModels,
    boundCwd: targetRuntime?.boundCwd,
    model: effectiveModel || undefined,
    ...(trimmedModel ? { explicitModel: true } : {}),
    effort,
    serviceTier,
    permissionMode,
  };
  const providerFor = (preset: ExecutionPreset) =>
    [initialProvider, ...choices.deviceProviders, ...choices.compatibleProviders].find(
      ({ id }) => id === (preset.providerId || nativeProviderId),
    );
  function unavailable(preset: ExecutionPreset) {
    if (forkMutation.isPending) return isEn ? 'Fork in progress' : '正在 Fork';
    const target = choices.availableRuntimes.find(
      (runtime) =>
        runtime.id === preset.agent && (runtime.id === detail.session.agent || runtime.canCreate),
    );
    if (!target) return isEn ? 'Runtime unavailable on this device' : '此设备不支持该运行时';
    if (!providerFor(preset) || !supportsPresetProvider(preset, target, [providerFor(preset)!]))
      return isEn ? 'Provider unavailable for this runtime' : '该运行时不支持此模型通道';
    if (
      preset.permissionMode &&
      detail.session.maxPermissionMode &&
      !isPermissionModeWithinCeiling(preset.permissionMode, detail.session.maxPermissionMode)
    )
      return isEn ? 'Above the session permission ceiling' : '超出会话权限上限';
  }
  async function apply(preset: ExecutionPreset) {
    if (applyingPreset || unavailable(preset)) return false;
    setApplyingPreset(true);
    setPresetError('');
    try {
      const provider = providerFor(preset)!;
      const presetRuntime = choices.availableRuntimes.find((rt) => rt.id === preset.agent);
      const presetCrossRuntime = preset.agent !== detail.session.agent;
      const presetBoundCwd = presetCrossRuntime
        ? presetRuntime?.boundCwd?.trim() || undefined
        : undefined;
      const presetCwd =
        presetBoundCwd && !isPathWithinBoundCwd(detail.session.cwd, presetBoundCwd)
          ? presetBoundCwd
          : detail.session.cwd;
      let resolvedPermission = preset.permissionMode;
      if (preset.permissionMode) {
        const modes =
          preset.agent === detail.session.agent
            ? await client.sessionPermissionModes(detail.session.id)
            : await client.permissionModes(preset.agent, { deviceId });
        if (modes.length === 0) {
          // Target runtime has no permission tiers: align with backend fail-closed policy
          // — reject any non-full-access preset or restricted ceiling instead of escalating.
          if (
            permissionPrivilegeRank(preset.permissionMode) !== 3 ||
            (detail.session.maxPermissionMode &&
              permissionPrivilegeRank(detail.session.maxPermissionMode) !== 3)
          ) {
            throw new Error(
              isEn
                ? 'Target runtime does not support permission control for this restricted mode'
                : '目标运行时不支持权限控制，无法保持受限权限模式',
            );
          }
          resolvedPermission = undefined;
        } else {
          const direct = modes.find(({ id }) => id === preset.permissionMode);
          const mappedId =
            direct?.id ?? resolveInheritedPermissionMode(preset.permissionMode, modes);
          const mode = mappedId ? modes.find(({ id }) => id === mappedId) : undefined;
          if (!mode) {
            throw new Error(isEn ? 'Permission mode unavailable' : '该运行时不支持此权限模式');
          }
          if (
            !(await confirmPresetPermission(
              confirm,
              mode,
              permissionMode ?? detail.replySelection?.permissionMode,
              isEn,
            ))
          )
            return false;
          resolvedPermission = mode.id;
        }
      }
      const validated = await resolveValidatedForkSettings({
        model: preset.model,
        effort: preset.effort,
        serviceTier:
          preset.agent === agent && provider.id === targetProvider.id ? serviceTier : undefined,
        provider,
        allowModelFallback: true,
        canListModels: presetRuntime?.canListModels,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent: preset.agent,
            providerId: provider.id,
            cwd: presetCwd,
            proxy: provider.id !== nativeProviderId,
          }),
      });
      setAgent(preset.agent);
      setTargetProvider(provider);
      setModel(validated.model ?? '');
      setEffort(validated.effort);
      setServiceTier(validated.serviceTier);
      setPermissionMode(resolvedPermission);
      forkMutation.reset();
      rotateRequestId();
      return true;
    } catch (cause) {
      setPresetError(problem(cause, isEn ? 'en' : 'zh'));
      return false;
    } finally {
      setApplyingPreset(false);
    }
  }

  const forkMutation = useMutation({
    mutationFn: async () => {
      if (isTargetProxy && !effectiveModel) {
        throw new Error(
          proxyModelState.statusMessage ??
            (isEn ? 'Select or enter a target model first' : '请先选择或输入目标模型'),
        );
      }
      const validated = await validateTargetModelSubmission({
        settings: {
          model: isTargetProxy ? trimmedModel || undefined : plan.model,
          effort,
          serviceTier,
        },
        provider: targetProvider,
        allowModelFallback:
          !trimmedModel && (isCrossRuntime || targetProvider.id !== fromProvider.id),
        explicit: {
          model: Boolean(trimmedModel),
          effort: Boolean(effort),
          serviceTier: Boolean(serviceTier),
        },
        canListModels: targetRuntime?.canListModels,
        isEn,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent,
            providerId: targetProvider.id,
            cwd: effectiveCwd,
            proxy: isTargetProxy,
          }),
      });
      return client.fork(detail.session.id, requestId, {
        ...(trimmedText ? { text: trimmedText } : {}),
        agent: isCrossRuntime ? agent : undefined,
        ...(isCrossRuntime && cwdAlignedToBound && { cwd: effectiveCwd }),
        ...(trimmedModel ? { explicitModel: true } : {}),
        settings: {
          provider: targetProvider.id,
          ...(validated.model && { model: validated.model }),
          ...(validated.effort && { effort: validated.effort }),
          ...(validated.serviceTier && { serviceTier: validated.serviceTier }),
          ...(permissionMode && { permissionMode }),
        },
      });
    },
    onSuccess: (receipt) => {
      presets.record({ ...selection, requestId });
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId) navigate(receipt.sessionId);
      close();
    },
    onError: (cause) => {
      // A deterministic rejection (e.g. 409 request_conflict) may have
      // consumed this id; rotate so the next attempt uses a fresh one.
      if (shouldRotateForkRequestId(cause)) rotateRequestId();
    },
  });

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // Never dismiss mid-submission: the fork may already be in flight and
      // closing hides the outcome.
      if (event.key === 'Escape' && !event.defaultPrevented && !forkMutation.isPending) {
        close();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, forkMutation.isPending]);

  const isSameChannelFork = targetProvider.id === fromProvider.id && agent === detail.session.agent;
  const canForkNow =
    !applyingPreset &&
    !forkMutation.isPending &&
    !proxyModelState.missingModel &&
    (!requiresPrompt || trimmedText.length > 0);

  return (
    <div
      className="new-session-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !forkMutation.isPending) close();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="fork-provider-title"
        className="new-session fork-panel"
        data-testid="fork-provider-dialog"
      >
        <header>
          <div className="share-panel-head">
            <h2 id="fork-provider-title">
              {isSameChannelFork
                ? isEn
                  ? 'Fork new session (keep context)'
                  : 'Fork 新会话继续（继承上下文）'
                : isEn
                  ? 'Switch channel via Fork'
                  : '切换模型通道需要 Fork 新会话'}
            </h2>
            <p className="share-panel-sub">
              {isSameChannelFork
                ? isEn
                  ? 'Keep the original session untouched and continue in a fresh session with inherited context.'
                  : '保留当前原会话不变，基于现有上下文分叉出一条可继续对话的新会话'
                : isEn
                  ? 'Keep the original session untouched and branch a new session bound to the target channel.'
                  : '保留当前原会话不变，基于现有上下文分叉出一条绑定新通道的独立会话'}
            </p>
          </div>
          <button type="button" aria-label="关闭" disabled={forkMutation.isPending} onClick={close}>
            ×
          </button>
        </header>

        <div className="fork-transition-card">
          <div className="fork-route-row">
            <span className="fork-node">{fromProvider.label}</span>
            <Icon name="arrowRight" size={14} />
            <span className="fork-node is-target">
              {agent !== detail.session.agent && `${agentLabel ?? agent} · `}
              {targetProvider.label}
            </span>
          </div>
          <p className="fork-explain">
            原会话「{detail.session.title || '未命名会话'}」将继续保持在{' '}
            <strong>{fromProvider.label}</strong> 上，不会被覆盖。Fork
            后会自动跳转到新会话并继续后续对话。
          </p>
        </div>

        <form
          className="fork-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canForkNow) forkMutation.mutate();
          }}
        >
          <ExecutionPresetsBar
            state={presets}
            current={selection}
            filter={(preset) => preset.pinned || Boolean(providerFor(preset))}
            unavailable={unavailable}
            apply={apply}
          />
          {(isTargetProxy ||
            modelConfigurable ||
            isCrossRuntime ||
            effectiveModel ||
            effort ||
            serviceTier) && (
            <div className="fork-model-row">
              <span className="launch-label">目标模型</span>
              <div data-testid="fork-model-picker">
                <ReplyModelPicker
                  agent={agent}
                  cwd={effectiveCwd}
                  client={client}
                  deviceId={deviceId}
                  providerId={targetProvider.id}
                  providerDefaultModel={proxyModelState.pickerDefaultModel}
                  hideAgentLogo
                  allowManualModel={isTargetProxy}
                  placement="bottom-start"
                  current={isSameChannelFork ? detail.replySelection : undefined}
                  value={normalizeTargetModelSettings({
                    model: trimmedModel || undefined,
                    effort,
                    serviceTier,
                  })}
                  configurable={modelConfigurable}
                  disabled={forkMutation.isPending}
                  onChange={(settings) => {
                    const normalized = normalizeTargetModelSettings(settings);
                    setModel(normalized?.model ?? '');
                    setEffort(normalized?.effort);
                    setServiceTier(normalized?.serviceTier);
                    setPresetError('');
                    forkMutation.reset();
                    // Content changed: the previous id now names a different request.
                    rotateRequestId();
                  }}
                />
              </div>
            </div>
          )}

          {proxyModelState.statusMessage && (
            <p
              role={proxyModelState.catalogLoading ? 'status' : 'alert'}
              className={proxyModelState.catalogLoading ? 'share-panel-sub' : 'problem'}
              data-testid="fork-proxy-model-status"
            >
              {proxyModelState.statusMessage}
            </p>
          )}

          {explicitModelUnlisted && (
            <p role="status" className="share-panel-sub" data-testid="fork-unlisted-model-hint">
              {isEn
                ? `Model "${trimmedModel}" is not listed in the current proxy catalog; submitting will send it as entered.`
                : `模型「${trimmedModel}」不在当前代理目录中，提交时将按手动输入的模型发送。`}
            </p>
          )}

          {cwdAlignedToBound && targetBoundCwd && (
            <p className="share-panel-sub" data-testid="fork-bound-cwd-hint">
              {isEn
                ? `Target runtime is bound to ${targetBoundCwd}; Fork will automatically align the workspace directory.`
                : `目标运行时当前绑定项目目录 ${targetBoundCwd}，Fork 时将自动对齐该目录。`}
            </p>
          )}

          <label>
            {requiresPrompt
              ? '首条消息（当前运行时 Fork 时需携带首条指令）'
              : '可选：Fork 后立即发送的首条消息'}
            <textarea
              rows={3}
              value={text}
              disabled={forkMutation.isPending}
              placeholder={
                requiresPrompt
                  ? '输入在新通道继续执行的指令；也可点击下方按钮回到输入框再发送'
                  : '留空将直接创建已切换通道的 Fork 新会话'
              }
              data-testid="fork-prompt-input"
              onChange={(event) => {
                setText(event.target.value);
                forkMutation.reset();
                rotateRequestId();
              }}
            />
          </label>

          {presetError && !forkMutation.error && (
            <p role="alert" className="problem" data-testid="fork-preset-error">
              {presetError}
            </p>
          )}

          {forkMutation.error && (
            <>
              <p role="alert" className="problem">
                {problem(forkMutation.error, isEn ? 'en' : 'zh')}
              </p>
              {forkMutation.error instanceof PierClientError &&
                forkMutation.error.code === RUNTIME_RELOAD_REQUIRED_CODE &&
                !deviceId && (
                  <RuntimeReloadAction
                    client={client}
                    details={forkMutation.error.details}
                    isEn={isEn}
                    variant="inline"
                    onReloaded={() => forkMutation.reset()}
                  />
                )}
            </>
          )}

          <div className="fork-actions">
            <button type="button" className="btn" disabled={forkMutation.isPending} onClick={close}>
              取消
            </button>
            {requiresPrompt && onArmComposer && (
              <button
                type="button"
                className={'btn' + (!canForkNow ? ' btn-primary' : '')}
                disabled={applyingPreset || forkMutation.isPending || proxyModelState.missingModel}
                data-testid="fork-arm-btn"
                onClick={() => {
                  onArmComposer(plan);
                  close();
                }}
              >
                <Icon name="gitBranch" size={14} />
                <span>确认切换，去输入框发送</span>
              </button>
            )}
            <button
              type="submit"
              className={'btn' + (canForkNow ? ' btn-primary' : '')}
              disabled={!canForkNow}
              data-testid="fork-confirm-btn"
            >
              <Icon name="gitBranch" size={14} />
              <span>
                {forkMutation.isPending
                  ? '正在 Fork…'
                  : trimmedText
                    ? '确认 Fork 并发送'
                    : '确认并 Fork 新会话'}
              </span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
