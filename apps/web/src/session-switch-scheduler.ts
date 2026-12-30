import { useEffect, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { historyLimits } from '@ai-pier/core';
import type { WorkspaceLifecycle } from './session-thread-pane-types.ts';

export const DEFAULT_PREFETCH_DEBOUNCE_MS = 80;
export const DEFAULT_PREFETCH_STALE_MS = 10_000;

export interface SessionPrefetchTarget {
  queryKey: readonly unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
}

export interface SessionPrefetchSchedulerOptions {
  cache: QueryClient;
  getQueryOptions: (sessionId: string) => SessionPrefetchTarget;
  debounceMs?: number;
  staleTimeMs?: number;
  /** Returns true while a primary P0 session switch is still loading. */
  isPrimaryLoading?: () => boolean;
}

/**
 * Low-priority, bounded-concurrency hover/focus session detail prefetcher.
 *
 * - Debounces pointer/focus sweeps across the sidebar so fast mouseovers never fan out.
 * - Allows at most 1 in-flight prefetch at a time and cancels superseded candidates.
 * - Yields immediately when a primary P0 detail load is active.
 * - Skips sessions whose cached detail is already fresh within `staleTimeMs`.
 */
export class SessionPrefetchScheduler {
  private readonly cache: QueryClient;
  private readonly getQueryOptions: (sessionId: string) => SessionPrefetchTarget;
  private readonly debounceMs: number;
  private readonly staleTimeMs: number;
  private readonly isPrimaryLoading: () => boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlightSessionId: string | undefined;
  private disposed = false;

  constructor(options: SessionPrefetchSchedulerOptions) {
    this.cache = options.cache;
    this.getQueryOptions = options.getQueryOptions;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_PREFETCH_DEBOUNCE_MS);
    this.staleTimeMs = Math.max(0, options.staleTimeMs ?? DEFAULT_PREFETCH_STALE_MS);
    this.isPrimaryLoading = options.isPrimaryLoading ?? (() => false);
  }

  schedule(sessionId: string | undefined, activeSelectedId?: string): void {
    if (this.disposed) return;
    if (!sessionId || sessionId === activeSelectedId) {
      this.cancelPending();
      return;
    }
    this.cancelPending();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.isPrimaryLoading()) return;
      void this.runPrefetch(sessionId);
    }, this.debounceMs);
  }

  cancelPending(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  cancelInFlight(): void {
    this.cancelPending();
    const current = this.inFlightSessionId;
    if (!current) return;
    this.inFlightSessionId = undefined;
    void this.cache.cancelQueries({
      queryKey: this.getQueryOptions(current).queryKey,
      exact: true,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelInFlight();
  }

  private async runPrefetch(sessionId: string): Promise<void> {
    const queryOptions = this.getQueryOptions(sessionId);
    const existing = this.cache.getQueryState(queryOptions.queryKey);
    if (
      existing &&
      existing.status === 'success' &&
      Date.now() - existing.dataUpdatedAt < this.staleTimeMs
    ) {
      return;
    }

    if (this.inFlightSessionId && this.inFlightSessionId !== sessionId) {
      const prev = this.inFlightSessionId;
      void this.cache.cancelQueries({
        queryKey: this.getQueryOptions(prev).queryKey,
        exact: true,
      });
    }

    this.inFlightSessionId = sessionId;
    try {
      await this.cache.prefetchQuery({
        queryKey: queryOptions.queryKey,
        queryFn: queryOptions.queryFn,
        staleTime: this.staleTimeMs,
      });
    } catch {
      // Prefetch errors are non-fatal; actual selection will surface any real error.
    } finally {
      if (this.inFlightSessionId === sessionId) {
        this.inFlightSessionId = undefined;
      }
    }
  }
}

export function createLifecyclePrefetchTarget(
  lifecycle: WorkspaceLifecycle,
): (sessionId: string) => SessionPrefetchTarget {
  return (sessionId: string) =>
    lifecycle.detailOptions(sessionId, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    });
}

/**
 * Cancel in-flight queries for the previously selected session immediately when selection
 * changes so stale detail/live/history requests never starve the newly selected session.
 */
export function useCancelStaleSessionQueries(
  cache: QueryClient,
  lifecycle: WorkspaceLifecycle,
  selected: string,
): void {
  const prevSelectedRef = useRef<string>(selected);
  useEffect(() => {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selected;
    if (prev && prev !== selected) {
      void cache.cancelQueries({ queryKey: lifecycle.keys.session(prev) });
    }
  }, [cache, lifecycle, selected]);
}

/**
 * Gate secondary background work (rich editor prewarm, secondary plugin slots) until
 * after the newly selected session's primary transcript has painted at least one frame.
 */
export function useDeferredSecondaryReady(selected: string, primaryPainted: boolean): boolean {
  const [readyForSession, setReadyForSession] = useState<string>('');
  useEffect(() => {
    if (!selected || !primaryPainted) {
      setReadyForSession('');
      return;
    }
    let cancelled = false;
    let rafId: number | undefined;
    const markReady = () => {
      if (!cancelled) setReadyForSession(selected);
    };
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        if (!cancelled) markReady();
      });
    } else {
      const timer = setTimeout(markReady, 0);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    return () => {
      cancelled = true;
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [selected, primaryPainted]);
  return Boolean(selected) && primaryPainted && readyForSession === selected;
}
