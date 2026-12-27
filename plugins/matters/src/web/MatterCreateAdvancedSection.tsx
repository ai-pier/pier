import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { matterLimits, type Matter, type MatterDefaultPermissionMode } from '../model.ts';
import { Icon } from './Icon.tsx';
import { StallTimeoutSelect } from './DoneWhenChecklist.tsx';
import { formatAdvancedSummary, matterTitlePath } from './matter-create-helpers.ts';

export interface MatterCreateAdvancedSectionProps {
  isEn: boolean;
  matters: readonly Matter[];
  activeMatters: readonly Matter[];
  parentId: string;
  selectedParentTitle?: string;
  permissionMode: MatterDefaultPermissionMode | '';
  maxRounds: number;
  autoWake: boolean;
  stallTimeoutMs?: number;
  onParentChange(next: string): void;
  onPermissionChange(next: MatterDefaultPermissionMode | ''): void;
  onMaxRoundsChange(next: number): void;
  onAutoWakeChange(next: boolean): void;
  onStallTimeoutChange?(next: number | undefined): void;
}

export function MatterCreateAdvancedSection({
  isEn,
  matters,
  activeMatters,
  parentId,
  selectedParentTitle,
  permissionMode,
  maxRounds,
  autoWake,
  stallTimeoutMs,
  onParentChange,
  onPermissionChange,
  onMaxRoundsChange,
  onAutoWakeChange,
  onStallTimeoutChange,
}: MatterCreateAdvancedSectionProps) {
  const summary = formatAdvancedSummary({
    parentTitle: selectedParentTitle,
    permissionMode,
    maxRounds,
    autoWake,
    stallTimeoutMs,
    isEn,
  });

  return (
    <details className="matter-advanced-settings" data-testid="matter-create-advanced">
      <summary className="matter-advanced-summary">
        <span className="matter-advanced-summary-title">
          <Icon name="chevronRight" size={14} />
          <span>{isEn ? 'More settings' : '更多设置'}</span>
        </span>
        <span className="matter-advanced-summary-meta">{summary}</span>
      </summary>

      <div className="matter-advanced-body">
        <label className="matter-create-field">
          <span className="matter-create-label">{isEn ? 'Parent matter' : '上级事项'}</span>
          <PierSelect
            ariaLabel={isEn ? 'Parent matter' : '上级事项'}
            title={isEn ? 'Parent matter' : '选择上级事项'}
            testId="matter-create-parent"
            locale={isEn ? 'en' : 'zh'}
            value={parentId}
            options={[
              { value: '', label: isEn ? 'Root matter' : '根级事项' },
              ...activeMatters.map((m) => ({
                value: m.id,
                label: matterTitlePath(matters, m),
              })),
            ]}
            onChange={onParentChange}
          />
        </label>

        <label className="matter-create-field">
          <span className="matter-create-label">{isEn ? 'Default permission' : '默认权限'}</span>
          <PierSelect
            ariaLabel={isEn ? 'Default permission' : '默认权限'}
            title={isEn ? 'Default permission' : '选择默认权限'}
            testId="matter-create-permission"
            locale={isEn ? 'en' : 'zh'}
            value={permissionMode}
            options={[
              { value: '', label: isEn ? 'Follow default' : '跟随默认' },
              {
                value: 'full-access',
                label: isEn ? 'Full access (Recommended)' : '完全访问（强烈推荐）',
              },
              { value: 'auto', label: isEn ? 'Auto' : '自动模式' },
              { value: 'ask', label: isEn ? 'Ask approval' : '请求批准' },
              { value: 'read-only', label: isEn ? 'Read only' : '只读' },
            ]}
            onChange={(next) => onPermissionChange(next as MatterDefaultPermissionMode | '')}
          />
        </label>

        <div className="matter-create-field">
          <span className="matter-create-label">{isEn ? 'Auto-review limit' : '自动推进上限'}</span>
          <div className="matter-rounds-stepper">
            <button
              type="button"
              className="matter-stepper-btn"
              aria-label={isEn ? 'Decrease auto-review rounds' : '减少自动推进轮次'}
              disabled={maxRounds <= 0}
              onClick={() => onMaxRoundsChange(Math.max(0, maxRounds - 1))}
            >
              −
            </button>
            <input
              type="number"
              min={0}
              max={matterLimits.maxAutoRounds}
              aria-label={isEn ? 'Auto-review limit' : '自动推进上限'}
              data-testid="matter-create-max-rounds"
              value={maxRounds}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                onMaxRoundsChange(
                  Number.isNaN(parsed)
                    ? 0
                    : Math.min(matterLimits.maxAutoRounds, Math.max(0, parsed)),
                );
              }}
            />
            <button
              type="button"
              className="matter-stepper-btn"
              aria-label={isEn ? 'Increase auto-review rounds' : '增加自动推进轮次'}
              disabled={maxRounds >= matterLimits.maxAutoRounds}
              onClick={() => onMaxRoundsChange(Math.min(matterLimits.maxAutoRounds, maxRounds + 1))}
            >
              +
            </button>
            <span className="matter-rounds-unit">{isEn ? 'rounds' : '轮'}</span>
          </div>
        </div>

        {onStallTimeoutChange && (
          <label className="matter-create-field">
            <span className="matter-create-label">
              {isEn ? 'Stall watchdog timeout' : '无进展卡死巡检'}
            </span>
            <StallTimeoutSelect
              value={stallTimeoutMs ?? 0}
              isEn={isEn}
              testId="matter-create-stall-timeout"
              onChange={(next) => onStallTimeoutChange(next && next > 0 ? next : undefined)}
            />
          </label>
        )}

        <label className="matter-advanced-check">
          <input
            type="checkbox"
            data-testid="matter-create-auto-wake"
            checked={autoWake}
            onChange={(e) => onAutoWakeChange(e.target.checked)}
          />
          <span>{isEn ? 'Auto-wake lead when children finish' : '子会话完成后自动唤醒主控'}</span>
        </label>
      </div>
    </details>
  );
}
