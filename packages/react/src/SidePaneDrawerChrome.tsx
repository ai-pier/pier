import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { PierSheet } from './PierSheet.tsx';
import type { PierSidePaneAction, PierSidePaneTabItem } from './PierSidePane.tsx';

export interface SidePaneDrawerChromeProps {
  tabs: readonly PierSidePaneTabItem[];
  activeTab: PierSidePaneTabItem;
  isEn: boolean;
  locale?: 'zh' | 'en';
  theme?: 'light' | 'dark';
  onSelectTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onBack: () => void;
  onClose: () => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  drawerLauncher?: ReactNode;
  onDrawerOpenChange?: (open: boolean) => void;
}

const STROKE = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};
type IconProps = { d: string; size?: number; sw?: number; className?: string };
const StrokeIcon = ({ d, size = 18, sw = 2, className }: IconProps) => (
  <svg {...STROKE} className={className} width={size} height={size} strokeWidth={sw} aria-hidden>
    <path d={d} />
  </svg>
);

/** Drawer-only chrome: back, overflow tab sheet, close-all, and horizontally scrollable flat tab strip. */
export function SidePaneDrawerChrome({
  tabs,
  activeTab,
  isEn,
  locale = 'zh',
  theme,
  onSelectTab,
  onCloseTab,
  onBack,
  onClose,
  pushOverlayLayer,
  drawerLauncher,
  onDrawerOpenChange,
}: SidePaneDrawerChromeProps) {
  const [tabsSheetOpen, setTabsSheetOpen] = useState(false);
  const [actionsSheetOpen, setActionsSheetOpen] = useState(false);
  const cbRef = useRef(onDrawerOpenChange);
  cbRef.current = onDrawerOpenChange;
  const pushOverlayRef = useRef(pushOverlayLayer);
  pushOverlayRef.current = pushOverlayLayer;
  const activeChipRef = useRef<HTMLDivElement>(null);

  // Mount/unmount maps to drawer open/close because chrome exists only while visible.
  useEffect(() => {
    cbRef.current?.(true);
    return () => cbRef.current?.(false);
  }, []);

  useEffect(() => {
    if (!tabsSheetOpen || !pushOverlayRef.current) return;
    return pushOverlayRef.current(() => setTabsSheetOpen(false));
  }, [tabsSheetOpen]);

  useEffect(() => {
    if (!actionsSheetOpen || !pushOverlayRef.current) return;
    return pushOverlayRef.current(() => setActionsSheetOpen(false));
  }, [actionsSheetOpen]);

  useLayoutEffect(() => {
    activeChipRef.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeTab.id, tabs.length]);

  const actionButtons = activeTab.actionButtons ?? [];
  const hasActions = Boolean(activeTab.actions || actionButtons.length);
  const title = isEn ? 'Open tabs' : '已打开的标签';
  const actionsTitle = isEn ? 'Tab actions' : '当前标签操作';
  const backLabel = isEn ? 'Back' : '返回';
  const closeAllLabel = isEn ? 'Close side pane' : '收起工作台';

  const handleLauncherClick = (event: MouseEvent<HTMLDivElement>) => {
    const item = (event.target as HTMLElement).closest(
      'button[data-testid="plugin-sidepane-trigger"]',
    );
    if (item) setTabsSheetOpen(false);
  };

  return (
    <div className="pier-sp-drawer-header" data-testid="side-pane-drawer-header">
      <div className="pier-sp-drawer-chrome" data-testid="side-pane-drawer-chrome">
        <button
          type="button"
          className="pier-sp-drawer-back"
          aria-label={backLabel}
          title={backLabel}
          data-testid="side-pane-back"
          onClick={onBack}
        >
          <StrokeIcon d="M15 18l-6-6 6-6" />
        </button>

        <button
          type="button"
          className="pier-sp-drawer-tab-trigger"
          data-testid="side-pane-tabs-trigger"
          aria-haspopup="dialog"
          aria-expanded={tabsSheetOpen}
          onClick={() => setTabsSheetOpen(true)}
        >
          <span className="pier-sp-drawer-tab-name" title={activeTab.title}>
            {activeTab.title}
          </span>
          {tabs.length > 1 && (
            <span className="pier-sp-drawer-tab-count" aria-hidden="true">
              {tabs.length}
            </span>
          )}
          <StrokeIcon className="pier-sp-drawer-caret" d="m6 9 6 6 6-6" size={14} />
        </button>

        {hasActions && (
          <button
            type="button"
            className="pier-sp-drawer-actions-trigger"
            data-testid="side-pane-actions-trigger"
            aria-haspopup="dialog"
            aria-expanded={actionsSheetOpen}
            aria-label={actionsTitle}
            title={isEn ? 'Actions' : '操作'}
            onClick={() => setActionsSheetOpen(true)}
          >
            <StrokeIcon d="M5 12h.01M12 12h.01M19 12h.01" size={20} sw={3.6} />
          </button>
        )}

        <button
          type="button"
          className="pier-sp-drawer-close"
          aria-label={closeAllLabel}
          title={isEn ? 'Close all' : '收起'}
          data-testid="side-pane-close"
          onClick={onClose}
        >
          <StrokeIcon d="M18 6 6 18M6 6l12 12" size={15} />
        </button>
      </div>

      {tabs.length > 0 && (
        <div
          className="pier-sp-drawer-tab-strip"
          role="tablist"
          aria-label={title}
          data-testid="side-pane-drawer-tabs"
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            const closable = tab.closable !== false && Boolean(onCloseTab);
            return (
              <div
                key={tab.id}
                ref={isActive ? activeChipRef : undefined}
                className={'pier-sp-drawer-tab-pill' + (isActive ? ' is-active' : '')}
                data-testid="side-pane-tab"
                data-tab-id={tab.id}
                data-active={isActive ? 'true' : undefined}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className="pier-sp-drawer-tab-pill-btn"
                  title={tab.subtitle ?? tab.title}
                  onClick={() => onSelectTab?.(tab.id)}
                >
                  <span className="pier-sp-drawer-tab-pill-title">{tab.title}</span>
                </button>
                {closable && (
                  <button
                    type="button"
                    className="pier-sp-drawer-tab-pill-close"
                    data-testid="side-pane-tab-close"
                    aria-label={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                    title={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTab?.(tab.id);
                    }}
                  >
                    <StrokeIcon d="M18 6 6 18M6 6l12 12" size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <PierSheet
        open={tabsSheetOpen}
        onOpenChange={setTabsSheetOpen}
        title={title}
        theme={theme}
        locale={locale}
        testId="side-pane-tabs-sheet"
        className="pier-sp-tabs-sheet"
      >
        <div className="pier-sp-drawer-tab-list" role="menu" aria-label={title}>
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab.id;
            const closable = tab.closable !== false && Boolean(onCloseTab);
            return (
              <div
                key={tab.id}
                className={'pier-sp-drawer-tab-row' + (isActive ? ' is-active' : '')}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="pier-sp-drawer-tab-option"
                  data-testid="side-pane-tab-option"
                  data-tab-id={tab.id}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => {
                    onSelectTab?.(tab.id);
                    setTabsSheetOpen(false);
                  }}
                >
                  <span className="pier-sp-drawer-tab-option-title" title={tab.title}>
                    {tab.title}
                  </span>
                </button>
                {closable && (
                  <button
                    type="button"
                    className="pier-sp-drawer-tab-close"
                    data-testid="side-pane-tab-option-close"
                    data-tab-id={tab.id}
                    aria-label={isEn ? `Close ${tab.title}` : `关闭 ${tab.title}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTab?.(tab.id);
                    }}
                  >
                    <StrokeIcon d="M18 6 6 18M6 6l12 12" size={15} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {tabsSheetOpen && drawerLauncher && (
          <div className="pier-sp-drawer-launcher" onClick={handleLauncherClick}>
            {drawerLauncher}
          </div>
        )}
      </PierSheet>

      <PierSheet
        open={actionsSheetOpen}
        onOpenChange={setActionsSheetOpen}
        title={actionsTitle}
        theme={theme}
        locale={locale}
        testId="side-pane-actions-sheet"
        className="pier-sp-actions-sheet"
      >
        <div className="pier-sp-drawer-actions-list">
          {actionButtons.map((action: PierSidePaneAction) => (
            <button
              key={action.id}
              type="button"
              className={'pier-sp-drawer-action-row' + (action.active ? ' is-active' : '')}
              data-testid="side-pane-drawer-action"
              disabled={action.disabled}
              title={action.title ?? action.label}
              onClick={() => {
                action.onClick();
                setActionsSheetOpen(false);
              }}
            >
              {action.label}
            </button>
          ))}
          {activeTab.actions && (
            <div
              className="pier-sp-drawer-actions-node"
              onClick={(event) => {
                if ((event.target as HTMLElement).closest('button')) setActionsSheetOpen(false);
              }}
            >
              {activeTab.actions}
            </div>
          )}
        </div>
      </PierSheet>
    </div>
  );
}
