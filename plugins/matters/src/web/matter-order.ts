import { compareMatterTimestamps, type Matter, type MatterWorkspaceSnapshot } from '../model.ts';
import {
  readStorageMap,
  readStorageString,
  subscribeStorageKey,
  writeStorageMap,
  writeStorageString,
} from './sidebar-storage.ts';

export type MatterOrderMode = 'fixed' | 'recent';

export const COORD_GROUPS_COLLAPSED_STORAGE_KEY = 'pier.matters.sidebar.coordGroupsCollapsed.v1';
export const COORD_GROUP_BY_MATTER_STORAGE_KEY = 'pier.matters.sidebar.coordGroupByMatter.v1';
export const MATTER_ORDER_MODE_STORAGE_KEY = 'pier.matters.sidebar.matterOrderMode.v1';
export const COORD_DONE_EXPANDED_STORAGE_KEY = 'pier.matters.sidebar.coordDoneExpanded.v1';

const orderModeListeners = new Set<() => void>();
const groupByMatterListeners = new Set<() => void>();

/**
 * Canonical fixed order for sibling matters:
 * 1) Matters with explicit persisted `sortOrder` first, ascending.
 * 2) Unordered matters next, ordered stably by `createdAt` ascending (then `id` ascending).
 */
export function compareMattersFixed(a: Matter, b: Matter): number {
  const aHas = a.sortOrder !== undefined;
  const bHas = b.sortOrder !== undefined;
  if (aHas && bHas && a.sortOrder !== b.sortOrder) {
    return a.sortOrder! - b.sortOrder!;
  }
  if (aHas !== bHas) return aHas ? -1 : 1;
  return compareMatterTimestamps(a.createdAt, b.createdAt) || a.id.localeCompare(b.id);
}

/**
 * Given the full ordered list of sibling matters (including any siblings not currently visible
 * in the Leads view), compute the new full ID order after moving `activeId` to `overId`'s slot.
 */
export function computeReorderedSiblingIds(
  allOrderedSiblings: readonly Matter[],
  activeId: string,
  overId: string,
): string[] | null {
  if (!activeId || !overId || activeId === overId) return null;
  const ids = allOrderedSiblings.map((m) => m.id);
  const fromIndex = ids.indexOf(activeId);
  const toIndex = ids.indexOf(overId);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return null;
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

/**
 * Optimistically apply a new sibling `sortOrder` sequence to a workspace snapshot.
 */
export function applyOptimisticMatterOrder(
  snapshot: MatterWorkspaceSnapshot,
  orderedIds: readonly string[],
): MatterWorkspaceSnapshot {
  const orderById = new Map<string, number>();
  orderedIds.forEach((id, index) => orderById.set(id, index));
  if (orderById.size === 0) return snapshot;
  const matters = snapshot.matters.map((matter) => {
    const nextOrder = orderById.get(matter.id);
    if (nextOrder === undefined || matter.sortOrder === nextOrder) return matter;
    return { ...matter, sortOrder: nextOrder };
  });
  return { ...snapshot, matters };
}

export function readMatterOrderMode(): MatterOrderMode {
  return readStorageString(MATTER_ORDER_MODE_STORAGE_KEY) === 'recent' ? 'recent' : 'fixed';
}

export function writeMatterOrderMode(mode: MatterOrderMode) {
  writeStorageString(MATTER_ORDER_MODE_STORAGE_KEY, mode === 'recent' ? 'recent' : '');
  for (const listener of orderModeListeners) listener();
}

export function subscribeMatterOrderMode(listener: () => void): () => void {
  orderModeListeners.add(listener);
  const unsubStorage = subscribeStorageKey(MATTER_ORDER_MODE_STORAGE_KEY, listener);
  return () => {
    orderModeListeners.delete(listener);
    unsubStorage();
  };
}

export function readCoordGroupByMatter(): boolean {
  return readStorageString(COORD_GROUP_BY_MATTER_STORAGE_KEY) !== '0';
}

export function writeCoordGroupByMatter(grouped: boolean) {
  writeStorageString(COORD_GROUP_BY_MATTER_STORAGE_KEY, grouped ? '' : '0');
  for (const listener of groupByMatterListeners) listener();
}

export function subscribeCoordGroupByMatter(listener: () => void): () => void {
  groupByMatterListeners.add(listener);
  const unsubStorage = subscribeStorageKey(COORD_GROUP_BY_MATTER_STORAGE_KEY, listener);
  return () => {
    groupByMatterListeners.delete(listener);
    unsubStorage();
  };
}

export function readCoordCollapsedMap(): Record<string, boolean> {
  return readStorageMap(COORD_GROUPS_COLLAPSED_STORAGE_KEY);
}

export function writeCoordCollapsedMap(map: Record<string, boolean>) {
  writeStorageMap(COORD_GROUPS_COLLAPSED_STORAGE_KEY, map);
}

export function readCoordDoneExpanded(): boolean {
  return readStorageString(COORD_DONE_EXPANDED_STORAGE_KEY) === '1';
}

export function writeCoordDoneExpanded(expanded: boolean) {
  writeStorageString(COORD_DONE_EXPANDED_STORAGE_KEY, expanded ? '1' : '');
}
