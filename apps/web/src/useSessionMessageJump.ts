import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Detail } from '@ai-pier/core';
import type { HostSessionScrollToMessageOptions } from '@ai-pier/core/plugin';
import {
  consumePendingMessageJump,
  subscribeSessionMessageJump,
  type SessionMessageJumpTarget,
} from './message-jump-bus.ts';

const MAX_JUMP_HISTORY_LOADS = 25;
const JUMP_HIGHLIGHT_DURATION_MS = 1600;

export function useMessageJumpHighlight() {
  const highlightedElRef = useRef<HTMLElement | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearHighlight = useCallback(() => {
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = undefined;
    }
    if (highlightedElRef.current) {
      delete highlightedElRef.current.dataset.searchJumpHighlight;
      highlightedElRef.current = null;
    }
  }, []);

  const flashHighlight = useCallback(
    (target: HTMLElement) => {
      clearHighlight();
      // Force reflow so re-highlighting the same message replays the CSS pulse cleanly.
      void target.offsetWidth;
      target.dataset.searchJumpHighlight = 'true';
      highlightedElRef.current = target;
      highlightTimerRef.current = setTimeout(() => {
        if (highlightedElRef.current === target) {
          delete target.dataset.searchJumpHighlight;
          highlightedElRef.current = null;
        }
        highlightTimerRef.current = undefined;
      }, JUMP_HIGHLIGHT_DURATION_MS);
    },
    [clearHighlight],
  );

  return { clearHighlight, flashHighlight };
}

export interface SessionJumpRequest extends SessionMessageJumpTarget {
  turnId?: string;
  align?: 'start' | 'center';
  highlight?: boolean;
}

function findLoadedMessageIdForJump(
  messages: Detail['messages'] | undefined,
  messageId: string,
  turnId?: string,
): string | undefined {
  if (!messages?.length) return undefined;
  if (messageId) {
    const direct = messages.find((m) => m.id === messageId);
    if (direct) return direct.id;
  }
  const targetTurn = turnId?.trim();
  if (targetTurn) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.turnId === targetTurn && messages[i]?.role === 'assistant') {
        return messages[i]!.id;
      }
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.turnId === targetTurn) return messages[i]!.id;
    }
  }
  return undefined;
}

export function useSessionMessageJump(options: {
  selected: string;
  transcript: Pick<Detail, 'messages'> | undefined;
  earlier?: { load(): void; loading: boolean; error?: string };
  jumping?: boolean;
  jumpAroundTurn?(targetId: string): Promise<boolean>;
  offline: boolean;
  registerScrollToMessage?(
    fn:
      | ((
          messageId: string,
          options?: HostSessionScrollToMessageOptions,
        ) => boolean | Promise<boolean>)
      | null,
  ): void;
}) {
  const {
    selected,
    transcript,
    earlier,
    jumping = false,
    jumpAroundTurn,
    offline,
    registerScrollToMessage,
  } = options;
  const jumpNonceRef = useRef(0);
  const jumpHistoryLoadsRef = useRef<{ nonce: number; count: number }>({ nonce: 0, count: 0 });
  const aroundStateRef = useRef<
    { nonce: number; status: 'pending' | 'succeeded' | 'failed' } | undefined
  >(undefined);
  const [jump, setJump] = useState<SessionJumpRequest | undefined>();

  const jumpTo = useCallback(
    (
      messageId: string,
      opts?: { turnId?: string; align?: 'start' | 'center'; highlight?: boolean },
    ) =>
      setJump({
        sessionId: selected,
        messageId,
        ...(opts?.turnId && { turnId: opts.turnId }),
        nonce: --jumpNonceRef.current,
        align: opts?.align ?? 'start',
        ...(opts?.highlight !== undefined && { highlight: opts.highlight }),
      }),
    [selected],
  );

  const latestRef = useRef({ transcript, earlier, jumpAroundTurn, offline });
  latestRef.current = { transcript, earlier, jumpAroundTurn, offline };

  useLayoutEffect(() => {
    if (!registerScrollToMessage) return;
    registerScrollToMessage((rawMessageId, opts) => {
      const messageId = rawMessageId.trim();
      const turnId = opts?.turnId?.trim();
      if (!messageId && !turnId) return false;
      const {
        transcript: curTranscript,
        earlier: curEarlier,
        jumpAroundTurn: curAround,
        offline: curOffline,
      } = latestRef.current;
      const loadedId = findLoadedMessageIdForJump(curTranscript?.messages, messageId, turnId);
      const canFetchHistory = !curOffline && Boolean(curAround || curEarlier);
      if (!loadedId && !canFetchHistory) return false;
      jumpTo(loadedId ?? messageId, {
        ...(turnId && { turnId }),
        align: opts?.align ?? 'center',
        highlight: opts?.highlight ?? true,
      });
      return true;
    });
    return () => registerScrollToMessage(null);
  }, [registerScrollToMessage, jumpTo]);

  useEffect(() => {
    const pending = consumePendingMessageJump(selected);
    // Explicitly clear any stale jump target when switching sessions with no pending jump.
    setJump(pending ? { ...pending, align: 'center' } : undefined);
    return subscribeSessionMessageJump((target) => {
      if (target.sessionId !== selected) return;
      consumePendingMessageJump(selected);
      setJump({ ...target, align: 'center' });
    });
  }, [selected]);

  useEffect(() => {
    if (!jump || jump.sessionId !== selected || !transcript || offline) return;
    if (findLoadedMessageIdForJump(transcript.messages, jump.messageId, jump.turnId)) return;
    if (jumping) return;

    // Single pagination owner: while an `aroundTurn` jump is pending or succeeded for this
    // jump nonce, never race with legacy incremental `earlier.load()` loops.
    if (jumpAroundTurn) {
      const state = aroundStateRef.current;
      if (state?.nonce === jump.nonce) {
        if (state.status === 'pending' || state.status === 'succeeded') return;
      } else {
        const nonce = jump.nonce;
        aroundStateRef.current = { nonce, status: 'pending' };
        const targetTurn = jump.turnId ?? jump.messageId;
        void jumpAroundTurn(targetTurn).then((ok) => {
          if (aroundStateRef.current?.nonce === nonce) {
            aroundStateRef.current = { nonce, status: ok ? 'succeeded' : 'failed' };
          }
        });
        return;
      }
    }

    if (!earlier || earlier.loading || earlier.error) return;
    if (jumpHistoryLoadsRef.current.nonce !== jump.nonce) {
      jumpHistoryLoadsRef.current = { nonce: jump.nonce, count: 0 };
    }
    if (jumpHistoryLoadsRef.current.count >= MAX_JUMP_HISTORY_LOADS) return;
    jumpHistoryLoadsRef.current.count += 1;
    earlier.load();
  }, [jump, selected, transcript, earlier, jumping, jumpAroundTurn, offline]);

  return {
    jump: jump?.sessionId === selected ? jump : undefined,
    jumpTo,
  };
}
