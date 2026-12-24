import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import type { Session } from '@ai-pier/core';
import { compareMatterTimestamps, type Matter, type MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { findRootMatterId, maxTimestamp, type MatterModel } from './sidebar-model.ts';
import { subscribeStorageKey } from './sidebar-storage.ts';
import {
  COORD_GROUPS_COLLAPSED_STORAGE_KEY,
  compareMattersFixed,
  computeSameScopeReorderedRootIds,
  pruneCollapsedMap,
  readCoordCollapsedMap,
  readCoordDoneExpanded,
  readCoordGroupByMatter,
  readMatterOrderMode,
  subscribeCoordGroupByMatter,
  subscribeMatterOrderMode,
  writeCoordCollapsedMap,
  writeCoordDoneExpanded,
  writeCoordGroupByMatter,
  writeMatterOrderMode,
  type MatterOrderMode,
} from './matter-order.ts';
import { CoordinatorSectionHeader } from './CoordinatorSectionHeader.tsx';
import {
  SortableCoordinatorGroup,
  type CoordinatorMatterGroup,
} from './SortableCoordinatorGroup.tsx';
import type { ActiveCoordinatorEntry } from './SidebarFilteredView.tsx';

export interface CoordinatorsByMatterListProps {
  entries: readonly ActiveCoordinatorEntry[];
  doneEntries?: readonly ActiveCoordinatorEntry[];
  rootMatters?: readonly Matter[];
  matterModel: MatterModel;
  isEn: boolean;
  showTopDivider?: boolean;
  allowReorder?: boolean;
  onReorderMatters?(orderedIds: readonly string[]): Promise<void> | void;
  onMarkCoordinatorRead(sessionId: string): void;
  onJumpToMatter?(rootId: string, drillId: string): void;
  renderSessionItem(
    s: Session,
    extra?: {
      role?: MatterSessionRole;
      muted?: boolean;
      matterTag?: string;
      replyPreview?: string;
      unread?: boolean;
      onRowClick?: () => void;
    },
  ): ReactNode;
}

function compareGroupRecent(a: CoordinatorMatterGroup, b: CoordinatorMatterGroup): number {
  const tier = (g: CoordinatorMatterGroup) =>
    g.hasAttention ? 0 : g.hasUnread ? 1 : g.hasRunning ? 2 : 3;
  const tierDiff = tier(a) - tier(b);
  if (tierDiff !== 0) return tierDiff;
  return (
    compareMatterTimestamps(b.latestActivityAt, a.latestActivityAt) ||
    compareMattersFixed(a.matter, b.matter)
  );
}

export function CoordinatorsByMatterList({
  entries,
  doneEntries = [],
  rootMatters,
  matterModel,
  isEn,
  showTopDivider = true,
  allowReorder = true,
  onReorderMatters,
  onMarkCoordinatorRead,
  onJumpToMatter,
  renderSessionItem,
}: CoordinatorsByMatterListProps) {
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>(() =>
    readCoordCollapsedMap(),
  );
  const [groupByMatter, setGroupByMatter] = useState<boolean>(() => readCoordGroupByMatter());
  const [orderMode, setOrderMode] = useState<MatterOrderMode>(() => readMatterOrderMode());
  const [doneExpanded, setDoneExpanded] = useState<boolean>(() => readCoordDoneExpanded());

  useEffect(
    () =>
      subscribeStorageKey(COORD_GROUPS_COLLAPSED_STORAGE_KEY, () =>
        setCollapsedIds(readCoordCollapsedMap()),
      ),
    [],
  );
  useEffect(
    () => subscribeCoordGroupByMatter(() => setGroupByMatter(readCoordGroupByMatter())),
    [],
  );
  useEffect(() => subscribeMatterOrderMode(() => setOrderMode(readMatterOrderMode())), []);

  // Prune archived/deleted matter IDs from persisted collapsed state so localStorage stays bounded.
  useEffect(() => {
    if (matterModel.activeMatters.length === 0) return;
    const validIds = new Set(matterModel.matterById.keys());
    setCollapsedIds((prev) => {
      const pruned = pruneCollapsedMap(prev, validIds);
      if (Object.keys(pruned).length === Object.keys(prev).length) return prev;
      writeCoordCollapsedMap(pruned);
      return pruned;
    });
  }, [matterModel]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const groups = useMemo<CoordinatorMatterGroup[]>(() => {
    const byRoot = new Map<string, CoordinatorMatterGroup>();
    for (const entry of entries) {
      const rootId = findRootMatterId(matterModel, entry.matter.id) ?? entry.matter.id;
      const rootMatter = matterModel.matterById.get(rootId) ?? entry.matter;
      let group = byRoot.get(rootMatter.id);
      if (!group) {
        group = {
          matter: rootMatter,
          entries: [],
          hasAttention: false,
          hasUnread: false,
          hasRunning: false,
          latestActivityAt: '',
        };
        byRoot.set(rootMatter.id, group);
      }
      group.entries.push(entry);
      if (entry.attention) group.hasAttention = true;
      if (entry.unread) group.hasUnread = true;
      if (entry.running) group.hasRunning = true;
      const entryTs = maxTimestamp(entry.binding.lastReplyAt, entry.session.updatedAt);
      group.latestActivityAt = maxTimestamp(group.latestActivityAt, entryTs);
    }
    const list = [...byRoot.values()];
    if (orderMode === 'recent') {
      list.sort(compareGroupRecent);
    } else {
      list.sort((a, b) => compareMattersFixed(a.matter, b.matter));
    }
    return list;
  }, [entries, matterModel, orderMode]);

  const flatEntries = useMemo<readonly ActiveCoordinatorEntry[]>(() => {
    if (orderMode === 'recent') return entries;
    const rootRank = new Map<string, number>();
    groups.forEach((group, idx) => rootRank.set(group.matter.id, idx));
    return [...entries].sort((a, b) => {
      const rootA = findRootMatterId(matterModel, a.matter.id) ?? a.matter.id;
      const rootB = findRootMatterId(matterModel, b.matter.id) ?? b.matter.id;
      const rankDiff = (rootRank.get(rootA) ?? 0) - (rootRank.get(rootB) ?? 0);
      if (rankDiff !== 0) return rankDiff;
      return 0;
    });
  }, [entries, groups, matterModel, orderMode]);

  const allCollapsed =
    groups.length > 0 && groups.every((group) => Boolean(collapsedIds[group.matter.id]));
  const reorderEnabled =
    allowReorder && Boolean(onReorderMatters) && groupByMatter && orderMode === 'fixed';

  // Only true root matters (parentId === null) with >= 2 visible same-owner siblings are draggable.
  const trueRootCountByOwner = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of groups) {
      if (group.matter.parentId !== null) continue;
      const key = group.matter.ownerId ?? '';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [groups]);

  const isGroupDraggable = (matter: Matter): boolean =>
    reorderEnabled &&
    matter.parentId === null &&
    (trueRootCountByOwner.get(matter.ownerId ?? '') ?? 0) > 1;

  const toggleGroup = (matterId: string) => {
    setCollapsedIds((prev) => {
      const next = { ...prev };
      if (next[matterId]) delete next[matterId];
      else next[matterId] = true;
      writeCoordCollapsedMap(next);
      return next;
    });
  };

  const toggleCollapseAll = () => {
    const nextCollapsed = !allCollapsed;
    setCollapsedIds((prev) => {
      const next = { ...prev };
      for (const group of groups) {
        if (nextCollapsed) next[group.matter.id] = true;
        else delete next[group.matter.id];
      }
      writeCoordCollapsedMap(next);
      return next;
    });
  };

  const handleGroupByMatterChange = (nextGrouped: boolean) => {
    writeCoordGroupByMatter(nextGrouped);
    setGroupByMatter(nextGrouped);
  };

  const handleOrderModeChange = (nextMode: MatterOrderMode) => {
    writeMatterOrderMode(nextMode);
    setOrderMode(nextMode);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    if (!reorderEnabled || !onReorderMatters) return;
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const activeMatter = groups.find((g) => g.matter.id === String(active.id))?.matter;
    const overMatter = groups.find((g) => g.matter.id === String(over.id))?.matter;
    const allRootCandidates =
      rootMatters && rootMatters.length > 0 ? rootMatters : groups.map((g) => g.matter);
    const nextIds = computeSameScopeReorderedRootIds(allRootCandidates, activeMatter, overMatter);
    if (nextIds) {
      void onReorderMatters(nextIds);
    }
  };

  const toggleDoneExpanded = () => {
    setDoneExpanded((prev) => {
      const next = !prev;
      writeCoordDoneExpanded(next);
      return next;
    });
  };

  return (
    <div
      className="matter-coordinators-list"
      data-testid="matter-coordinators-list"
      data-coord-layout={groupByMatter ? 'grouped' : 'flat'}
      data-coord-order={orderMode}
    >
      {entries.length > 0 && (
        <CoordinatorSectionHeader
          isEn={isEn}
          totalCount={entries.length}
          groupCount={groups.length}
          groupByMatter={groupByMatter}
          orderMode={orderMode}
          allCollapsed={allCollapsed}
          showTitle={showTopDivider}
          onToggleCollapseAll={toggleCollapseAll}
          onChangeGroupByMatter={handleGroupByMatterChange}
          onChangeOrderMode={handleOrderModeChange}
        />
      )}

      {entries.length === 0 ? (
        <p className="matter-node-empty" data-testid="matter-coordinators-empty">
          {isEn ? 'No active coordinator sessions yet.' : '当前各活跃事项暂无活跃主控会话'}
        </p>
      ) : groupByMatter ? (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext
            items={groups
              .filter((group) => isGroupDraggable(group.matter))
              .map((group) => group.matter.id)}
            strategy={verticalListSortingStrategy}
          >
            <div className="matter-coord-groups">
              {groups.map((group) => (
                <SortableCoordinatorGroup
                  key={group.matter.id}
                  group={group}
                  isCollapsed={Boolean(collapsedIds[group.matter.id])}
                  draggable={isGroupDraggable(group.matter)}
                  isEn={isEn}
                  onToggleCollapse={toggleGroup}
                  onMarkCoordinatorRead={onMarkCoordinatorRead}
                  onJumpToMatter={onJumpToMatter}
                  renderSessionItem={renderSessionItem}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      ) : (
        <ul className="session-list" data-testid="matter-coord-flat-list">
          {flatEntries.map(({ session, binding, matter, unread }) =>
            renderSessionItem(session, {
              matterTag: matter.title,
              replyPreview: binding.lastReplyPreview,
              unread,
              onRowClick: () => onMarkCoordinatorRead(session.id),
            }),
          )}
        </ul>
      )}

      {doneEntries.length > 0 && (
        <div className="matter-history-group matter-coord-done-group">
          <button
            type="button"
            className="matter-history-toggle"
            data-testid="matter-coord-done-toggle"
            aria-expanded={doneExpanded}
            onClick={toggleDoneExpanded}
          >
            <Icon name={doneExpanded ? 'chevronDown' : 'chevronRight'} size={12} />
            <span>{isEn ? 'Completed leads' : '已完成主控'}</span>
            <span className="matter-node-count">{doneEntries.length}</span>
          </button>
          {doneExpanded && (
            <ul className="session-list" data-testid="matter-coord-done-list">
              {doneEntries.map(({ session, binding, matter }) =>
                renderSessionItem(session, {
                  matterTag: matter.title,
                  replyPreview: binding.lastReplyPreview,
                  muted: true,
                  onRowClick: () => onMarkCoordinatorRead(session.id),
                }),
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
