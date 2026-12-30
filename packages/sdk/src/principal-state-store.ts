import {
  createSafeReadCursorMap,
  extractAttentionChangedFromEvent,
  extractReadCursorsFromEvent,
  mergeMonotonicReadCursorMaps,
  sanitizeReadCursorMap,
  type AttentionDismissalsSnapshot,
  type PierEvent,
  type PrincipalStateSnapshot,
} from '@ai-pier/core';
import type { SharedEventStream, SharedEventStreamState } from './shared-event-stream.ts';

export interface PrincipalStateClient {
  readPrincipalState?(options?: { signal?: AbortSignal }): Promise<PrincipalStateSnapshot>;
  readSessionReadCursors?(options?: {
    sessionIds?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Record<string, string>>;
  attentionDismissalsSnapshot?(options?: {
    signal?: AbortSignal;
  }): Promise<AttentionDismissalsSnapshot>;
  attentionDismissals?(options?: { signal?: AbortSignal }): Promise<Record<string, string>>;
}

export interface PrincipalStateStoreSnapshot {
  readonly hydrated: boolean;
  readonly principalId: string | undefined;
  readonly readCursors: Readonly<Record<string, string>>;
  readonly attentionDismissals: Readonly<Record<string, string>>;
  readonly attentionRevision: number;
  readonly version: number;
}

export interface PrincipalStateStoreOptions {
  client: PrincipalStateClient;
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  disabled?: boolean;
  onError?: (error: unknown) => void;
}

function sameStringMap(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError',
  );
}

/**
 * Shared per-principal state store for read cursors and attention dismissals.
 *
 * - Consumes live `session.read_cursors.updated` and `attention.changed` SSE events.
 * - Merges read cursors monotonically so late/stale HTTP responses can never regress progress.
 * - Guards attention dismissals with monotonic server `revision` so out-of-order HTTP responses
 *   never overwrite newer cross-device dismiss/restore operations.
 * - Resets local state cleanly if the authenticated `principalId` changes.
 */
export class PrincipalStateStore {
  private readonly client: PrincipalStateClient;
  private readonly eventStream?: Pick<SharedEventStream, 'subscribe'>;
  private readonly disabled: boolean;
  private readonly onError?: (error: unknown) => void;
  private readonly listeners = new Set<() => void>();

  private hydrated = false;
  private principalId: string | undefined;
  private readCursors: Record<string, string> = createSafeReadCursorMap();
  private attentionDismissals: Record<string, string> = createSafeReadCursorMap();
  private attentionRevision = 0;
  private version = 0;
  private snapshot: PrincipalStateStoreSnapshot;

  private unsubscribeStream?: () => void;
  private inflightRefresh?: Promise<PrincipalStateSnapshot | undefined>;
  private refreshAbort?: AbortController;
  private disposed = false;

  constructor(options: PrincipalStateStoreOptions) {
    this.client = options.client;
    this.eventStream = options.eventStream;
    this.disabled = Boolean(options.disabled);
    this.onError = options.onError;
    this.snapshot = this.buildSnapshot();
    if (!this.disabled && this.eventStream) {
      this.attachStream();
    }
  }

  getSnapshot = (): PrincipalStateStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  applyReadCursors(incoming: Readonly<Record<string, string>>): boolean {
    if (this.disposed) return false;
    const { cursors, changed } = mergeMonotonicReadCursorMaps(this.readCursors, incoming);
    if (!changed) return false;
    this.readCursors = cursors;
    this.emit();
    return true;
  }

  applyAttentionDismissals(
    incoming: Readonly<Record<string, string>>,
    revision?: number,
    principalId?: string,
  ): boolean {
    if (this.disposed) return false;
    const principalChanged =
      Boolean(principalId) && Boolean(this.principalId) && principalId !== this.principalId;
    if (principalChanged) {
      this.resetForPrincipal(principalId);
    } else if (principalId && !this.principalId) {
      this.principalId = principalId;
    }

    if (revision !== undefined) {
      if (revision < this.attentionRevision) return false;
      const sanitized = sanitizeReadCursorMap(incoming);
      const revAdvanced = revision > this.attentionRevision;
      const dataChanged = !sameStringMap(this.attentionDismissals, sanitized);
      if (!revAdvanced && !dataChanged && !principalChanged) return false;
      this.attentionRevision = revision;
      this.attentionDismissals = sanitized;
      this.emit();
      return true;
    }

    const sanitized = sanitizeReadCursorMap(incoming);
    if (sameStringMap(this.attentionDismissals, sanitized) && !principalChanged) return false;
    this.attentionDismissals = sanitized;
    this.emit();
    return true;
  }

  async refresh(options?: { signal?: AbortSignal }): Promise<PrincipalStateSnapshot | undefined> {
    if (this.disposed || this.disabled) return undefined;
    if (this.inflightRefresh) return this.inflightRefresh;

    const controller = new AbortController();
    this.refreshAbort = controller;
    const externalSignal = options?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const run = (async (): Promise<PrincipalStateSnapshot | undefined> => {
      try {
        const remote = await this.fetchAuthoritativeSnapshot(controller.signal);
        if (this.disposed || controller.signal.aborted || !remote) return undefined;
        this.applyAuthoritativeSnapshot(remote);
        return remote;
      } catch (err) {
        if (!this.disposed && !controller.signal.aborted && !isAbortError(err)) {
          this.onError?.(err);
        }
        return undefined;
      } finally {
        externalSignal?.removeEventListener('abort', onExternalAbort);
        if (this.refreshAbort === controller) {
          this.refreshAbort = undefined;
        }
        this.inflightRefresh = undefined;
      }
    })();

    this.inflightRefresh = run;
    return run;
  }

