import type { SuccessionProfileMode, SuccessionStrategyProfile } from '../model.ts';

export interface ProfileMatrixSectionProps {
  profiles: readonly SuccessionStrategyProfile[];
  canEdit: boolean;
  isEn: boolean;
  onChangeMode(profileId: string, mode: SuccessionProfileMode): void;
}

const MODE_OPTIONS: ReadonlyArray<{
  value: SuccessionProfileMode;
  en: string;
  zh: string;
}> = [
  { value: 'auto', en: 'Auto-switch', zh: '自动换代' },
  { value: 'remind_only', en: 'Remind only', zh: '仅提醒' },
  { value: 'disabled', en: 'Disabled', zh: '关闭' },
];

export function ProfileMatrixSection({
  profiles,
  canEdit,
  isEn,
  onChangeMode,
}: ProfileMatrixSectionProps) {
  return (
    <div className="psuc-profiles" data-testid="succession-profile-matrix">
      <h5 className="psuc-subtitle">
        {isEn ? 'Runtime × Model Strategy Profiles' : '分（运行时 × 模型）换代策略矩阵'}
      </h5>
      <p className="psuc-muted">
        {isEn
          ? 'Only empirically verified profiles default to unattended auto-switch; experimental models default to remind-only.'
          : '仅已实测校准的组合默认启用静默自动换代；待实测校准组合默认仅提醒（不自动执行），可按需显式调整。'}
      </p>
      <div className="psuc-profile-list">
        {profiles.map((profile) => {
          const isVerified = profile.calibrationStatus === 'verified';
          const matcher = `${profile.agent ?? '*'} × ${profile.modelPattern ?? '*'}`;
          return (
            <div
              key={profile.id}
              className="psuc-profile-row"
              data-testid={`succession-profile-${profile.id}`}
            >
              <div className="psuc-profile-info">
                <div className="psuc-profile-head">
                  <span className="psuc-history-group">{profile.label}</span>
                  <span
                    className={`psuc-badge ${isVerified ? 'psuc-badge-success' : 'psuc-badge-info'}`}
                  >
                    {isVerified
                      ? isEn
                        ? 'Verified'
                        : '已实测校准 (verified)'
                      : isEn
                        ? 'Experimental'
                        : '待实测校准 (experimental)'}
                  </span>
                </div>
                <div className="psuc-profile-meta">{matcher}</div>
              </div>
              <div
                className="psuc-mode-group"
                role="radiogroup"
                aria-label={profile.label}
                data-testid={`succession-profile-mode-${profile.id}`}
                data-value={profile.mode}
              >
                {MODE_OPTIONS.map((option) => {
                  const active = profile.mode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={!canEdit}
                      className={`psuc-mode-btn${active ? ' is-active' : ''}`}
                      data-testid={`succession-profile-mode-${profile.id}-${option.value}`}
                      onClick={() => {
                        if (!active) onChangeMode(profile.id, option.value);
                      }}
                    >
                      {isEn ? option.en : option.zh}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
