import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { historyLimits, type Detail, type Session } from '@ai-pier/core';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import { resolveWorkspaceAccess } from '@ai-pier/react';
import {
  canDirectSendForTier,
  detectSensitiveSecret,
  formatCoordinatorAssistPrompt,
  isSessionIdleForDirectSend,
  PierClientError,
  resolveCoordinatorSession,
  sessionDisplayTitle,
  type PierClient,
  type PierWorkspace,
} from '@ai-pier/sdk';
import {
  appendComposerDraft,
  combineDraftText,
  hasUnconfirmedComposerSend,
  requestComposerFocus,
  writeComposerDraft,
} from '../composer-draft.ts';
import { buildFailedSendRecord, DELIVERY_UNKNOWN_CODE } from '../composer-failed-send.ts';
import { discardImages } from '../draft-images.ts';
import { loadDraft } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { draftKey, pendingCreation } from '../new-session-draft.ts';
import { pierKeys } from '../pier-cache.ts';
import type { WorkspaceLifecycle } from '../SessionThreadPane.tsx';

export interface CoordinatorAssistNotice {
  id: number;
  tone: 'info' | 'success';
  message: string;
}

export interface CoordinatorOpenNewSessionOptions {
  pluginData?: Record<string, unknown>;
  titleHint?: string;
  initialText?: string;
  enableMcp?: boolean;
  sourceSessionId?: string;
  deviceId?: string;
  loadFromHomeDraft?: boolean;
}

const TOAST_DURATION_MS = 5500;
const ADMIN_ONLY_CAPABILITIES = new Set(['workspace.settings', 'plugins', 'providers']);

