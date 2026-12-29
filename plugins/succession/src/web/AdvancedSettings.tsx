import {
  DEFAULT_SUCCESSION_THRESHOLDS,
  type SuccessionPolicy,
  type SuccessionThresholds,
} from '../model.ts';
import { ProfileMatrixSection } from './ProfileMatrixSection.tsx';
import { UnitField } from './UnitField.tsx';
import { MB } from './settings.ts';

const thresholdGroups = [
  {
    zh: '上下文长度上限',
    en: 'Context limits',
    fields: [
      ['context200kRetireTokens', '常规窗口（≤250K）', 'Standard (≤250K)', 'K', 'K', 1000, 20, 500],
      [
        'contextMediumRetireTokens',
        '中等窗口（Codex）',
        'Medium (Codex)',
        'K',
        'K',
        1000,
        20,
        1000,
      ],
      [
        'contextLargeRetireTokens',
        '大窗口模型（≥450K）',
        'Large (≥450K)',
        'K',
        'K',
        1000,
        40,
        2000,
      ],
      [
        'postCompactFloorRetireTokens',
        '压缩后保底占用',
        'After compression',
        'K',
        'K',
        1000,
        10,
        500,
      ],
    ],
  },
  {
    zh: '对话时长与存储上限',
    en: 'Conversation and storage limits',
    fields: [
      ['humanTurnsRetire', '累计人机轮次', 'Conversation turns', '轮', 'turns', 1, 10, 10000],
      ['callCountRetire', '累计模型调用', 'Model calls', '次', 'calls', 1, 20, 50000],
      ['diskJsonlRetireBytes', '常规会话文件体积', 'Standard storage', 'MB', 'MB', MB, 1, 2048],
      ['diskSqliteRetireBytes', 'Agy 会话存储体积', 'Agy storage', 'MB', 'MB', MB, 1, 2048],
    ],
  },
] as const;

interface AdvancedSettingsProps {
  policy: SuccessionPolicy;
  isEn: boolean;
  canEdit: boolean;
  onChange(patch: Partial<SuccessionPolicy>): void;
}

export function AdvancedSettings({ policy, isEn, canEdit, onChange }: AdvancedSettingsProps) {
  const { profiles, thresholds } = policy;
  const auto = profiles.filter((p) => p.mode === 'auto').length;
  const remind = profiles.filter((p) => p.mode === 'remind_only').length;
  const defaults: Partial<SuccessionThresholds> = {};
  let custom = false;
  for (const group of thresholdGroups) {
    for (const [key] of group.fields) {
      defaults[key] = DEFAULT_SUCCESSION_THRESHOLDS[key];
      if (thresholds[key] !== defaults[key]) custom = true;
    }
  }
  return (
    <details className="psuc-advanced" data-testid="succession-advanced">
      <summary className="psuc-head">
        <span className="psuc-actions">
          <strong>{isEn ? 'Advanced settings' : '高级参数'}</strong>
          <span className="psuc-muted">
            {isEn ? 'Tools and models · Thresholds' : '按工具/模型控制 · 触发阈值'}
          </span>
        </span>
        <span className="psuc-muted" data-testid="succession-advanced-summary">
          {isEn
            ? `${auto} automatic · ${remind} reminders only · ${custom ? 'Custom' : 'Recommended'} thresholds`
            : `${auto} 项自动 · ${remind} 项仅提醒 · ${custom ? '已自定义阈值' : '默认推荐阈值'}`}
        </span>
      </summary>
      <div className="psuc-card">
        <ProfileMatrixSection
          profiles={profiles}
          isEn={isEn}
          canEdit={canEdit}
          onChangeMode={(id, mode) =>
            onChange({
              profiles: profiles.map((p) => (p.id === id ? { ...p, mode } : p)),
            })
          }
        />
        <div className="psuc-head">
          <div className="psuc-copy">
            <h5>{isEn ? 'When a conversation gets too long' : '对话过长触发阈值'}</h5>
            <p className="psuc-muted">
              {isEn
                ? 'One limit or two warning levels trigger a reminder. The defaults fit most conversations.'
                : '达到任一上限或同时达到两项预警线就会触发提醒。已按模型窗口调优，日常无需修改。'}
            </p>
          </div>
          {canEdit && (
            <button
              type="button"
              className="psuc-btn psuc-btn-ghost"
              data-testid="succession-reset-thresholds"
              onClick={() => onChange({ thresholds: { ...thresholds, ...defaults } })}
            >
              {isEn ? 'Restore recommended defaults' : '恢复推荐默认值'}
            </button>
          )}
        </div>
        <div className="psuc-thresholds">
          {thresholdGroups.map((group) => (
            <div key={group.en} className="psuc-box">
              <strong>{isEn ? group.en : group.zh}</strong>
              {group.fields.map(([key, zh, en, unitZh, unitEn, scale, min, max]) => (
                <UnitField
                  key={key}
                  name={key}
                  label={isEn ? en : zh}
                  unit={isEn ? unitEn : unitZh}
                  scale={scale}
                  value={thresholds[key]}
                  min={min}
                  max={max}
                  disabled={!canEdit}
                  onChange={(value) => onChange({ thresholds: { ...thresholds, [key]: value } })}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </details>
  );
}
