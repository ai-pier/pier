import { resolveOpenPluginTabs } from './PluginSidePane.tsx';
import { SidePaneIcon } from './SidePaneIcon.tsx';
import { PierSheet } from './PierSheet.tsx';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginRuntime, RegisteredSidePaneTab } from '@ai-pier/sdk';
import type { PierSidePaneVisibilityContext } from '@ai-pier/core/plugin';
import { PierPluginSlot, usePluginRuntime, usePluginTheme } from './PierPluginHost.tsx';

export type PierToolsPresentation = 'popover' | 'sheet' | 'auto';

export interface PierToolsMenuProps extends Partial<PierSidePaneVisibilityContext> {
  host?: PierWebPluginRuntime;
  session?: Session;
  activeTabId?: string;
  openTabIds?: readonly string[];
  onOpenTab?(key: string): void;
  onToggleTab?(key: string): void;
  showHeaderActions?: boolean;
  /** popover (default), sheet (3-column 72px grid), auto (sheet under 760px). */
  presentation?: PierToolsPresentation;
}

const NARROW_QUERY = '(max-width: 760px)';

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(NARROW_QUERY).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, []);
  return narrow;
}

function useToolsModel(props: PierToolsMenuProps, manageContext = true) {
  const {
    host: override,
    session,
    sessionId = session?.id,
    cwd = session?.cwd,
    deviceId = session?.device?.id,
    locale = 'zh',
    theme: overrideTheme,
    activeTabId,
    openTabIds,
    onOpenTab,
    onToggleTab,
  } = props;
  const host = usePluginRuntime(override);
  const theme = usePluginTheme(overrideTheme);
  const ctx: PierSidePaneVisibilityContext = {
    sessionId,
    cwd,
    deviceId,
    locale,
    theme: theme ?? 'light',
  };
  useLayoutEffect(() => {
    if (!host) return;
    const detach = manageContext ? host.setSidePaneContext(ctx) : undefined;
    const unwatch = host.watchVisibility(ctx);
    return () => {
      unwatch();
      detach?.();
    };
    // Primitive fields are the real dependencies; ctx is rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, sessionId, cwd, deviceId, locale, theme, manageContext]);
  if (!host) return null;
  const state = host.getSnapshot();
  const opened = resolveOpenPluginTabs(host, { openTabIds, activeTabId });
  const open = (key: string) => {
    if (onToggleTab && (opened.has(key) || !onOpenTab)) onToggleTab(key);
    else if (onOpenTab) onOpenTab(key);
    else host.openSidePaneTab(key);
  };
  return {
    host,
    theme,
    locale,
    isEn: locale === 'en',
    visible: host.visibleSidePaneTabs(ctx),
    opened,
    active: activeTabId ?? state.activeTabId,
    open,
  };
}

type Model = NonNullable<ReturnType<typeof useToolsModel>>;
type TabEntry = RegisteredSidePaneTab;

export function PierToolsMenu(props: PierToolsMenuProps) {
  const model = useToolsModel(props);
  const narrow = useNarrowViewport();
  if (!model) return null;
  const { session, showHeaderActions, presentation = 'popover' } = props;
  const sheet = presentation === 'sheet' || (presentation === 'auto' && narrow);
  return (
    <>
      {showHeaderActions && session && (
        <div className="pier-sp-header-actions" data-pier-theme={model.theme}>
          <PierPluginSlot
            host={model.host}
            theme={model.theme}
            name="session.header.actions"
            context={{ session, isEn: model.isEn }}
          />
        </div>
      )}
      {sheet ? (
        <ToolsSheet m={model} />
      ) : (
        <ToolsPopover m={model} sessionId={props.sessionId ?? session?.id} />
      )}
    </>
  );
}

const GLYPH = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
};
type GlyphProps = { children: ReactNode; size: number; sw: number; className?: string };

function ToolsGlyph({ children, size, sw, className }: GlyphProps) {
  return (
    <svg {...GLYPH} className={className} aria-hidden width={size} height={size} strokeWidth={sw}>
      {children}
    </svg>
  );
}

type PopupKind = 'menu' | 'dialog';
type BtnRef = Ref<HTMLButtonElement>;
type TriggerProps = { m: Model; open: boolean; popup: PopupKind; toggle(): void; btnRef?: BtnRef };

function ToolsTriggerButton({ m, open, popup, toggle, btnRef }: TriggerProps) {
  const n = m.opened.size;
  const c = (en: string, zh: string) => (m.isEn ? en : zh);
  const cls = `pier-sp-tools-trigger${open ? ' is-open' : ''}${n > 0 ? ' has-open' : ''}`;
  const title =
    n > 0
      ? c(`Tools (${n} open)`, `工具（已打开 ${n} 项）`)
      : c('Open workbench tools', '打开右侧工作台工具');
  return (
    <button
      ref={btnRef}
      type="button"
      className={cls}
      data-testid="plugin-sidepane-tools-trigger"
      aria-haspopup={popup}
      aria-expanded={open}
      aria-label={c('Workbench tools', '工作台工具')}
      title={title}
      onClick={toggle}
    >
      <ToolsGlyph size={13} sw={1.9}>
        <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
        <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
        <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
        <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
      </ToolsGlyph>
      <span className="pier-sp-tools-label">{c('Tools', '工具')}</span>
      {n > 0 && (
        <span className="pier-sp-tools-count" data-testid="plugin-sidepane-tools-count">
          {n}
        </span>
      )}
      <ToolsGlyph className="pier-sp-tools-chevron" size={11} sw={2.2}>
        <path d="m6 9 6 6 6-6" />
      </ToolsGlyph>
    </button>
  );
}

type ItemProps = { e: TabEntry; open: boolean; active: boolean; grid?: boolean; pick(): void };

function ToolsItemButton({ e, open, active, grid, pick }: ItemProps) {
  const cls =
    (grid ? 'pier-sp-tools-grid-cell' : 'pier-sp-tools-item') +
    (open ? ' is-open' : '') +
    (active ? ' is-active' : '');
  const iconCls = grid ? 'pier-sp-tools-grid-icon' : 'pier-sp-tools-item-icon';
  const titleCls = grid ? 'pier-sp-tools-grid-title' : 'pier-sp-tools-item-title';
  const dotCls = 'pier-sp-open-dot' + (grid ? ' pier-sp-tools-grid-dot' : '');
  return (
    <button
      type="button"
      role="menuitem"
      className={cls}
      data-testid="plugin-sidepane-trigger"
      data-plugin={e.pluginId}
      data-sidepane-tab={e.tab.id}
      data-open={open ? 'true' : undefined}
      title={e.tab.title}
      onClick={pick}
    >
      <span className={iconCls}>
        <SidePaneIcon tool icon={e.tab.icon} />
      </span>
      <span className={titleCls}>{e.tab.title}</span>
      {open && <span className={dotCls} aria-hidden="true" />}
    </button>
  );
}

function ToolsPopover({ m, sessionId }: { m: Model; sessionId?: string }) {
  const { isEn, theme, visible, opened, active, open } = m;
  const [menuOpen, setMenuOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => setMenuOpen(false), [sessionId]);
  useEffect(() => {
    if (visible.length < 2 && menuOpen) setMenuOpen(false);
  }, [visible.length, menuOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);
  useLayoutEffect(() => {
    if (!menuOpen || !trigger.current || typeof window === 'undefined') return;
    const rect = trigger.current.getBoundingClientRect();
    setAlignLeft(rect.right < 196 && window.innerWidth - rect.left >= 184);
  }, [menuOpen]);

  if (visible.length === 1) {
    const e = visible[0]!;
    const isOpen = opened.has(e.key);
    return (
      <button
        key={e.key}
        type="button"
        data-pier-ui=""
        data-pier-theme={theme}
        className={'pier-sp-plugin-launch' + (isOpen ? ' is-open' : '')}
        data-testid="plugin-sidepane-trigger"
        data-plugin={e.pluginId}
        data-sidepane-tab={e.tab.id}
        data-open={isOpen ? 'true' : undefined}
        title={e.tab.title}
        onClick={() => open(e.key)}
      >
        <SidePaneIcon tool icon={e.tab.icon} />
        <span>{e.tab.title}</span>
        {isOpen && <span className="pier-sp-open-dot" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <div className="pier-sp-tools-menu" data-pier-ui="" data-pier-theme={theme} ref={box}>
      <ToolsTriggerButton
        m={m}
        open={menuOpen}
        popup="menu"
        btnRef={trigger}
        toggle={() => setMenuOpen((prev) => !prev)}
      />
      {menuOpen && (
        <div
          className={'pier-sp-tools-popover' + (alignLeft ? ' is-align-left' : '')}
          role="menu"
          aria-label={isEn ? 'Workbench tools' : '工作台工具'}
          data-testid="plugin-sidepane-tools-menu"
        >
          <div className="pier-sp-tools-header">
            <span>{isEn ? 'Workbench Tools' : '工作台工具'}</span>
            {opened.size > 0 && (
              <span className="pier-sp-tools-header-meta">
                {isEn ? `${opened.size} open` : `已开 ${opened.size}`}
              </span>
            )}
          </div>
          <div className="pier-sp-tools-list">
            {visible.map((e) => (
              <ToolsItemButton
                key={e.key}
                e={e}
                open={opened.has(e.key)}
                active={active === e.key}
                pick={() => {
                  setMenuOpen(false);
                  open(e.key);
                }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ToolsSheet({ m }: { m: Model }) {
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => setSheetOpen(false), [m.active]);
  return (
    <div className="pier-sp-tools-menu" data-pier-ui="" data-pier-theme={m.theme}>
      <ToolsTriggerButton m={m} open={sheetOpen} popup="dialog" toggle={() => setSheetOpen(true)} />
      <PierSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        title={m.isEn ? 'Workbench Tools' : '工作台工具'}
        theme={m.theme}
        locale={m.locale}
        testId="plugin-sidepane-tools-menu"
        className="pier-sp-tools-sheet"
      >
        {m.opened.size > 0 && (
          <div className="pier-sp-tools-sheet-meta">
            {m.isEn ? `${m.opened.size} open` : `已打开 ${m.opened.size}`}
          </div>
        )}
        <ToolsGrid m={m} onPick={() => setSheetOpen(false)} />
      </PierSheet>
    </div>
  );
}

function ToolsGrid({ m, onPick }: { m: Model; onPick?: () => void }) {
  return (
    <div
      className="pier-sp-tools-sheet-grid"
      data-testid="plugin-sidepane-tools-grid"
      role="menu"
      aria-label={m.isEn ? 'Workbench tools' : '工作台工具'}
    >
      {m.visible.map((e) => (
        <ToolsItemButton
          key={e.key}
          e={e}
          grid
          open={m.opened.has(e.key)}
          active={m.active === e.key}
          pick={() => {
            onPick?.();
            m.open(e.key);
          }}
        />
      ))}
    </div>
  );
}

/** Embedded sheet grid: watches visibility but never claims the shared context slot. */
export interface PierToolsMenuGridProps extends PierToolsMenuProps {
  onSelect?: () => void;
}

export function PierToolsMenuGrid(props: PierToolsMenuGridProps) {
  const m = useToolsModel(props, false);
  if (!m) return null;
  return <ToolsGrid m={m} onPick={props.onSelect} />;
}
