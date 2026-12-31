import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  findReplyModel,
  nativeProviderId,
  type CreateCatalogChannel,
  type Detail,
  type SessionMention,
  type SessionTurnFailure,
} from '@ai-pier/core';
import { FailureActionLinks } from '@ai-pier/react';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { RuntimeReloadAction } from './RuntimeReloadAction.tsx';
import { RUNTIME_RELOAD_REQUIRED_CODE } from './runtime-reload-details.ts';
import { ReplyModelPicker } from './ReplyModelPicker.tsx';
import {
  normalizeTargetModelSettings,
  validateTargetModelSubmission,
} from './target-model-settings.ts';
import { loadModelCatalog } from './model-catalog-cache.ts';
import {
  buildContinuePromptText,
  formatFailureSummary,
  formatResetTimeLabel,
  isChannelExhaustedNow,
  pickDefaultContinueChannel,
  validateContinueSubmission,
} from './escape-continuation.ts';
import { sessionToMention } from './mention-text.ts';
import { useCreationProxyModel } from './useCreationProxyModel.ts';
import { navigate, problem, sessionInUrl } from './environment.ts';
import { isPathWithinBoundCwd } from './bound-cwd.ts';
import { newForkRequestId, shouldRotateForkRequestId } from './fork-request-id.ts';
import { useLocale } from './i18n.tsx';
import { pierKeys } from './pier-cache.ts';

export interface ContinueInNewSessionDialogProps {
  client: PierClient;
  detail: Detail;
  deviceId?: string;
  currentProviderId: string;
  lastFailure?: SessionTurnFailure;
  lastFailedUserText?: string;
  draftText?: string;
  close(): void;
}

function channelKey(ch: Pick<CreateCatalogChannel, 'agent' | 'providerId'>): string {
  return `${ch.agent}::${ch.providerId}`;
}

