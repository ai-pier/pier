import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  nativeProviderId,
  type CreateCatalogSnapshot,
  type Receipt,
  type SessionMention,
} from '@ai-pier/core';
import type { PierWebPluginHost, SessionEscapeActionsContext } from '@ai-pier/core/plugin';
import type { MattersClient } from '../client.ts';
import { handoverLimits } from '../handover-types.ts';
import type { Matter, MatterDelegation } from '../model.ts';
import {
  buildCoordinatorHandoverPrompt,
  buildDefaultHandoverNote,
  formatEscapeFailureBanner,
  generateUuid,
  pickDefaultHandoverChannel,
} from './coordinator-handover-escape.ts';
import {
  channelKey,
  HandoverChannelPicker,
  type CreateModelListResponse,
} from './HandoverChannelPicker.tsx';
import { Icon } from './Icon.tsx';
import { sanitizeErrorReason } from './web-errors.ts';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

function normalizePathPrefix(raw: string): string {
  const clean = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return clean || '/';
}

function isPathWithinBound(target: string, bound: string): boolean {
  const t = normalizePathPrefix(target);
  const b = normalizePathPrefix(bound);
  if (t === b) return true;
  if (b === '/') return t.startsWith('/');
  return t.startsWith(b + '/');
}

function shouldRotateHandoverRequestId(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown };
  if (candidate.code === 'delivery_unknown') return false;
  return typeof candidate.status === 'number' && candidate.status >= 400;
}

