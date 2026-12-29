import { useId, useState } from 'react';
import {
  isGroupOverrideKey,
  type SuccessionGroupOverride,
  type SuccessionGroupPreset,
  type SuccessionGroupSummary,
} from '../model.ts';
import { runtimeLabel } from './settings.ts';

interface PresetSelectProps {
  value: SuccessionGroupPreset;
  isEn: boolean;
  disabled?: boolean;
  title?: string;
  onChange(value: SuccessionGroupPreset): void;
}

export function PresetSelect({ value, isEn, disabled, title, onChange }: PresetSelectProps) {
  return (
    <select
      className="psuc-input"
      value={value}
      disabled={disabled}
      aria-label={[title, isEn ? 'Handover mode' : '换班方式'].filter(Boolean).join(' · ')}
      onChange={(e) => onChange(e.target.value as SuccessionGroupPreset)}
    >
      <option value="lightweight_daily">{isEn ? 'Lightweight daily' : '每日轻装换班'}</option>
      <option value="coding">{isEn ? 'Deep project (default)' : '深度项目档（默认）'}</option>
      <option value="remind_only">{isEn ? 'Reminders only' : '只提醒，不自动换'}</option>
      <option value="disabled">{isEn ? 'Off (no reminders)' : '不自动换班（关闭）'}</option>
    </select>
  );
}

interface GroupPickerProps {
  groups: SuccessionGroupSummary[];
  overrides: Record<string, SuccessionGroupOverride>;
  isEn: boolean;
  onAdd(id: string, preset: SuccessionGroupPreset): void;
}

export function GroupPicker({ groups, overrides, isEn, onAdd }: GroupPickerProps) {
  const listId = useId();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [preset, setPreset] = useState<SuccessionGroupPreset>('lightweight_daily');
  const raw = query.trim();
  const search = raw.toLowerCase();
  const matches = open
    ? groups.filter((g) =>
        [g.groupTitle, g.groupId, runtimeLabel(g)].some((v) => v.toLowerCase().includes(search)),
      )
    : [];
  const id =
    selected || groups.find((g) => g.groupId === raw || g.groupTitle === raw)?.groupId || raw;
  const valid = id.length <= 200 && isGroupOverrideKey(id);
  const prompt = isEn
    ? 'Search by matter name or paste an ID…'
    : '选择或搜索事项名称（也可粘贴 ID）…';
  function choose(group: SuccessionGroupSummary) {
    setQuery(group.groupTitle);
    setSelected(group.groupId);
    setOpen(false);
    setHighlight(-1);
  }
  return (
    <div className="psuc-add">
      <div className="psuc-picker">
        <input
          type="text"
          className="psuc-input"
          role="combobox"
          autoComplete="off"
          aria-label={prompt}
          placeholder={prompt}
          data-testid="succession-group-search"
          value={query}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && highlight >= 0 ? `${listId}-${highlight}` : undefined}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setHighlight(-1);
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected('');
            setHighlight(-1);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' && open) {
              e.stopPropagation();
              setOpen(false);
            }
            if (e.key === 'Enter' && matches[highlight]) {
              e.preventDefault();
              choose(matches[highlight]);
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
              const index = Math.min(
                matches.length - 1,
                Math.max(0, highlight + (e.key === 'ArrowUp' ? -1 : 1)),
              );
              setHighlight(index);
              document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
        {open && (
          <div
            className="psuc-options"
            id={listId}
            role="listbox"
            aria-label={isEn ? 'Matters' : '事项'}
          >
            {matches.length === 0 && (
              <div className="psuc-muted">
                {isEn
                  ? 'No match. Add the entered ID directly.'
                  : '没有匹配的事项，可直接按输入的 ID 添加。'}
              </div>
            )}
            {matches.map((g, index) => (
              <button
                key={g.groupId}
                id={`${listId}-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === highlight}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(g)}
              >
                <span>
                  {g.groupTitle}
                  <span className="psuc-muted">
                    {runtimeLabel(g) || (g.active ? '' : isEn ? 'Inactive' : '未活跃')}
                  </span>
                </span>
                {Object.hasOwn(overrides, g.groupId) && (
                  <span className="psuc-badge psuc-neutral">{isEn ? 'Configured' : '已配置'}</span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
      <PresetSelect isEn={isEn} value={preset} onChange={setPreset} />
      <button
        type="button"
        className="psuc-btn psuc-btn-primary"
        data-testid="succession-add-group"
        disabled={!valid}
        onClick={() => {
          onAdd(id, preset);
          setQuery('');
          setSelected('');
        }}
      >
        {isEn ? '+ Add' : '+ 添加'}
      </button>
    </div>
  );
}
