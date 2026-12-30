import { useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import {
  isGroupOverrideKey,
  type SuccessionGroupOverride,
  type SuccessionGroupSummary,
  type SuccessionPolicy,
} from '../model.ts';
import type { ResolvedDailyRolloverConfig } from '../strategy.ts';
import { GroupPicker, PresetSelect } from './GroupPicker.tsx';
import { charUnit, groupStatus, hourLabel } from './settings.ts';
import { UnitField } from './UnitField.tsx';

interface GroupOverridesProps {
  groups: SuccessionGroupSummary[];
  policy: SuccessionPolicy;
  isEn: boolean;
  canEdit: boolean;
  onChange(patch: Partial<SuccessionPolicy>): void;
}

function describe(
  override: SuccessionGroupOverride,
  daily: ResolvedDailyRolloverConfig | undefined,
  idleMinutes: number | undefined,
  isEn: boolean,
) {
  if (daily) {
    const { scale, unit } = charUnit(isEn);
    const chars = `${daily.minTotalChars / scale} ${unit}`;
    const hour = hourLabel(daily.rolloverHour);
    return isEn
      ? `After ${hour} · ${idleMinutes ? `Idle for at least ${idleMinutes} min · ` : ''}${daily.minTurns} turns, ${daily.minDistinctScopes} topics or ${chars} (or ${daily.maxAgeDays} days and ${daily.minTurnsForMaxAge} turns).`
      : `每天 ${hour} 后换新 · ${idleMinutes ? `需空闲 ≥${idleMinutes} 分钟 · ` : ''}满 ${daily.minTurns} 轮 / ${daily.minDistinctScopes} 话题 / ${chars}（或满 ${daily.maxAgeDays} 天且 ≥${daily.minTurnsForMaxAge} 轮）`;
  }
  if (override.preset === 'disabled')
    return isEn ? 'No reminders or automatic handovers.' : '已关闭换班提醒和自动交接。';
  if (override.preset === 'remind_only')
    return isEn
      ? 'A reminder appears at the top. You decide when to switch.'
      : '仅在会话顶部提醒，由你手动切换。';
  return isEn
    ? 'Switch only when the conversation gets long, is repeatedly compressed or uses too much storage.'
    : '仅在对话过长、反复压缩或占用存储过多时换班，不按天清。';
}

export function GroupOverrides({ groups, policy, isEn, canEdit, onChange }: GroupOverridesProps) {
  const byId = new Map(groups.map((g) => [g.groupId, g]));
  const overrides = policy.groupOverrides;
  const entries = Object.entries(overrides);
  return (
    <section className="psuc-card" data-testid="succession-group-overrides">
      <div>
        <h4>{isEn ? 'Handover by matter' : '各事项换班方式'}</h4>
        <p className="psuc-muted">
          {isEn
            ? 'Matters use the deep project preset by default. Try lightweight daily handovers for chat and everyday questions.'
            : '未单独设置的事项默认走「深度项目档」（仅对话过长或变慢时换班）。飞书消息、日常问答类主控建议设为「每日轻装换班」。'}
        </p>
      </div>
      {canEdit && (
        <GroupPicker
          groups={groups}
          overrides={overrides}
          isEn={isEn}
          onAdd={(id, preset) => {
            const value = { ...overrides[id], preset };
            onChange({
              groupOverrides: Object.hasOwn(overrides, id)
                ? { ...overrides, [id]: value }
                : { [id]: value, ...overrides },
            });
          }}
        />
      )}
      {!entries.length && (
        <div className="psuc-muted">
          {isEn
            ? 'All matters use the default preset.'
            : '暂无单独配置的事项，全部默认走「深度项目档」。'}
        </div>
      )}
      {entries.map(([id, override]) => (
        <GroupRow
          key={id}
          id={id}
          group={byId.get(id)}
          policy={policy}
          isEn={isEn}
          canEdit={canEdit}
          override={override}
          update={(value) => {
            const groupOverrides = { ...overrides };
            if (value) groupOverrides[id] = value;
            else delete groupOverrides[id];
            onChange({ groupOverrides });
          }}
        />
      ))}
    </section>
  );
}

interface GroupRowProps extends Pick<GroupOverridesProps, 'policy' | 'isEn' | 'canEdit'> {
  id: string;
  group?: SuccessionGroupSummary;
  override: SuccessionGroupOverride;
  update(value?: SuccessionGroupOverride): void;
}

function GroupRow({ id, group, override, update, policy, canEdit, isEn }: GroupRowProps) {
  const [expanded, setExpanded] = useState(false);
  const { mode, limited, daily, coordinators } = groupStatus(policy, id, group);
  const title = group?.groupTitle || id;
  const runtime = coordinators
    .map((c) => c.label)
    .filter(Boolean)
    .join(' / ');
  const differentIdle = coordinators.some((c) => c.idleMinutes !== coordinators[0].idleMinutes);
  const badges = {
    auto: ['psuc-badge-success', isEn ? 'Automatic' : '自动生效'],
    disabled: ['psuc-neutral', isEn ? 'Off' : '已关闭'],
    remind_only: ['psuc-badge-info', isEn ? 'Reminders only' : '仅提醒'],
    limited: ['psuc-badge-warning', isEn ? 'Limited to reminders' : '实际仅提醒'],
    partial: ['psuc-badge-warning', isEn ? 'Partially automatic' : '部分自动换班'],
    mixed: ['psuc-badge-info', isEn ? 'Some reminders only' : '部分仅提醒'],
  };
  const [badge, status] = badges[limited ? 'limited' : mode];
  return (
    <div className="psuc-box" data-testid={`succession-group-${id}`}>
      <div className="psuc-row psuc-wrap">
        <div className="psuc-copy">
          <div className="psuc-actions">
            <strong>{title}</strong>
            {(!group?.active || title === id) && (
              <span className="psuc-badge psuc-neutral">{isEn ? 'Inactive' : '未活跃'}</span>
            )}
            {coordinators.map((c, index) => {
              if (!c.label && coordinators.length === 1) return null;
              const label = c.label || (isEn ? `Coordinator ${index + 1}` : `主控 ${index + 1}`);
              return (
                <span key={c.sessionId ?? id} className="psuc-badge psuc-neutral">
                  {label}
                  {(mode === 'partial' || mode === 'mixed') && ` · ${badges[c.mode][1]}`}
                  {differentIdle &&
                    (isEn ? ` · Idle ≥${c.idleMinutes} min` : ` · 空闲 ≥${c.idleMinutes} 分钟`)}
                </span>
              );
            })}
            <span
              className={`psuc-badge psuc-dot ${badge}`}
              data-testid={`succession-group-status-${id}`}
            >
              {status}
            </span>
          </div>
          <p className="psuc-muted">
            {describe(
              override,
              daily,
              differentIdle ? undefined : coordinators[0].idleMinutes,
              isEn,
            )}
          </p>
        </div>
        <div className="psuc-actions">
          <PresetSelect
            value={override.preset}
            title={title}
            isEn={isEn}
            disabled={!canEdit || !isGroupOverrideKey(id)}
            onChange={(preset) => {
              setExpanded(false);
              update({ ...override, preset });
            }}
          />
          {daily && (
            <button
              type="button"
              className="psuc-btn"
              aria-expanded={expanded}
              data-testid={`succession-tune-${id}`}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? (isEn ? 'Collapse ▴' : '收起微调 ▴') : isEn ? 'Fine-tune ▾' : '微调 ▾'}
            </button>
          )}
          {canEdit && (
            <button type="button" className="psuc-btn psuc-btn-ghost" onClick={() => update()}>
              {isEn ? 'Use default' : '恢复默认'}
            </button>
          )}
        </div>
      </div>
      {daily && limited && (
        <p className="psuc-warning">
          {isEn
            ? `${runtime || 'The matching profile'} is set to reminders only in Advanced settings. Daily handovers will need your confirmation.`
            : `${runtime || '匹配的工具与模型'} 在高级参数中设为「仅提醒」，每日换班时会先提醒你，由你确认后再切换。`}
        </p>
      )}
      {daily && expanded && (
        <DailySettings
          daily={daily}
          isEn={isEn}
          canEdit={canEdit}
          override={override}
          update={update}
        />
      )}
    </div>
  );
}

