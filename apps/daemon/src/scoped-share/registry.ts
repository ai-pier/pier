import { isValidScopedProviderKey, PierError, type ScopedShareProvider } from '@ai-pier/core';

export type ScopedShareRegistryLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type ScopedShareRegistryLogger = (
  level: ScopedShareRegistryLogLevel,
  fields: Record<string, unknown>,
  message: string,
) => void;

export interface ScopedShareRegistryOptions {
  readonly log?: ScopedShareRegistryLogger;
}

export interface RegisteredScopedShareProvider {
  readonly key: string;
  readonly ownerPluginId: string;
  readonly provider: ScopedShareProvider;
  readonly registeredAt: number;
}

interface InternalProviderEntry extends RegisteredScopedShareProvider {
  closed: boolean;
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_OWNER_PLUGIN_ID_LENGTH = 64;

function validateOwnerPluginId(ownerPluginId: string): string {
  if (
    typeof ownerPluginId !== 'string' ||
    !ownerPluginId.trim() ||
    ownerPluginId !== ownerPluginId.trim() ||
    ownerPluginId.length > MAX_OWNER_PLUGIN_ID_LENGTH ||
    CONTROL_CHAR_PATTERN.test(ownerPluginId)
  ) {
    throw new PierError('invalid_request', 'Invalid scoped share owner plugin identifier.', 400);
  }
  return ownerPluginId;
}

function validateProviderContract(provider: ScopedShareProvider): void {
  if (!provider || typeof provider !== 'object') {
    throw new PierError(
      'invalid_scoped_share_provider',
      'Scoped share provider must be an object.',
      400,
    );
  }
  if (!isValidScopedProviderKey(provider.key)) {
    throw new PierError(
      'invalid_scoped_share_provider',
      'Scoped share provider key is invalid.',
      400,
    );
  }
  if (
    typeof provider.resolveGuest !== 'function' ||
    typeof provider.authorize !== 'function' ||
    typeof provider.readProjection !== 'function' ||
    typeof provider.subscribe !== 'function'
  ) {
    throw new PierError(
      'invalid_scoped_share_provider',
      `Scoped share provider "${provider.key}" is missing required contract methods.`,
      400,
    );
  }
  const optionalMethods = ['login', 'logout', 'resolveResourceTarget', 'close'] as const;
  for (const method of optionalMethods) {
    const candidate = provider[method];
    if (candidate !== undefined && typeof candidate !== 'function') {
      throw new PierError(
        'invalid_scoped_share_provider',
        `Scoped share provider "${provider.key}" field "${method}" must be a function.`,
        400,
      );
    }
  }
}

function toPublicEntry(entry: InternalProviderEntry): RegisteredScopedShareProvider {
  return {
    key: entry.key,
    ownerPluginId: entry.ownerPluginId,
    provider: entry.provider,
    registeredAt: entry.registeredAt,
  };
}

/**
 * Host-owned O(1) registry mapping generic scoped-share provider keys to active
 * plugin-supplied `ScopedShareProvider` instances.
 *
 * Fail-closed semantics:
 * - Unregistered, failed, unloaded, or closed providers are explicitly unavailable.
 * - Duplicate provider keys are rejected with `409 scoped_share_provider_conflict`.
 * - Ordinary workspaces experience zero overhead when no providers are registered.
 */
export class ScopedShareRegistry {
  private readonly entries = new Map<string, InternalProviderEntry>();
  private readonly keysByOwner = new Map<string, Set<string>>();
  private readonly pendingCloses = new Set<Promise<void>>();
  private readonly log: ScopedShareRegistryLogger | undefined;
  private closed = false;

  constructor(options?: ScopedShareRegistryOptions) {
    this.log = options?.log;
  }

