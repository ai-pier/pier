import { authErrorStatus } from './shared.ts';

export interface WorkspaceAccessGate {
  /** False until the role discovery settles; callers must not issue local admin probes before then. */
  ready: boolean;
  isAdmin: boolean;
  /**
   * Whether device-less Hub-local routes (`/api/runtimes`, `/api/directories`,
   * `/api/providers`) may be called. Remote `deviceId` queries stay allowed
   * because they are authorized per device by the owner contract.
   */
  localAdminProbesAllowed: boolean;
}

export const pendingAccessGate: WorkspaceAccessGate = {
  ready: false,
  isAdmin: false,
  localAdminProbesAllowed: false,
};

/** Fail-closed gate used while a probe is unresolved or failed transiently. */
export const deniedAccessGate: WorkspaceAccessGate = {
  ready: true,
  isAdmin: false,
  localAdminProbesAllowed: false,
};

/** Structural/mock clients and older Hubs without `/api/access` keep the pre-gating behavior. */
export const legacyAccessGate: WorkspaceAccessGate = {
  ready: true,
  isAdmin: true,
  localAdminProbesAllowed: true,
};

export type AccessCapableClient = {
  access?: (options?: { signal?: AbortSignal }) => Promise<{
    role?: string;
    isAdmin?: boolean;
  }>;
};

interface AccessCacheEntry {
  /** Deterministic terminal gate once known (200 role or 404 legacy). */
  gate?: WorkspaceAccessGate;
  /** Shared in-flight probe so sidebar, panels and dialogs dedupe. */
  inFlight?: Promise<WorkspaceAccessGate>;
}

// One role probe per client instance across sidebar, panels and dialogs. Only
// deterministic outcomes are cached: a network/5xx/recoverable-auth failure is
// fail-closed for the current render but must never be pinned as a permanent
// "non-admin" fact for the lifetime of the client.
const accessCache = new WeakMap<object, AccessCacheEntry>();

export function gateFromAccessInfo(info: {
  role?: string;
  isAdmin?: boolean;
}): WorkspaceAccessGate {
  const isAdmin = info?.isAdmin === true || info?.role === 'admin';
  return { ready: true, isAdmin, localAdminProbesAllowed: isAdmin };
}

function asCacheKey(client: unknown): object | undefined {
  return typeof client === 'object' && client !== null ? client : undefined;
}

/**
 * Seed the shared role gate from an already-completed `/api/access` response
 * (e.g. during app bootstrap) so downstream `useWorkspaceAccess` consumers
 * reuse the settled gate without issuing a duplicate `/api/access` probe.
 */
export function seedWorkspaceAccess(
  client: unknown,
  info: { role?: string; isAdmin?: boolean } | undefined,
): void {
  if (!info) return;
  const key = asCacheKey(client);
  if (!key) return;
  const entry = accessCache.get(key) ?? {};
  entry.gate = gateFromAccessInfo(info);
  accessCache.set(key, entry);
}

/**
 * Resolve the role gate for a client. Concurrent callers share one probe.
 * A deterministic gate (200 role or 404 legacy) is reused; a transient failure
 * evicts the entry so the next call probes again.
 */
export function resolveWorkspaceAccess(client: unknown): Promise<WorkspaceAccessGate> {
  return probeWorkspaceAccess(client, false);
}

/**
 * Force a fresh role probe even when a deterministic gate is cached. Joins an
 * already in-flight probe instead of starting a duplicate request.
 */
export function refreshWorkspaceAccess(client: unknown): Promise<WorkspaceAccessGate> {
  return probeWorkspaceAccess(client, true);
}

function probeWorkspaceAccess(client: unknown, force: boolean): Promise<WorkspaceAccessGate> {
  const capable = client as AccessCapableClient | undefined;
  if (!capable || typeof capable.access !== 'function') {
    return Promise.resolve(legacyAccessGate);
  }
  const key = asCacheKey(client)!;
  const entry = accessCache.get(key) ?? {};
  accessCache.set(key, entry);
  if (entry.inFlight) return entry.inFlight;
  if (entry.gate && !force) return Promise.resolve(entry.gate);
  if (force && entry.gate) entry.gate = undefined;

  const current = entry;
  const pending = capable
    .access()
    .then((info) => {
      const gate = gateFromAccessInfo(info);
      current.inFlight = undefined;
      // A forced refresh may have replaced the map entry; never resurrect an
      // entry that a newer probe owns.
      if (accessCache.get(key) === current) current.gate = gate;
      return gate;
    })
    .catch((cause: unknown) => {
      current.inFlight = undefined;
      if (authErrorStatus(cause) === 404) {
        // Older Hub without /api/access: pre-gating behavior.
        if (accessCache.get(key) === current) current.gate = legacyAccessGate;
        return legacyAccessGate;
      }
      // 401/403/5xx/network: fail closed for this caller, but do not cache the
      // denial. The entry is evicted so visibility/online/retry can recover.
      if (accessCache.get(key) === current) accessCache.delete(key);
      return deniedAccessGate;
    });
  entry.inFlight = pending;
  return pending;
}
