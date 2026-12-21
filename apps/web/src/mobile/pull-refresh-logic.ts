import { overlays } from './overlay-presence.ts';

export const PULL_MAX_PX = 84;
export const PULL_THRESHOLD_PX = 56;
export const PULL_SETTLED_PX = 44;
export const PULL_DEADZONE_PX = 6;

const OVERLAY_SELECTOR =
  'dialog[open], [role="menu"], [role="listbox"], .modal-overlay, .new-session-overlay, .pier-dialog-overlay, .pier-sp-backdrop, .drawer-backdrop';

export type PullRefreshPhase = 'idle' | 'pulling' | 'ready' | 'refreshing' | 'done' | 'reloading';
export type PullGestureDecision = 'pending' | 'pull' | 'ignore';
export type PullRefreshOutcome = 'updated' | 'reloading' | 'failed';

export interface PullToRefreshState {
  phase: PullRefreshPhase;
  pullDistance: number;
  progress: number;
  dragging: boolean;
}

export const IDLE_PULL_STATE: PullToRefreshState = {
  phase: 'idle',
  pullDistance: 0,
  progress: 0,
  dragging: false,
};

/** Asymptotic rubber-band damping bounded strictly within [0, maxDistance]. */
export function computePullDistance(rawDeltaY: number, maxDistance = PULL_MAX_PX): number {
  if (!Number.isFinite(rawDeltaY) || rawDeltaY <= 0 || maxDistance <= 0) return 0;
  const damped = maxDistance * (1 - Math.exp(-rawDeltaY / (maxDistance * 1.25)));
  return Math.min(maxDistance, Math.max(0, damped));
}

export function shouldTriggerPullRefresh(
  pullDistance: number,
  threshold = PULL_THRESHOLD_PX,
): boolean {
  return Number.isFinite(pullDistance) && pullDistance >= threshold;
}

/** Decide whether a single-finger touch delta at scrollTop should engage pull-to-refresh. */
export function classifyPullGesture(
  deltaX: number,
  deltaY: number,
  scrollTop: number,
  deadzone = PULL_DEADZONE_PX,
): PullGestureDecision {
  if (!Number.isFinite(scrollTop) || scrollTop > 0) return 'ignore';
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (absX < deadzone && absY < deadzone) return 'pending';
  if (deltaY > 0 && deltaY > absX) return 'pull';
  return 'ignore';
}

export function normalizeServerVersion(version: unknown): string | undefined {
  if (typeof version !== 'string') return undefined;
  const trimmed = version.trim();
  return trimmed || undefined;
}

export function hasServerVersionChanged(
  initialVersion: string | undefined,
  latestVersion: string | undefined,
): boolean {
  const initial = normalizeServerVersion(initialVersion);
  const latest = normalizeServerVersion(latestVersion);
  return Boolean(initial && latest && initial !== latest);
}

export function isEditableElement(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  const tag = node.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function isSoftKeyboardOpen(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.body.hasAttribute('data-pier-vv')) return true;
  return Boolean(document.querySelector('.app-frame[data-keyboard-open]'));
}

export function hasBlockingOverlay(): boolean {
  if (overlays.length > 0) return true;
  if (typeof document === 'undefined') return false;
  for (const el of document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)) {
    if (el.closest('dialog:not([open])')) continue;
    if (el.getClientRects().length > 0) return true;
  }
  return false;
}

export function isAtScrollTop(scrollElement: HTMLElement, target: EventTarget | null): boolean {
  if (scrollElement.scrollTop > 0) return false;
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== scrollElement) {
    if (node.scrollTop > 0) return false;
    node = node.parentElement;
  }
  return true;
}
