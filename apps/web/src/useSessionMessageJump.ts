import { useCallback, useEffect, useRef, useState } from 'react';
import type { Detail } from '@ai-pier/core';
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
}

export function useSessionMessageJump(options: {
  selected: string;
  transcript: Pick<Detail, 'messages'> | undefined;
  earlier?: { load(): void; loading: boolean; error?: string };
  jumpAroundTurn?(targetId: string): Promise<boolean>;
  offline: boolean;
}) {
  const { selected, transcript, earlier, jumpAroundTurn, offline } = options;
  const jumpNonceRef = useRef(0);
  const jumpHistoryLoadsRef = useRef<{ nonce: number; count: number }>({ nonce: 0, count: 0 });
  const aroundAttemptedNonceRef = useRef<number | undefined>(undefined);
  const [jump, setJump] = useState<SessionJumpRequest | undefined>();

  const jumpTo = useCallback(
    (messageId: string, opts?: { turnId?: string; align?: 'start' | 'center' }) =>
      setJump({
        sessionId: selected,
        messageId,
        ...(opts?.turnId && { turnId: opts.turnId }),
        nonce: --jumpNonceRef.current,
        align: opts?.align ?? 'start',
      }),
    [selected],
  );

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
    if (transcript.messages.some((message) => message.id === jump.messageId)) return;

    // Prefer a single bounded `aroundTurn` window fetch instead of pulling dozens of pages into DOM.
    if (jumpAroundTurn && aroundAttemptedNonceRef.current !== jump.nonce) {
      aroundAttemptedNonceRef.current = jump.nonce;
      const targetTurn = jump.turnId ?? jump.messageId;
      void jumpAroundTurn(targetTurn);
      return;
    }

    if (!earlier || earlier.loading || earlier.error) return;
    if (jumpHistoryLoadsRef.current.nonce !== jump.nonce) {
      jumpHistoryLoadsRef.current = { nonce: jump.nonce, count: 0 };
    }
    if (jumpHistoryLoadsRef.current.count >= MAX_JUMP_HISTORY_LOADS) return;
    jumpHistoryLoadsRef.current.count += 1;
    earlier.load();
  }, [jump, selected, transcript, earlier, jumpAroundTurn, offline]);

  return {
    jump: jump?.sessionId === selected ? jump : undefined,
    jumpTo,
  };
}
