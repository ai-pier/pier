import { useState } from 'react';
import { pick, type BriefingAvailableGroup } from './types.ts';

export interface ScopeGroupPickerProps {
  availableGroups: readonly BriefingAvailableGroup[];
  selectedGroupIds: readonly string[];
  includeDescendants: boolean;
  isEn: boolean;
  onToggleGroup(groupId: string): void;
  onAddManualGroup(groupId: string): void;
  onChangeIncludeDescendants(next: boolean): void;
}

export function ScopeGroupPicker({
  availableGroups,
  selectedGroupIds,
  includeDescendants,
  isEn,
  onToggleGroup,
  onAddManualGroup,
  onChangeIncludeDescendants,
}: ScopeGroupPickerProps) {
  const [manualInput, setManualInput] = useState('');

  const handleAdd = () => {
    const cleaned = manualInput.trim();
    if (!cleaned) return;
    onAddManualGroup(cleaned);
    setManualInput('');
  };

  return (
    <div className="pier-briefing-scope-box" data-testid="briefing-scope-groups-box">
      <div className="pier-briefing-field-head">
        <span className="pier-briefing-create-title">
          {pick(isEn, '选择该总控管辖的事项/分组', 'Select Groups Managed by This Coordinator')}
        </span>
        <label className="pier-briefing-check">
          <input
            type="checkbox"
            data-testid="briefing-coord-descendants-checkbox"
            checked={includeDescendants}
            onChange={(e) => onChangeIncludeDescendants(e.target.checked)}
          />
          <span>{pick(isEn, '自动包含子分组', 'Include sub-groups')}</span>
        </label>
      </div>
      {availableGroups.length > 0 ? (
        <div className="pier-briefing-group-picker">
          {availableGroups.map((group) => (
            <label
              key={group.id}
              className={`pier-briefing-group-opt${selectedGroupIds.includes(group.id) ? ' is-checked' : ''}`}
            >
              <input
                type="checkbox"
                data-testid={`briefing-scope-group-${group.id}`}
                checked={selectedGroupIds.includes(group.id)}
                onChange={() => onToggleGroup(group.id)}
              />
              <span>{group.title}</span>
              <span className="pier-briefing-group-meta">({group.sessionCount})</span>
            </label>
          ))}
        </div>
      ) : (
        <p className="pier-briefing-empty-hint">
          {pick(
            isEn,
            '当前暂无活跃分组，可手动添加分组 ID。',
            'No active groups detected yet; you can add a group ID manually below.',
          )}
        </p>
      )}
      <div className="pier-briefing-form-row">
        <input
          type="text"
          className="pier-briefing-input"
          data-testid="briefing-manual-group-input"
          value={manualInput}
          onChange={(e) => setManualInput(e.target.value)}
          placeholder={pick(isEn, '手动添加分组 ID…', 'Add group ID manually…')}
        />
        <button
          type="button"
          className="pier-briefing-btn"
          data-testid="briefing-manual-group-add"
          onClick={handleAdd}
        >
          {pick(isEn, '添加', 'Add')}
        </button>
      </div>
    </div>
  );
}
