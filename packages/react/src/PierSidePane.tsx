import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from 'react';

export type PierSidePaneTabIcon =
  | 'html'
  | 'markdown'
  | 'code'
  | 'image'
  | 'file'
  | 'session'
  | 'terminal'
  | 'preview'
  | 'browser'
  | 'puzzle'
  | (string & {});

export interface PierSidePaneAction {
  id: string;
  label: string;
  title?: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface PierSidePaneTabItem {
  id: string;
  title: string;
  /** Full title or file path shown in Row 2 action bar. Defaults to `title`. */
  subtitle?: string;
  /** Render Row 2 subtitle in monospace (auto-detected for absolute paths). */
  subtitleMono?: boolean;
  icon?: PierSidePaneTabIcon;
  /** Whether this tab can be closed individually (defaults to true). */
  closable?: boolean;
  /** Keep DOM mounted (`hidden`) when another tab is active so internal state is preserved. */
  keepMounted?: boolean;
  /** Custom React controls rendered on the right side of Row 2. */
  actions?: ReactNode;
  /** Declarative action buttons rendered on the right side of Row 2. */
  actionButtons?: readonly PierSidePaneAction[];
  /** Panel content or render function receiving live `{ isActive }`. */
  content: ReactNode | ((ctx: { isActive: boolean }) => ReactNode);
}

export interface PierSidePaneProps {
  open: boolean;
  tabs: readonly PierSidePaneTabItem[];
  activeTabId?: string;
  onSelectTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onClose: () => void;
  locale?: 'zh' | 'en';
  theme?: 'light' | 'dark';
  maximized?: boolean;
  onMaximizedChange?: (maximized: boolean) => void;
  /** localStorage key for persisting desktop split-pane width, or `false` to disable. */
  storageKey?: string | false;
  /** Default desktop width fraction (0.25–0.75) of parent width, or fixed px (> 1). Default 0.48. */
  defaultWidth?: number;
  /** Minimum desktop pane width in px. Default 340. */
  minWidth?: number;
  /** Minimum remaining width reserved for the adjacent main pane in px. Default 340. */
  minMainWidth?: number;
  /** Minimum viewport width in px to use desktop docked split-pane. Default 1024. */
  dockBreakpoint?: number;
  ariaLabel?: string;
  /** Optional extra controls rendered in Row 1 between tabs and window controls. */
  headerExtras?: ReactNode;
  className?: string;
  onFocusCapture?: FocusEventHandler<HTMLElement>;
  onPointerDownCapture?: PointerEventHandler<HTMLElement>;
}

const DEFAULT_STORAGE_KEY = 'ai-pier.side-pane-width';

function readStoredWidth(key: string | false): number | undefined {
  if (!key || typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeStoredWidth(key: string | false, width: number) {
  if (!key || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, String(Math.round(width)));
  } catch {
    /* Ignore storage quota or private mode errors. */
  }
}

function clampPaneWidth(
  desired: number,
  parentWidth: number,
  minWidth: number,
  minMainWidth: number,
): number {
  if (!Number.isFinite(parentWidth) || parentWidth <= 0) {
    return Math.max(minWidth, Math.round(desired));
  }
  const maxWidth = Math.max(minWidth, Math.floor(parentWidth - minMainWidth));
  return Math.max(minWidth, Math.min(maxWidth, Math.round(desired)));
}

function looksLikePath(text: string): boolean {
  return text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('file://');
}

function TabIcon({ icon }: { icon?: PierSidePaneTabIcon }) {
  const kind = icon || 'file';
  return (
    <svg
      className={`pier-sp-tab-icon is-${kind}`}
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === 'html' || kind === 'code' ? (
        <path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 5l-3 14" />
      ) : kind === 'image' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m21 16-5-5L6 20" />
        </>
      ) : kind === 'markdown' ? (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6M8 13h8M8 17h5" />
        </>
      ) : kind === 'session' ? (
        <>
          <circle cx="12" cy="12" r="4" />
          <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
        </>
      ) : kind === 'terminal' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="m7 9 3 3-3 3M13 15h4" />
        </>
      ) : kind === 'preview' || kind === 'browser' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <path d="M3 9h18M7 6.5h.01M10 6.5h.01" />
        </>
      ) : kind === 'puzzle' ? (
        <>
          <path d="M4 7a2 2 0 0 1 2-2h3a2 2 0 1 1 4 0h3a2 2 0 0 1 2 2v3a2 2 0 1 1 0 4v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z" />
        </>
      ) : (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" />
        </>
      )}
    </svg>
  );
}

