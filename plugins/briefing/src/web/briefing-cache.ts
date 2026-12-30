import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type {
  BriefingAuditRecord,
  BriefingItem,
  BriefingMemoryEntry,
  BriefingStatusSnapshot,
  InboxFilterRule,
  InboxTab,
} from './types.ts';

export interface BriefingClientCache {
  status: BriefingStatusSnapshot | null;
  selectedCoordId: string | null;
  initializedSelection: boolean;
  itemsByKey: Map<string, BriefingItem[]>;
  rules: InboxFilterRule[] | null;
  memoriesByCoord: Map<string, BriefingMemoryEntry[]>;
  auditsByCoord: Map<string, BriefingAuditRecord[]>;
}

const cacheByClient = new WeakMap<PierSidePaneClient, BriefingClientCache>();

export function itemsCacheKey(tab: InboxTab, coordId: string | null): string {
  return `${tab}:${coordId ?? '__all__'}`;
}

export function getBriefingClientCache(client: PierSidePaneClient): BriefingClientCache {
  let entry = cacheByClient.get(client);
  if (!entry) {
    entry = {
      status: null,
      selectedCoordId: null,
      initializedSelection: false,
      itemsByKey: new Map(),
      rules: null,
      memoriesByCoord: new Map(),
      auditsByCoord: new Map(),
    };
    cacheByClient.set(client, entry);
  }
  return entry;
}

export function clearBriefingClientCache(client: PierSidePaneClient): void {
  cacheByClient.delete(client);
}
