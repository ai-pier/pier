import type { SuccessionProfileMode, SuccessionStrategyProfile } from '../model.ts';

export interface ProfileMatrixSectionProps {
  profiles: readonly SuccessionStrategyProfile[];
  canEdit: boolean;
  isEn: boolean;
  onChangeMode(profileId: string, mode: SuccessionProfileMode): void;
}

const modes = [
  ['auto', '自动换班', 'Automatic'],
  ['remind_only', '仅提醒', 'Remind only'],
  ['disabled', '关闭', 'Off'],
] as const;

export function ProfileMatrixSection({
  profiles,
  canEdit,
  isEn,
  onChangeMode,
}: ProfileMatrixSectionProps) {
  return (
    <div data-testid="succession-profile-matrix">
      <h5>{isEn ? 'Automatic handovers by tool and model' : '按工具与模型控制自动换班'}</h5>
      <p className="psuc-muted">
        {isEn
          ? 'Only verified combinations switch automatically by default. You can enable others here.'
          : '仅已验证可用的组合默认自动换班，其余默认仅提醒，可按需手动开启。'}
      </p>
      <div className="psuc-box">
        {profiles.map((profile) => {
          const verified = profile.calibrationStatus === 'verified';
          const label =
            profile.label === '默认兜底（未实测运行时/模型）'
              ? isEn
                ? 'Other tools and models'
                : '其他未列出工具 / 模型'
              : profile.label.replace('（参考阈值）', '').replace(' × ', ' · ');
          return (
            <div
              key={profile.id}
              className="psuc-row psuc-wrap"
              data-testid={`succession-profile-${profile.id}`}
            >
              <div className="psuc-actions">
                <strong>{label}</strong>
                <span className={`psuc-badge ${verified ? 'psuc-badge-success' : 'psuc-neutral'}`}>
                  {verified
                    ? isEn
                      ? 'Verified'
                      : '已验证可用'
                    : isEn
                      ? 'Experimental · Reminders by default'
                      : '实验性 · 默认仅提醒'}
                </span>
              </div>
              <div
                className="psuc-mode-group"
                role="radiogroup"
                aria-label={label}
                data-testid={`succession-profile-mode-${profile.id}`}
                data-value={profile.mode}
              >
                {modes.map(([mode, zh, en]) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={profile.mode === mode}
                    disabled={!canEdit}
                    data-testid={`succession-profile-mode-${profile.id}-${mode}`}
                    onClick={() => onChangeMode(profile.id, mode)}
                  >
                    {isEn ? en : zh}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