function DailySettings({
  daily,
  isEn,
  canEdit,
  override,
  update,
}: Pick<GroupRowProps, 'isEn' | 'canEdit' | 'override' | 'update'> & {
  daily: ResolvedDailyRolloverConfig;
}) {
  const chars = charUnit(isEn);
  const turns = isEn ? 'turns' : '轮';
  const field = (
    name: keyof Omit<SuccessionGroupOverride, 'preset' | 'thresholds'>,
    label: string,
    value: number,
    unit: string,
    max: number,
    scale = 1,
    min = 1,
  ) => (
    <UnitField
      name={name}
      label={label}
      value={value}
      unit={unit}
      min={min}
      max={max}
      scale={scale}
      disabled={!canEdit}
      onChange={(n) => update({ ...override, [name]: n })}
    />
  );
  return (
    <div className="psuc-tune">
      <div className="psuc-actions">
        <label className="psuc-metric">
          {isEn ? 'Start a new day at' : '每日换班切点时间'}
          <PierSelect
            className="psuc-input"
            variant="compact"
            searchable={false}
            locale={isEn ? 'en' : 'zh'}
            testId="succession-dailyRolloverHour"
            ariaLabel={isEn ? 'Start a new day at' : '每日换班切点时间'}
            value={String(daily.rolloverHour)}
            disabled={!canEdit}
            options={Array.from({ length: 24 }, (_, h) => ({
              value: String(h),
              label: hourLabel(h),
            }))}
            onChange={(next) => update({ ...override, dailyRolloverHour: Number(next) })}
          />
        </label>
        {field(
          'dailyIdleMinutes',
          isEn ? 'Minimum idle time' : '切换前至少空闲',
          daily.idleMinutes,
          isEn ? 'min' : '分钟',
          720,
        )}
      </div>
      <div className="psuc-head">
        <strong>
          {isEn
            ? 'Switch after any of these milestones or a context compression'
            : '满足任一活跃门槛或发生过上下文压缩才换班'}
        </strong>
        {canEdit && (
          <button
            type="button"
            className="psuc-link-btn"
            onClick={() =>
              update({
                preset: override.preset,
                ...(override.thresholds && { thresholds: override.thresholds }),
              })
            }
          >
            {isEn ? 'Reset preset defaults' : '恢复档位默认'}
          </button>
        )}
      </div>
      <div className="psuc-actions">
        {field('dailyMinTurns', isEn ? 'At least' : '至少聊满', daily.minTurns, turns, 1000)}
        {field(
          'dailyMinDistinctScopes',
          isEn ? 'or across' : '或跨话题/群',
          daily.minDistinctScopes,
          isEn ? 'topics' : '个',
          500,
        )}
        {field(
          'dailyMinTotalChars',
          isEn ? 'or a total of' : '或累计',
          daily.minTotalChars,
          chars.unit,
          50000000 / chars.scale,
          chars.scale,
          1000 / chars.scale,
        )}
      </div>
      <div className="psuc-actions">
        {field(
          'dailyMaxAgeDays',
          isEn ? 'Or after' : '或运行满',
          daily.maxAgeDays,
          isEn ? 'days' : '天',
          90,
        )}
        {field(
          'dailyMinTurnsForMaxAge',
          isEn ? 'with at least' : '且至少',
          daily.minTurnsForMaxAge,
          turns,
          500,
        )}
      </div>
    </div>
  );
}
