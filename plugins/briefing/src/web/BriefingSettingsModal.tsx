import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import {
  PierSelect,
  type PierSelectOption,
} from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { BriefingConfigPatch } from '../model.ts';
import { pick, type BriefingConfig } from './types.ts';

export interface BriefingSettingsModalProps {
  open: boolean;
  isEn: boolean;
  theme: 'light' | 'dark';
  config: BriefingConfig | null;
  defaultPromptTemplate: string;
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  onClose(): void;
  onSaveConfig(patch: BriefingConfigPatch): Promise<void>;
  onCreateCoordinator(input: { agent: string; cwd: string }): Promise<void>;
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

export function BriefingSettingsModal({
  open,
  isEn,
  theme,
  config,
  defaultPromptTemplate,
  sessions,
  runtimes,
  onClose,
  onSaveConfig,
  onCreateCoordinator,
}: BriefingSettingsModalProps) {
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
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !config) return;
    setCoordinatorSessionId(config.coordinatorSessionId ?? '');
    setDeterministicOnly(config.deterministicOnly);
    setDebounceSeconds(String(config.debounceSeconds));
    setMorningEnabled(config.morningEnabled);
    setMorningTime(config.morningTime);
    setEveningEnabled(config.eveningEnabled);
    setEveningTime(config.eveningTime);
    setCustomCron(config.customCron ?? '');
    setTimezone(config.timezone);
    setNotifyDigestEnabled(config.notifyDigestEnabled);
    setDefaultPrompt(config.defaultPrompt);
    setError(null);
  }, [open, config]);

  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);

  useEffect(() => {
    if (!open) return;
    if (!createAgent && creatableRuntimes[0]) {
      setCreateAgent(creatableRuntimes[0].id);
    }
    if (!createCwd && sessions[0]?.cwd) {
      setCreateCwd(sessions[0].cwd);
    }
  }, [open, createAgent, createCwd, creatableRuntimes, sessions]);

  const sessionOptions = useMemo<PierSelectOption[]>(() => {
    const opts: PierSelectOption[] = [
      { value: '', label: pick(isEn, '未绑定总控会话', 'Unbound (None)') },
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

  if (!open || !config) return null;

  const locale = isEn ? 'en' : 'zh';

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await onSaveConfig({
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
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async () => {
    if (!createAgent || !createCwd.trim() || creating) return;
    setCreating(true);
    setError(null);
    try {
      await onCreateCoordinator({ agent: createAgent, cwd: createCwd.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      className="pier-briefing-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={pick(isEn, '全局总控设置与提示词', 'Briefing Settings & Prompt')}
      data-testid="briefing-settings-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal is-wide">
        <header className="pier-briefing-modal-head">
          <h2>{pick(isEn, '全局总控 · 定时与默认提示词', 'Coordinator, Schedule & Prompt')}</h2>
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
          <div className="pier-briefing-field">
            <label>{pick(isEn, '绑定已有全局总控会话', 'Bind Global Coordinator Session')}</label>
            <PierSelect
              value={coordinatorSessionId}
              options={sessionOptions}
              onChange={setCoordinatorSessionId}
              ariaLabel={pick(isEn, '选择全局总控会话', 'Select coordinator session')}
              locale={locale}
              theme={theme}
              testId="briefing-coordinator-select"
            />
          </div>

          {runtimeOptions.length > 0 && (
            <div className="pier-briefing-create-box">
              <div className="pier-briefing-create-title">
                {pick(
                  isEn,
                  '或一键创建并绑定新总控会话',
                  'Or create & bind a new coordinator session',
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
                  disabled={creating || !createAgent || !createCwd.trim()}
                  onClick={() => void handleCreate()}
                >
                  {creating
                    ? pick(isEn, '创建中…', 'Creating…')
                    : pick(isEn, '一键新建总控', 'Create & Bind')}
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
                  '早/晚定时整理发现「待你拍板」条目时，发出精简摘要通知事件（对接 Notify/飞书，零敏感正文）',
                  'Emit compact digest notification event when scheduled digest has urgent decisions',
                )}
              </span>
            </label>
          </div>

          <div className="pier-briefing-field">
            <div className="pier-briefing-field-head">
              <label>
                {pick(isEn, '全局总控默认行为提示词', 'Default Coordinator Behavior Prompt')}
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
              rows={6}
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
              {saving ? pick(isEn, '保存中…', 'Saving…') : pick(isEn, '保存设置', 'Save Settings')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
