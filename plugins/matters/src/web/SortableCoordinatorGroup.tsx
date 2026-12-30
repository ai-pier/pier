import type { CSSProperties, ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import type { Session } from '@ai-pier/core';
import type { Matter, MatterSessionBinding, MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import type { ActiveCoordinatorEntry } from './SidebarFilteredView.tsx';

export interface CoordinatorMatterGroup {
  matter: Matter;
  entries: ActiveCoordinatorEntry[];
  hasAttention: boolean;
  hasUnread: boolean;
  hasRunning: boolean;
  latestActivityAt: string;
}

export interface SortableCoordinatorGroupProps {
  group: CoordinatorMatterGroup;
  isCollapsed: boolean;
  draggable: boolean;
  isEn: boolean;
  onToggleCollapse(matterId: string): void;
  onMarkCoordinatorRead(sessionId: string): void;
  onJumpToMatter?(rootId: string, drillId: string): void;
  renderSessionItem(
    s: Session,
    extra?: {
      binding?: MatterSessionBinding;
      role?: MatterSessionRole;
      muted?: boolean;
      matterTag?: string;
      replyPreview?: string;
      unread?: boolean;
      onRowClick?: () => void;
    },
  ): ReactNode;
}

export function SortableCoordinatorGroup({
  group,
  isCollapsed,
  draggable,
  isEn,
  onToggleCollapse,
  onMarkCoordinatorRead,
  onJumpToMatter,
  renderSessionItem,
}: SortableCoordinatorGroupProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: group.matter.id,
    disabled: !draggable,
  });

  // Translate vertically only (no scaleY) so expanded/collapsed groups of differing heights never distort.
  const style: CSSProperties | undefined =
    transform || transition
      ? {
          ...(transform && { transform: `translate3d(0px, ${Math.round(transform.y)}px, 0)` }),
          ...(transition && { transition }),
        }
      : undefined;

  const dotTone = group.hasAttention
    ? 'alert'
    : group.hasUnread
      ? 'unread'
      : group.hasRunning
        ? 'live'
        : null;

  return (
    <section
      ref={setNodeRef}
      style={style}
      className={`matter-coord-group${isCollapsed ? ' is-collapsed' : ''}${isDragging ? ' is-dragging' : ''}`}
      data-testid="matter-coord-group"
      data-matter-id={group.matter.id}
      data-dragging={isDragging ? 'true' : undefined}
    >
      <div className="matter-coord-group-head-row">
        {draggable && (
          <button
            ref={setActivatorNodeRef}
            type="button"
            className="matter-coord-drag-handle"
            data-testid="matter-coord-drag-handle"
            aria-label={
              isEn
                ? `Reorder matter ${group.matter.title}`
                : `拖拽或按空格+方向键调整「${group.matter.title}」顺序`
            }
            title={isEn ? 'Drag to reorder' : '拖拽调整顺序'}
            {...attributes}
            {...listeners}
          >
            <Icon name="gripVertical" size={12} />
          </button>
        )}

        <button
          type="button"
          className="matter-coord-group-head"
          data-testid="matter-coord-group-header"
          aria-expanded={!isCollapsed}
          title={group.matter.title}
          onClick={() => onToggleCollapse(group.matter.id)}
        >
          <span className="matter-coord-group-chevron" aria-hidden="true">
            <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={11} />
          </span>
          <span className="matter-coord-group-folder" aria-hidden="true">
            <Icon name="matter" size={12} />
          </span>
          <span className="matter-coord-group-title">{group.matter.title}</span>
          {dotTone && (
            <span
              className={`matter-dot-only is-${dotTone}`}
              data-testid="matter-coord-group-dot"
              data-tone={dotTone}
              aria-hidden="true"
            />
          )}
          <span className="matter-coord-group-count">{group.entries.length}</span>
        </button>

        {onJumpToMatter && (
          <button
            type="button"
            className="matter-coord-group-jump"
            data-testid="matter-coord-group-jump"
            aria-label={
              isEn ? `Open matter ${group.matter.title}` : `进入事项「${group.matter.title}」`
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
              binding,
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
}
