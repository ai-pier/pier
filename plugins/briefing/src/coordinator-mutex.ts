import {
  matchesCoordinatorScope,
  type BriefingCoordinator,
  type BriefingCoordinatorScope,
  type BriefingItem,
} from './model.ts';
import type { BriefingStoreLike } from './store-schema.ts';

/**
 * Lightweight per-coordinator async mutex used to serialize coordinator
 * mutations (`PATCH` / `DELETE`) against the final authoritative pre-send
 * scope verification + `sendSystemMessage()` dispatch boundary.
 */
export class CoordinatorMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.tails.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }
}

export function extractItemAncestorGroupIds(item: BriefingItem): string[] | undefined {
  const rawAncestors = item.metadata?.ancestorGroupIds;
  if (!Array.isArray(rawAncestors)) return undefined;
  const filtered = rawAncestors.filter((v): v is string => typeof v === 'string');
  return filtered.length > 0 ? filtered : undefined;
}

export function partitionItemsByCoordinatorScope(
  items: readonly BriefingItem[],
  scope: BriefingCoordinatorScope,
): { allowed: BriefingItem[]; blocked: BriefingItem[] } {
  const allowed: BriefingItem[] = [];
  const blocked: BriefingItem[] = [];
  for (const item of items) {
    const ancestorGroupIds = extractItemAncestorGroupIds(item);
    const matched = matchesCoordinatorScope(scope, {
      ...(item.groupId ? { groupId: item.groupId } : {}),
      ...(ancestorGroupIds ? { ancestorGroupIds } : {}),
    });
    if (matched) allowed.push(item);
    else blocked.push(item);
  }
  return { allowed, blocked };
}

export function parseAncestorGroupIdsFromMetadataJson(raw: string | null): {
  ancestorGroupIds?: string[];
  parseError?: string;
} {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { parseError: 'metadata_json_not_object' };
    }
    const rawAncestors = (parsed as { ancestorGroupIds?: unknown }).ancestorGroupIds;
    if (rawAncestors === undefined) return {};
    if (!Array.isArray(rawAncestors)) {
      return { parseError: 'metadata_ancestor_group_ids_invalid' };
    }
    const ancestorGroupIds = rawAncestors.filter((v): v is string => typeof v === 'string');
    return ancestorGroupIds.length > 0 ? { ancestorGroupIds } : {};
  } catch (err) {
    return { parseError: err instanceof Error ? err.message : String(err) };
  }
}

export type LiveCoordinatorSendCheck =
  | { allowed: false; code: string; blockedItemIds: string[] }
  | {
      allowed: true;
      liveCoord: BriefingCoordinator;
      allowedItems: BriefingItem[];
      blockedItemIds: string[];
    };

/**
 * Authoritative pre-send verification against persisted store state.
 * Must be executed inside `CoordinatorMutex.runExclusive` right before building
 * the final prompt and calling `sendSystemMessage()`.
 */
export async function verifyLiveCoordinatorForSend(input: {
  store: BriefingStoreLike;
  ownerId: string;
  coordinator: BriefingCoordinator;
  items: readonly BriefingItem[];
  isDirectTarget: boolean;
}): Promise<LiveCoordinatorSendCheck> {
  if (input.isDirectTarget) {
    return {
      allowed: true,
      liveCoord: input.coordinator,
      allowedItems: [...input.items],
      blockedItemIds: [],
    };
  }
  const persisted = await input.store.getCoordinator(input.ownerId, input.coordinator.id);
  if (!persisted) {
    return {
      allowed: false,
      code: 'coordinator_not_found',
      blockedItemIds: input.items.map((i) => i.id),
    };
  }
  if (persisted.scopeCorrupted) {
    return {
      allowed: false,
      code: 'coordinator_scope_corrupted',
      blockedItemIds: input.items.map((i) => i.id),
    };
  }
  if (!persisted.enabled || persisted.deterministicOnly || !persisted.coordinatorSessionId) {
    return {
      allowed: false,
      code: 'coordinator_disabled',
      blockedItemIds: input.items.map((i) => i.id),
    };
  }
  const split = partitionItemsByCoordinatorScope(input.items, persisted.scope);
  const blockedItemIds = split.blocked.map((i) => i.id);
  if (split.allowed.length === 0) {
    return {
      allowed: false,
      code: 'coordinator_scope_mismatch',
      blockedItemIds,
    };
  }
  return {
    allowed: true,
    liveCoord: persisted,
    allowedItems: split.allowed,
    blockedItemIds,
  };
}