  get size(): number {
    return this.closed ? 0 : this.entries.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  hasAny(): boolean {
    return !this.closed && this.entries.size > 0;
  }

  has(key: string): boolean {
    return !this.closed && isValidScopedProviderKey(key) && this.entries.has(key);
  }

  get(key: string): ScopedShareProvider | undefined {
    if (this.closed || !isValidScopedProviderKey(key)) return undefined;
    return this.entries.get(key)?.provider;
  }

  getEntry(key: string): RegisteredScopedShareProvider | undefined {
    if (this.closed || !isValidScopedProviderKey(key)) return undefined;
    const entry = this.entries.get(key);
    return entry ? toPublicEntry(entry) : undefined;
  }

  /**
   * Fail-closed lookup for active request paths. Throws `503 scoped_share_unavailable`
   * without leaking plugin installation or failure details.
   */
  require(key: string): ScopedShareProvider {
    if (this.closed) {
      throw new PierError('scoped_share_unavailable', 'Scoped share is unavailable.', 503);
    }
    if (!isValidScopedProviderKey(key)) {
      throw new PierError('scoped_share_unavailable', 'Scoped share provider is unavailable.', 503);
    }
    const entry = this.entries.get(key);
    if (!entry) {
      throw new PierError('scoped_share_unavailable', 'Scoped share provider is unavailable.', 503);
    }
    return entry.provider;
  }

  listKeys(): readonly string[] {
    if (this.closed) return [];
    return [...this.entries.keys()];
  }

  listEntries(): readonly RegisteredScopedShareProvider[] {
    if (this.closed) return [];
    return [...this.entries.values()].map(toPublicEntry);
  }

  register(ownerPluginId: string, provider: ScopedShareProvider): () => void {
    if (this.closed) {
      throw new PierError('scoped_share_registry_closed', 'Scoped share registry is closed.', 503);
    }
    const normalizedOwner = validateOwnerPluginId(ownerPluginId);
    validateProviderContract(provider);
    if (this.entries.has(provider.key)) {
      throw new PierError(
        'scoped_share_provider_conflict',
        `Scoped share provider "${provider.key}" is already registered.`,
        409,
      );
    }

    const entry: InternalProviderEntry = {
      key: provider.key,
      ownerPluginId: normalizedOwner,
      provider,
      registeredAt: Date.now(),
      closed: false,
    };
    this.entries.set(provider.key, entry);
    let ownedKeys = this.keysByOwner.get(normalizedOwner);
    if (!ownedKeys) {
      ownedKeys = new Set<string>();
      this.keysByOwner.set(normalizedOwner, ownedKeys);
    }
    ownedKeys.add(provider.key);

    return () => {
      const current = this.entries.get(entry.key);
      if (current !== entry) return;
      this.detachEntry(entry);
      this.scheduleEntryClose(entry);
    };
  }

  unregister(key: string): boolean {
    if (!isValidScopedProviderKey(key)) return false;
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.detachEntry(entry);
    this.scheduleEntryClose(entry);
    return true;
  }

  unregisterByOwner(ownerPluginId: string, key: string): boolean {
    if (!isValidScopedProviderKey(key)) return false;
    const entry = this.entries.get(key);
    if (!entry || entry.ownerPluginId !== ownerPluginId) return false;
    this.detachEntry(entry);
    this.scheduleEntryClose(entry);
    return true;
  }

  unregisterPlugin(ownerPluginId: string): number {
    const ownedKeys = this.keysByOwner.get(ownerPluginId);
    if (!ownedKeys || ownedKeys.size === 0) return 0;
    const snapshot = [...ownedKeys];
    let removed = 0;
    for (const key of snapshot) {
      const entry = this.entries.get(key);
      if (!entry || entry.ownerPluginId !== ownerPluginId) continue;
      this.detachEntry(entry);
      this.scheduleEntryClose(entry);
      removed++;
    }
    return removed;
  }

  async close(): Promise<void> {
    this.closed = true;
    const remaining = [...this.entries.values()];
    this.entries.clear();
    this.keysByOwner.clear();
    for (const entry of remaining) {
      this.scheduleEntryClose(entry);
    }
    if (this.pendingCloses.size > 0) {
      await Promise.allSettled([...this.pendingCloses]);
    }
  }

  private detachEntry(entry: InternalProviderEntry): void {
    this.entries.delete(entry.key);
    const ownedKeys = this.keysByOwner.get(entry.ownerPluginId);
    if (ownedKeys) {
      ownedKeys.delete(entry.key);
      if (ownedKeys.size === 0) {
        this.keysByOwner.delete(entry.ownerPluginId);
      }
    }
  }

  private scheduleEntryClose(entry: InternalProviderEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    const closeFn = entry.provider.close;
    if (!closeFn) return;
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(closeFn.call(entry.provider)).then(
        () => undefined,
        (error) => {
          this.log?.(
            'warn',
            {
              provider: entry.key,
              pluginId: entry.ownerPluginId,
              error: error instanceof Error ? error.message : String(error),
            },
            'pier.scoped_share.provider_close_failed',
          );
        },
      );
    } catch (error) {
      this.log?.(
        'warn',
        {
          provider: entry.key,
          pluginId: entry.ownerPluginId,
          error: error instanceof Error ? error.message : String(error),
        },
        'pier.scoped_share.provider_close_failed',
      );
      return;
    }
    this.pendingCloses.add(pending);
    void pending.finally(() => {
      this.pendingCloses.delete(pending);
    });
  }
}
