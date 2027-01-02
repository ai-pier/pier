import { useState } from 'react';
import type { CaptainInstance } from '../model.ts';
import type { CaptainCopy } from './i18n.ts';

export interface StandalonePolicySectionProps {
  captain: CaptainInstance;
  copy: CaptainCopy;
  busy: boolean;
  onToggleStandaloneWatch: (enabled: boolean) => Promise<void>;
  onUpdateSessionMute: (sessionId: string, mode: 'mute' | 'unmute') => Promise<void>;
}

export function StandalonePolicySection({
  captain,
  copy,
  busy,
  onToggleStandaloneWatch,
  onUpdateSessionMute,
}: StandalonePolicySectionProps) {
  const [manualSessionId, setManualSessionId] = useState('');
  const groupsOnly = captain.scope.kind === 'groups';
  const enabled = !groupsOnly && captain.scope.watchStandaloneSessions !== false;
  const mutedSessions = captain.scope.excludeSessionIds ?? [];

  return (
    <section className="pier-cap-drawer-section" data-testid="captain-standalone-policy-section">
      <h4>{copy.drawerStandaloneTitle}</h4>
      <p className="pier-cap-drawer-desc">{copy.drawerStandaloneDesc}</p>

      {groupsOnly ? (
        <div className="pier-cap-drawer-empty">{copy.standaloneGroupsOnlyHint}</div>
      ) : (
        <>
          <div className="pier-cap-exclusion-row">
            <div className="pier-cap-exclusion-label">
              <strong>{enabled ? copy.standaloneToggleOn : copy.standaloneToggleOff}</strong>
            </div>
            <div className="pier-cap-tier-group">
              <button
                type="button"
                className={`pier-cap-tier-btn ${enabled ? 'is-active' : ''}`}
                data-testid="captain-standalone-watch-on"
                disabled={busy || enabled}
                onClick={() => void onToggleStandaloneWatch(true)}
              >
                {copy.exclusionNormal}
              </button>
              <button
                type="button"
                className={`pier-cap-tier-btn ${!enabled ? 'is-active' : ''}`}
                data-testid="captain-standalone-watch-off"
                disabled={busy || !enabled}
                onClick={() => void onToggleStandaloneWatch(false)}
              >
                {copy.exclusionMuted}
              </button>
            </div>
          </div>

          {mutedSessions.length > 0 ? (
            <ul className="pier-cap-policy-list" data-testid="captain-muted-sessions-list">
              {mutedSessions.map((sid) => (
                <li
                  key={sid}
                  className="pier-cap-policy-item"
                  data-testid={`captain-muted-session-${sid}`}
                >
                  <div className="pier-cap-policy-main">
                    <span className="pier-cap-drawer-sub">{sid}</span>
                  </div>
                  <button
                    type="button"
                    className="pier-cap-text-btn"
                    data-testid={`captain-unmute-session-${sid}`}
                    disabled={busy}
                    onClick={() => void onUpdateSessionMute(sid, 'unmute')}
                  >
                    {copy.standaloneUnmuteBtn}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="pier-cap-drawer-empty">{copy.standaloneMutedEmpty}</div>
          )}

          <div className="pier-cap-manual-row">
            <input
              type="text"
              value={manualSessionId}
              onChange={(e) => setManualSessionId(e.target.value)}
              placeholder={copy.standaloneMutePlaceholder}
              disabled={busy}
              data-testid="captain-manual-mute-session-input"
            />
            <button
              type="button"
              className="pier-cap-mini-btn"
              data-testid="captain-manual-mute-session-btn"
              disabled={busy || !manualSessionId.trim()}
              onClick={() => {
                const sid = manualSessionId.trim();
                setManualSessionId('');
                void onUpdateSessionMute(sid, 'mute');
              }}
            >
              {copy.standaloneMuteBtn}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
