import type { PierPluginServerHost, SessionTopologyInfo } from '@ai-pier/core/plugin';
import type {
  CaptainChoiceRecord,
  CaptainInboxItem,
  CaptainInstance,
  CaptainRouteRecord,
} from './model.ts';
import { evaluateCaptainScope } from './scope.ts';

export interface RequestAclContext {
  readonly topologyAvailable: boolean;
  readonly authorizedMatterIds: ReadonlySet<string>;
  readonly ancestorIdsByMatter: ReadonlyMap<string, readonly string[]>;
  canReadSession(sessionId: string): Promise<boolean>;
}

/**
 * Loads request-scoped Matter topology and creates a deduplicated session ACL checker.
 * Strictly fail-closed: if `readSessionTopology` is available on the host and throws,
 * no matters are treated as authorized rather than falling open.
 */
export async function loadRequestAclContext(
  host: PierPluginServerHost,
  req: unknown,
): Promise<RequestAclContext> {
  let topologyAvailable = false;
  let topology: ReadonlyMap<string, SessionTopologyInfo> | undefined;
  if (typeof host.readSessionTopology === 'function') {
    topologyAvailable = true;
    try {
      topology = await host.readSessionTopology({ request: req });
    } catch (error) {
      console.warn(
        '[pier.captain] Request topology ACL lookup failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      topology = new Map();
    }
  }

  const authorizedMatterIds = new Set<string>();
  const ancestorIdsByMatter = new Map<string, readonly string[]>();
  if (topology) {
    for (const info of topology.values()) {
      if (!info.groupId) continue;
      authorizedMatterIds.add(info.groupId);
      if (info.ancestorGroupIds?.length) {
        ancestorIdsByMatter.set(info.groupId, info.ancestorGroupIds);
      }
    }
  }

  const sessionAccessCache = new Map<string, Promise<boolean>>();
  const canReadSession = (sessionId: string): Promise<boolean> => {
    const existing = sessionAccessCache.get(sessionId);
    if (existing) return existing;
    const pending = Promise.resolve(host.authorizeSession(req, 'read', sessionId)).catch((err) => {
      console.warn(
        '[pier.captain] Session ACL check failed; failing closed:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    });
    sessionAccessCache.set(sessionId, pending);
    return pending;
  };

  return {
    topologyAvailable,
    authorizedMatterIds,
    ancestorIdsByMatter,
    canReadSession,
  };
}

export async function isInboxItemAuthorized(params: {
  acl: RequestAclContext;
  captain: CaptainInstance | undefined;
  item: CaptainInboxItem;
  checkMutedForOpen?: boolean;
}): Promise<boolean> {
  const { acl, captain, item, checkMutedForOpen = true } = params;
  if (!captain || captain.scopeCorrupted) return false;
  if (!(item.sourceKind === 'captain' && !item.matterId)) {
    const ancestors = acl.ancestorIdsByMatter.get(item.matterId) ?? [];
    const decision = evaluateCaptainScope(
      captain.scope,
      item.matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (decision.isolated) return false;
    if (checkMutedForOpen && item.state === 'open' && decision.muted) return false;
    if (acl.topologyAvailable && !acl.authorizedMatterIds.has(item.matterId)) return false;
  }
  return acl.canReadSession(item.sessionId);
}

export async function filterAuthorizedInboxItems(params: {
  acl: RequestAclContext;
  captainById: ReadonlyMap<string, CaptainInstance>;
  items: readonly CaptainInboxItem[];
  checkMutedForOpen?: boolean;
}): Promise<CaptainInboxItem[]> {
  const { acl, captainById, items, checkMutedForOpen = true } = params;
  const out: CaptainInboxItem[] = [];
  for (const item of items) {
    const ok = await isInboxItemAuthorized({
      acl,
      captain: captainById.get(item.captainId),
      item,
      checkMutedForOpen,
    });
    if (ok) out.push(item);
  }
  return out;
}

export async function filterAuthorizedRoutes(params: {
  acl: RequestAclContext;
  captainById: ReadonlyMap<string, CaptainInstance>;
  routes: readonly CaptainRouteRecord[];
}): Promise<CaptainRouteRecord[]> {
  const { acl, captainById, routes } = params;
  const out: CaptainRouteRecord[] = [];
  for (const route of routes) {
    const captain = captainById.get(route.captainId);
    if (!captain || captain.scopeCorrupted) continue;
    if (route.targetMatterId) {
      const ancestors = acl.ancestorIdsByMatter.get(route.targetMatterId) ?? [];
      const decision = evaluateCaptainScope(
        captain.scope,
        route.targetMatterId,
        ancestors,
        captain.scopeCorrupted,
      );
      if (!decision.visibleDownstream) continue;
      if (acl.topologyAvailable && !acl.authorizedMatterIds.has(route.targetMatterId)) continue;
    }
    if (route.targetSessionId && !(await acl.canReadSession(route.targetSessionId))) {
      continue;
    }
    out.push(route);
  }
  return out;
}

export function filterAuthorizedChoices(params: {
  acl: RequestAclContext;
  captainById: ReadonlyMap<string, CaptainInstance>;
  choices: readonly CaptainChoiceRecord[];
}): CaptainChoiceRecord[] {
  const { acl, captainById, choices } = params;
  const out: CaptainChoiceRecord[] = [];
  for (const choice of choices) {
    const cap = captainById.get(choice.captainId);
    if (!cap || cap.scopeCorrupted) continue;
    out.push({
      ...choice,
      options: choice.options.filter((opt) => {
        if (!opt.matterId) return true;
        const ancestors = acl.ancestorIdsByMatter.get(opt.matterId) ?? [];
        if (
          !evaluateCaptainScope(cap.scope, opt.matterId, ancestors, cap.scopeCorrupted)
            .visibleDownstream
        ) {
          return false;
        }
        return !acl.topologyAvailable || acl.authorizedMatterIds.has(opt.matterId);
      }),
    });
  }
  return out;
}
