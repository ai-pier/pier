import { useEffect, useRef, useState } from 'react';
import { isCancelledError, type QueryClient } from '@tanstack/react-query';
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
  /** Optional diagnostic callback invoked on non-cancellation prefetch failures. */
  onPrefetchError?: (sessionId: string, error: unknown) => void;
}

export function isPrefetchCancellationError(error: unknown): boolean {
  if (isCancelledError(error)) return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Single source of truth for safe background/stale query cancellation:
 * only cancels queries that currently have zero mounted observers so an active
 * main pane, side drawer pane, or split view is never interrupted.
 */
export function cancelUnobservedQueries(
  cache: QueryClient,
  filters: { queryKey: readonly unknown[]; exact?: boolean },
): Promise<void> {
  return cache.cancelQueries({
    ...filters,
    predicate: (query) => query.getObserversCount() === 0,
  });
}

/**
 * Low-priority, bounded-concurrency hover/focus session detail prefetcher.
 *
 * - Debounces pointer/focus sweeps across the sidebar so fast mouseovers never fan out.
 * - Allows at most 1 in-flight unobserved prefetch at a time and cancels only unobserved candidates.
 * - Yields immediately when a primary P0 detail load is active.
 * - Skips sessions already observed by any mounted pane, already fetching, or fresh within `staleTimeMs`.
 */
export class SessionPrefetchScheduler {
  private readonly cache: QueryClient;
  private readonly getQueryOptions: (sessionId: string) => SessionPrefetchTarget;
  private readonly debounceMs: number;
  private readonly staleTimeMs: number;
  private readonly isPrimaryLoading: () => boolean;
  private readonly onPrefetchError?: (sessionId: string, error: unknown) => void;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlightSessionId: string | undefined;
  private disposed = false;

  constructor(options: SessionPrefetchSchedulerOptions) {
    this.cache = options.cache;
    this.getQueryOptions = options.getQueryOptions;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_PREFETCH_DEBOUNCE_MS);
    this.staleTimeMs = Math.max(0, options.staleTimeMs ?? DEFAULT_PREFETCH_STALE_MS);
    this.isPrimaryLoading = options.isPrimaryLoading ?? (() => false);
    this.onPrefetchError = options.onPrefetchError;
  }

  private isObservedOrFetching(queryKey: readonly unknown[]): boolean {
    const existing = this.cache.getQueryCache().find({ queryKey, exact: true });
    if (!existing) return false;
    return existing.getObserversCount() > 0 || existing.state.fetchStatus === 'fetching';
  }

  schedule(sessionId: string | undefined, activeSelectedId?: string): void {
    if (this.disposed) return;
    if (!sessionId || sessionId === activeSelectedId) {
      this.cancelPending();
      return;
    }
    this.cancelPending();
    if (this.isObservedOrFetching(this.getQueryOptions(sessionId).queryKey)) {
      return;
    }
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
    void cancelUnobservedQueries(this.cache, {
      queryKey: this.getQueryOptions(current).queryKey,
      exact: true,
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelInFlight();
  }

  private async runPrefetch(sessionId: string): Promise<void> {
    if (this.disposed || this.isPrimaryLoading()) return;
    const queryOptions = this.getQueryOptions(sessionId);
    const existing = this.cache
      .getQueryCache()
      .find({ queryKey: queryOptions.queryKey, exact: true });
    if (existing) {
      if (existing.getObserversCount() > 0 || existing.state.fetchStatus === 'fetching') {
        return;
      }
      if (
        existing.state.status === 'success' &&
        Date.now() - existing.state.dataUpdatedAt < this.staleTimeMs
      ) {
        return;
      }
    }

    if (this.inFlightSessionId && this.inFlightSessionId !== sessionId) {
      const prev = this.inFlightSessionId;
      void cancelUnobservedQueries(this.cache, {
        queryKey: this.getQueryOptions(prev).queryKey,
        exact: true,
      });
    }

    this.inFlightSessionId = sessionId;
    try {
      await this.cache.fetchQuery({
        queryKey: queryOptions.queryKey,
        queryFn: queryOptions.queryFn,
        staleTime: this.staleTimeMs,
      });
    } catch (error) {
      if (!isPrefetchCancellationError(error)) {
        this.onPrefetchError?.(sessionId, error);
        if (typeof console !== 'undefined' && typeof console.debug === 'function') {
          console.debug('[ai-pier] Session prefetch failed:', sessionId, error);
        }
      }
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
 * Cancel unobserved in-flight queries for the previously selected session once the
 * current render's query observers have switched to the newly selected session,
 * so stale requests never starve the new session while active side/split panes
 * observing the same session stay untouched.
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
      queueMicrotask(() => {
        void cancelUnobservedQueries(cache, { queryKey: lifecycle.keys.session(prev) });
      });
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