export function PierSidePane({
  open,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onClose,
  locale = 'zh',
  theme,
  maximized: controlledMaximized,
  onMaximizedChange,
  storageKey = DEFAULT_STORAGE_KEY,
  defaultWidth = 0.48,
  minWidth = 340,
  minMainWidth = 340,
  dockBreakpoint = 1024,
  ariaLabel,
  headerExtras,
  className,
  onFocusCapture,
  onPointerDownCapture,
}: PierSidePaneProps) {
  const isEn = locale === 'en';
  const paneRef = useRef<HTMLElement>(null);
  const [isDocked, setIsDocked] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    return window.matchMedia(`(min-width: ${dockBreakpoint}px)`).matches;
  });
  const [uncontrolledMaximized, setUncontrolledMaximized] = useState(false);
  const maximized = controlledMaximized ?? uncontrolledMaximized;
  const setMaximized = useCallback(
    (next: boolean) => {
      if (controlledMaximized === undefined) setUncontrolledMaximized(next);
      onMaximizedChange?.(next);
    },
    [controlledMaximized, onMaximizedChange],
  );

  const [parentWidth, setParentWidth] = useState(0);
  const [preferredWidth, setPreferredWidth] = useState<number | undefined>(() =>
    readStoredWidth(storageKey),
  );
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number; currentWidth: number } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia(`(min-width: ${dockBreakpoint}px)`);
    const update = () => setIsDocked(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [dockBreakpoint]);

  useLayoutEffect(() => {
    if (!open || !isDocked) return;
    const parent = paneRef.current?.parentElement;
    if (!parent) return;
    const measure = () => setParentWidth(parent.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [open, isDocked]);

  // Close mobile drawer on Escape (without closing desktop docked split-pane unexpectedly while editing)
  useEffect(() => {
    if (!open || isDocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open], [popover]:popover-open')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, isDocked, onClose]);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId],
  );

  // Ensure the active tab scrolls into view in Row 1 when programmatically focused.
  useEffect(() => {
    if (!open || !activeTab) return;
    const activeEl = paneRef.current?.querySelector<HTMLElement>(
      `.pier-sp-tab[data-tab-id="${CSS.escape(activeTab.id)}"]`,
    );
    activeEl?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [open, activeTab?.id]);

  // Track visited tabs so keepMounted tabs stay mounted across switches and clean up when closed.
  const [mountedIds, setMountedIds] = useState<Set<string>>(() =>
    activeTab ? new Set([activeTab.id]) : new Set(),
  );
  useEffect(() => {
    if (!open) return;
    setMountedIds((prev) => {
      const validIds = new Set(tabs.map((tab) => tab.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      if (activeTab && !next.has(activeTab.id)) {
        next.add(activeTab.id);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [open, tabs, activeTab?.id]);

  if (!open || !tabs.length || !activeTab) return null;

  const baseWidth =
    preferredWidth ??
    (defaultWidth <= 1 ? (parentWidth > 0 ? parentWidth * defaultWidth : 460) : defaultWidth);
  const effectiveWidth = clampPaneWidth(baseWidth, parentWidth, minWidth, minMainWidth);

  const handleResizePointerDown: PointerEventHandler<HTMLDivElement> = (event) => {
    if (!isDocked || maximized || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      startX: event.clientX,
      startWidth: effectiveWidth,
      currentWidth: effectiveWidth,
    };
    setResizing(true);
  };

  const handleResizePointerMove: PointerEventHandler<HTMLDivElement> = (event) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = clampPaneWidth(
      drag.startWidth - (event.clientX - drag.startX),
      parentWidth,
      minWidth,
      minMainWidth,
    );
    drag.currentWidth = next;
    setPreferredWidth(next);
  };

  const finishResize = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setResizing(false);
    writeStoredWidth(storageKey, drag.currentWidth);
  };

  const subtitle = activeTab.subtitle ?? activeTab.title;
  const isMonoSubtitle = activeTab.subtitleMono ?? looksLikePath(subtitle);
  const label = ariaLabel || (isEn ? 'Side Workbench' : '右侧工作台');

  const paneContent = (
    <aside
      ref={paneRef}
      className={
        'pier-side-pane' +
        (isDocked ? ' is-docked' : ' is-drawer') +
        (isDocked && maximized ? ' is-maximized' : '') +
        (resizing ? ' is-resizing' : '') +
        (className ? ' ' + className : '')
      }
      role={isDocked ? 'complementary' : 'dialog'}
      aria-modal={isDocked ? undefined : true}
      aria-label={label}
      data-pier-ui=""
      data-pier-theme={theme}
      data-testid="pier-side-pane"
      data-mode={isDocked ? 'docked' : 'drawer'}
      data-maximized={isDocked && maximized ? 'true' : undefined}
      data-resizing={resizing ? 'true' : undefined}
      style={isDocked && !maximized ? { width: `${effectiveWidth}px` } : undefined}
      onFocusCapture={onFocusCapture}
      onPointerDownCapture={onPointerDownCapture}
    >
      {isDocked && !maximized && (
        <div
          className="pier-sp-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label={isEn ? 'Resize side workbench' : '拖拽调整工作台宽度'}
          aria-valuenow={effectiveWidth}
          aria-valuemin={minWidth}
          tabIndex={0}
          data-testid="side-pane-resizer"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            const delta = event.key === 'ArrowLeft' ? 32 : -32;
            const next = clampPaneWidth(
              effectiveWidth + delta,
              parentWidth,
              minWidth,
              minMainWidth,
            );
            setPreferredWidth(next);
            writeStoredWidth(storageKey, next);
          }}
        />
      )}

      <header className="pier-sp-chrome">
        {/* Row 1: Multi-Tab Strip + Maximize / Close */}
        <div className="pier-sp-row1">
          {!isDocked && (
            <button
              type="button"
              className="pier-sp-icon-btn pier-sp-back-btn"
              aria-label={isEn ? 'Back to conversation' : '返回对话'}
              title={isEn ? 'Back to conversation' : '返回对话'}
              data-testid="side-pane-back"
              onClick={onClose}
            >
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </button>
          )}

          <div
            className="pier-sp-tabs"
            role="tablist"
            aria-label={isEn ? 'Workbench tabs' : '工作台标签页'}
          >
            {tabs.map((tab) => {
              const isActive = tab.id === activeTab.id;
              const closable = tab.closable !== false && !!onCloseTab;
              return (
                <div
                  key={tab.id}
                  className={'pier-sp-tab' + (isActive ? ' is-active' : '')}
                  data-testid="side-pane-tab"
                  data-tab-id={tab.id}
                  data-active={isActive ? 'true' : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className="pier-sp-tab-trigger"
                    title={tab.subtitle ?? tab.title}
                    onClick={() => onSelectTab?.(tab.id)}
                  >
                    <TabIcon icon={tab.icon} />
                    <span className="pier-sp-tab-title">{tab.title}</span>
                  </button>
                  {closable && (
                    <button
                      type="button"
                      className="pier-sp-tab-close"
                      aria-label={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                      title={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                      data-testid="side-pane-tab-close"
                      onClick={(event) => {
                        event.stopPropagation();
                        onCloseTab(tab.id);
                      }}
                    >
                      <svg
                        aria-hidden="true"
                        width="12"
                        height="12"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M18 6 6 18M6 6l12 12" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {headerExtras && <div className="pier-sp-header-extras">{headerExtras}</div>}

          <div className="pier-sp-win-controls">
            {isDocked && (
              <button
                type="button"
                className="pier-sp-icon-btn"
                aria-label={
                  maximized
                    ? isEn
                      ? 'Restore side pane'
                      : '还原工作台尺寸'
                    : isEn
                      ? 'Maximize side pane'
                      : '最大化工作台'
                }
                title={maximized ? (isEn ? 'Restore' : '还原') : isEn ? 'Maximize' : '最大化'}
                data-testid="side-pane-maximize"
                onClick={() => setMaximized(!maximized)}
              >
                {maximized ? (
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
                  </svg>
                ) : (
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                  </svg>
                )}
              </button>
            )}
            <button
              type="button"
              className="pier-sp-icon-btn"
              aria-label={isEn ? 'Close side pane' : '收起工作台'}
              title={isEn ? 'Close' : '收起'}
              data-testid="side-pane-close"
              onClick={onClose}
            >
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* Row 2: Active View Title / Path + Contextual Actions */}
        <div className="pier-sp-row2" data-testid="side-pane-action-bar">
          <span
            className={'pier-sp-subtitle' + (isMonoSubtitle ? ' is-mono' : '')}
            title={subtitle}
            data-testid="side-pane-subtitle"
          >
            {subtitle}
          </span>
          {(activeTab.actions || activeTab.actionButtons?.length) && (
            <div className="pier-sp-actions">
              {activeTab.actions}
              {activeTab.actionButtons?.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  className={'pier-sp-action-btn' + (action.active ? ' is-active' : '')}
                  title={action.title ?? action.label}
                  disabled={action.disabled}
                  onClick={action.onClick}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      <div className="pier-sp-body">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab.id;
          const shouldMount = isActive || (tab.keepMounted === true && mountedIds.has(tab.id));
          if (!shouldMount) return null;
          return (
            <div
              key={tab.id}
              className="pier-sp-panel"
              role="tabpanel"
              hidden={!isActive}
              style={isActive ? undefined : { display: 'none' }}
              data-testid="side-pane-panel"
              data-tab-id={tab.id}
              data-keep-mounted={tab.keepMounted ? 'true' : undefined}
              data-active={isActive ? 'true' : 'false'}
            >
              {typeof tab.content === 'function' ? tab.content({ isActive }) : tab.content}
            </div>
          );
        })}
      </div>
    </aside>
  );

  if (!isDocked) {
    return (
      <div
        className="pier-sp-backdrop"
        data-pier-ui=""
        data-pier-theme={theme}
        data-testid="side-pane-backdrop"
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        {paneContent}
      </div>
    );
  }

  return paneContent;
}
