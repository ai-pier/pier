import type { CaptainInstance, CaptainStatusResponse } from '../model.ts';
import type { CaptainCopy, CaptainLocale } from './i18n.ts';
import { PierSelect } from './pier-react.ts';

export interface CaptainHeaderProps {
  copy: CaptainCopy;
  locale: CaptainLocale;
  theme: 'light' | 'dark';
  status: CaptainStatusResponse | null;
  captains: readonly CaptainInstance[];
  activeCaptain: CaptainInstance | null;
  pendingCount: number;
  policyCount: number;
  rightCollapsed: boolean;
  onSelectCaptain: (id: string) => void;
  onOpenSettings: () => void;
  onToggleRightPane: () => void;
  onExpandPending: () => void;
}

export function CaptainHeader({
  copy,
  locale,
  theme,
  status,
  captains,
  activeCaptain,
  pendingCount,
  policyCount,
  rightCollapsed,
  onSelectCaptain,
  onOpenSettings,
  onToggleRightPane,
  onExpandPending,
}: CaptainHeaderProps) {
  const showSwitcher = captains.length > 1;
  const modelLabel = activeCaptain
    ? [activeCaptain.agent, activeCaptain.model].filter(Boolean).join(' · ')
    : null;
  const mattersReady = !status || status.mattersDependency === 'ready';

  return (
    <header className="pier-cap-header" data-testid="captain-header">
      <div className="pier-cap-header-left">
        <div className="pier-cap-avatar" aria-hidden="true">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="9" />
            <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
          </svg>
        </div>

        <div className="pier-cap-title-row">
          {showSwitcher && activeCaptain ? (
            <PierSelect
              className="pier-cap-switcher"
              variant="compact"
              locale={locale}
              theme={theme}
              ariaLabel={copy.switchCaptainLabel}
              testId="captain-switcher"
              value={activeCaptain.id}
              onChange={onSelectCaptain}
              options={captains.map((cap) => ({
                value: cap.id,
                label: cap.name || copy.title,
              }))}
            />
          ) : (
            <h1 className="pier-cap-title" data-testid="captain-title">
              {activeCaptain?.name || copy.title}
            </h1>
          )}

          {modelLabel ? (
            <span className="pier-cap-model-pill" data-testid="captain-model-pill">
              {modelLabel}
            </span>
          ) : null}

          <span
            className={`pier-cap-base-pill ${mattersReady ? 'is-ready' : 'is-degraded'}`}
            data-testid="captain-matters-pill"
          >
            <span className={`pier-cap-dot ${mattersReady ? 'is-green' : 'is-amber'}`} />
            {mattersReady ? copy.mattersReady : copy.mattersDegraded}
          </span>
        </div>
      </div>

      <div className="pier-cap-header-actions">
        {rightCollapsed && pendingCount > 0 ? (
          <button
            type="button"
            className="pier-cap-pending-float"
            data-testid="captain-pending-float"
            onClick={onExpandPending}
          >
            <span className="pier-cap-dot is-red" />
            {copy.pendingFloatLabel(pendingCount)}
          </button>
        ) : null}

        <button
          type="button"
          className="pier-cap-ghost-btn"
          data-testid="captain-settings-btn"
          onClick={onOpenSettings}
        >
          <span aria-hidden="true">⚙</span>
          <span>{copy.settingsBtn}</span>
          {policyCount > 0 ? <span className="pier-cap-count-chip">{policyCount}</span> : null}
        </button>

        <button
          type="button"
          className="pier-cap-ghost-btn pier-cap-collapse-btn"
          data-testid="captain-collapse-pane-btn"
          onClick={onToggleRightPane}
          aria-pressed={rightCollapsed}
        >
          <span aria-hidden="true">{rightCollapsed ? '◀' : '▶'}</span>
          <span>{rightCollapsed ? copy.expandPane : copy.collapsePane}</span>
        </button>
      </div>
    </header>
  );
}