export function ContinueInNewSessionDialog({
  client,
  detail,
  deviceId,
  currentProviderId,
  lastFailure,
  lastFailedUserText,
  draftText,
  close,
}: ContinueInNewSessionDialogProps) {
  const cache = useQueryClient();
  const { isEn } = useLocale();
  const initialInstruction = (lastFailedUserText?.trim() || draftText?.trim() || '').trim();
  const [includeInstruction, setIncludeInstruction] = useState(initialInstruction.length > 0);
  const [instruction, setInstruction] = useState(initialInstruction);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<string>();
  const [serviceTier, setServiceTier] = useState<string>();
  const [requestId, setRequestId] = useState(() => newForkRequestId());
  const rotateRequestId = () => setRequestId(newForkRequestId());

  const catalogQuery = useQuery({
    queryKey: ['create-catalog', deviceId ?? ''],
    queryFn: ({ signal }) => client.createCatalog({ deviceId, signal }),
    staleTime: 10_000,
    retry: false,
  });

  const channels = catalogQuery.data?.channels ?? [];
  const recommended = useMemo(
    () =>
      pickDefaultContinueChannel(channels, {
        agent: detail.session.agent,
        providerId: currentProviderId,
      }),
    [channels, detail.session.agent, currentProviderId],
  );
  const selectedChannel = useMemo(() => {
    if (selectedKey) {
      const exact = channels.find((ch) => channelKey(ch) === selectedKey);
      if (exact) return exact;
    }
    return recommended ?? channels[0];
  }, [channels, selectedKey, recommended]);

  const selectedRuntime = useMemo(
    () => catalogQuery.data?.runtimes.find((r) => r.id === selectedChannel?.agent),
    [catalogQuery.data?.runtimes, selectedChannel?.agent],
  );
  const modelConfigurable = Boolean(
    selectedChannel &&
    (selectedChannel.mode === 'proxy' || selectedRuntime?.canListModels !== false),
  );
  const boundCwd = selectedRuntime?.boundCwd?.trim() || undefined;
  const cwdAlignedToBound = Boolean(
    boundCwd && !isPathWithinBoundCwd(detail.session.cwd, boundCwd),
  );
  const effectiveCwd = cwdAlignedToBound && boundCwd ? boundCwd : detail.session.cwd;
  const canInheritPierMcp = Boolean(
    detail.session.pierMcp &&
    (selectedRuntime?.supportsPierMcp === true ||
      (Boolean(deviceId) && selectedRuntime?.supportsPierMcp === undefined)),
  );

  const isProxyChannel = selectedChannel?.mode === 'proxy';
  const proxyModelState = useCreationProxyModel({
    client,
    deviceId,
    agent: selectedChannel?.agent ?? detail.session.agent,
    providerId: selectedChannel?.providerId,
    cwd: effectiveCwd,
    isProxy: isProxyChannel,
    explicitModel: model,
    providerDefaultModel: selectedChannel?.defaultModel,
    isEn,
  });
  const trimmedModel = model.trim();
  const effectiveModel = isProxyChannel ? proxyModelState.effectiveModel : trimmedModel;
  const explicitModelUnlisted = Boolean(
    isProxyChannel &&
    trimmedModel &&
    proxyModelState.catalog &&
    proxyModelState.catalog.models.length > 0 &&
    !findReplyModel(proxyModelState.catalog.models, trimmedModel),
  );

  useEffect(() => {
    if (!selectedChannel) return;
    setModel('');
    setEffort(undefined);
    setServiceTier(undefined);
  }, [selectedChannel?.agent, selectedChannel?.providerId]);

  const failureBanner = useMemo(
    () => (lastFailure ? formatFailureSummary(lastFailure, isEn) : undefined),
    [lastFailure, isEn],
  );
  const sourceMention = useMemo(
    () => sessionToMention(detail.session, { mode: 'summary', fallbackDeviceName: false }),
    [detail.session],
  );
  const cleanedSourceTitle = sourceMention.title ?? detail.session.id;
  const promptText = useMemo(
    () =>
      buildContinuePromptText({
        sourceTitle: cleanedSourceTitle,
        sourceSessionId: detail.session.id,
        failure: lastFailure,
        instruction: includeInstruction ? instruction : undefined,
        isEn,
      }),
    [cleanedSourceTitle, detail.session.id, lastFailure, includeInstruction, instruction, isEn],
  );
  const validationError = useMemo(
    () => validateContinueSubmission({ promptText, cwd: effectiveCwd, isEn }),
    [promptText, effectiveCwd, isEn],
  );

  const createMutation = useMutation({
    mutationFn: async () => {
      const originSessionId = sessionInUrl();
      if (!selectedChannel) {
        throw new Error(isEn ? 'No available target channel' : '当前没有可用的目标通道');
      }
      if (validationError) {
        throw new Error(validationError);
      }
      if (isProxyChannel && !effectiveModel) {
        throw new Error(
          proxyModelState.statusMessage ??
            (isEn ? 'Select or enter a target model first' : '请先选择或输入目标模型'),
        );
      }
      const mentions: SessionMention[] = [sourceMention];
      const validated = await validateTargetModelSubmission({
        settings: {
          // Pass only the user's explicit model input so implicit proxy defaults are
          // recomputed solely from the authoritative catalog returned by loadCatalog().
          model: trimmedModel || undefined,
          effort,
          serviceTier,
        },
        provider: {
          id: selectedChannel.providerId,
          defaultModel: selectedChannel.defaultModel,
        },
        allowModelFallback: isProxyChannel && !trimmedModel,
        explicit: {
          model: Boolean(trimmedModel),
          effort: Boolean(effort),
          serviceTier: Boolean(serviceTier),
        },
        canListModels: selectedRuntime?.canListModels,
        isEn,
        loadCatalog: () =>
          loadModelCatalog(cache, {
            client,
            deviceId,
            agent: selectedChannel.agent,
            providerId: selectedChannel.providerId,
            cwd: effectiveCwd,
            proxy: isProxyChannel,
          }),
      });
      if (isProxyChannel && !validated.model) {
        throw new Error(
          isEn
            ? 'No models are currently available for this proxy channel. Enter a model ID manually.'
            : '当前代理通道未返回可用模型，请手动输入模型 ID 后重试。',
        );
      }
      const settings = {
        provider: selectedChannel.providerId,
        ...(validated.model && { model: validated.model }),
        ...(validated.effort && { effort: validated.effort }),
        ...(validated.serviceTier && { serviceTier: validated.serviceTier }),
      };
      const receipt = deviceId
        ? await client.createWorkspaceSession({
            deviceId,
            agent: selectedChannel.agent,
            cwd: effectiveCwd,
            text: promptText,
            requestId,
            settings,
            mentions,
            ...(canInheritPierMcp && detail.session.pierMcp && { pierMcp: detail.session.pierMcp }),
            sourceSessionId: detail.session.id,
            lineageKind: 'switch-runtime',
          })
        : await client.create(selectedChannel.agent, effectiveCwd, promptText, requestId, {
            settings,
            mentions,
            ...(canInheritPierMcp && detail.session.pierMcp && { pierMcp: detail.session.pierMcp }),
            sourceSessionId: detail.session.id,
            lineageKind: 'switch-runtime',
          });
      return { receipt, originSessionId };
    },
    onSuccess: ({ receipt, originSessionId }) => {
      void cache.invalidateQueries({ queryKey: pierKeys.catalog });
      if (receipt.sessionId && sessionInUrl() === originSessionId) navigate(receipt.sessionId);
      close();
    },
    onError: (cause) => {
      if (shouldRotateForkRequestId(cause)) rotateRequestId();
    },
  });

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !createMutation.isPending) {
        close();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, createMutation.isPending]);

  const sourceLabel = cleanedSourceTitle;
  const canSubmit =
    Boolean(selectedChannel) &&
    !createMutation.isPending &&
    !catalogQuery.isLoading &&
    !validationError &&
    !proxyModelState.missingModel;

  return (
    <div
      className="new-session-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !createMutation.isPending) close();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="continue-session-title"
        className="new-session continue-session-panel"
        data-testid="continue-session-dialog"
      >
        <header>
          <div className="share-panel-head">
            <h2 id="continue-session-title">{isEn ? 'Continue in New Chat' : '在新会话中继续'}</h2>
            <p className="share-panel-sub">
              {isEn
                ? 'Start a fresh session on a healthy runtime or channel with an @mention back to the original session.'
                : '在健康的运行时或通道开启新会话，自动通过 @原会话 继承上下文与工作目录'}
            </p>
          </div>
          <button
            type="button"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={createMutation.isPending}
            onClick={close}
          >
            ×
          </button>
        </header>

        {failureBanner && (
          <div
            className={
              'escape-failure-banner' + (failureBanner.tone === 'danger' ? ' is-danger' : '')
            }
            data-testid="continue-dialog-failure"
          >
            <span className="escape-failure-headline">{failureBanner.headline}</span>
            {failureBanner.detail && (
              <span className="escape-failure-detail">{failureBanner.detail}</span>
            )}
            {lastFailure?.links?.length ? (
              <FailureActionLinks links={lastFailure.links} isEn={isEn} compact />
            ) : null}
          </div>
        )}

        <div className="continue-mention-preview" data-testid="continue-mention-preview">
          <span>{isEn ? 'Linked reference:' : '将自动携带引用：'}</span>
          <span className="continue-mention-pill">@{sourceLabel}</span>
        </div>

        <form
          className="fork-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) createMutation.mutate();
          }}
        >
          <div>
            <span className="continue-section-label">
              {isEn ? 'Target Runtime & Channel' : '目标运行时与模型通道'}
            </span>
            {catalogQuery.isLoading ? (
              <p className="share-panel-sub">
                {isEn ? 'Loading available channels…' : '正在加载可用运行时与通道…'}
              </p>
            ) : catalogQuery.error ? (
              <p role="alert" className="problem">
                {problem(catalogQuery.error)}
              </p>
            ) : channels.length === 0 ? (
              <p role="alert" className="problem">
                {isEn ? 'No creatable runtimes available.' : '当前设备没有可新建会话的运行时。'}
              </p>
            ) : (
              <div
                className="continue-channel-list"
                role="radiogroup"
                aria-label={isEn ? 'Target Runtime & Channel' : '目标运行时与模型通道'}
                data-testid="continue-channel-list"
              >
                {channels.map((ch) => {
                  const key = channelKey(ch);
                  const selected = selectedChannel ? channelKey(selectedChannel) === key : false;
                  const exhausted = isChannelExhaustedNow(ch.exhaustion);
                  const resetLabel = formatResetTimeLabel(ch.exhaustion?.resetsAt);
                  const isCurrent =
                    ch.agent === detail.session.agent && ch.providerId === currentProviderId;
                  const isRecommended = recommended ? channelKey(recommended) === key : false;
                  return (
                    <button
                      type="button"
                      key={key}
                      role="radio"
                      aria-checked={selected}
                      data-testid={`continue-channel-${ch.agent}-${ch.providerId}`}
                      className={
                        'continue-channel-item' +
                        (selected ? ' is-selected' : '') +
                        (exhausted ? ' is-exhausted' : '')
                      }
                      disabled={createMutation.isPending}
                      onClick={() => {
                        if (!selected) {
                          setModel('');
                          setEffort(undefined);
                          setServiceTier(undefined);
                        }
                        setSelectedKey(key);
                        createMutation.reset();
                        rotateRequestId();
                      }}
                    >
                      <span className="continue-channel-head">
                        <AgentLogo agent={ch.agent} size="sm" />
                        <span className="continue-channel-title">{ch.agentLabel}</span>
                      </span>
                      <span className="continue-channel-sub">
                        {ch.providerId === nativeProviderId
                          ? isEn
                            ? 'Native (default)'
                            : ch.providerLabel
                          : ch.providerLabel}
                      </span>
                      <span className="continue-channel-tags">
                        {exhausted && (
                          <span className="continue-channel-tag is-exhausted">
                            {resetLabel
                              ? isEn
                                ? `Quota exhausted (resets ~${resetLabel})`
                                : `额度已耗尽（预计 ${resetLabel} 恢复）`
                              : isEn
                                ? 'Quota exhausted'
                                : '额度已耗尽'}
                          </span>
                        )}
                        {!exhausted && isRecommended && (
                          <span className="continue-channel-tag is-recommended">
                            {isEn ? 'Recommended' : '推荐'}
                          </span>
                        )}
                        {isCurrent && (
                          <span className="continue-channel-tag">{isEn ? 'Current' : '当前'}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {selectedChannel && (
            <div className="fork-model-row">
              <span className="launch-label">{isEn ? 'Target Model' : '目标模型'}</span>
              <div data-testid="continue-model-picker">
                <ReplyModelPicker
                  agent={selectedChannel.agent}
                  cwd={effectiveCwd}
                  client={client}
                  deviceId={deviceId}
                  providerId={selectedChannel.providerId}
                  providerDefaultModel={proxyModelState.pickerDefaultModel}
                  hideAgentLogo
                  allowManualModel={selectedChannel.mode === 'proxy'}
                  placement="bottom-start"
                  value={normalizeTargetModelSettings({
                    model: model.trim() || undefined,
                    effort,
                    serviceTier,
                  })}
                  configurable={modelConfigurable}
                  disabled={createMutation.isPending}
                  onChange={(settings) => {
                    const normalized = normalizeTargetModelSettings(settings);
                    setModel(normalized?.model ?? '');
                    setEffort(normalized?.effort);
                    setServiceTier(normalized?.serviceTier);
                    createMutation.reset();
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
              data-testid="continue-proxy-model-status"
            >
              {proxyModelState.statusMessage}
            </p>
          )}

          {explicitModelUnlisted && (
            <p role="status" className="share-panel-sub" data-testid="continue-unlisted-model-hint">
              {isEn
                ? `Model "${trimmedModel}" is not listed in the current proxy catalog; submitting will send it as entered.`
                : `模型「${trimmedModel}」不在当前代理目录中，提交时将按手动输入的模型发送。`}
            </p>
          )}

          {cwdAlignedToBound && boundCwd && (
            <p className="share-panel-sub" data-testid="continue-bound-cwd-hint">
              {isEn
                ? `Target runtime is bound to ${boundCwd}; the new session will align to that directory.`
                : `目标运行时当前绑定项目目录 ${boundCwd}，新会话将自动对齐该目录。`}
            </p>
          )}

          <label className="continue-include-check">
            <input
              type="checkbox"
              checked={includeInstruction}
              disabled={createMutation.isPending}
              data-testid="continue-include-instruction"
              onChange={(event) => {
                setIncludeInstruction(event.target.checked);
                rotateRequestId();
              }}
            />
            <span>
              {isEn
                ? 'Include the last failed instruction and continue immediately'
                : '自动带上最近失败的指令并立即续跑'}
            </span>
          </label>

          {includeInstruction && (
            <label>
              {isEn ? 'Instruction to continue (editable)' : '续跑指令预览（可微调）'}
              <textarea
                rows={3}
                value={instruction}
                disabled={createMutation.isPending}
                data-testid="continue-instruction-input"
                placeholder={
                  isEn
                    ? 'Enter or refine the instruction for the new session…'
                    : '输入或微调要在新会话中继续执行的指令…'
                }
                onChange={(event) => {
                  setInstruction(event.target.value);
                  rotateRequestId();
                }}
              />
            </label>
          )}

          {(validationError || createMutation.error) && (
            <>
              <p role="alert" className="problem" data-testid="continue-dialog-error">
                {validationError ?? problem(createMutation.error, isEn ? 'en' : 'zh')}
              </p>
              {!validationError &&
                createMutation.error instanceof PierClientError &&
                createMutation.error.code === RUNTIME_RELOAD_REQUIRED_CODE &&
                !deviceId && (
                  <RuntimeReloadAction
                    client={client}
                    details={createMutation.error.details}
                    isEn={isEn}
                    variant="inline"
                    onReloaded={() => createMutation.reset()}
                  />
                )}
            </>
          )}

          <div className="continue-actions">
            <button
              type="button"
              className="btn"
              disabled={createMutation.isPending}
              onClick={close}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className={'btn' + (canSubmit ? ' btn-primary' : '')}
              disabled={!canSubmit}
              data-testid="continue-confirm-btn"
            >
              <Icon name="arrowRight" size={14} />
              <span>
                {createMutation.isPending
                  ? isEn
                    ? 'Creating…'
                    : '正在创建新会话…'
                  : isEn
                    ? 'Continue in New Chat'
                    : '确认并在新会话中继续'}
              </span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
