import { useLayoutEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { Detail } from '@ai-pier/core';
import { exchangeStartAt } from '@ai-pier/core/timeline';
import { nearTranscriptEnd, type createTranscriptAutoLoadGuard } from './transcript-viewport.ts';

export interface TranscriptJump {
  messageId: string;
  nonce?: number;
  align?: 'start' | 'center';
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
  flashHighlight(target: HTMLElement): void;
}) {
  useLayoutEffect(() => {
    if (!jump || jump === handledJump.current) return;
    const index = messages.findIndex((m) => m.id === jump.messageId);
    if (index < 0) return;
    const exchangeStart = exchangeStartAt(messages, index);
    if (index < start) {
      setFirstId(messages[exchangeStart].id);
      return;
    }
    const fallbackId = messages[exchangeStart]?.id;
    const target =
      viewport.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(jump.messageId)}"]`,
      ) ??
      (fallbackId && fallbackId !== jump.messageId
        ? viewport.current?.querySelector<HTMLElement>(
            `[data-message-id="${CSS.escape(fallbackId)}"]`,
          )
        : null);
    if (target && viewport.current) {
      handledJump.current = jump;
      target.scrollIntoView({ block: jump.align ?? 'start' });
      guard.current!.markProgrammaticJump(viewport.current);
      setShowLatest(!guard.current!.isFollowing() && !nearTranscriptEnd(viewport.current));
      flashHighlight(target);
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
    flashHighlight,
  ]);
}