export function CoordinatorHandoverEscapeModal({
  matter,
  fallbackOpenDelegations,
  host,
  client,
  context,
  refreshWorkspaceNow,
  onClose,
}: {
  matter: Matter;
  fallbackOpenDelegations: readonly MatterDelegation[];
  host: PierWebPluginHost;
  client: MattersClient;
  context: SessionEscapeActionsContext;
  refreshWorkspaceNow(): Promise<void>;
  onClose(): void;
}) {
  const { detail, lastFailure, lastFailedUserText, isEn } = context;
  const deviceId = detail.session.device?.id;
  const currentProviderId =
    detail.provider ??
    detail.session.provider ??
    detail.replySelection?.provider ??
    nativeProviderId;
  const sourceTitle = detail.session.title || detail.session.id;

  const initialInstruction = (lastFailedUserText ?? '').trim();
  const [includeInstruction, setIncludeInstruction] = useState(initialInstruction.length > 0);
  const [instruction, setInstruction] = useState(initialInstruction);
  const [note, setNote] = useState(() => buildDefaultHandoverNote(lastFailure, isEn));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [model, setModel] = useState('');
  const [requestId, setRequestId] = useState(() => generateUuid());
  const [submitting, setSubmitting] = useState(false);
  const [phaseLabel, setPhaseLabel] = useState('');
  const [createdSessionId, setCreatedSessionId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState('');

  const catalogQuery = useQuery({
    queryKey: ['matter-handover-escape-catalog', deviceId ?? ''],
    queryFn: ({ signal }) => {
      const query = deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : '';
      return host.request<CreateCatalogSnapshot>('/api/create/catalog' + query, { signal });
    },
    staleTime: 10_000,
    retry: false,
  });

  const matterDetailQuery = useQuery({
    queryKey: ['matter-handover-escape-detail', matter.id, context.sessionId],
    queryFn: ({ signal }) => client.getMatter(matter.id, { sessionId: context.sessionId, signal }),
    staleTime: 10_000,
    retry: false,
  });

  const channels = catalogQuery.data?.channels ?? [];
  const recommended = useMemo(
    () =>
      pickDefaultHandoverChannel(channels, {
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
  const canConfigureModel = Boolean(
    selectedChannel &&
    (selectedChannel.mode === 'proxy' || selectedRuntime?.canListModels !== false),
  );
  const boundCwd = selectedRuntime?.boundCwd?.trim() || undefined;
  const cwdAlignedToBound = Boolean(boundCwd && !isPathWithinBound(detail.session.cwd, boundCwd));
  const effectiveCwd = cwdAlignedToBound && boundCwd ? boundCwd : detail.session.cwd;
  const canInheritPierMcp = Boolean(
    detail.session.pierMcp &&
    (selectedRuntime?.supportsPierMcp === true ||
      (Boolean(deviceId) && selectedRuntime?.supportsPierMcp === undefined)),
  );

  const modelsQuery = useQuery({
    queryKey: [
      'matter-handover-escape-models',
      selectedChannel?.agent ?? '',
      selectedChannel?.providerId ?? '',
      deviceId ?? '',
      effectiveCwd,
    ],
    queryFn: ({ signal }) => {
      if (!selectedChannel) return Promise.resolve<CreateModelListResponse>({ models: [] });
      const params = new URLSearchParams();
      if (effectiveCwd) params.set('cwd', effectiveCwd);
      if (selectedChannel.providerId) params.set('provider', selectedChannel.providerId);
      if (deviceId) params.set('deviceId', deviceId);
      return host.request<CreateModelListResponse>(
        `/api/sources/${encodeURIComponent(selectedChannel.agent)}/create-models?${params}`,
        { signal },
      );
    },
    enabled: canConfigureModel,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (!selectedChannel) return;
    setModel(selectedChannel.mode === 'proxy' ? (selectedChannel.defaultModel ?? '') : '');
  }, [selectedChannel?.agent, selectedChannel?.providerId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, submitting]);

  const failureBanner = useMemo(
    () => (lastFailure ? formatEscapeFailureBanner(lastFailure, isEn) : undefined),
    [lastFailure, isEn],
  );

  const openDelegations = useMemo(() => {
    const source = matterDetailQuery.data?.delegations ?? fallbackOpenDelegations;
    return source.filter(
      (d) => d.supervisorSessionId === context.sessionId && OPEN_DELEGATION_STATUSES.has(d.status),
    );
  }, [matterDetailQuery.data?.delegations, fallbackOpenDelegations, context.sessionId]);

  const rotateRequestId = () => {
    if (!createdSessionId) setRequestId(generateUuid());
  };

  async function executeHandoverStep(targetSessionId: string) {
    setPhaseLabel(isEn ? 'Transferring coordinator ownership…' : '正在原子切换主控权并移交托管单…');
    await client.handoverCoordinator(matter.id, {
      fromSessionId: context.sessionId,
      toSessionId: targetSessionId,
      notify: false,
      ...(note.trim() && { note: note.trim().slice(0, handoverLimits.noteChars) }),
    });
    void refreshWorkspaceNow();
    onClose();
    host.selectSession(targetSessionId);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (createdSessionId) {
      await handleRetryHandover();
      return;
    }
    if (!selectedChannel) {
      setErrorMessage(isEn ? 'No available target channel.' : '当前没有可用的目标通道。');
      return;
    }
    setSubmitting(true);
    setErrorMessage('');
    let nextSessionId: string | undefined;
    try {
      setPhaseLabel(isEn ? 'Creating new coordinator session…' : '正在创建新主控会话…');
      const promptText = buildCoordinatorHandoverPrompt({
        matterId: matter.id,
        matterTitle: matter.title,
        matterSummary: matter.summary,
        sourceSessionId: context.sessionId,
        sourceTitle,
        failure: lastFailure,
        memory: matterDetailQuery.data?.memory,
        openDelegations,
        members: matterDetailQuery.data?.members,
        instruction: includeInstruction ? instruction : undefined,
        note: note.trim() || undefined,
        isEn,
      });
      const mentions: SessionMention[] = [
        {
          sessionId: context.sessionId,
          title: sourceTitle,
          agent: detail.session.agent,
          ...(detail.session.device?.name && { deviceName: detail.session.device.name }),
          cwd: detail.session.cwd,
          mode: 'summary',
        },
      ];
      const trimmedModel = canConfigureModel ? model.trim() : '';
      const settings = {
        provider: selectedChannel.providerId,
        ...(trimmedModel && { model: trimmedModel }),
      };

      const createPayload = {
        agent: selectedChannel.agent,
        cwd: effectiveCwd,
        text: promptText,
        requestId,
        settings,
        mentions,
        ...(canInheritPierMcp && detail.session.pierMcp && { pierMcp: detail.session.pierMcp }),
        sourceSessionId: context.sessionId,
        lineageKind: 'switch-runtime' as const,
      };
      const receipt = deviceId
        ? await host.request<Receipt>('/api/agent-tools', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tool: 'workspace_session_create',
              args: { deviceId, ...createPayload },
            }),
          })
        : await host.request<Receipt>('/api/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(createPayload),
          });

      nextSessionId = receipt.sessionId;
      if (!nextSessionId) {
        throw new Error(
          isEn
            ? 'New session was created without returning a session ID.'
            : '新主控会话创建成功但未返回会话 ID，无法继续交接主控权。',
        );
      }
      setCreatedSessionId(nextSessionId);
      await executeHandoverStep(nextSessionId);
    } catch (err) {
      const reason = sanitizeErrorReason(err, isEn);
      if (nextSessionId) {
        setErrorMessage(
          isEn
            ? `New session (${nextSessionId}) was created, but coordinator handover failed: ${reason}. Click Retry Handover to complete ownership transfer.`
            : `新主控会话（${nextSessionId}）已创建，但主控权交接失败：${reason}。请点击下方「重试主控交接」完成切换，不会重复建会话。`,
        );
      } else {
        if (shouldRotateHandoverRequestId(err)) rotateRequestId();
        setErrorMessage(reason);
      }
    } finally {
      setSubmitting(false);
      setPhaseLabel('');
    }
  }

  async function handleRetryHandover() {
    if (!createdSessionId || submitting) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await executeHandoverStep(createdSessionId);
    } catch (err) {
      const reason = sanitizeErrorReason(err, isEn);
      setErrorMessage(
        isEn ? `Coordinator handover retry failed: ${reason}` : `重试主控交接仍失败：${reason}`,
      );
    } finally {
      setSubmitting(false);
      setPhaseLabel('');
    }
  }

  const canSubmit = Boolean(selectedChannel) && !submitting && !catalogQuery.isLoading;

  return (
    <div
      className="matter-handover-escape-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="matter-handover-escape-title"
        className="matter-handover-escape-dialog"
        data-testid="matter-handover-escape-dialog"
      >
        <header className="matter-handover-escape-head">
          <div className="matter-handover-escape-head-copy">
            <h2 id="matter-handover-escape-title">
              <Icon name="swap" size={15} />
              <span>{isEn ? 'Hand Over to New Lead' : '换新主控接棒'}</span>
            </h2>
            <p className="matter-handover-escape-sub">
              {isEn
                ? 'Launch a healthy replacement coordinator with @mention context, then atomically transfer ownership and open delegations.'
                : '在健康通道启动新主控并携带 @原主控 与事项摘要，随后原子切换主控权与在途托管单'}
            </p>
          </div>
          <button
            type="button"
            className="matter-handover-escape-close"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={submitting}
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </header>

        <form className="matter-handover-escape-form" onSubmit={(e) => void handleSubmit(e)}>
          {failureBanner && (
            <div
              className={
                'matter-handover-escape-banner' +
                (failureBanner.tone === 'danger' ? ' is-danger' : '')
              }
              data-testid="matter-handover-escape-failure"
            >
              <strong>{failureBanner.headline}</strong>
              {failureBanner.detail && <span>{failureBanner.detail}</span>}
            </div>
          )}

          <div
            className="matter-handover-escape-summary"
            data-testid="matter-handover-escape-summary"
          >
            <span className="matter-handover-escape-pill">
              {isEn ? `Matter: ${matter.title}` : `事项：${matter.title}`}
            </span>
            <span className="matter-handover-escape-pill is-mention">@{sourceTitle}</span>
            <span className="matter-handover-escape-pill">
              {isEn
                ? `${openDelegations.length} open delegation(s)`
                : `待移交 ${openDelegations.length} 条在途托管单`}
            </span>
          </div>

          <HandoverChannelPicker
            channels={channels}
            recommended={recommended}
            selectedChannel={selectedChannel}
            currentAgent={detail.session.agent}
            currentProviderId={currentProviderId}
            catalogLoading={catalogQuery.isLoading}
            catalogError={catalogQuery.error}
            availableModels={modelsQuery.data?.models ?? []}
            canConfigureModel={canConfigureModel}
            boundCwdHint={cwdAlignedToBound ? boundCwd : undefined}
            model={model}
            disabled={submitting || Boolean(createdSessionId)}
            isEn={isEn}
            onSelectChannel={(key) => {
              setSelectedKey(key);
              setErrorMessage('');
              rotateRequestId();
            }}
            onModelChange={(next) => {
              setModel(next);
              setErrorMessage('');
              rotateRequestId();
            }}
          />

          <label className="matter-handover-escape-check">
            <input
              type="checkbox"
              className="matter-handover-escape-checkbox"
              checked={includeInstruction}
              disabled={submitting || Boolean(createdSessionId)}
              data-testid="matter-handover-escape-include-instruction"
              onChange={(e) => {
                setIncludeInstruction(e.target.checked);
                rotateRequestId();
              }}
            />
            <span>
              {isEn
                ? 'Include the last failed user request and continue immediately'
                : '自动带上最近失败的用户指令并立即续跑'}
            </span>
          </label>

          {includeInstruction && (
            <label className="matter-handover-escape-field">
              <span>{isEn ? 'Unfinished request (editable)' : '续跑用户诉求（可微调）'}</span>
              <textarea
                rows={3}
                value={instruction}
                disabled={submitting || Boolean(createdSessionId)}
                data-testid="matter-handover-escape-instruction"
                placeholder={
                  isEn
                    ? 'Enter or refine the unfinished user request…'
                    : '输入或微调需要新主控立即继续的用户诉求…'
                }
                onChange={(e) => {
                  setInstruction(e.target.value);
                  rotateRequestId();
                }}
              />
            </label>
          )}

          <label className="matter-handover-escape-field">
            <span>{isEn ? 'Handover note (optional)' : '交接备注（可选）'}</span>
            <input
              type="text"
              className="matter-handover-escape-input"
              maxLength={handoverLimits.noteChars}
              value={note}
              disabled={submitting}
              data-testid="matter-handover-escape-note"
              onChange={(e) => setNote(e.target.value)}
            />
          </label>

          {errorMessage && (
            <div
              role="alert"
              className="matter-handover-escape-error-box"
              data-testid="matter-handover-escape-error"
            >
              <p>{errorMessage}</p>
              {createdSessionId && (
                <div className="matter-handover-escape-error-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="matter-handover-escape-retry-btn"
                    disabled={submitting}
                    onClick={() => void handleRetryHandover()}
                  >
                    {submitting
                      ? isEn
                        ? 'Retrying…'
                        : '正在重试交接…'
                      : isEn
                        ? 'Retry Handover'
                        : '重试主控交接'}
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="matter-handover-escape-actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="matter-handover-escape-confirm-btn"
              disabled={!canSubmit}
            >
              <Icon name="swap" size={14} />
              <span>
                {submitting
                  ? phaseLabel || (isEn ? 'Handing over…' : '正在接棒…')
                  : createdSessionId
                    ? isEn
                      ? 'Retry Handover'
                      : '重试主控交接'
                    : isEn
                      ? 'Create New Lead & Hand Over'
                      : '确认换新主控接棒'}
              </span>
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