function isLoopbackHost(): boolean {
  if (typeof location === 'undefined') return true;
  const host = location.hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isUncertainSendError(error: unknown): boolean {
  if (error instanceof PierClientError) {
    if (error.code === DELIVERY_UNKNOWN_CODE) return true;
    if (
      error.status === 0 ||
      error.status === 408 ||
      error.status === 502 ||
      error.status === 503 ||
      error.status === 504
    ) {
      return true;
    }
    if (error.status >= 400 && error.status < 500) return false;
    return error.status >= 500;
  }
  return true;
}

export function useCoordinatorAssist({
  api,
  cache,
  lifecycle,
  sessions,
  catalogLoaded = true,
  selectedSessionId,
  demo = false,
  workspaceInfo,
  locale,
  isEn,
  closeOverlays,
  selectSession,
  openNewSession,
}: {
  api: PierClient;
  cache: QueryClient;
  lifecycle: WorkspaceLifecycle;
  sessions: readonly Session[];
  catalogLoaded?: boolean;
  selectedSessionId?: string;
  demo?: boolean;
  workspaceInfo?: Pick<PierWorkspace, 'id' | 'name' | 'role'>;
  locale: 'zh' | 'en';
  isEn: boolean;
  closeOverlays(): void;
  selectSession(sessionId: string): void;
  openNewSession: (
    opts?: Parameters<PierWebPluginHost['openNewSession']>[0] & CoordinatorOpenNewSessionOptions,
  ) => void;
}) {
  const [notice, setNotice] = useState<CoordinatorAssistNotice | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const dismissNotice = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setNotice(null);
  }, []);

  const showNotice = useCallback((tone: CoordinatorAssistNotice['tone'], message: string) => {
    if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    const id = ++seqRef.current;
    setNotice({ id, tone, message });
    timerRef.current = setTimeout(() => {
      setNotice((current) => (current?.id === id ? null : current));
      timerRef.current = undefined;
    }, TOAST_DURATION_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    };
  }, []);

  const canDirectSendToSession = useCallback(
    async (session: Session): Promise<boolean> => {
      if (!isSessionIdleForDirectSend(session)) return false;
      const existingDraft = loadDraft(session.id);
      if (
        existingDraft.text.trim().length > 0 ||
        (existingDraft.images?.length ?? 0) > 0 ||
        Boolean(existingDraft.requestId) ||
        Boolean(existingDraft.failedSend)
      ) {
        return false;
      }
      const cachedDetail = cache.getQueryData<Detail>(
        lifecycle.detailOptions(session.id, {
          recentTurns: historyLimits.recentTurns,
          toolBodies: 'on-demand',
        }).queryKey,
      );
      if (cachedDetail) {
        return cachedDetail.access.mode === 'reply';
      }
      try {
        const fetched = await api.read(session.id, { recentTurns: 1 });
        return fetched.access.mode === 'reply';
      } catch {
        return false;
      }
    },
    [api, cache, lifecycle],
  );

  const configureWithCoordinator = useCallback(
    async (
      request: PierCoordinatorAssistRequest,
      context: {
        resolveCoordinatorCandidates(request: PierCoordinatorAssistRequest): readonly string[];
        filterCoordinatorCandidate?: (session: Session) => boolean;
      },
    ): Promise<PierCoordinatorAssistResult> => {
      const trimmedIntent = request.intent.trim();
      if (!trimmedIntent) return { outcome: 'cancelled' };

      // 1. Hard-block secrets before touching resolvers, drafts, overlays, or network.
      if (detectSensitiveSecret(trimmedIntent).matched) {
        return { outcome: 'cancelled', reason: 'secret-blocked' };
      }

      // 2. Host locks delivery before invoking any plugin resolver.
      const requestedDelivery: 'draft' | 'send-if-ready' =
        request.delivery === 'send-if-ready' ? 'send-if-ready' : 'draft';

      // 3. Avoid misclassifying an in-flight initial catalog load as 0-session cold start.
      if (!catalogLoaded && sessions.length === 0) {
        showNotice(
          'info',
          isEn
            ? 'Still loading sessions — please try again in a moment.'
            : '正在加载会话列表，请稍后再试。',
        );
        return { outcome: 'cancelled', reason: 'catalog-loading' };
      }

      // 4. Multi-tenant / non-admin guardrails.
      const access = await resolveWorkspaceAccess(api);
      if (!access.isAdmin && ADMIN_ONLY_CAPABILITIES.has(request.capability)) {
        showNotice(
          'info',
          isEn
            ? 'Only workspace administrators can run this configuration action.'
            : '仅工作区管理员可执行此配置操作。',
        );
        return { outcome: 'cancelled', reason: 'restricted' };
      }

      const effectiveWorkspace = workspaceInfo ?? cache.getQueryData<PierWorkspace>(['devices']);
      const isLocalSingleMachineAdmin =
        access.isAdmin && isLoopbackHost() && effectiveWorkspace?.role !== 'node';
      const targetLabel =
        request.targetScope === 'hub-local'
          ? effectiveWorkspace?.name
            ? `${effectiveWorkspace.name} (Hub)`
            : isEn
              ? 'Hub local host'
              : 'Hub 本机'
          : effectiveWorkspace?.name || undefined;

      const promptText = formatCoordinatorAssistPrompt(
        { ...request, intent: trimmedIntent },
        { locale, targetLabel },
      );
      if (!promptText) return { outcome: 'cancelled' };

      const candidateFilters = context.filterCoordinatorCandidate
        ? [context.filterCoordinatorCandidate]
        : undefined;

      const resolved = resolveCoordinatorSession({
        sessions,
        selectedSessionId,
        targetSessionId: request.targetSessionId,
        targetScope: request.targetScope,
        resolverCandidates: request.targetSessionId?.trim()
          ? []
          : context.resolveCoordinatorCandidates(request),
        candidateFilters,
      });

      if (resolved.kind === 'cold-start') {
        const homeDraftId = demo ? 'home-composer.demo' : 'home-composer';
        const pendingKey = demo ? draftKey + '.demo' : draftKey;
        const existingHome = loadDraft(homeDraftId);
        if (existingHome.failedSend || pendingCreation(pendingKey)) {
          showNotice(
            'info',
            isEn
              ? 'Your new-session composer has an unconfirmed send pending. Please resolve it first.'
              : '新建会话草稿中有未确认的发送记录，请先处理当前消息后再试。',
          );
          return { outcome: 'cancelled', reason: 'composer-has-unconfirmed-send' };
        }

        if (existingHome.text.trim().length > 0) {
          writeComposerDraft(homeDraftId, {
            ...existingHome,
            text: combineDraftText(existingHome.text, promptText),
          });
        } else {
          if (existingHome.images?.length) {
            void discardImages(existingHome.images).catch(() => {});
          }
          writeComposerDraft(homeDraftId, { text: promptText });
        }

        openNewSession({
          enableMcp: true,
          ...(request.title?.trim() ? { titleHint: request.title.trim() } : {}),
          ...(request.targetScope === 'hub-local' ? { deviceId: '' } : {}),
          loadFromHomeDraft: true,
        });
        closeOverlays();
        showNotice(
          'info',
          request.targetScope === 'hub-local'
            ? isEn
              ? 'No eligible Hub-local session yet. Opened a Hub-local coordinator chat with your request prefilled — press Send to start.'
              : '当前 Hub 本机暂无合格会话，已为你打开锁定 Hub 本机的新主控对话并预填需求，确认后点发送即可开始。'
            : isEn
              ? 'No active session yet. Opened a new coordinator chat with your request prefilled — press Send to start.'
              : '尚未创建会话，已为你打开支持主控的新对话并预填需求，确认后点发送即可开始。',
        );
        return { outcome: 'opened-new-session', delivery: 'draft' };
      }

      const { session, tier } = resolved;
      const sessionTitle = sessionDisplayTitle(session);

      // 5. Fail closed if the target composer holds an unconfirmed/recovering message.
      if (hasUnconfirmedComposerSend(session.id)) {
        showNotice(
          'info',
          isEn
            ? `Coordinator “${sessionTitle}” has an unconfirmed message pending verification. Please handle it first.`
            : `目标主控「${sessionTitle}」有未确认投递的消息，请先处理当前消息后再试。`,
        );
        return { outcome: 'cancelled', reason: 'composer-has-unconfirmed-send' };
      }

      const allowDirectSend =
        requestedDelivery === 'send-if-ready' &&
        canDirectSendForTier(tier) &&
        isLocalSingleMachineAdmin;

      let fellBackFromDirectSend = false;
      if (allowDirectSend) {
        const writable = await canDirectSendToSession(session);
        if (writable) {
          const outgoingRequestId = crypto.randomUUID();
          try {
            await api.send(session.id, promptText, outgoingRequestId);
            selectSession(session.id);
            closeOverlays();
            void Promise.all([
              cache.invalidateQueries({ queryKey: pierKeys.session(session.id) }),
              cache.invalidateQueries({ queryKey: pierKeys.catalog }),
            ]);
            showNotice(
              'success',
              isEn
                ? `Sent to coordinator “${sessionTitle}”. It is handling your request now.`
                : `已发送给「${sessionTitle}」主控，正在为你处理配置。`,
            );
            return { outcome: 'routed', delivery: 'sent', sessionId: session.id, sessionTitle };
          } catch (sendError) {
            if (isUncertainSendError(sendError)) {
              // Preserve the exact requestId + delivery_unknown recovery contract so the
              // user never resends the same mutation under a fresh UUID.
              const existing = loadDraft(session.id);
              const failedSend = {
                ...buildFailedSendRecord(sendError, locale, outgoingRequestId),
                code: DELIVERY_UNKNOWN_CODE,
                requestId: outgoingRequestId,
              };
              writeComposerDraft(session.id, {
                ...existing,
                text: promptText,
                requestId: outgoingRequestId,
                failedSend,
                submittedAt: Date.now(),
              });
              selectSession(session.id);
              closeOverlays();
              requestComposerFocus(session.id);
              showNotice(
                'info',
                isEn
                  ? `Delivery to “${sessionTitle}” was unconfirmed. Kept the original request ID in the composer for safe verification — do not duplicate it.`
                  : `发送到「${sessionTitle}」主控的结果未确认，已保留原请求 ID 在目标会话中等待核对与安全重试。`,
              );
              return { outcome: 'routed', delivery: 'draft', sessionId: session.id, sessionTitle };
            }
            fellBackFromDirectSend = true;
          }
        } else {
          fellBackFromDirectSend = true;
        }
      } else if (requestedDelivery === 'send-if-ready') {
        fellBackFromDirectSend = true;
      }

      await appendComposerDraft(session.id, { text: promptText, focus: true });
      selectSession(session.id);
      closeOverlays();
      requestComposerFocus(session.id);

      showNotice(
        'info',
        fellBackFromDirectSend
          ? isEn
            ? `Switched to “${sessionTitle}” and prefilled your request for review before sending.`
            : `已切换到「${sessionTitle}」并将需求预填到输入框，请确认后点击发送。`
          : isEn
            ? `Switched to coordinator “${sessionTitle}”. Add any details and press Send to finish.`
            : `已为你切换到「${sessionTitle}」主控，补充细节后点发送即可完成配置。`,
      );

      return { outcome: 'routed', delivery: 'draft', sessionId: session.id, sessionTitle };
    },
    [
      api,
      cache,
      canDirectSendToSession,
      catalogLoaded,
      closeOverlays,
      demo,
      isEn,
      locale,
      openNewSession,
      selectedSessionId,
      selectSession,
      sessions,
      showNotice,
      workspaceInfo,
    ],
  );

  return { notice, dismissNotice, configureWithCoordinator };
}

export function CoordinatorAssistToast({
  notice,
  isEn,
  onDismiss,
}: {
  notice: CoordinatorAssistNotice | null;
  isEn: boolean;
  onDismiss(): void;
}) {
  if (!notice) return null;
  return (
    <div
      className={`coordinator-assist-toast is-${notice.tone}`}
      role="status"
      aria-live="polite"
      data-testid="coordinator-assist-toast"
    >
      <span className="coordinator-assist-toast-icon" aria-hidden="true">
        <Icon name={notice.tone === 'success' ? 'check' : 'sparkles'} size={15} />
      </span>
      <span className="coordinator-assist-toast-text">{notice.message}</span>
      <button
        type="button"
        className="coordinator-assist-toast-close"
        aria-label={isEn ? 'Dismiss notice' : '关闭提示'}
        onClick={onDismiss}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
