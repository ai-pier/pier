import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { Detail } from '@ai-pier/core';
import { exchangeStartAt } from '@ai-pier/core/timeline';
import { nearTranscriptEnd, type createTranscriptAutoLoadGuard } from './transcript-viewport.ts';
import { findMessageIndexCached } from './thread-window/outline-index.ts';

export interface TranscriptJump {
  messageId: string;
  turnId?: string;
  nonce?: number;
  align?: 'start' | 'center';
  highlight?: boolean;
}

function resolveJumpTargetIndex(messages: Detail['messages'], jump: TranscriptJump): number {
  if (jump.messageId) {
    const direct = findMessageIndexCached(messages, jump.messageId);
    if (direct >= 0) return direct;
  }
  const targetTurn = jump.turnId?.trim();
  if (targetTurn) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.turnId === targetTurn && messages[i]?.role === 'assistant') return i;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.turnId === targetTurn) return i;
    }
  }
  return -1;
}

interface LandedPin {
  readonly jump: TranscriptJump;
  readonly messageId: string;
}

export function useTranscriptJump({
  jump,
  handledJump,
  messages,
  start,
  viewport,
  guard,
  setFirstId,
  setShowLatest,
  pinnedMessageId,
  setPinnedMessageId,
  flashHighlight,
}: {
  jump?: TranscriptJump;
  handledJump: RefObject<TranscriptJump | undefined>;
  messages: Detail['messages'];
  start: number;
  viewport: RefObject<HTMLDivElement | null>;
  guard: RefObject<ReturnType<typeof createTranscriptAutoLoadGuard> | undefined>;
  setFirstId: Dispatch<SetStateAction<string | undefined>>;
  setShowLatest: Dispatch<SetStateAction<boolean>>;
  pinnedMessageId?: string;
  setPinnedMessageId?: Dispatch<SetStateAction<string | undefined>>;
  flashHighlight(target: HTMLElement): void;
}) {
  const [landedPin, setLandedPin] = useState<LandedPin | undefined>(undefined);
  const landedScrollTopRef = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (!jump || jump === handledJump.current) return;
    const index = resolveJumpTargetIndex(messages, jump);
    if (index < 0) return;
    const resolvedMessageId = messages[index]?.id ?? jump.messageId;
    const exchangeStart = exchangeStartAt(messages, index);
    if (index < start) {
      landedScrollTopRef.current = undefined;
      setFirstId(messages[exchangeStart]?.id);
      // Proactively pin the target exchange so long virtualized threads mount it on the first pass.
      setPinnedMessageId?.(resolvedMessageId);
      return;
    }
    const fallbackId = messages[exchangeStart]?.id;
    const target =
      viewport.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(resolvedMessageId)}"]`,
      ) ??
      (fallbackId && fallbackId !== resolvedMessageId
        ? viewport.current?.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(fallbackId)}"]`,
          )
        : null);
    if (!target) {
      if (setPinnedMessageId && pinnedMessageId !== resolvedMessageId) {
        landedScrollTopRef.current = undefined;
        setPinnedMessageId(resolvedMessageId);
      }
      return;
    }
    if (viewport.current) {
      handledJump.current = jump;
      target.scrollIntoView({ block: jump.align ?? 'start' });
      landedScrollTopRef.current = viewport.current.scrollTop;
      guard.current!.markProgrammaticJump(viewport.current);
      setShowLatest(!guard.current!.isFollowing() && !nearTranscriptEnd(viewport.current));
      if (jump.highlight !== false) {
        flashHighlight(target);
      }
      if (setPinnedMessageId && pinnedMessageId === resolvedMessageId) {
        setLandedPin({ jump, messageId: resolvedMessageId });
      }
    }
  }, [
    jump,
    handledJump,
    start,
    messages,
    viewport,
    guard,
    setFirstId,
    setShowLatest,
    pinnedMessageId,
    setPinnedMessageId,
    flashHighlight,
  ]);

  // Release `pinnedMessageId` after 2 animation frames in an independent effect that does NOT
  // depend on `messages`, so streaming token updates arriving within 2 frames never cancel release.
  useEffect(() => {
    if (
      !landedPin ||
      landedPin.jump !== jump ||
      !setPinnedMessageId ||
      pinnedMessageId !== landedPin.messageId
    ) {
      return;
    }
    const targetId = landedPin.messageId;
    const release = () => {
      landedScrollTopRef.current = undefined;
      setPinnedMessageId((cur) => (cur === targetId ? undefined : cur));
      setLandedPin((cur) => (cur === landedPin ? undefined : cur));
    };
    if (typeof requestAnimationFrame === 'function') {
      let innerRaf = 0;
      const outerRaf = requestAnimationFrame(() => {
        innerRaf = requestAnimationFrame(release);
      });
      return () => {
        cancelAnimationFrame(outerRaf);
        if (innerRaf) cancelAnimationFrame(innerRaf);
      };
    }
    release();
  }, [jump, landedPin, pinnedMessageId, setPinnedMessageId]);

  // Clear any active jump pin immediately if the user actively wheels/touches or scrolls away
  // from the jumped target zone.
  useEffect(() => {
    if (!pinnedMessageId || !setPinnedMessageId) {
      landedScrollTopRef.current = undefined;
      return;
    }
    const el = viewport.current;
    if (!el) return;

    const clearPin = () => {
      if (jump) handledJump.current = jump;
      landedScrollTopRef.current = undefined;
      setPinnedMessageId((cur) => (cur === pinnedMessageId ? undefined : cur));
      setLandedPin((cur) => (cur?.messageId === pinnedMessageId ? undefined : cur));
    };

    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < 1 && Math.abs(event.deltaX) < 1) return;
      clearPin();
    };

    const onTouchMove = () => {
      clearPin();
    };

    const onScroll = () => {
      const originTop = landedScrollTopRef.current;
      if (originTop === undefined) return;
      const awayThreshold = Math.max(160, Math.round(el.clientHeight * 0.5));
      if (Math.abs(el.scrollTop - originTop) > awayThreshold) {
        clearPin();
      }
    };

    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('scroll', onScroll);
    };
  }, [jump, handledJump, pinnedMessageId, setPinnedMessageId, viewport]);
}
