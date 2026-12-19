import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { hasIconName, Icon } from './Icon.tsx';
import type { RailMoreViewsMenuState } from './useRailMoreViewsMenu.ts';
import { localizedText } from './useWorkspaceViewPartition.ts';

/** Rail button toggling the secondary workspace views popover. */
export function RailMoreViewsTrigger({
  menu,
  isEn,
  isSecondaryViewActive,
}: {
  menu: RailMoreViewsMenuState;
  isEn: boolean;
  isSecondaryViewActive: boolean;
}) {
  return (
    <button
      ref={menu.buttonRef}
      type="button"
      className={'rail-btn' + (isSecondaryViewActive || menu.open ? ' is-active' : '')}
      onClick={() => menu.setOpen((prev) => !prev)}
      aria-label={isEn ? 'More views' : '更多视图'}
      aria-haspopup="menu"
      aria-expanded={menu.open}
      title={isEn ? 'More workspace views' : '更多工作区视图'}
      data-testid="nav-more-views-trigger"
      data-active={isSecondaryViewActive ? 'true' : undefined}
    >
      <Icon name="more" size={16} />
      <span className="rail-label">{isEn ? 'More' : '更多'}</span>
      {isSecondaryViewActive && <span className="rail-btn-dot is-live" />}
    </button>
  );
}

export function RailMoreViewsMenu({
  menu,
  views,
  view,
  isEn,
  onChangeView,
}: {
  menu: RailMoreViewsMenuState;
  views: readonly RegisteredWorkspaceView[];
  view: string;
  isEn: boolean;
  onChangeView(view: string): void;
}) {
  if (!menu.open || views.length === 0) return null;
  return (
    <div
      ref={menu.menuRef}
      className="nav-more-popover"
      role="menu"
      aria-label={isEn ? 'More workspace views' : '更多工作区视图'}
      data-testid="nav-more-views-menu"
      style={menu.style}
    >
      <div className="nav-more-header">
        <span>{isEn ? 'More Views' : '更多视图'}</span>
        <kbd className="nav-more-kbd">⌘K</kbd>
      </div>
      <div className="nav-more-list">
        {views.map((entry) => {
          const title = localizedText(entry.view.title, isEn);
          const desc = entry.view.description ? localizedText(entry.view.description, isEn) : title;
          const iconName = hasIconName(entry.view.icon) ? entry.view.icon : 'layers';
          const active = view === entry.key;
          return (
            <button
              key={entry.key}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              className={'nav-more-item' + (active ? ' is-active' : '')}
              data-plugin={entry.pluginId}
              data-workspace-view-tab={entry.view.id}
              title={desc}
              onClick={() => {
                menu.setOpen(false);
                onChangeView(entry.key);
              }}
            >
              <span className="nav-more-item-icon">
                <Icon name={iconName} size={15} />
              </span>
              <span className="nav-more-item-copy">
                <span className="nav-more-item-title">{title}</span>
                {desc && desc !== title && <span className="nav-more-item-desc">{desc}</span>}
              </span>
              {active && <span className="nav-more-item-dot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
