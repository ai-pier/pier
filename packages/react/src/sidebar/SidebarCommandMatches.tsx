import type { PierLocale } from '../primitives/shared.ts';
import { Icon } from './Icon.tsx';
import type { SidebarSearchCommand } from './types.ts';

export function SidebarCommandMatches({
  commands,
  locale,
  onRun,
}: {
  commands: readonly SidebarSearchCommand[];
  locale: PierLocale;
  onRun(command: SidebarSearchCommand): void;
}) {
  if (!commands.length) return null;
  const isEn = locale === 'en';
  const heading = isEn ? 'Views & commands' : '视图与命令';

  return (
    <section
      className="sidebar-command-matches"
      data-testid="sidebar-command-matches"
      aria-label={heading}
    >
      <div className="sidebar-command-matches-head">
        <span>{heading}</span>
        <small className="session-group-count">{commands.length}</small>
      </div>
      <div className="sidebar-command-matches-list" role="list">
        {commands.map((cmd) => (
          <button
            key={cmd.key}
            type="button"
            className="sidebar-command-match"
            data-testid="sidebar-command-match"
            data-command-id={cmd.id}
            data-plugin={cmd.pluginId}
            onClick={() => onRun(cmd)}
          >
            <span className="sidebar-command-match-copy">
              <span className="sidebar-command-match-title">
                {cmd.group && <span className="sidebar-command-match-group">{cmd.group}</span>}
                <span className="sidebar-command-match-label">{cmd.title}</span>
              </span>
              {cmd.subtitle && (
                <span className="sidebar-command-match-subtitle">{cmd.subtitle}</span>
              )}
            </span>
            <span className="sidebar-command-match-arrow" aria-hidden="true">
              <Icon name="chevronRight" size={13} />
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
