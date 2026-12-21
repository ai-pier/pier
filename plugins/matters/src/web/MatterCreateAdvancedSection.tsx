import { matterLimits, type Matter, type MatterDefaultPermissionMode } from '../model.ts';
import { Icon } from './Icon.tsx';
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
  onParentChange(next: string): void;
  onPermissionChange(next: MatterDefaultPermissionMode | ''): void;
  onMaxRoundsChange(next: number): void;
  onAutoWakeChange(next: boolean): void;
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
  onParentChange,
  onPermissionChange,
  onMaxRoundsChange,
  onAutoWakeChange,
}: MatterCreateAdvancedSectionProps) {
  const summary = formatAdvancedSummary({
    parentTitle: selectedParentTitle,
    permissionMode,
    maxRounds,
    autoWake,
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
          <select
            aria-label={isEn ? 'Parent matter' : '上级事项'}
            data-testid="matter-create-parent"
            value={parentId}
            onChange={(e) => onParentChange(e.target.value)}
          >
            <option value="">{isEn ? 'Root matter' : '根级事项'}</option>
            {activeMatters.map((m) => (
              <option key={m.id} value={m.id}>
                {matterTitlePath(matters, m)}
              </option>
            ))}
          </select>
        </label>

        <label className="matter-create-field">
          <span className="matter-create-label">{isEn ? 'Default permission' : '默认权限'}</span>
          <select
            aria-label={isEn ? 'Default permission' : '默认权限'}
            data-testid="matter-create-permission"
            value={permissionMode}
            onChange={(e) => onPermissionChange(e.target.value as MatterDefaultPermissionMode | '')}
          >
            <option value="">{isEn ? 'Follow default' : '跟随默认'}</option>
            <option value="full-access">{isEn ? 'Full access' : '完全访问'}</option>
            <option value="auto">{isEn ? 'Auto' : '自动模式'}</option>
            <option value="ask">{isEn ? 'Ask approval' : '请求批准'}</option>
            <option value="read-only">{isEn ? 'Read only' : '只读'}</option>
          </select>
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
