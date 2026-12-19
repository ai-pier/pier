import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { nativeProviderId, type Detail, type ProviderProfile } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { ReplyModelPicker } from './ReplyModelPicker.tsx';
import { navigate, problem } from './environment.ts';
import { pierKeys } from './pier-cache.ts';
import { newForkRequestId, shouldRotateForkRequestId } from './fork-request-id.ts';

export function ForkProviderDialog({
  client,
  detail,
  deviceId,
  fromProvider,
  targetProvider,
  initialPrompt = '',
  close,
  onArmComposer,
}: {
  client: PierClient;
  detail: Detail;
  deviceId?: string;
  fromProvider: ProviderProfile;
  targetProvider: ProviderProfile;
  initialPrompt?: string;
  close(): void;
  onArmComposer?(plan: { provider: ProviderProfile; model?: string }): void;
}) {
  const cache = useQueryClient();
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

  const forkMutation = useMutation({
    mutationFn: () =>
      client.fork(detail.session.id, requestId, {
        ...(trimmedText ? { text: trimmedText } : {}),
        settings: {
          provider: targetProvider.id,
          ...(trimmedModel && { model: trimmedModel }),
        },
      }),
    onSuccess: (receipt) => {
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

  const canForkNow = !forkMutation.isPending && (!requiresPrompt || trimmedText.length > 0);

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
            <h2 id="fork-provider-title">切换模型通道需要 Fork 新会话</h2>
            <p className="share-panel-sub">
              保留当前原会话不变，基于现有上下文分叉出一条绑定新通道的独立会话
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
            <span className="fork-node is-target">{targetProvider.label}</span>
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
          {isTargetProxy && (
            <div className="fork-model-row">
              <span className="launch-label">目标模型</span>
              <div data-testid="fork-model-picker">
                <ReplyModelPicker
                  agent={detail.session.agent}
                  client={client}
                  deviceId={deviceId}
                  providerId={targetProvider.id}
                  providerDefaultModel={targetProvider.defaultModel}
                  hideAgentLogo
                  allowManualModel
                  placement="bottom-start"
                  value={trimmedModel ? { model: trimmedModel } : undefined}
                  configurable={true}
                  disabled={forkMutation.isPending}
                  onChange={(settings) => {
                    setModel(settings?.model ?? '');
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
            <p role="alert" className="problem">
              {problem(forkMutation.error)}
            </p>
          )}

          <div className="fork-actions">
            <button type="button" className="btn" disabled={forkMutation.isPending} onClick={close}>
              取消
            </button>
            {requiresPrompt && onArmComposer && !trimmedText && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={forkMutation.isPending}
                data-testid="fork-arm-btn"
                onClick={() => {
                  onArmComposer({
                    provider: targetProvider,
                    ...(trimmedModel && { model: trimmedModel }),
                  });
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
