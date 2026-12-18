import { useMemo, useState } from 'react';
import { mc, formatCopy } from './i18n.ts';
import { Icon } from './Icon.tsx';
import { filterCandidates, type CandidateSession } from './promote-candidates.ts';

function shortCwd(cwd: string): string {
  if (!cwd) return '';
  const parts = cwd.split('/').filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : cwd;
}

export function PromoteCandidateList({
  candidates,
  selected,
  onToggle,
  onSelectAll,
  onClear,
  isEn,
  disabled,
}: {
  candidates: readonly CandidateSession[];
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onSelectAll: (ids: readonly string[]) => void;
  onClear: () => void;
  isEn: boolean;
  disabled?: boolean;
}) {
  const copy = mc(isEn).promote;
  const [query, setQuery] = useState('');
  const filtered = useMemo(() => filterCandidates(candidates, query), [candidates, query]);
  const selectable = filtered.filter((c) => !c.boundMatterId);
  const allSelected = selectable.length > 0 && selectable.every((c) => selected.has(c.id));

  return (
    <section className="matter-promote-candidates" data-testid="matter-promote-candidates">
      <div className="matter-promote-candidates-head">
        <span className="matter-promote-candidates-title">{copy.candidatesTitle}</span>
        {selected.size > 0 && (
          <span
            className="matter-promote-selected-count"
            data-testid="matter-promote-selected-count"
          >
            {formatCopy(copy.selectedCount, { n: selected.size })}
          </span>
        )}
      </div>
      <p className="matter-promote-candidates-hint">{copy.candidatesHint}</p>
      <label className="matter-promote-search">
        <Icon name="search" size={13} />
        <input
          type="search"
          value={query}
          disabled={disabled}
          data-testid="matter-promote-search"
          placeholder={copy.searchPlaceholder}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      <div className="matter-promote-candidates-tools">
        <button
          type="button"
          className="matter-promote-text-btn"
          data-testid="matter-promote-select-all"
          disabled={disabled || selectable.length === 0}
          onClick={() => {
            if (allSelected) onClear();
            else onSelectAll(selectable.map((c) => c.id));
          }}
        >
          {allSelected ? copy.clearSelection : copy.selectAll}
        </button>
        <button
          type="button"
          className="matter-promote-text-btn"
          data-testid="matter-promote-clear"
          disabled={disabled || selected.size === 0}
          onClick={onClear}
        >
          {copy.clearSelection}
        </button>
      </div>
      <div className="matter-promote-candidate-list" role="listbox" aria-multiselectable="true">
        {filtered.length === 0 && (
          <p className="matter-promote-candidates-empty">{copy.candidatesEmpty}</p>
        )}
        {filtered.map((c) => {
          const locked = Boolean(c.boundMatterId);
          const checked = selected.has(c.id);
          return (
            <label
              key={c.id}
              className={
                'matter-promote-candidate' +
                (checked ? ' is-selected' : '') +
                (locked ? ' is-locked' : '')
              }
              data-testid="matter-promote-candidate"
              data-session-id={c.id}
            >
              <input
                type="checkbox"
                className="matter-promote-candidate-check"
                checked={checked}
                disabled={disabled || locked}
                data-testid="matter-promote-candidate-check"
                onChange={() => onToggle(c.id)}
              />
              <span className="matter-promote-candidate-main">
                <span className="matter-promote-candidate-name" title={c.title}>
                  {c.title}
                </span>
                <span className="matter-promote-candidate-meta">
                  {c.agent && <em>{c.agent}</em>}
                  {c.cwd && <span title={c.cwd}>{shortCwd(c.cwd)}</span>}
                </span>
              </span>
              <span className="matter-promote-candidate-badges">
                {c.active && (
                  <span
                    className={
                      'matter-promote-state-badge ' +
                      (c.activityState === 'waiting-approval' ? 'is-approval' : 'is-running')
                    }
                  >
                    {c.activityState === 'waiting-approval'
                      ? isEn
                        ? 'Awaiting approval'
                        : '待审批'
                      : isEn
                        ? 'Running'
                        : '运行中'}
                  </span>
                )}
                {locked && c.boundMatterTitle && (
                  <span className="matter-promote-assigned-badge" title={c.boundMatterTitle}>
                    {formatCopy(copy.assignedElsewhere, { matter: c.boundMatterTitle })}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>
    </section>
  );
}
