import type { BubblePresentation } from '@ai-pier/core/plugin';
import type { CaptainDecisionCard, CaptainDecisionOption } from '../model.ts';
import { KNOWN_STATIC_CAPTAIN_ROLE_POINTERS } from '../role-pointer.ts';

const KNOWN_TRAILING_STATIC_POINTERS = KNOWN_STATIC_CAPTAIN_ROLE_POINTERS.map((pointer) => ({
  pointer,
  trailing: `\n\n${pointer}`,
}));

/**
 * Strips ONLY an exact known static trailing `<pier-captain>` role pointer emitted by
 * `formatCaptainFirstTurnText` (current or historical versions). Arbitrary or injected
 * `<pier-captain>` tags anywhere else in user/external messages are preserved verbatim
 * to prevent hidden prompt injection.
 */
export function transformCaptainBubble(text: string): BubblePresentation {
  const normalized = text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
  const trimmedEnd = normalized.trimEnd();
  for (const entry of KNOWN_TRAILING_STATIC_POINTERS) {
    if (trimmedEnd === entry.pointer) {
      return { text: '', pills: [{ label: 'Captain', tone: 'muted' }] };
    }
    if (trimmedEnd.endsWith(entry.trailing)) {
      const cleaned = trimmedEnd.slice(0, trimmedEnd.length - entry.trailing.length).trimEnd();
      return { text: cleaned, pills: [{ label: 'Captain', tone: 'muted' }] };
    }
  }
  return { text };
}

export type CaptainDockPanel = 'decision' | 'running' | 'digest' | null;

export const SCROLL_AUTO_FOLD_DISTANCE_PX = 120;
export const SCROLL_AUTO_RESTORE_DISTANCE_PX = 24;
export const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 320;

export interface CaptainDockState {
  activePanel: CaptainDockPanel;
  scrollFolded: boolean;
  manuallyClosed: boolean;
  initializedWithDecisions: boolean;
  selectedDecisionId: string | null;
  newArrivedCount: number;
  seenDecisionIds: ReadonlySet<string>;
}

export function createInitialDockState(): CaptainDockState {
  return {
    activePanel: null,
    scrollFolded: false,
    manuallyClosed: false,
    initializedWithDecisions: false,
    selectedDecisionId: null,
    newArrivedCount: 0,
    seenDecisionIds: new Set<string>(),
  };
}

/**
 * Reconciles dock UI state whenever the server decision list changes:
 * - Auto-expands single-card decision pager on first arrival when not manually closed or scroll-folded.
 * - Counts newly arrived unseen decisions (`+N` badge) while collapsed or viewing another tray.
 * - Keeps pagination cursor pinned to the current decision ID or clamps safely when removed.
 */
export function reconcileDockDecisions(
  prev: CaptainDockState,
  decisions: readonly CaptainDecisionCard[],
  hasRouteTarget: boolean,
): CaptainDockState {
  const currentIds = new Set(decisions.map((d) => d.id));

  if (decisions.length === 0) {
    return {
      ...prev,
      activePanel: prev.activePanel === 'decision' ? null : prev.activePanel,
      scrollFolded: false,
      manuallyClosed: false,
      selectedDecisionId: null,
      newArrivedCount: 0,
      seenDecisionIds: currentIds,
    };
  }

  let newlyAdded = 0;
  for (const d of decisions) {
    if (!prev.seenDecisionIds.has(d.id)) {
      newlyAdded += 1;
    }
  }

  const nextSelectedId =
    prev.selectedDecisionId && currentIds.has(prev.selectedDecisionId)
      ? prev.selectedDecisionId
      : decisions[0]!.id;

  const canAutoExpand =
    !hasRouteTarget &&
    prev.activePanel === null &&
    !prev.scrollFolded &&
    !prev.manuallyClosed &&
    (!prev.initializedWithDecisions || prev.seenDecisionIds.size === 0);

  if (canAutoExpand) {
    return {
      activePanel: 'decision',
      scrollFolded: false,
      manuallyClosed: false,
      initializedWithDecisions: true,
      selectedDecisionId: nextSelectedId,
      newArrivedCount: 0,
      seenDecisionIds: currentIds,
    };
  }

  const isDecisionVisible = prev.activePanel === 'decision';
  return {
    ...prev,
    initializedWithDecisions: true,
    selectedDecisionId: nextSelectedId,
    newArrivedCount: isDecisionVisible ? 0 : prev.newArrivedCount + newlyAdded,
    seenDecisionIds: isDecisionVisible
      ? currentIds
      : new Set([...prev.seenDecisionIds, ...currentIds]),
  };
}

