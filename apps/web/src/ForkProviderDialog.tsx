import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  isPermissionModeWithinCeiling,
  nativeProviderId,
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
import { useLocale } from './i18n.tsx';
import type { useReplyRuntimes } from './useReplyRuntimes.ts';
import { ReplyModelPicker } from './ReplyModelPicker.tsx';
import { resolveValidatedForkEffort } from './execution-labels.ts';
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
  const [targetProvider, setTargetProvider] = useState(initialProvider);
  const [agent, setAgent] = useState(detail.session.agent);
  const [effort, setEffort] = useState<string>();
  const [permissionMode, setPermissionMode] = useState<string>();
  const agentLabel = choices.availableRuntimes.find((runtime) => runtime.id === agent)?.label;

  const isTargetProxy = targetProvider.id !== nativeProviderId;
  const [model, setModel] = useState(
    targetProvider.mode === 'proxy' ? (targetProvider.defaultModel ?? '') : '',
  );
  const [text, setText] = useState(initialPrompt);
  const [requestId, setRequestId] = useState(() => newForkRequestId());
  const rotateRequestId = () => setRequestId(newForkRequestId());

  const requiresPrompt = detail.forkRequiresPrompt === true;
  const trimmedText = text.trim();
  const trimmedModel = model.trim();
  const selection = presetSelection(client, deviceId, { agent, agentLabel }, targetProvider, {
    model: trimmedModel || undefined,
    effort,
    permissionMode,
  });
  const plan: ComposerForkPlan = {
    provider: targetProvider,
    agent,
    agentLabel,
    model: trimmedModel || undefined,
    effort,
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
    try {
      const provider = providerFor(preset)!;
      if (preset.permissionMode) {
        const modes =
          preset.agent === detail.session.agent
            ? await client.sessionPermissionModes(detail.session.id)
            : await client.permissionModes(preset.agent, { deviceId });
        const mode = modes.find(({ id }) => id === preset.permissionMode);
        if (!mode)
          throw new Error(isEn ? 'Permission mode unavailable' : '该运行时不支持此权限模式');
        if (
          !(await confirmPresetPermission(
            confirm,
            mode,
            permissionMode ?? detail.replySelection?.permissionMode,
            isEn,
          ))
        )
          return false;
      }
      const validatedEffort = await resolveValidatedForkEffort({
        effort: preset.effort,
        model: preset.model,
        provider,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent: preset.agent,
            providerId: provider.id,
            cwd: detail.session.cwd,
            proxy: provider.id !== nativeProviderId,
          }),
      });
      setAgent(preset.agent);
      setTargetProvider(provider);
      setModel(preset.model ?? '');
      setEffort(validatedEffort);
      setPermissionMode(preset.permissionMode);
      rotateRequestId();
      return true;
    } finally {
      setApplyingPreset(false);
    }
  }

  const forkMutation = useMutation({
    mutationFn: async () => {
      const effectiveEffort = await resolveValidatedForkEffort({
        effort,
        model: plan.model,
        provider: targetProvider,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent,
            providerId: targetProvider.id,
            cwd: detail.session.cwd,
            proxy: isTargetProxy,
          }),
      });
      return client.fork(detail.session.id, requestId, {
        ...(trimmedText ? { text: trimmedText } : {}),
        agent: agent !== detail.session.agent ? agent : undefined,
        settings: {
          provider: targetProvider.id,
          model: plan.model,
          ...(effectiveEffort && { effort: effectiveEffort }),
          permissionMode,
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
    !applyingPreset && !forkMutation.isPending && (!requiresPrompt || trimmedText.length > 0);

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
            unavailable={unavailable}
            apply={apply}
          />
          {(isTargetProxy || agent !== detail.session.agent || trimmedModel || effort) && (
            <div className="fork-model-row">
              <span className="launch-label">目标模型</span>
              <div data-testid="fork-model-picker">
                <ReplyModelPicker
                  agent={agent}
                  cwd={detail.session.cwd}
                  client={client}
                  deviceId={deviceId}
                  providerId={targetProvider.id}
                  providerDefaultModel={targetProvider.defaultModel}
                  hideAgentLogo
                  allowManualModel
                  placement="bottom-start"
                  value={
                    trimmedModel || effort
                      ? { model: trimmedModel || undefined, effort }
                      : undefined
                  }
                  configurable={true}
                  disabled={forkMutation.isPending}
                  onChange={(settings) => {
                    setModel(settings?.model ?? '');
                    setEffort(settings?.effort);
                    // Content changed: the previous id now names a different request.
                    rotateRequestId();
                  }}
                />
              </div>
            </div>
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
                rotateRequestId();
              }}
            />
          </label>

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
            {requiresPrompt && onArmComposer && !trimmedText && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={applyingPreset || forkMutation.isPending}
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
