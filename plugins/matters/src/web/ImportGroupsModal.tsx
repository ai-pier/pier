import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { RuntimeSource } from '@ai-pier/core';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { MattersClient } from '../client.ts';
import {
  nativeGroupLimits,
  type ImportNativeGroupsResult,
  type NativeGroupCandidate,
} from '../native-groups.ts';
import { Icon } from './Icon.tsx';
import { sanitizeErrorReason } from './web-errors.ts';

const HABIT_SESSION_PRESETS = [6, 12, 20] as const;
const MAX_IMPORT_SELECTION = nativeGroupLimits.maxImportGroupsPerRequest;

export interface ImportGroupsModalProps {
  client: MattersClient;
  runtimes: readonly RuntimeSource[];
  isEn: boolean;
  onClose(): void;
  onImported(result: ImportNativeGroupsResult): Promise<void> | void;
}

function kindLabel(kind: NativeGroupCandidate['kind'], isEn: boolean): string {
  if (kind === 'section') return isEn ? 'Section' : '分组';
  if (kind === 'project') return isEn ? 'Project' : '项目';
  return isEn ? 'Folder' : '目录';
}

export function ImportGroupsModal({
  client,
  runtimes,
  isEn,
  onClose,
  onImported,
}: ImportGroupsModalProps) {
  const [includeDirectories, setIncludeDirectories] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(new Set());
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [capNotice, setCapNotice] = useState(false);
  const [learnHabits, setLearnHabits] = useState(false);
  const [coordinatorAgent, setCoordinatorAgent] = useState('');
  const [maxHistorySessions, setMaxHistorySessions] = useState<number>(12);
  const [resultSummary, setResultSummary] = useState<ImportNativeGroupsResult | null>(null);
  const [actionError, setActionError] = useState('');

  const groupsQuery = useQuery({
    queryKey: ['matters-native-groups', includeDirectories],
    queryFn: ({ signal }) => client.listNativeGroups({ includeDirectories, signal }),
  });

  const groups = groupsQuery.data?.groups ?? [];

  // Auto-select discovered native groups (bounded by MAX_IMPORT_SELECTION) on initial load.
  useEffect(() => {
    if (selectionTouched || groups.length === 0) return;
    const defaults = groups
      .filter((g) => g.source === 'native' && (!g.alreadyImportedMatterId || g.unassignedCount > 0))
      .map((g) => g.groupKey);
    if (defaults.length > 0) {
      setSelectedKeys(new Set(defaults.slice(0, MAX_IMPORT_SELECTION)));
      if (defaults.length > MAX_IMPORT_SELECTION) setCapNotice(true);
    }
  }, [groups, selectionTouched]);

  // Prune any selected key that is no longer present when includeDirectories is turned off.
  useEffect(() => {
    if (groups.length === 0) return;
    const valid = new Set(groups.map((g) => g.groupKey));
    setSelectedKeys((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (valid.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [groups]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const runtimeOptions = useMemo(() => {
    const base = [
      { value: '', label: isEn ? 'Auto (match group runtime)' : '自动（沿用分组运行时）' },
    ];
    for (const rt of runtimes) {
      if (rt.canCreate) {
        base.push({ value: rt.id, label: rt.label || rt.id });
      }
    }
    return base;
  }, [runtimes, isEn]);

  const importMutation = useMutation({
    mutationFn: () =>
      client.importNativeGroups({
        groupKeys: [...selectedKeys].slice(0, MAX_IMPORT_SELECTION),
        includeDirectories,
        learnHabits,
        ...(learnHabits && coordinatorAgent && { coordinatorAgent }),
        ...(learnHabits && { maxHistorySessions }),
        locale: isEn ? 'en' : 'zh',
      }),
    onSuccess: async (res) => {
      setActionError('');
      setResultSummary(res);
      await onImported(res);
      await groupsQuery.refetch();
    },
    onError: (err) => {
      setActionError(sanitizeErrorReason(err, isEn) || (isEn ? 'Import failed' : '导入失败'));
    },
  });

  function toggleGroup(groupKey: string) {
    setSelectionTouched(true);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
        setCapNotice(false);
        return next;
      }
      if (next.size >= MAX_IMPORT_SELECTION) {
        setCapNotice(true);
        return prev;
      }
      next.add(groupKey);
      return next;
    });
  }

  const maxSelectableCount = Math.min(groups.length, MAX_IMPORT_SELECTION);
  const allSelected = maxSelectableCount > 0 && selectedKeys.size >= maxSelectableCount;

  function toggleAll() {
    setSelectionTouched(true);
    if (allSelected) {
      setSelectedKeys(new Set());
      setCapNotice(false);
    } else {
      const capped = groups.slice(0, MAX_IMPORT_SELECTION).map((g) => g.groupKey);
      setSelectedKeys(new Set(capped));
      setCapNotice(groups.length > MAX_IMPORT_SELECTION);
    }
  }

  const habitFailures = useMemo(
    () => (resultSummary?.items ?? []).filter((item) => Boolean(item.habitLearningError)),
    [resultSummary],
  );
  const canImport = selectedKeys.size > 0 && !importMutation.isPending;

  return (
    <div
      className="matter-import-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !importMutation.isPending) onClose();
      }}
    >
      <div
        className="matter-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Import local groups' : '导入本地分组'}
        data-testid="matter-import-groups-modal"
      >
        <header className="matter-import-head">
          <div className="matter-import-title-wrap">
            <span className="matter-import-icon" aria-hidden="true">
              <Icon name="layers" size={16} />
            </span>
            <div className="matter-import-title-text">
              <h3>{isEn ? 'Import local groups' : '导入本地分组'}</h3>
              <p>
                {isEn
                  ? 'Pre-create matters from native runtime groups (e.g. Codex) without overwriting existing assignments.'
                  : '从 Codex 等本地运行时原生分组一键预建事项并增量纳管未归属会话。'}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="matter-import-close"
            data-testid="matter-import-close"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={importMutation.isPending}
            onClick={onClose}
          >
            <Icon name="close" size={15} />
          </button>
        </header>

        <div className="matter-import-toolbar">
          <label className="matter-import-toggle">
            <input
              type="checkbox"
              data-testid="matter-import-include-dirs"
              checked={includeDirectories}
              disabled={importMutation.isPending}
              onChange={(e) => setIncludeDirectories(e.target.checked)}
            />
            <span>
              {isEn
                ? 'Include project folders (≥ 2 unassigned sessions)'
                : '包含按项目目录聚合（≥ 2 条未归属会话）'}
            </span>
          </label>

          {groups.length > 0 && (
            <button
              type="button"
              className="matter-import-select-all"
              data-testid="matter-import-select-all"
              disabled={importMutation.isPending}
              onClick={toggleAll}
            >
              {allSelected
                ? isEn
                  ? 'Clear all'
                  : '取消全选'
                : groups.length > MAX_IMPORT_SELECTION
                  ? isEn
                    ? `Select first ${MAX_IMPORT_SELECTION} of ${groups.length}`
                    : `选择前 ${MAX_IMPORT_SELECTION} / ${groups.length} 项`
                  : isEn
                    ? `Select all (${groups.length})`
                    : `全选 (${groups.length})`}
            </button>
          )}
        </div>

        <div className="matter-import-body">
          {(capNotice || groups.length > MAX_IMPORT_SELECTION) && (
            <p
              role="status"
              className="matter-import-cap-notice"
              data-testid="matter-import-cap-notice"
            >
              <Icon name="alert" size={13} />
              <span>
                {isEn
                  ? `Up to ${MAX_IMPORT_SELECTION} groups can be imported per batch. Remaining groups can be imported in the next batch.`
                  : `单次最多选择导入 ${MAX_IMPORT_SELECTION} 个分组，超出部分可分批继续导入。`}
              </span>
            </p>
          )}

          {actionError && (
            <p role="alert" className="matter-import-alert" data-testid="matter-import-error">
              <Icon name="alert" size={14} />
              <span>{actionError}</span>
            </p>
          )}

          {resultSummary && (
            <div
              role="status"
              className={'matter-import-summary' + (habitFailures.length > 0 ? ' is-partial' : '')}
              data-testid="matter-import-summary"
              data-partial={habitFailures.length > 0 ? 'true' : 'false'}
            >
              <Icon name={habitFailures.length > 0 ? 'alert' : 'check'} size={15} />
              <div className="matter-import-summary-text">
                <strong>
                  {habitFailures.length > 0
                    ? isEn
                      ? 'Import complete with habit-learning warnings'
                      : '导入已完成，部分习惯学习主控启动失败'
                    : isEn
                      ? 'Import complete'
                      : '导入完成'}
                </strong>
                <span>
                  {isEn
                    ? `Created ${resultSummary.createdMatters}, reused ${resultSummary.reusedMatters}, assigned ${resultSummary.assignedSessions} session(s)${
                        resultSummary.startedHabitLearners > 0
                          ? `, started ${resultSummary.startedHabitLearners} habit-learning lead(s)`
                          : ''
                      }${habitFailures.length > 0 ? `, ${habitFailures.length} habit learner(s) failed` : ''}.`
                    : `新建 ${resultSummary.createdMatters} 个事项、复用 ${resultSummary.reusedMatters} 个、纳管 ${resultSummary.assignedSessions} 条会话${
                        resultSummary.startedHabitLearners > 0
                          ? `、启动 ${resultSummary.startedHabitLearners} 个习惯学习主控`
                          : ''
                      }${habitFailures.length > 0 ? `、${habitFailures.length} 个学习主控启动失败` : ''}。`}
                </span>
                {habitFailures.length > 0 && (
                  <ul
                    className="matter-import-habit-errors"
                    data-testid="matter-import-habit-errors"
                  >
                    {habitFailures.map((item) => (
                      <li key={item.groupKey}>
                        <strong>{item.matterTitle}:</strong> {item.habitLearningError}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {groupsQuery.isLoading ? (
            <p className="matter-import-state" data-testid="matter-import-loading">
              {isEn ? 'Scanning local runtime groups…' : '正在探测本地运行时分组…'}
            </p>
          ) : groupsQuery.isError ? (
            <p role="alert" className="matter-import-alert">
              <Icon name="alert" size={14} />
              <span>
                {sanitizeErrorReason(groupsQuery.error, isEn) ||
                  (isEn ? 'Failed to load groups' : '加载本地分组失败')}
              </span>
            </p>
          ) : groups.length === 0 ? (
            <div className="matter-import-empty" data-testid="matter-import-empty">
              <p>
                {isEn
                  ? 'No importable runtime groups detected yet.'
                  : '暂未探测到可导入的原生运行时分组。'}
              </p>
              {!includeDirectories && (
                <span>
                  {isEn
                    ? 'Tip: turn on "Include project folders" above to group unassigned sessions by repository directory.'
                    : '提示：可勾选上方「包含按项目目录聚合」，将同仓库下 2 条以上未归属会话聚合为候选分组。'}
                </span>
              )}
            </div>
          ) : (
            <div className="matter-import-list" data-testid="matter-import-list">
              {groups.map((group) => {
                const checked = selectedKeys.has(group.groupKey);
                const disabledByCap = !checked && selectedKeys.size >= MAX_IMPORT_SELECTION;
                return (
                  <label
                    key={group.groupKey}
                    className={
                      'matter-import-card' +
                      (checked ? ' is-selected' : '') +
                      (disabledByCap ? ' is-capped' : '')
                    }
                    data-testid="matter-import-group-card"
                    data-group-key={group.groupKey}
                  >
                    <input
                      type="checkbox"
                      className="matter-import-checkbox"
                      checked={checked}
                      disabled={importMutation.isPending || disabledByCap}
                      onChange={() => toggleGroup(group.groupKey)}
                    />
                    <div className="matter-import-card-main">
                      <div className="matter-import-card-top">
                        <span className="matter-import-card-name" title={group.name}>
                          {group.name}
                        </span>
                        <div className="matter-import-badges">
                          <span className="matter-import-badge is-meta">
                            {group.agent} · {kindLabel(group.kind, isEn)}
                          </span>
                          {group.deviceName && (
                            <span className="matter-import-badge is-meta" title={group.deviceId}>
                              {group.deviceName}
                            </span>
                          )}
                          <span className="matter-import-badge">
                            {isEn ? `${group.sessionCount} total` : `${group.sessionCount} 会话`}
                          </span>
                          <span
                            className={
                              'matter-import-badge' +
                              (group.unassignedCount > 0 ? ' is-accent' : '')
                            }
                          >
                            {isEn
                              ? `${group.unassignedCount} new`
                              : `${group.unassignedCount} 未归属`}
                          </span>
                          {group.alreadyImportedMatterId && (
                            <span
                              className="matter-import-badge is-imported"
                              data-testid="matter-import-already-badge"
                            >
                              {isEn ? 'Imported' : '已导入'}
                            </span>
                          )}
                        </div>
                      </div>
                      {group.suggestedCwd && (
                        <div className="matter-import-card-cwd" title={group.suggestedCwd}>
                          {group.suggestedCwd}
                        </div>
                      )}
                      {group.sampleSessions.length > 0 && (
                        <ul className="matter-import-samples">
                          {group.sampleSessions.slice(0, 3).map((sample) => (
                            <li key={sample.id} title={sample.title}>
                              {sample.title}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          <div
            className={'matter-import-habits' + (learnHabits ? ' is-armed' : '')}
            data-testid="matter-import-habits-box"
          >
            <label className="matter-import-toggle">
              <input
                type="checkbox"
                data-testid="matter-import-learn-habits"
                checked={learnHabits}
                disabled={importMutation.isPending}
                onChange={(e) => setLearnHabits(e.target.checked)}
              />
              <span>
                {isEn
                  ? 'Create lead coordinator to learn habits from history'
                  : '为导入事项创建主控并学习历史习惯'}
              </span>
            </label>
            <p className="matter-import-habits-hint">
              {isEn
                ? 'Optional (off by default). Launches a dedicated read-only coordinator to distill your preferences into shared matter memory.'
                : '默认关闭。勾选后为每个导入事项启动独立主控，只读梳理历史会话并沉淀习惯记忆清单供你确认。'}
            </p>
            {learnHabits && (
              <div className="matter-import-habits-controls">
                <div className="matter-import-field">
                  <span className="matter-import-field-label">
                    {isEn ? 'Coordinator runtime' : '主控运行时'}
                  </span>
                  <PierSelect
                    ariaLabel={isEn ? 'Habit learning runtime' : '习惯学习主控运行时'}
                    title={isEn ? 'Habit learning runtime' : '选择习惯学习主控运行时'}
                    testId="matter-import-coordinator-agent"
                    locale={isEn ? 'en' : 'zh'}
                    value={coordinatorAgent}
                    placeholder={isEn ? 'Auto' : '自动'}
                    options={runtimeOptions}
                    onChange={setCoordinatorAgent}
                  />
                </div>
                <div className="matter-import-field">
                  <span className="matter-import-field-label">
                    {isEn ? 'History window' : '采样历史条数'}
                  </span>
                  <div
                    className="matter-import-presets"
                    role="group"
                    aria-label={isEn ? 'Max history sessions' : '历史采样条数'}
                  >
                    {HABIT_SESSION_PRESETS.map((count) => (
                      <button
                        key={count}
                        type="button"
                        className={
                          'matter-import-preset-btn' +
                          (maxHistorySessions === count ? ' is-active' : '')
                        }
                        aria-pressed={maxHistorySessions === count}
                        data-testid={`matter-import-max-sessions-${count}`}
                        onClick={() => setMaxHistorySessions(count)}
                      >
                        {count}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <footer className="matter-import-foot">
          <button
            type="button"
            className="matter-import-btn-secondary"
            disabled={importMutation.isPending}
            onClick={onClose}
          >
            {resultSummary ? (isEn ? 'Done' : '完成') : isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            className="matter-import-btn-primary"
            data-testid="matter-import-submit"
            disabled={!canImport}
            onClick={() => importMutation.mutate()}
          >
            {importMutation.isPending
              ? isEn
                ? 'Importing…'
                : '导入中…'
              : isEn
                ? `Import selected (${selectedKeys.size})`
                : `一键导入 (${selectedKeys.size})`}
          </button>
        </footer>
      </div>
    </div>
  );
}
