import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import type { SidebarSessionMenuItem } from '@ai-pier/core/plugin';
import { focusInputIfDesktop } from '../primitives/focus-guard.ts';
import type { PierTheme } from '../primitives/shared.ts';
import { Icon } from './Icon.tsx';

const SHEET_BREAKPOINT_QUERY = '(max-width: 760px)';
const SHEET_BREAKPOINT_MAX_WIDTH = 760;

function isNarrowSheetViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(SHEET_BREAKPOINT_QUERY).matches;
  }
  return window.innerWidth > 0 && window.innerWidth <= SHEET_BREAKPOINT_MAX_WIDTH;
}

export function useRowMenu(isEn: boolean, theme?: PierTheme) {
  const [openRowMenu, setOpenRowMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
    isSheet: boolean;
    items: readonly SidebarSessionMenuItem[];
    submenuPath: string[];
    filter: string;
  } | null>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);

  const isSheet = openRowMenu?.isSheet ?? false;

  useEffect(() => {
    if (!openRowMenu) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpenRowMenu(null);
    }
    window.addEventListener('keydown', onKey);

    if (openRowMenu.isSheet) {
      // On narrow/mobile viewports, address-bar collapse or soft-keyboard resize
      // changes innerHeight continuously; only dismiss when crossing back to desktop.
      const mql =
        typeof window.matchMedia === 'function' ? window.matchMedia(SHEET_BREAKPOINT_QUERY) : null;
      const onBreakpointChange = () => {
        if (!isNarrowSheetViewport()) setOpenRowMenu(null);
      };
      if (mql) {
        mql.addEventListener('change', onBreakpointChange);
      } else {
        window.addEventListener('resize', onBreakpointChange);
      }
      return () => {
        window.removeEventListener('keydown', onKey);
        if (mql) {
          mql.removeEventListener('change', onBreakpointChange);
        } else {
          window.removeEventListener('resize', onBreakpointChange);
        }
      };
    }

    function onPointerDown(event: PointerEvent) {
      if (rowMenuRef.current && !rowMenuRef.current.contains(event.target as Node)) {
        setOpenRowMenu(null);
      }
    }
    function onResize() {
      setOpenRowMenu(null);
    }
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [Boolean(openRowMenu), isSheet]);

  const openSessionMenuAt = useCallback(
    (sessionId: string, items: readonly SidebarSessionMenuItem[], x: number, y: number) => {
      if (!items.length) return;
      const sheet = isNarrowSheetViewport();
      const menuWidth = 224;

      const clampedX = Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8));

      setOpenRowMenu({
        sessionId,
        x: clampedX,
        y,
        isSheet: sheet,
        items,
        submenuPath: [],
        filter: '',
      });
    },
    [],
  );

  const submenuDepth = openRowMenu?.submenuPath.length ?? 0;
  useEffect(() => {
    if (submenuDepth > 0 && !isSheet) {
      focusInputIfDesktop(filterInputRef.current);
    }
  }, [openRowMenu?.sessionId, submenuDepth, isSheet]);

  // Prevent background page scroll bleed while mobile Bottom Sheet is open.
  useEffect(() => {
    if (!openRowMenu || !isSheet || typeof document === 'undefined') return;
    const prevBodyOverflow = document.body.style.overflow;
    const prevRootOverscroll = document.documentElement.style.overscrollBehaviorY;
    document.body.style.overflow = 'hidden';
    document.documentElement.style.overscrollBehaviorY = 'contain';
    return () => {
      document.body.style.overflow = prevBodyOverflow;
      document.documentElement.style.overscrollBehaviorY = prevRootOverscroll;
    };
  }, [Boolean(openRowMenu), isSheet]);

  // Re-measure after entering a submenu or narrowing the result list on desktop.
  useLayoutEffect(() => {
    const el = rowMenuRef.current;
    if (!el || !openRowMenu || openRowMenu.isSheet) return;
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

    const menuSurface = (
      <div
        ref={rowMenuRef}
        className={'session-context-menu' + (openRowMenu.isSheet ? ' is-sheet' : '')}
        data-pier-sidebar=""
        data-pier-ui=""
        data-pier-theme={theme}
        data-presentation={openRowMenu.isSheet ? 'sheet' : 'popover'}
        role="menu"
        aria-modal={openRowMenu.isSheet ? 'true' : undefined}
        data-testid="session-context-menu"
        style={openRowMenu.isSheet ? undefined : { top: openRowMenu.y, left: openRowMenu.x }}
      >
        {openRowMenu.isSheet && (
          <div className="session-context-sheet-grabber" aria-hidden="true" />
        )}
        {activeParent && (
          <div className="session-context-menu-head">
            <button
              type="button"
              className="session-context-menu-back"
              data-testid="session-context-menu-back"
              onClick={() =>
                setOpenRowMenu((prev) =>
                  prev ? { ...prev, submenuPath: prev.submenuPath.slice(0, -1), filter: '' } : null,
                )
              }
            >
              <Icon name="chevronLeft" size={openRowMenu.isSheet ? 14 : 12} />
              <span>{activeParent.label}</span>
            </button>
          </div>
        )}
        {showFilter && (
          <div className="session-context-menu-search">
            <input
              ref={filterInputRef}
              type="search"
              data-testid="session-context-menu-filter"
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
                    'session-context-menu-item' +
                    (item.tone === 'danger' ? ' is-danger' : '') +
                    (item.emphasis === 'primary' ? ' is-primary' : '')
                  }
                  style={
                    item.indent ? { paddingLeft: 10 + Math.min(item.indent, 4) * 14 } : undefined
                  }
                  data-testid={`session-menu-item-${item.id}`}
                  data-emphasis={item.emphasis === 'primary' ? 'primary' : undefined}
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
                      <Icon name={item.icon} size={openRowMenu.isSheet ? 15 : 13} />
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
                      <Icon name="chevronRight" size={openRowMenu.isSheet ? 14 : 12} />
                    </span>
                  )}
                </button>
              </div>
            ))
          ) : (
            <p className="session-context-menu-empty">{isEn ? 'No matches' : '无匹配项'}</p>
          )}
        </div>
        {openRowMenu.isSheet && (
          <div className="session-context-sheet-footer">
            <button
              type="button"
              className="session-context-sheet-cancel"
              data-testid="session-context-menu-cancel"
              onClick={() => setOpenRowMenu(null)}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
          </div>
        )}
      </div>
    );

    if (openRowMenu.isSheet) {
      return createPortal(
        <div
          className="session-context-sheet-backdrop"
          data-pier-sidebar=""
          data-pier-ui=""
          data-pier-theme={theme}
          data-testid="session-context-menu-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setOpenRowMenu(null);
            }
          }}
        >
          {menuSurface}
        </div>,
        document.body,
      );
    }

    return createPortal(menuSurface, document.body);
  }
  return { openRowMenu, setOpenRowMenu, openSessionMenuAt, menu: renderMenu() };
}
