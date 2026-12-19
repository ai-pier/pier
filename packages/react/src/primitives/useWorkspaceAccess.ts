import { useEffect, useState } from 'react';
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

type AccessCapableClient = {
  access?: (options?: { signal?: AbortSignal }) => Promise<{
    role?: string;
    isAdmin?: boolean;
  }>;
};

const deniedGate: WorkspaceAccessGate = {
  ready: true,
  isAdmin: false,
  localAdminProbesAllowed: false,
};
const legacyGate: WorkspaceAccessGate = {
  ready: true,
  isAdmin: true,
  localAdminProbesAllowed: true,
};

// One role probe per client instance across sidebar, panels and dialogs.
const accessCache = new WeakMap<object, Promise<WorkspaceAccessGate>>();

function resolveAccess(client: unknown): Promise<WorkspaceAccessGate> {
  const capable = client as AccessCapableClient | undefined;
  if (!capable || typeof capable.access !== 'function') {
    // Structural/mock clients and older Hubs without /api/access keep the
    // pre-gating behavior; the route is the single source for real Hubs.
    return Promise.resolve(legacyGate);
  }
  const key = client as object;
  const cached = accessCache.get(key);
  if (cached) return cached;
  const pending = capable
    .access()
    .then((info) => {
      const isAdmin = info?.isAdmin === true || info?.role === 'admin';
      return { ready: true, isAdmin, localAdminProbesAllowed: isAdmin };
    })
    .catch((cause: unknown) => {
      if (authErrorStatus(cause) === 404) return legacyGate;
      // 401/403/network: fail closed for local admin probes.
      return deniedGate;
    });
  accessCache.set(key, pending);
  return pending;
}

export function useWorkspaceAccess(client: unknown): WorkspaceAccessGate {
  const [gate, setGate] = useState<WorkspaceAccessGate>({
    ready: false,
    isAdmin: false,
    localAdminProbesAllowed: false,
  });
  useEffect(() => {
    let cancelled = false;
    void resolveAccess(client).then((next) => {
      if (!cancelled) setGate(next);
    });
    return () => {
      cancelled = true;
    };
  }, [client]);
  return gate;
}