export function toggleDockPanel(
  prev: CaptainDockState,
  panel: Exclude<CaptainDockPanel, null>,
  decisions: readonly CaptainDecisionCard[],
): CaptainDockState {
  if (panel === 'decision' && decisions.length === 0) {
    return prev;
  }
  const nextPanel: CaptainDockPanel = prev.activePanel === panel ? null : panel;
  const currentIds = new Set(decisions.map((d) => d.id));
  return {
    ...prev,
    activePanel: nextPanel,
    scrollFolded: false,
    manuallyClosed: nextPanel === null && panel === 'decision',
    newArrivedCount: nextPanel === 'decision' ? 0 : prev.newArrivedCount,
    seenDecisionIds: nextPanel === 'decision' ? currentIds : prev.seenDecisionIds,
  };
}

export function closeDockPanels(prev: CaptainDockState): CaptainDockState {
  return {
    ...prev,
    activePanel: null,
    scrollFolded: false,
    manuallyClosed: prev.activePanel === 'decision' ? true : prev.manuallyClosed,
  };
}

export function applyTranscriptScrollMetrics(
  prev: CaptainDockState,
  metrics: {
    scrollTop: number;
    distanceFromBottom: number;
    scrollHeight: number;
    clientHeight: number;
  },
  decisions: readonly CaptainDecisionCard[],
  hasRouteTarget: boolean,
  nowMs: number,
  suppressUntilMs: number,
  previousScrollTop: number | null = null,
): CaptainDockState {
  if (nowMs < suppressUntilMs) return prev;
  if (metrics.scrollHeight <= metrics.clientHeight + 4) return prev;

  const movedUpward = previousScrollTop === null || metrics.scrollTop < previousScrollTop - 2;
  if (
    movedUpward &&
    metrics.distanceFromBottom > SCROLL_AUTO_FOLD_DISTANCE_PX &&
    prev.activePanel === 'decision'
  ) {
    return {
      ...prev,
      activePanel: null,
      scrollFolded: true,
    };
  }

  if (
    metrics.distanceFromBottom < SCROLL_AUTO_RESTORE_DISTANCE_PX &&
    prev.scrollFolded &&
    prev.activePanel === null &&
    decisions.length > 0 &&
    !hasRouteTarget
  ) {
    return {
      ...prev,
      activePanel: 'decision',
      scrollFolded: false,
      newArrivedCount: 0,
      seenDecisionIds: new Set(decisions.map((d) => d.id)),
    };
  }

  return prev;
}

export function resolveDecisionIndex(
  decisions: readonly CaptainDecisionCard[],
  selectedDecisionId: string | null,
): number {
  if (decisions.length === 0) return -1;
  if (!selectedDecisionId) return 0;
  const idx = decisions.findIndex((d) => d.id === selectedDecisionId);
  return idx >= 0 ? idx : 0;
}

export function sortDecisionOptions(
  options: readonly CaptainDecisionOption[],
): CaptainDecisionOption[] {
  const recommended: CaptainDecisionOption[] = [];
  const rest: CaptainDecisionOption[] = [];
  for (const opt of options) {
    if (opt.recommended) recommended.push(opt);
    else rest.push(opt);
  }
  return [...recommended, ...rest];
}

export function getDecisionSourceLabel(card: CaptainDecisionCard): string {
  return card.matterTitle?.trim() || card.sessionTitle?.trim() || card.matterId || card.sessionId;
}
