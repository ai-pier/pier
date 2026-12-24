import {
  formatCoordinatorScopeLabel,
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorSummary,
  type BriefingCounts,
} from './types.ts';

export interface CoordinatorInstanceBarProps {
  coordinators: readonly BriefingCoordinatorSummary[];
  selectedCoordinatorId: string | null;
  deterministicCounts: BriefingCounts | undefined;
  availableGroups: readonly BriefingAvailableGroup[];
  isEn: boolean;
  onSelectDeterministic(): void;
  onSelectCoordinator(id: string): void;
  onCreateCoordinator(): void;
}

export function CoordinatorInstanceBar({
  coordinators,
  selectedCoordinatorId,
  deterministicCounts,
  availableGroups,
  isEn,
  onSelectDeterministic,
  onSelectCoordinator,
  onCreateCoordinator,
}: CoordinatorInstanceBarProps) {
  if (coordinators.length === 0) return null;

  const groupTitleById = new Map(availableGroups.map((g) => [g.id, g.title]));
  const detActionable = deterministicCounts?.actionable ?? 0;

  return (
    <nav
      className="pier-briefing-instance-bar"
      data-testid="briefing-instance-bar"
      aria-label={pick(isEn, '视图与总控切换', 'Overview views & coordinators')}
    >
      <div className="pier-briefing-instance-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={selectedCoordinatorId === null}
          className={`pier-briefing-instance-tab${selectedCoordinatorId === null ? ' is-active' : ''}`}
          data-testid="briefing-tab-deterministic"
          onClick={onSelectDeterministic}
        >
          <span className="pier-briefing-instance-name">
            {pick(isEn, '全部待处理', 'All Pending')}
          </span>
          {detActionable > 0 && (
            <span className="pier-briefing-instance-count" data-testid="briefing-det-count">
              {detActionable}
            </span>
          )}
        </button>

        {coordinators.map((coord) => {
          const isSelected = selectedCoordinatorId === coord.id;
          const scopeText = formatCoordinatorScopeLabel(coord.scope, isEn, groupTitleById);
          return (
            <button
              key={coord.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className={`pier-briefing-instance-tab${isSelected ? ' is-active' : ''}${coord.enabled ? '' : ' is-paused'}`}
              data-testid={`briefing-tab-coord-${coord.id}`}
              title={`${coord.name} · ${scopeText}`}
              onClick={() => onSelectCoordinator(coord.id)}
            >
              <span
                className={`pier-briefing-instance-dot${
                  !coord.enabled || coord.deterministicOnly
                    ? ' is-off'
                    : coord.coordinatorSession && !coord.coordinatorSession.available
                      ? ' is-warn'
                      : ' is-on'
                }`}
                aria-hidden="true"
              />
              <span className="pier-briefing-instance-name">{coord.name}</span>
              {coord.scope.kind !== 'all' && (
                <span className="pier-briefing-instance-scope">{scopeText}</span>
              )}
              {coord.counts.actionable > 0 && (
                <span className="pier-briefing-instance-count">{coord.counts.actionable}</span>
              )}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        className="pier-briefing-btn is-subtle pier-briefing-new-coord-btn"
        data-testid="briefing-new-coordinator-btn"
        onClick={onCreateCoordinator}
      >
        + {pick(isEn, '新建总控', 'New Coordinator')}
      </button>
    </nav>
  );
}
