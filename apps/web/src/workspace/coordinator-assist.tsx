import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { historyLimits, type Detail, type Session } from '@ai-pier/core';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import { resolveWorkspaceAccess } from '@ai-pier/react/shell';
import {
  ADMIN_ONLY_COORDINATOR_CAPABILITIES,
  canDirectSendForTier,
  detectSensitiveSecretInRequest,
  formatCoordinatorAssistPrompt,
  isEligibleCoordinatorSession,
  isSessionIdleForDirectSend,
  PierClientError,
  sessionDisplayTitle,
  type CoordinatorResolutionTier,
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
import { hasDraftContent } from '../draft-schema.ts';
import { loadDraft, type Draft } from '../environment.ts';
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
  standalone?: boolean;
}

const TOAST_DURATION_MS = 5500;

function isLoopbackHost(): boolean {
  if (typeof location === 'undefined') return true;
  const host = location.hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isEmptyDraft(draft: Draft): boolean {
  return !hasDraftContent(draft) && !draft.requestId;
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
  demo = false,
  workspaceInfo,
  locale,
  isEn,
  closeOverlays,
  selectSession,
  previewSession,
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
  previewSession?: (sessionId: string) => void;
  openNewSession: (
    opts?: Parameters<PierWebPluginHost['openNewSession']>[0] & CoordinatorOpenNewSessionOptions,
  ) => void;
}) {
  const [notice, setNotice] = useState<CoordinatorAssistNotice | null>(null);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const openExistingTarget = useCallback(
    (sessionId: string) => {
      if (previewSession) previewSession(sessionId);
      else selectSession(sessionId);
    },
    [previewSession, selectSession],
  );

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
      if (!isEmptyDraft(loadDraft(session.id))) return false;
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

      // 1. Hard-block secrets across ALL request fields before touching drafts, overlays, or network.
      if (detectSensitiveSecretInRequest({ ...request, intent: trimmedIntent }).matched) {
        return { outcome: 'cancelled', reason: 'secret-blocked' };
      }

      // 2. Host locks delivery before resolving target session.
      const requestedDelivery: 'draft' | 'send-if-ready' =
        request.delivery === 'send-if-ready' ? 'send-if-ready' : 'draft';
      const explicitTargetId = request.targetSessionId?.trim();

      // 3. Only wait for the session catalog when targeting an explicit session ID;
      // default standalone setup sessions do not depend on existing session listings.
      if (explicitTargetId && !catalogLoaded && sessions.length === 0) {
        showNotice(
          'info',
          isEn
            ? 'Session catalog is not ready yet — please try again in a moment.'
            : '正在加载会话列表，请稍后再试。',
        );
        return { outcome: 'cancelled', reason: 'catalog-loading' };
      }

      // 4. Multi-tenant / non-admin guardrails.
      const access = await resolveWorkspaceAccess(api);
      if (!access.isAdmin && ADMIN_ONLY_COORDINATOR_CAPABILITIES.has(request.capability)) {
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

      // Re-scan the assembled final prompt so secrets cannot slip through composed context.
      if (
        detectSensitiveSecretInRequest({ ...request, intent: trimmedIntent }, promptText).matched
      ) {
        return { outcome: 'cancelled', reason: 'secret-blocked' };
      }

      const openStandaloneSession = (targetUnavailable: boolean): PierCoordinatorAssistResult => {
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

        // Preserve ANY existing home draft — including pure-image, file-attachment (e.g. PDF),
        // or mention-only drafts — via the shared `hasDraftContent` single source of truth,
        // and persist generic standalone + MCP intent so reload keeps the exact creation contract.
        writeComposerDraft(
          homeDraftId,
          hasDraftContent(existingHome)
            ? {
                ...existingHome,
                text: combineDraftText(existingHome.text, promptText),
                standalone: true,
                enableMcp: true,
              }
            : { text: promptText, standalone: true, enableMcp: true },
        );

        openNewSession({
          enableMcp: true,
          standalone: true,
          ...(request.title?.trim() ? { titleHint: request.title.trim() } : {}),
          ...(request.targetScope === 'hub-local' ? { deviceId: '' } : {}),
          loadFromHomeDraft: true,
        });
        closeOverlays();
        const isHubLocal = request.targetScope === 'hub-local';
        showNotice(
          'info',
          targetUnavailable
            ? isHubLocal
              ? isEn
                ? 'Target session is unavailable. Opened a standalone setup session (preselected for the Hub local device) with your request prefilled — press Send to start.'
                : '指定会话当前不可用，已为你打开独立配置会话（默认预选 Hub 本机设备）并预填需求，确认后点发送即可开始。'
              : isEn
                ? 'Target session is unavailable. Opened a standalone setup session with your request prefilled — press Send to start.'
                : '指定会话当前不可用，已为你打开独立配置会话并预填需求，确认后点发送即可开始。'
            : isHubLocal
              ? isEn
                ? 'Opened a standalone setup session (preselected for the Hub local device) with your request prefilled — press Send to start.'
                : '已为你打开独立配置会话（默认预选 Hub 本机设备）并预填需求，确认后点发送即可开始。'
              : isEn
                ? 'Opened a standalone setup session with your request prefilled — press Send to start.'
                : '已为你打开独立配置会话并预填需求，确认后点发送即可开始。',
        );
        return { outcome: 'opened-new-session', delivery: 'draft' };
      };

      // Default path: open a standalone new session unless caller explicitly specifies targetSessionId.
      if (!explicitTargetId) {
        return openStandaloneSession(false);
      }

      const candidateFilters = context.filterCoordinatorCandidate
        ? [context.filterCoordinatorCandidate]
        : undefined;
      const explicitSession = sessions.find(
        (session) =>
          session.id === explicitTargetId &&
          isEligibleCoordinatorSession(session, {
            targetScope: request.targetScope,
            candidateFilters,
          }),
      );

      if (!explicitSession) {
        return openStandaloneSession(true);
      }

      const session = explicitSession;
      const tier: CoordinatorResolutionTier = 'explicit';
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
        // Re-check draft state synchronously right after async read probe so a
        // concurrent edit in another tab is never clobbered.
        const preSendDraft = loadDraft(session.id);
        if (preSendDraft.requestId || preSendDraft.failedSend) {
          showNotice(
            'info',
            isEn
              ? `Coordinator “${sessionTitle}” has an unconfirmed message pending verification. Please handle it first.`
              : `目标主控「${sessionTitle}」有未确认投递的消息，请先处理当前消息后再试。`,
          );
          return { outcome: 'cancelled', reason: 'composer-has-unconfirmed-send' };
        }
        if (writable && isEmptyDraft(preSendDraft)) {
          const outgoingRequestId = crypto.randomUUID();
          const submittedAt = Date.now();
          // Immediately stake persistent ownership in the target composer before awaiting network I/O.
          writeComposerDraft(session.id, {
            text: promptText,
            requestId: outgoingRequestId,
            submittedAt,
          });
          try {
            await api.send(session.id, promptText, outgoingRequestId);
            // Only clear the placeholder if we still own it; never wipe a newer draft from another tab.
            const latestAfterSend = loadDraft(session.id);
            if (latestAfterSend.requestId === outgoingRequestId) {
              writeComposerDraft(session.id, { text: '' });
            }
            openExistingTarget(session.id);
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
            const latestAfterErr = loadDraft(session.id);
            const stillOwned = latestAfterErr.requestId === outgoingRequestId;
            if (isUncertainSendError(sendError)) {
              // Preserve the exact requestId + delivery_unknown recovery contract only when
              // we still own the draft (or target draft is empty); never clobber another tab's draft/lock.
              if (stillOwned || isEmptyDraft(latestAfterErr)) {
                const failedSend = {
                  ...buildFailedSendRecord(sendError, locale, outgoingRequestId),
                  code: DELIVERY_UNKNOWN_CODE,
                  requestId: outgoingRequestId,
                };
                writeComposerDraft(session.id, {
                  ...latestAfterErr,
                  text: promptText,
                  requestId: outgoingRequestId,
                  failedSend,
                  submittedAt: latestAfterErr.submittedAt ?? submittedAt,
                });
              }
              openExistingTarget(session.id);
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
            // Definitive client rejection (4xx): release ONLY our own placeholder lock!
            if (stillOwned) {
              writeComposerDraft(session.id, { text: promptText });
              openExistingTarget(session.id);
              closeOverlays();
              requestComposerFocus(session.id);
              showNotice(
                'info',
                isEn
                  ? `Switched to “${sessionTitle}” and prefilled your request for review before sending.`
                  : `已切换到「${sessionTitle}」并将需求预填到输入框，请确认后点击发送。`,
              );
              return { outcome: 'routed', delivery: 'draft', sessionId: session.id, sessionTitle };
            }
            if (latestAfterErr.requestId || latestAfterErr.failedSend) {
              showNotice(
                'info',
                isEn
                  ? `Coordinator “${sessionTitle}” has an unconfirmed message pending verification. Please handle it first.`
                  : `目标主控「${sessionTitle}」有未确认投递的消息，请先处理当前消息后再试。`,
              );
              return { outcome: 'cancelled', reason: 'composer-has-unconfirmed-send' };
            }
            fellBackFromDirectSend = true;
          }
        } else {
          fellBackFromDirectSend = true;
        }
      } else if (requestedDelivery === 'send-if-ready') {
        fellBackFromDirectSend = true;
      }

      // Final ownership guard before appending to draft.
      if (hasUnconfirmedComposerSend(session.id)) {
        showNotice(
          'info',
          isEn
            ? `Coordinator “${sessionTitle}” has an unconfirmed message pending verification. Please handle it first.`
            : `目标主控「${sessionTitle}」有未确认投递的消息，请先处理当前消息后再试。`,
        );
        return { outcome: 'cancelled', reason: 'composer-has-unconfirmed-send' };
      }

      await appendComposerDraft(session.id, { text: promptText, focus: true });
      openExistingTarget(session.id);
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
      openExistingTarget,
      openNewSession,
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
