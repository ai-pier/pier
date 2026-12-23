import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import {
  PierSelect,
  type PierSelectOption,
} from '../../../../packages/react/src/primitives/PierSelect.tsx';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorCreateInput,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorScope,
  type BriefingCoordinatorSummary,
} from './types.ts';
import { ScopeGroupPicker } from './ScopeGroupPicker.tsx';

export interface CoordinatorEditorModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  isEn: boolean;
  theme: 'light' | 'dark';
  coordinator: BriefingCoordinatorSummary | null;
  defaultPromptTemplate: string;
  availableGroups: readonly BriefingAvailableGroup[];
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  onClose(): void;
  onCreate(input: BriefingCoordinatorCreateInput): Promise<void>;
  onUpdate(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
  onCreateSession(input: { coordinatorId: string; agent: string; cwd: string }): Promise<void>;
}

const DEBOUNCE_OPTIONS: readonly PierSelectOption[] = [
  { value: '0', label: '关闭防抖合批 / Off' },
  { value: '60', label: '1 分钟 / 60s' },
  { value: '300', label: '5 分钟（推荐）/ 300s' },
  { value: '600', label: '10 分钟 / 600s' },
  { value: '900', label: '15 分钟 / 900s' },
];

const TIMEZONE_OPTIONS: readonly PierSelectOption[] = [
  { value: 'Asia/Shanghai', label: 'Asia/Shanghai (UTC+8)' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo (UTC+9)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (UTC+8)' },
  { value: 'UTC', label: 'UTC' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles' },
  { value: 'America/New_York', label: 'America/New_York' },
  { value: 'Europe/London', label: 'Europe/London' },
];

export function CoordinatorEditorModal({
  open,
  mode,
  isEn,
  theme,
  coordinator,
  defaultPromptTemplate,
  availableGroups,
  sessions,
  runtimes,
  onClose,
  onCreate,
  onUpdate,
  onCreateSession,
}: CoordinatorEditorModalProps) {
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [scopeKind, setScopeKind] = useState<'all' | 'groups' | 'standalone'>('all');
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [coordinatorSessionId, setCoordinatorSessionId] = useState('');
  const [deterministicOnly, setDeterministicOnly] = useState(false);
  const [debounceSeconds, setDebounceSeconds] = useState('300');
  const [morningEnabled, setMorningEnabled] = useState(false);
  const [morningTime, setMorningTime] = useState('09:30');
  const [eveningEnabled, setEveningEnabled] = useState(false);
  const [eveningTime, setEveningTime] = useState('21:30');
  const [customCron, setCustomCron] = useState('');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [notifyDigestEnabled, setNotifyDigestEnabled] = useState(false);
  const [defaultPrompt, setDefaultPrompt] = useState('');

  const [createAgent, setCreateAgent] = useState('');
  const [createCwd, setCreateCwd] = useState('');
  const [saving, setSaving] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (mode === 'edit' && coordinator) {
      setName(coordinator.name);
      setEnabled(coordinator.enabled);
      setScopeKind(coordinator.scope.kind);
      setSelectedGroupIds(coordinator.scope.groupIds ?? []);
      setIncludeDescendants(coordinator.scope.includeDescendants ?? true);
      setCoordinatorSessionId(coordinator.coordinatorSessionId ?? '');
      setDeterministicOnly(coordinator.deterministicOnly);
      setDebounceSeconds(String(coordinator.debounceSeconds));
      setMorningEnabled(coordinator.morningEnabled);
      setMorningTime(coordinator.morningTime);
      setEveningEnabled(coordinator.eveningEnabled);
      setEveningTime(coordinator.eveningTime);
      setCustomCron(coordinator.customCron ?? '');
      setTimezone(coordinator.timezone);
      setNotifyDigestEnabled(coordinator.notifyDigestEnabled);
      setDefaultPrompt(coordinator.defaultPrompt);
    } else {
      setName(pick(isEn, '全局总控', 'Global Coordinator'));
      setEnabled(true);
      setScopeKind('all');
      setSelectedGroupIds([]);
      setIncludeDescendants(true);
      setCoordinatorSessionId('');
      setDeterministicOnly(false);
      setDebounceSeconds('300');
      setMorningEnabled(false);
      setMorningTime('09:30');
      setEveningEnabled(false);
      setEveningTime('21:30');
      setCustomCron('');
      setTimezone('Asia/Shanghai');
      setNotifyDigestEnabled(false);
      setDefaultPrompt(defaultPromptTemplate);
    }
    setError(null);
  }, [open, mode, coordinator, defaultPromptTemplate, isEn]);

  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);

  useEffect(() => {
    if (!open) return;
    if (!createAgent && creatableRuntimes[0]) setCreateAgent(creatableRuntimes[0].id);
    if (!createCwd && sessions[0]?.cwd) setCreateCwd(sessions[0].cwd);
  }, [open, createAgent, createCwd, creatableRuntimes, sessions]);

  const scopeOptions = useMemo<PierSelectOption[]>(
    () => [
      { value: 'all', label: pick(isEn, '全部工作区（所有分组与独立会话）', 'All Workspace') },
      {
        value: 'groups',
        label: pick(isEn, '指定若干事项/分组（可含子分组）', 'Selected Groups (incl. Sub-groups)'),
      },
      { value: 'standalone', label: pick(isEn, '仅未分组的独立会话', 'Standalone Sessions Only') },
    ],
    [isEn],
  );

  const sessionOptions = useMemo<PierSelectOption[]>(() => {
    const opts: PierSelectOption[] = [
      { value: '', label: pick(isEn, '暂不绑定会话', 'Unbound (None)') },
    ];
    for (const s of sessions) {
      if (s.archived) continue;
      opts.push({
        value: s.id,
        label: s.title || s.id,
        description: `${s.agent} · ${s.cwd}`,
      });
    }
    return opts;
  }, [sessions, isEn]);

  const runtimeOptions = useMemo<PierSelectOption[]>(
    () => creatableRuntimes.map((r) => ({ value: r.id, label: r.label })),
    [creatableRuntimes],
  );

  const tzOptions = useMemo<PierSelectOption[]>(() => {
    if (TIMEZONE_OPTIONS.some((o) => o.value === timezone)) return [...TIMEZONE_OPTIONS];
    return [{ value: timezone, label: timezone }, ...TIMEZONE_OPTIONS];
  }, [timezone]);

  if (!open) return null;

  const locale = isEn ? 'en' : 'zh';

  const toggleGroupId = (groupId: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(groupId) ? prev.filter((id) => id !== groupId) : [...prev, groupId],
    );
  };

  const addManualGroup = (groupId: string) => {
    setSelectedGroupIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
  };

  const buildScope = (): BriefingCoordinatorScope => {
    if (scopeKind === 'groups') {
      return { kind: 'groups', groupIds: selectedGroupIds, includeDescendants };
    }
    return { kind: scopeKind };
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const payload: BriefingCoordinatorCreateInput = {
        name: name.trim() || pick(isEn, '全局总控', 'Global Coordinator'),
        enabled,
        scope: buildScope(),
        coordinatorSessionId: coordinatorSessionId || null,
        deterministicOnly,
        debounceSeconds: Number.parseInt(debounceSeconds, 10) || 0,
        morningEnabled,
        morningTime,
        eveningEnabled,
        eveningTime,
        customCron: customCron.trim() || null,
        timezone,
        notifyDigestEnabled,
        defaultPrompt,
      };
      if (mode === 'edit' && coordinator) {
        await onUpdate(coordinator.id, payload);
      } else {
        await onCreate(payload);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateSession = async () => {
    if (!coordinator || !createAgent || !createCwd.trim() || creatingSession) return;
    setCreatingSession(true);
    setError(null);
    try {
      await onCreateSession({
        coordinatorId: coordinator.id,
        agent: createAgent,
        cwd: createCwd.trim(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingSession(false);
    }
  };

  return (
    <div
      className="pier-briefing-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={
        mode === 'create'
          ? pick(isEn, '新建总控实例', 'Create Coordinator')
          : pick(isEn, '编辑总控设置', 'Edit Coordinator Settings')
      }
      data-testid="briefing-settings-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal is-wide">
        <header className="pier-briefing-modal-head">
          <h2>
            {mode === 'create'
              ? pick(isEn, '新建总控实例', 'New Coordinator Instance')
              : pick(
                  isEn,
                  '总控设置 · 作用域、定时与提示词',
                  'Coordinator Scope, Schedule & Prompt',
                )}
          </h2>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            onClick={onClose}
            aria-label={pick(isEn, '关闭', 'Close')}
          >
            ✕
          </button>
        </header>

        <form className="pier-briefing-modal-body pier-briefing-form" onSubmit={handleSave}>
          <div className="pier-briefing-form-grid">
            <div className="pier-briefing-field">
              <label>{pick(isEn, '总控名称', 'Coordinator Name')}</label>
              <input
                type="text"
                className="pier-briefing-input"
                data-testid="briefing-coord-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={pick(isEn, '例如：核心研发总控', 'e.g. Core Engineering')}
              />
            </div>

            <div className="pier-briefing-field">
              <label>{pick(isEn, '管辖作用域', 'Scope')}</label>
              <PierSelect
                value={scopeKind}
                options={scopeOptions}
                onChange={(v) => setScopeKind(v as 'all' | 'groups' | 'standalone')}
                ariaLabel={pick(isEn, '选择管辖作用域', 'Select scope')}
                locale={locale}
                theme={theme}
                testId="briefing-coord-scope-select"
              />
            </div>
          </div>

          <div className="pier-briefing-switch-row">
            <label className="pier-briefing-check">
              <input
                type="checkbox"
                data-testid="briefing-coord-enabled-checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>
                {pick(
                  isEn,
                  '启用此总控实例（停用时不收集软事件、不跑定时任务、零 Token）',
                  'Enable this coordinator (paused coordinators collect no buffer and run no timers)',
                )}
              </span>
            </label>
          </div>

          {scopeKind === 'groups' && (
            <ScopeGroupPicker
              availableGroups={availableGroups}
              selectedGroupIds={selectedGroupIds}
              includeDescendants={includeDescendants}
              isEn={isEn}
              onToggleGroup={toggleGroupId}
              onAddManualGroup={addManualGroup}
              onChangeIncludeDescendants={setIncludeDescendants}
            />
          )}

          <div className="pier-briefing-field">
            <label>{pick(isEn, '绑定已有总控会话', 'Bind Coordinator Session')}</label>
            <PierSelect
              value={coordinatorSessionId}
              options={sessionOptions}
              onChange={setCoordinatorSessionId}
              ariaLabel={pick(isEn, '选择总控会话', 'Select coordinator session')}
              locale={locale}
              theme={theme}
              testId="briefing-coordinator-select"
            />
          </div>

          {mode === 'edit' && coordinator && runtimeOptions.length > 0 && (
            <div className="pier-briefing-create-box">
              <div className="pier-briefing-create-title">
                {pick(
                  isEn,
                  '或一键创建并绑定新总控会话到此实例',
                  'Or create & bind a new session to this coordinator',
                )}
              </div>
              <div className="pier-briefing-form-row">
                <PierSelect
                  value={createAgent}
                  options={runtimeOptions}
                  onChange={setCreateAgent}
                  ariaLabel={pick(isEn, '选择运行时', 'Select runtime')}
                  locale={locale}
                  theme={theme}
                  testId="briefing-create-agent-select"
                />
                <input
                  type="text"
                  className="pier-briefing-input"
                  value={createCwd}
                  onChange={(e) => setCreateCwd(e.target.value)}
                  placeholder={pick(isEn, '工作目录路径', 'Workspace directory')}
                />
                <button
                  type="button"
                  className="pier-briefing-btn"
                  data-testid="briefing-create-coordinator-btn"
                  disabled={creatingSession || !createAgent || !createCwd.trim()}
                  onClick={() => void handleCreateSession()}
                >
                  {creatingSession
                    ? pick(isEn, '创建中…', 'Creating…')
                    : pick(isEn, '一键新建会话', 'Create & Bind')}
                </button>
              </div>
            </div>
          )}

          <div className="pier-briefing-switch-row">
            <label className="pier-briefing-check">
              <input
                type="checkbox"
                checked={deterministicOnly}
                onChange={(e) => setDeterministicOnly(e.target.checked)}
              />
              <span>
                {pick(
                  isEn,
                  '仅确定性队列（0 模型归纳，不调用任何总控会话）',
                  'Deterministic queue only (0-Model mode)',
                )}
              </span>
            </label>
          </div>

          <div className="pier-briefing-form-grid">
            <div className="pier-briefing-field">
              <label>{pick(isEn, '静默防抖合批窗口', 'Silent Debounce Window')}</label>
              <PierSelect
                value={debounceSeconds}
                options={DEBOUNCE_OPTIONS}
                onChange={setDebounceSeconds}
                ariaLabel={pick(isEn, '防抖窗口', 'Debounce window')}
                locale={locale}
                theme={theme}
                testId="briefing-debounce-select"
              />
            </div>

            <div className="pier-briefing-field">
              <label>{pick(isEn, '时区', 'Timezone')}</label>
              <PierSelect
                value={timezone}
                options={tzOptions}
                onChange={setTimezone}
                ariaLabel={pick(isEn, '时区', 'Timezone')}
                locale={locale}
                theme={theme}
                testId="briefing-timezone-select"
              />
            </div>
          </div>

          <div className="pier-briefing-schedule-grid">
            <label className="pier-briefing-check">
              <input
                type="checkbox"
                data-testid="briefing-morning-checkbox"
                checked={morningEnabled}
                onChange={(e) => setMorningEnabled(e.target.checked)}
              />
              <span>{pick(isEn, '每日早上整理', 'Morning digest')}</span>
              <input
                type="time"
                className="pier-briefing-time-input"
                value={morningTime}
                onChange={(e) => setMorningTime(e.target.value)}
              />
            </label>

            <label className="pier-briefing-check">
              <input
                type="checkbox"
                data-testid="briefing-evening-checkbox"
                checked={eveningEnabled}
                onChange={(e) => setEveningEnabled(e.target.checked)}
              />
              <span>{pick(isEn, '每日晚上整理', 'Evening digest')}</span>
              <input
                type="time"
                className="pier-briefing-time-input"
                value={eveningTime}
                onChange={(e) => setEveningTime(e.target.value)}
              />
            </label>
          </div>

          <div className="pier-briefing-field">
            <label>
              {pick(isEn, '自定义 5 段 Cron（可选）', 'Custom 5-field Cron (optional)')}
            </label>
            <input
              type="text"
              className="pier-briefing-input"
              data-testid="briefing-custom-cron-input"
              value={customCron}
              onChange={(e) => setCustomCron(e.target.value)}
              placeholder="e.g. 0 14 * * 1-5"
            />
          </div>

          <div className="pier-briefing-switch-row">
            <label className="pier-briefing-check">
              <input
                type="checkbox"
                data-testid="briefing-notify-checkbox"
                checked={notifyDigestEnabled}
                onChange={(e) => setNotifyDigestEnabled(e.target.checked)}
              />
              <span>
                {pick(
                  isEn,
                  '早/晚定时整理发现「待你拍板」条目时，发出精简摘要通知事件',
                  'Emit compact digest notification event when scheduled digest has urgent decisions',
                )}
              </span>
            </label>
          </div>

          <div className="pier-briefing-field">
            <div className="pier-briefing-field-head">
              <label>
                {pick(isEn, '该总控默认行为提示词', 'Coordinator Default Behavior Prompt')}
              </label>
              <button
                type="button"
                className="pier-briefing-btn is-ghost"
                data-testid="briefing-reset-prompt-btn"
                onClick={() => setDefaultPrompt(defaultPromptTemplate)}
              >
                {pick(isEn, '重置为默认', 'Reset Default')}
              </button>
            </div>
            <textarea
              className="pier-briefing-textarea"
              data-testid="briefing-prompt-textarea"
              rows={5}
              value={defaultPrompt}
              onChange={(e) => setDefaultPrompt(e.target.value)}
            />
          </div>

          {error && <p className="pier-briefing-form-error">{error}</p>}

          <div className="pier-briefing-modal-foot">
            <button type="button" className="pier-briefing-btn" onClick={onClose}>
              {pick(isEn, '取消', 'Cancel')}
            </button>
            <button
              type="submit"
              className="pier-briefing-btn is-primary"
              data-testid="briefing-save-settings-btn"
              disabled={saving}
            >
              {saving
                ? pick(isEn, '保存中…', 'Saving…')
                : mode === 'create'
                  ? pick(isEn, '创建总控', 'Create Coordinator')
                  : pick(isEn, '保存设置', 'Save Settings')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
