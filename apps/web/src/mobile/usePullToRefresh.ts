import { useEffect, useRef, useState } from 'react';
import {
  IDLE_PULL_STATE,
  PULL_SETTLED_PX,
  PULL_THRESHOLD_PX,
  classifyPullGesture,
  computePullDistance,
  hasBlockingOverlay,
  isAtScrollTop,
  isEditableElement,
  isSoftKeyboardOpen,
  shouldTriggerPullRefresh,
  type PullRefreshOutcome,
  type PullRefreshPhase,
  type PullToRefreshState,
} from './pull-refresh-logic.ts';

export * from './pull-refresh-logic.ts';

const MIN_REFRESH_MS = 260;
const DONE_HOLD_MS = 700;
const RELOAD_DELAY_MS = 450;

export interface UsePullToRefreshOptions {
  scrollElement: HTMLElement | null;
  enabled: boolean;
  onRefresh: () => Promise<PullRefreshOutcome | void>;
  onReload?: () => void;
}

function defaultReload(): void {
  window.location.reload();
}

export function usePullToRefresh({
  scrollElement,
  enabled,
  onRefresh,
  onReload,
}: UsePullToRefreshOptions): PullToRefreshState {
  const [state, setState] = useState<PullToRefreshState>(IDLE_PULL_STATE);
  const phaseRef = useRef<PullRefreshPhase>('idle');
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    const commit = (next: PullToRefreshState) => {
      phaseRef.current = next.phase;
      setState(next);
    };
    if (!enabled || !scrollElement) {
      refreshSeqRef.current += 1;
      if (phaseRef.current !== 'idle') commit(IDLE_PULL_STATE);
      return;
    }

    let disposed = false;
    let suppressTouch = false;
    let resetTimer: ReturnType<typeof setTimeout> | undefined;
    let dwellTimer: ReturnType<typeof setTimeout> | undefined;
    let gesture: {
      startX: number;
      startY: number;
      mode: 'pending' | 'pull';
      distance: number;
    } | null = null;

    const clearTimers = () => {
      clearTimeout(resetTimer);
      clearTimeout(dwellTimer);
      resetTimer = undefined;
      dwellTimer = undefined;
    };

    const runRefresh = async () => {
      const seq = ++refreshSeqRef.current;
      clearTimers();
      commit({ phase: 'refreshing', pullDistance: PULL_SETTLED_PX, progress: 1, dragging: false });
      const startedAt = Date.now();
      let outcome: PullRefreshOutcome = 'updated';
      try {
        const result = await onRefreshRef.current();
        if (result) outcome = result;
      } catch {
        outcome = 'failed';
      }
      if (disposed || seq !== refreshSeqRef.current) return;
      if (outcome === 'reloading') {
        commit({ phase: 'reloading', pullDistance: PULL_SETTLED_PX, progress: 1, dragging: false });
        resetTimer = setTimeout(() => {
          if (!disposed) (onReloadRef.current ?? defaultReload)();
        }, RELOAD_DELAY_MS);
        return;
      }
      const remaining = MIN_REFRESH_MS - (Date.now() - startedAt);
      if (remaining > 0) {
        await new Promise<void>((resolve) => {
          dwellTimer = setTimeout(resolve, remaining);
        });
      }
      if (disposed || seq !== refreshSeqRef.current) return;
      if (outcome === 'failed') {
        commit(IDLE_PULL_STATE);
        return;
      }
      commit({ phase: 'done', pullDistance: PULL_SETTLED_PX, progress: 1, dragging: false });
      resetTimer = setTimeout(() => {
        if (!disposed && seq === refreshSeqRef.current) commit(IDLE_PULL_STATE);
      }, DONE_HOLD_MS);
    };

    const onPointerDownCapture = (event: PointerEvent) => {
      if (event.pointerType === 'touch' && hasBlockingOverlay()) {
        suppressTouch = true;
      }
    };
    const clearSuppressedTouch = () => {
      suppressTouch = false;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (suppressTouch) return;
      if (phaseRef.current === 'refreshing' || phaseRef.current === 'reloading') return;
      if (event.touches.length !== 1) return;
      if (
        isSoftKeyboardOpen() ||
        isEditableElement(document.activeElement) ||
        isEditableElement(event.target) ||
        hasBlockingOverlay()
      ) {
        return;
      }
      if (!isAtScrollTop(scrollElement, event.target)) return;
      const touch = event.touches[0];
      gesture = { startX: touch.clientX, startY: touch.clientY, mode: 'pending', distance: 0 };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!gesture) return;
      if (event.touches.length !== 1 || isSoftKeyboardOpen() || hasBlockingOverlay()) {
        gesture = null;
        if (phaseRef.current === 'pulling' || phaseRef.current === 'ready') commit(IDLE_PULL_STATE);
        return;
      }
      const touch = event.touches[0];
      const deltaX = touch.clientX - gesture.startX;
      const deltaY = touch.clientY - gesture.startY;
      if (gesture.mode === 'pending') {
        const decision = classifyPullGesture(deltaX, deltaY, scrollElement.scrollTop);
        if (decision === 'ignore') {
          gesture = null;
          return;
        }
        if (decision === 'pending') return;
        gesture.mode = 'pull';
        clearTimers();
      }
      if (deltaY <= 0) {
        gesture.distance = 0;
        commit({ phase: 'idle', pullDistance: 0, progress: 0, dragging: true });
        return;
      }
      if (event.cancelable) event.preventDefault();
      const distance = computePullDistance(deltaY);
      gesture.distance = distance;
      const ready = shouldTriggerPullRefresh(distance);
      commit({
        phase: ready ? 'ready' : 'pulling',
        pullDistance: distance,
        progress: Math.min(1, distance / PULL_THRESHOLD_PX),
        dragging: true,
      });
    };

    const onTouchEnd = (event: TouchEvent) => {
      suppressTouch = false;
      if (!gesture) return;
      const { mode, distance } = gesture;
      gesture = null;
      if (mode !== 'pull' || event.type === 'touchcancel' || !shouldTriggerPullRefresh(distance)) {
        if (mode === 'pull' || phaseRef.current === 'pulling' || phaseRef.current === 'ready') {
          commit(IDLE_PULL_STATE);
        }
        return;
      }
      void runRefresh();
    };

    window.addEventListener('pointerdown', onPointerDownCapture, { capture: true, passive: true });
    window.addEventListener('pointerup', clearSuppressedTouch, { capture: true, passive: true });
    window.addEventListener('pointercancel', clearSuppressedTouch, {
      capture: true,
      passive: true,
    });
    scrollElement.addEventListener('touchstart', onTouchStart, { passive: true });
    scrollElement.addEventListener('touchmove', onTouchMove, { passive: false });
    scrollElement.addEventListener('touchend', onTouchEnd, { passive: true });
    scrollElement.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      disposed = true;
      refreshSeqRef.current += 1;
      clearTimers();
      window.removeEventListener('pointerdown', onPointerDownCapture, true);
      window.removeEventListener('pointerup', clearSuppressedTouch, true);
      window.removeEventListener('pointercancel', clearSuppressedTouch, true);
      scrollElement.removeEventListener('touchstart', onTouchStart);
      scrollElement.removeEventListener('touchmove', onTouchMove);
      scrollElement.removeEventListener('touchend', onTouchEnd);
      scrollElement.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [enabled, scrollElement]);

  return state;
}