  reset(): void {
    if (this.disposed) return;
    this.hydrated = false;
    this.principalId = undefined;
    this.readCursors = createSafeReadCursorMap();
    this.attentionDismissals = createSafeReadCursorMap();
    this.attentionRevision = 0;
    this.emit();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.refreshAbort?.abort();
    this.refreshAbort = undefined;
    this.unsubscribeStream?.();
    this.unsubscribeStream = undefined;
    this.listeners.clear();
  }

  private resetForPrincipal(nextPrincipalId: string | undefined): void {
    this.principalId = nextPrincipalId;
    this.readCursors = createSafeReadCursorMap();
    this.attentionDismissals = createSafeReadCursorMap();
    this.attentionRevision = 0;
  }

  private async fetchAuthoritativeSnapshot(
    signal: AbortSignal,
  ): Promise<PrincipalStateSnapshot | undefined> {
    if (typeof this.client.readPrincipalState === 'function') {
      return this.client.readPrincipalState({ signal });
    }
    const [readCursors, attention] = await Promise.all([
      typeof this.client.readSessionReadCursors === 'function'
        ? this.client.readSessionReadCursors({ signal })
        : Promise.resolve(createSafeReadCursorMap()),
      typeof this.client.attentionDismissalsSnapshot === 'function'
        ? this.client.attentionDismissalsSnapshot({ signal })
        : typeof this.client.attentionDismissals === 'function'
          ? this.client.attentionDismissals({ signal }).then((dismissals) => ({
              dismissals,
              revision: this.attentionRevision,
            }))
          : Promise.resolve({ dismissals: createSafeReadCursorMap(), revision: 0 }),
    ]);
    return {
      principalId: this.principalId ?? 'admin',
      readCursors: sanitizeReadCursorMap(readCursors),
      attentionDismissals: sanitizeReadCursorMap(attention.dismissals),
      attentionRevision: attention.revision,
      serverNow: new Date().toISOString(),
    };
  }

  private applyAuthoritativeSnapshot(remote: PrincipalStateSnapshot): void {
    const nextPrincipal = remote.principalId?.trim() || undefined;
    const principalChanged =
      Boolean(nextPrincipal) && Boolean(this.principalId) && nextPrincipal !== this.principalId;

    let changed = !this.hydrated;
    this.hydrated = true;

    if (principalChanged) {
      this.resetForPrincipal(nextPrincipal);
      changed = true;
    } else if (nextPrincipal && !this.principalId) {
      this.principalId = nextPrincipal;
    }

    const mergedCursors = mergeMonotonicReadCursorMaps(this.readCursors, remote.readCursors);
    if (mergedCursors.changed) {
      this.readCursors = mergedCursors.cursors;
      changed = true;
    }

    const remoteRev =
      typeof remote.attentionRevision === 'number' && Number.isSafeInteger(remote.attentionRevision)
        ? remote.attentionRevision
        : 0;
    if (principalChanged || remoteRev >= this.attentionRevision) {
      const sanitizedDismissals = sanitizeReadCursorMap(remote.attentionDismissals);
      if (
        remoteRev > this.attentionRevision ||
        !sameStringMap(this.attentionDismissals, sanitizedDismissals)
      ) {
        this.attentionRevision = remoteRev;
        this.attentionDismissals = sanitizedDismissals;
        changed = true;
      }
    }

    if (changed) this.emit();
  }

  private attachStream(): void {
    if (!this.eventStream || this.unsubscribeStream) return;
    let sawDisconnect = false;
    this.unsubscribeStream = this.eventStream.subscribe(
      (event: PierEvent) => {
        if (this.disposed) return;
        const cursors = extractReadCursorsFromEvent(event);
        if (cursors) {
          this.applyReadCursors(cursors);
          return;
        }
        const attention = extractAttentionChangedFromEvent(event);
        if (attention) {
          this.applyAttentionDismissals(
            attention.dismissals,
            attention.revision,
            attention.principalId,
          );
        }
      },
      {
        types: ['session.read_cursors.updated', 'attention.changed'],
        onReady: (_cursor, reset) => {
          if (reset || sawDisconnect) {
            sawDisconnect = false;
            void this.refresh();
          }
        },
        onStateChange: (state: SharedEventStreamState) => {
          if (state === 'reconnecting' || state === 'closed') {
            sawDisconnect = true;
          } else if (state === 'open' && sawDisconnect) {
            sawDisconnect = false;
            void this.refresh();
          }
        },
      },
    );
  }

  private buildSnapshot(): PrincipalStateStoreSnapshot {
    return {
      hydrated: this.hydrated,
      principalId: this.principalId,
      readCursors: this.readCursors,
      attentionDismissals: this.attentionDismissals,
      attentionRevision: this.attentionRevision,
      version: this.version,
    };
  }

  private emit(): void {
    this.version += 1;
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

export function createPrincipalStateStore(
  options: PrincipalStateStoreOptions,
): PrincipalStateStore {
  return new PrincipalStateStore(options);
}
