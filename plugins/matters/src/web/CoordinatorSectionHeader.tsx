import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon.tsx';
import type { MatterOrderMode } from './matter-order.ts';

export interface CoordinatorSectionHeaderProps {
  isEn: boolean;
  totalCount: number;
  groupCount: number;
  groupByMatter: boolean;
  orderMode: MatterOrderMode;
  allCollapsed: boolean;
  showTitle: boolean;
  onToggleCollapseAll(): void;
  onChangeGroupByMatter(grouped: boolean): void;
  onChangeOrderMode(mode: MatterOrderMode): void;
}

export function CoordinatorSectionHeader({
  isEn,
  totalCount,
  groupCount,
  groupByMatter,
  orderMode,
  allCollapsed,
  showTitle,
  onToggleCollapseAll,
  onChangeGroupByMatter,
  onChangeOrderMode,
}: CoordinatorSectionHeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && wrapRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const titleLabel = groupByMatter
    ? isEn
      ? 'Leads by matter'
      : '主控 · 按事项'
    : isEn
      ? 'Lead sessions'
      : '主控会话';

  const collapseAllLabel = allCollapsed
    ? isEn
      ? 'Expand all groups'
      : '展开全部分组'
    : isEn
      ? 'Collapse all groups'
      : '折叠全部分组';

  return (
    <div className="matter-coord-bar" data-testid="matter-coord-bar">
      {showTitle ? (
        <div className="matter-coord-bar-title">
          <span>{titleLabel}</span>
          <small>{totalCount}</small>
        </div>
      ) : (
        <span className="matter-coord-bar-spacer" aria-hidden="true" />
      )}

      <div className="matter-coord-bar-actions">
        {groupByMatter && groupCount > 0 && (
          <button
            type="button"
            className="matter-coord-bar-btn"
            data-testid="matter-coord-collapse-all"
            data-state={allCollapsed ? 'collapsed' : 'expanded'}
            aria-label={collapseAllLabel}
            title={collapseAllLabel}
            onClick={onToggleCollapseAll}
          >
            <Icon name={allCollapsed ? 'chevronsDown' : 'chevronsUp'} size={13} />
          </button>
        )}

        <div ref={wrapRef} className="matter-coord-bar-menu-wrap">
          <button
            type="button"
            className={`matter-coord-bar-btn${menuOpen ? ' is-open' : ''}`}
            data-testid="matter-coord-view-menu-btn"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={isEn ? 'View & sort options' : '分组与排序选项'}
            title={isEn ? 'View & sort options' : '分组与排序选项'}
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <Icon name="sliders" size={12} />
          </button>

          {menuOpen && (
            <div
              className="matter-coord-menu"
              data-testid="matter-coord-view-menu"
              role="menu"
              aria-label={isEn ? 'Lead list view options' : '主控列表显示选项'}
            >
              <div className="matter-coord-menu-label">{isEn ? 'Layout' : '视图'}</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={groupByMatter}
                className={`matter-coord-menu-item${groupByMatter ? ' is-selected' : ''}`}
                data-testid="matter-coord-opt-grouped"
                onClick={() => {
                  onChangeGroupByMatter(true);
                  setMenuOpen(false);
                }}
              >
                <span className="matter-coord-menu-item-text">
                  {isEn ? 'Group by matter' : '按事项分组'}
                </span>
                <span className="matter-coord-menu-check" aria-hidden="true">
                  {groupByMatter && <Icon name="check" size={12} />}
                </span>
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!groupByMatter}
                className={`matter-coord-menu-item${!groupByMatter ? ' is-selected' : ''}`}
                data-testid="matter-coord-opt-flat"
                onClick={() => {
                  onChangeGroupByMatter(false);
                  setMenuOpen(false);
                }}
              >
                <span className="matter-coord-menu-item-text">
                  {isEn ? 'Flat list' : '扁平列表'}
                </span>
                <span className="matter-coord-menu-check" aria-hidden="true">
                  {!groupByMatter && <Icon name="check" size={12} />}
                </span>
              </button>

              <div className="matter-coord-menu-divider" role="separator" />

              <div className="matter-coord-menu-label">{isEn ? 'Order' : '排序'}</div>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={orderMode === 'fixed'}
                className={`matter-coord-menu-item${orderMode === 'fixed' ? ' is-selected' : ''}`}
                data-testid="matter-coord-opt-fixed"
                onClick={() => {
                  onChangeOrderMode('fixed');
                  setMenuOpen(false);
                }}
              >
                <span className="matter-coord-menu-item-text">
                  <span>{isEn ? 'Fixed order' : '固定顺序'}</span>
                  {groupByMatter && <small>{isEn ? 'Drag to reorder' : '支持拖拽调序'}</small>}
                </span>
                <span className="matter-coord-menu-check" aria-hidden="true">
                  {orderMode === 'fixed' && <Icon name="check" size={12} />}
                </span>
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={orderMode === 'recent'}
                className={`matter-coord-menu-item${orderMode === 'recent' ? ' is-selected' : ''}`}
                data-testid="matter-coord-opt-recent"
                onClick={() => {
                  onChangeOrderMode('recent');
                  setMenuOpen(false);
                }}
              >
                <span className="matter-coord-menu-item-text">
                  <span>{isEn ? 'Recent activity' : '最近活跃'}</span>
                </span>
                <span className="matter-coord-menu-check" aria-hidden="true">
                  {orderMode === 'recent' && <Icon name="check" size={12} />}
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
