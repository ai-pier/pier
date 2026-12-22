import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import type { SidebarSessionMenuItem } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '../primitives/focus-guard.ts';
import type { PierTheme } from '../primitives/shared.ts';
import { Icon } from './Icon.tsx';

export function useRowMenu(isEn: boolean, theme?: PierTheme) {
  const [openRowMenu, setOpenRowMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
    items: readonly SidebarSessionMenuItem[];
    submenuPath: string[];
    filter: string;
  } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!openRowMenu) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpenRowMenu(null);
    }
    function onPointerDown(event: PointerEvent) {
      if (rowMenuRef.current && !rowMenuRef.current.contains(event.target as Node)) {
        setOpenRowMenu(null);
      }
    }
    function onResize() {
      setOpenRowMenu(null);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [openRowMenu]);

  const openSessionMenuAt = useCallback(
    (sessionId: string, items: readonly SidebarSessionMenuItem[], x: number, y: number) => {
      if (!items.length) return;
      const menuWidth = 224;

      const clampedX = Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8));

      setOpenRowMenu({
        sessionId,
        x: clampedX,
        y,
        items,
        submenuPath: [],
        filter: '',
      });
    },
    [],
  );

  const submenuDepth = openRowMenu?.submenuPath.length ?? 0;
  useEffect(() => {
    if (submenuDepth > 0) {
      focusInputIfDesktop(filterInputRef.current);
    }
  }, [openRowMenu?.sessionId, submenuDepth]);

  // Re-measure after entering a submenu or narrowing the result list.
  useLayoutEffect(() => {
    const el = rowMenuRef.current;
    if (!el || !openRowMenu) return;
    el.style.top =
      Math.max(8, Math.min(openRowMenu.y, window.innerHeight - el.offsetHeight - 8)) + 'px';
  }, [openRowMenu]);
  function renderMenu() {
    if (!openRowMenu) return null;
    let activeItems: readonly SidebarSessionMenuItem[] = openRowMenu.items;
    let activeParent: SidebarSessionMenuItem | undefined;
    for (const id of openRowMenu.submenuPath) {
      const found = activeItems.find((item) => item.id === id);
      if (found?.children) {
        activeParent = found;
        activeItems = found.children;
      } else {
        break;
      }
    }
    const q = openRowMenu.filter.trim().toLowerCase();
    const displayedItems = q
      ? activeItems.filter((item) =>
          (item.label + ' ' + (item.description ?? '')).toLowerCase().includes(q),
        )
      : activeItems;
    const showFilter = openRowMenu.submenuPath.length > 0 && activeItems.length > 6;
    return createPortal(
      <div
        ref={rowMenuRef}
        className="session-context-menu"
        data-pier-sidebar=""
        data-pier-ui=""
        data-pier-theme={theme}
        role="menu"
        data-testid="session-context-menu"
        style={{ top: openRowMenu.y, left: openRowMenu.x }}
      >
        {activeParent && (
          <div className="session-context-menu-head">
            <button
              type="button"
              className="session-context-menu-back"
              onClick={() =>
                setOpenRowMenu((prev) =>
                  prev ? { ...prev, submenuPath: prev.submenuPath.slice(0, -1), filter: '' } : null,
                )
              }
            >
              <Icon name="chevronLeft" size={12} />
              <span>{activeParent.label}</span>
            </button>
          </div>
        )}
        {showFilter && (
          <div className="session-context-menu-search">
            <input
              ref={filterInputRef}
              type="search"
              placeholder={isEn ? 'Filter…' : '筛选…'}
              value={openRowMenu.filter}
              onChange={(event) => {
                const next = event.target.value;
                setOpenRowMenu((prev) => (prev ? { ...prev, filter: next } : null));
              }}
            />
          </div>
        )}
        <div className="session-context-menu-list">
          {displayedItems.length > 0 ? (
            displayedItems.map((item) => (
              <div key={item.id} className="session-context-menu-entry">
                {item.dividerBefore && (
                  <div className="session-context-menu-sep" role="separator" />
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  className={
                    'session-context-menu-item' + (item.tone === 'danger' ? ' is-danger' : '')
                  }
                  style={
                    item.indent ? { paddingLeft: 10 + Math.min(item.indent, 4) * 14 } : undefined
                  }
                  data-testid={`session-menu-item-${item.id}`}
                  onClick={() => {
                    if (item.children?.length) {
                      setOpenRowMenu((prev) =>
                        prev
                          ? {
                              ...prev,
                              submenuPath: [...prev.submenuPath, item.id],
                              filter: '',
                            }
                          : null,
                      );
                      return;
                    }
                    setOpenRowMenu(null);
                    item.onSelect?.();
                  }}
                >
                  {item.icon && (
                    <span className="session-context-menu-icon" aria-hidden="true">
                      <Icon name={item.icon} size={13} />
                    </span>
                  )}
                  <span className="session-context-menu-copy">
                    <span className="session-context-menu-label">{item.label}</span>
                    {item.description && (
                      <span className="session-context-menu-desc">{item.description}</span>
                    )}
                  </span>
                  {item.children && item.children.length > 0 && (
                    <span className="session-context-menu-arrow" aria-hidden="true">
                      <Icon name="chevronRight" size={12} />
                    </span>
                  )}
                </button>
              </div>
            ))
          ) : (
            <p className="session-context-menu-empty">{isEn ? 'No matches' : '无匹配项'}</p>
          )}
        </div>
      </div>,
      document.body,
    );
  }
  return { openRowMenu, setOpenRowMenu, openSessionMenuAt, menu: renderMenu() };
}
