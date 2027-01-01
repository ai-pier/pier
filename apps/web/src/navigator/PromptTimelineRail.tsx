import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { SessionPromptEntry } from '@ai-pier/core';
import { useLocale } from '../i18n.tsx';
import { formatPromptTimestamp } from './formatPromptTime.ts';
import type { PromptJumpTarget } from './PromptNavigatorList.tsx';

export interface PromptTimelineRailProps {
  prompts: readonly SessionPromptEntry[];
  loadedMessageIds: ReadonlySet<string>;
  viewportRef: RefObject<HTMLDivElement | null>;
  activePromptId?: string;
  onActivePromptChange?(id: string | undefined): void;
  onJump(target: PromptJumpTarget): void;
}

const MAX_TICKS = 52;

function samplePrompts(prompts: readonly SessionPromptEntry[]): SessionPromptEntry[] {
  if (prompts.length <= MAX_TICKS) return [...prompts];
  const out: SessionPromptEntry[] = [];
  const lastIndex = prompts.length - 1;
  for (let i = 0; i < MAX_TICKS; i += 1) {
    const idx = Math.round((i * lastIndex) / (MAX_TICKS - 1));
    out.push(prompts[idx]!);
  }
  return out;
}

export function PromptTimelineRail({
  prompts,
  loadedMessageIds,
  viewportRef,
  activePromptId,
  onActivePromptChange,
  onJump,
}: PromptTimelineRailProps) {
  const { isEn } = useLocale();
  const [hovered, setHovered] = useState<{ prompt: SessionPromptEntry; topPct: number } | null>(
    null,
  );
  const rafRef = useRef<number>(0);

  const displayPrompts = useMemo(() => {
    const human = prompts.filter((p) => !p.isSynthetic);
    return human.length > 0 ? human : prompts;
  }, [prompts]);

  const ticks = useMemo(() => samplePrompts(displayPrompts), [displayPrompts]);

  // Track the prompt currently nearest the top of the reading viewport with rAF throttling.
  const measureActivePrompt = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport || !onActivePromptChange) return;
    const vpRect = viewport.getBoundingClientRect();
    const anchorY = vpRect.top + Math.min(120, vpRect.height * 0.25);
    const nodes = viewport.querySelectorAll<HTMLElement>('[data-message-id]');
    let bestId: string | undefined;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      const id = node.dataset.messageId;
      if (!id || !loadedMessageIds.has(id)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.bottom < vpRect.top - 40 || rect.top > vpRect.bottom + 40) continue;
      const dist = Math.abs(rect.top - anchorY);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = id;
      }
    }
    if (bestId) onActivePromptChange(bestId);
  }, [viewportRef, loadedMessageIds, onActivePromptChange]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !displayPrompts.length) return;
    const schedule = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        measureActivePrompt();
      });
    };
    schedule();
    viewport.addEventListener('scroll', schedule, { passive: true });
    return () => {
      viewport.removeEventListener('scroll', schedule);
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [viewportRef, displayPrompts.length, measureActivePrompt]);

  if (ticks.length < 2) return null;

  return (
    <div
      className="cnav-rail"
      data-testid="prompt-timeline-rail"
      role="navigation"
      aria-label={isEn ? 'Prompt timeline' : '提问刻度时间轴'}
      onMouseLeave={() => setHovered(null)}
    >
      <div className="cnav-rail-track">
        {ticks.map((prompt, index) => {
          const isActive = activePromptId === prompt.id;
          const isLoaded = loadedMessageIds.has(prompt.id);
          const topPct = ticks.length === 1 ? 50 : (index / (ticks.length - 1)) * 100;
          return (
            <button
              key={prompt.id}
              type="button"
              className="cnav-rail-tick"
              data-prompt-id={prompt.id}
              data-prompt-seq={prompt.seq}
              data-active={isActive || undefined}
              data-loaded={isLoaded || undefined}
              aria-label={`#${prompt.seq} ${prompt.preview}`}
              onMouseEnter={() => setHovered({ prompt, topPct })}
              onFocus={() => setHovered({ prompt, topPct })}
              onBlur={() => setHovered(null)}
              onClick={() => onJump({ id: prompt.id, turnId: prompt.turnId })}
            >
              <span className="cnav-rail-bar" />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          className="cnav-rail-tooltip"
          data-testid="prompt-timeline-tooltip"
          style={{ top: `${Math.min(88, Math.max(8, hovered.topPct))}%` }}
          role="tooltip"
        >
          <div className="cnav-rail-tooltip-head">
            <small>#{hovered.prompt.seq}</small>
            {!loadedMessageIds.has(hovered.prompt.id) && (
              <em className="cnav-flag-history">{isEn ? 'Earlier page' : '跨分页'}</em>
            )}
            {hovered.prompt.at && <time>{formatPromptTimestamp(hovered.prompt.at, isEn)}</time>}
          </div>
          <p>{hovered.prompt.preview}</p>
        </div>
      )}
    </div>
  );
}
