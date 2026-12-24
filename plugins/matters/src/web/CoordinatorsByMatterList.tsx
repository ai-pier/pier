import { useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@ai-pier/core';
import type { Matter, MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { findRootMatterId, type MatterModel } from './sidebar-model.ts';
import type { ActiveCoordinatorEntry } from './SidebarFilteredView.tsx';

export interface CoordinatorsByMatterListProps {
  entries: readonly ActiveCoordinatorEntry[];
  matterModel: MatterModel;
  isEn: boolean;
  showTopDivider?: boolean;
  onMarkCoordinatorRead(sessionId: string): void;
  onJumpToMatter?(rootId: string, drillId: string): void;
  renderSessionItem(
    s: Session,
    extra?: {
      role?: MatterSessionRole;
      matterTag?: string;
      replyPreview?: string;
      unread?: boolean;
      onRowClick?: () => void;
    },
  ): ReactNode;
}

interface CoordinatorMatterGroup {
  matter: Matter;
  entries: ActiveCoordinatorEntry[];
  hasAttention: boolean;
  hasUnread: boolean;
  hasRunning: boolean;
}

export function CoordinatorsByMatterList({
  entries,
  matterModel,
  isEn,
  showTopDivider = true,
  onMarkCoordinatorRead,
  onJumpToMatter,
  renderSessionItem,
}: CoordinatorsByMatterListProps) {
  const [collapsedIds, setCollapsedIds] = useState<Readonly<Record<string, boolean>>>({});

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
        };
        byRoot.set(rootMatter.id, group);
      }
      group.entries.push(entry);
      if (entry.attention) group.hasAttention = true;
      if (entry.unread) group.hasUnread = true;
      if (entry.running) group.hasRunning = true;
    }
    return [...byRoot.values()];
  }, [entries, matterModel]);

  const toggleGroup = (matterId: string) => {
    setCollapsedIds((prev) => ({ ...prev, [matterId]: !prev[matterId] }));
  };

  return (
    <div className="matter-coordinators-list" data-testid="matter-coordinators-list">
      {showTopDivider && (
        <div className="session-section-divider">
          <span>{isEn ? 'Coordinators by Matter' : '按事项分组 · 主控会话'}</span>
          <small>{entries.length}</small>
        </div>
      )}

      <div className="matter-coord-groups">
        {groups.map((group) => {
          const isCollapsed = Boolean(collapsedIds[group.matter.id]);
          const dotTone = group.hasAttention
            ? 'alert'
            : group.hasUnread
              ? 'unread'
              : group.hasRunning
                ? 'live'
                : null;
          return (
            <section
              key={group.matter.id}
              className={`matter-coord-group${isCollapsed ? ' is-collapsed' : ''}`}
              data-testid="matter-coord-group"
              data-matter-id={group.matter.id}
            >
              <div className="matter-coord-group-head-row">
                <button
                  type="button"
                  className="matter-coord-group-head"
                  data-testid="matter-coord-group-header"
                  aria-expanded={!isCollapsed}
                  title={group.matter.title}
                  onClick={() => toggleGroup(group.matter.id)}
                >
                  <span className="matter-coord-group-chevron" aria-hidden="true">
                    <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={11} />
                  </span>
                  <span className="matter-coord-group-folder" aria-hidden="true">
                    <Icon name="folder" size={12} />
                  </span>
                  <span className="matter-coord-group-title">{group.matter.title}</span>
                  {dotTone && (
                    <span className={`matter-dot-only is-${dotTone}`} aria-hidden="true" />
                  )}
                  <span className="matter-coord-group-count">{group.entries.length}</span>
                </button>
                {onJumpToMatter && (
                  <button
                    type="button"
                    className="matter-coord-group-jump"
                    data-testid="matter-coord-group-jump"
                    aria-label={
                      isEn
                        ? `Open matter ${group.matter.title}`
                        : `进入事项「${group.matter.title}」`
                    }
                    title={isEn ? 'Open matter' : '进入该事项'}
                    onClick={() => onJumpToMatter(group.matter.id, '')}
                  >
                    <Icon name="arrowRight" size={11} />
                  </button>
                )}
              </div>

              {!isCollapsed && (
                <ul className="session-list">
                  {group.entries.map(({ session, binding, matter, unread }) =>
                    renderSessionItem(session, {
                      matterTag: matter.id !== group.matter.id ? matter.title : undefined,
                      replyPreview: binding.lastReplyPreview,
                      unread,
                      onRowClick: () => onMarkCoordinatorRead(session.id),
                    }),
                  )}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
