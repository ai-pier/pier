import { useCallback, useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { historyLimits, type Detail, type Session } from '@ai-pier/core';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import {
  formatCoordinatorAssistPrompt,
  isSessionIdleForDirectSend,
  resolveCoordinatorSession,
  sessionDisplayTitle,
  type PierClient,
} from '@ai-pier/sdk';
import { appendComposerDraft, composerFocusEvent } from '../composer-draft.ts';
import { loadDraft } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { pierKeys } from '../pier-cache.ts';
import type { WorkspaceLifecycle } from '../SessionThreadPane.tsx';

export interface CoordinatorAssistNotice {
  id: number;
  tone: 'info' | 'success';
  message: string;
}

const TOAST_DURATION_MS = 5500;

export function useCoordinatorAssist({
  api,
  cache,
  lifecycle,
  sessions,
  selectedSessionId,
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
  selectedSessionId?: string;
  locale: 'zh' | 'en';
  isEn: boolean;
  closeOverlays(): void;
  selectSession(sessionId: string): void;
  openNewSession: PierWebPluginHost['openNewSession'];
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
        Boolean(existingDraft.requestId)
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
      },
    ): Promise<PierCoordinatorAssistResult> => {
      const promptText = formatCoordinatorAssistPrompt(request, { locale });
      if (!promptText) return { outcome: 'cancelled' };

      const resolved = resolveCoordinatorSession({
        sessions,
        selectedSessionId,
        targetSessionId: request.targetSessionId,
        resolverCandidates: context.resolveCoordinatorCandidates(request),
      });

      closeOverlays();

      if (resolved.kind === 'cold-start') {
        openNewSession({
          enableMcp: true,
          ...(request.title?.trim() ? { titleHint: request.title.trim() } : {}),
          initialText: promptText,
        });
        showNotice(
          'info',
          isEn
            ? 'No active session yet. Opened a new coordinator chat with your request prefilled — press Send to start.'
            : '尚未创建会话，已为你打开支持主控的新对话并预填需求，确认后点发送即可开始。',
        );
        return { outcome: 'opened-new-session', delivery: 'draft' };
      }

      const { session } = resolved;
      const sessionTitle = sessionDisplayTitle(session);
      selectSession(session.id);

      let fellBackFromDirectSend = false;
      if (request.delivery === 'send-if-ready') {
        const writable = await canDirectSendToSession(session);
        if (writable) {
          try {
            await api.send(session.id, promptText, crypto.randomUUID());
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
          } catch {
            fellBackFromDirectSend = true;
          }
        } else {
          fellBackFromDirectSend = true;
        }
      }

      await appendComposerDraft(session.id, { text: promptText, focus: true });
      if (typeof window !== 'undefined') {
        // Re-focus once the switched console pane has committed to the DOM.
        setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent(composerFocusEvent, { detail: { sessionId: session.id } }),
          );
        }, 60);
      }

      showNotice(
        'info',
        fellBackFromDirectSend
          ? isEn
            ? `Switched to “${sessionTitle}”. It is currently busy or unavailable for instant send, so your request is prefilled in the composer.`
            : `已切换到「${sessionTitle}」主控；当前忙碌或暂不可直发，已将需求安全预填到输入框，就绪后点发送即可。`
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
      closeOverlays,
      isEn,
      locale,
      openNewSession,
      selectedSessionId,
      selectSession,
      sessions,
      showNotice,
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
