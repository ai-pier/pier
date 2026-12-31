import { useMemo, type FormEvent } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { CronMisfirePolicy } from '../model.ts';
import { describeCron, nextCronRun, parseCronExpression, validateTimezone } from '../schedule.ts';
import type { EditorFormState } from './editor-form.ts';
import { extractErrorMessage, formatDateTime, shortId } from './format.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';

interface CronPreset {
  id: string;
  expr: string;
  zh: string;
  en: string;
}

const CRON_PRESETS: readonly CronPreset[] = [
  { id: 'hourly', expr: '0 * * * *', zh: '每小时', en: 'Hourly' },
  { id: 'daily9', expr: '0 9 * * *', zh: '每天早 9 点', en: 'Daily 9:00' },
  { id: 'weekly1', expr: '0 9 * * 1', zh: '每周一 9:00', en: 'Mon 9:00' },
  { id: '15m', expr: '*/15 * * * *', zh: '每 15 分钟', en: 'Every 15m' },
];

const COMMON_TIMEZONES = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
] as const;

interface CronEditorProps {
  locale: 'en' | 'zh';
  editorForm: EditorFormState;
  editorError: string | null;
  editorSaving: boolean;
  defaultTz: string;
  sessions: readonly Session[];
  runtimes: readonly RuntimeSource[];
  creatableRuntimes: readonly RuntimeSource[];
  devices: readonly { id: string; name: string; online: boolean }[];
  setEditorForm(value: EditorFormState): void;
  onClose(): void;
  handleEditorSubmit(event: FormEvent): void;
}

export function CronEditor({
  locale,
  editorForm,
  editorError,
  editorSaving,
  defaultTz,
  sessions,
  runtimes,
  creatableRuntimes,
  devices,
  setEditorForm,
  onClose,
  handleEditorSubmit,
}: CronEditorProps) {
  const isEn = locale === 'en';
  const cronPreview = useMemo(() => {
    if (!editorForm || editorForm.kind !== 'cron') return null;
    try {
      const tz = validateTimezone(editorForm.timezone);
      const parsed = parseCronExpression(editorForm.cron);
      const nextMs = nextCronRun(parsed, Date.now(), tz);
      return {
        ok: true as const,
        summary: describeCron(parsed.normalized, locale),
        nextIso: new Date(nextMs).toISOString(),
        tz,
      };
    } catch (err) {
      return {
        ok: false as const,
        message: extractErrorMessage(err),
      };
    }
  }, [editorForm, locale]);

  const activePresetId = useMemo(() => {
    if (!editorForm || editorForm.kind !== 'cron') return '';
    const trimmed = editorForm.cron.trim();
    return CRON_PRESETS.find((p) => p.expr === trimmed)?.id ?? 'custom';
  }, [editorForm]);

  return (
    <div
      className="pier-cron-modal-backdrop"
      data-testid="cron-editor-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !editorSaving) {
          onClose();
        }
      }}
    >
      <div
        className="pier-cron-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pier-cron-modal-title"
        data-testid="cron-editor-modal"
      >
        <div className="pier-cron-modal-head">
          <h2 id="pier-cron-modal-title" className="pier-cron-modal-title">
            {editorForm.original
              ? isEn
                ? 'Edit Scheduled Job'
                : '编辑定时任务'
              : isEn
                ? 'New Scheduled Job'
                : '新建定时任务'}
          </h2>
          <button
            type="button"
            className="pier-cron-icon-close"
            aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
            disabled={editorSaving}
            onClick={() => onClose()}
          >
            ×
          </button>
        </div>

        <form className="pier-cron-form" onSubmit={(e) => void handleEditorSubmit(e)}>
          <div className="pier-cron-field">
            <label htmlFor="cron-name-input">{isEn ? 'Job Name' : '任务名称'}</label>
            <input
              id="cron-name-input"
              type="text"
              required
              maxLength={120}
              placeholder={isEn ? 'e.g. Daily Standup Summary' : '例如：每日早报巡检'}
              value={editorForm.name}
              data-testid="cron-field-name"
              onChange={(e) => setEditorForm({ ...editorForm, name: e.target.value })}
            />
          </div>

          <div className="pier-cron-field">
            <span className="pier-cron-field-label">{isEn ? 'Schedule Type' : '定时类型'}</span>
            <div className="pier-cron-seg">
              <button
                type="button"
                className={editorForm.kind === 'cron' ? 'is-active' : undefined}
                data-testid="cron-kind-cron"
                onClick={() => setEditorForm({ ...editorForm, kind: 'cron' })}
              >
                {isEn ? 'Recurring Cron' : '周期 Cron'}
              </button>
              <button
                type="button"
                className={editorForm.kind === 'once' ? 'is-active' : undefined}
                data-testid="cron-kind-once"
                onClick={() => setEditorForm({ ...editorForm, kind: 'once' })}
              >
                {isEn ? 'One-shot' : '一次性定时'}
              </button>
            </div>
          </div>

          {editorForm.kind === 'cron' ? (
            <div className="pier-cron-field">
              <label htmlFor="cron-expr-input">
                {isEn ? 'Cron Expression (5 fields)' : 'Cron 表达式（5 段）'}
              </label>
              <div className="pier-cron-presets">
                {CRON_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={
                      'pier-cron-preset-btn' + (activePresetId === preset.id ? ' is-active' : '')
                    }
                    data-testid={`cron-preset-${preset.id}`}
                    onClick={() => setEditorForm({ ...editorForm, cron: preset.expr })}
                  >
                    {isEn ? preset.en : preset.zh}
                  </button>
                ))}
                <button
                  type="button"
                  className={
                    'pier-cron-preset-btn' + (activePresetId === 'custom' ? ' is-active' : '')
                  }
                  data-testid="cron-preset-custom"
                  onClick={() => {
                    const input = document.getElementById('cron-expr-input');
                    input?.focus();
                  }}
                >
                  {isEn ? 'Custom' : '自定义'}
                </button>
              </div>
              <input
                id="cron-expr-input"
                type="text"
                className="pier-cron-mono-input"
                placeholder="0 9 * * *"
                value={editorForm.cron}
                data-testid="cron-field-expr"
                onChange={(e) => setEditorForm({ ...editorForm, cron: e.target.value })}
              />
              {cronPreview && (
                <div
                  className={'pier-cron-preview ' + (cronPreview.ok ? 'is-ok' : 'is-err')}
                  data-testid="cron-expr-preview"
                >
                  {cronPreview.ok
                    ? `${cronPreview.summary} · ${isEn ? 'Next' : '下次'}: ${formatDateTime(
                        cronPreview.nextIso,
                        locale,
                        cronPreview.tz,
                      )}`
                    : cronPreview.message}
                </div>
              )}
            </div>
          ) : (
            <div className="pier-cron-field">
              <label htmlFor="cron-runat-input">
                {isEn ? 'Trigger At (Local Time)' : '触发时间'}
              </label>
              <input
                id="cron-runat-input"
                type="datetime-local"
                value={editorForm.runAtLocal}
                data-testid="cron-field-runat"
                onChange={(e) => setEditorForm({ ...editorForm, runAtLocal: e.target.value })}
              />
            </div>
          )}

          <div className="pier-cron-row-2">
            <div className="pier-cron-field">
              <label htmlFor="cron-tz-input">{isEn ? 'Timezone (IANA)' : '时区（IANA）'}</label>
              <input
                id="cron-tz-input"
                type="text"
                list="pier-cron-tz-options"
                value={editorForm.timezone}
                data-testid="cron-field-timezone"
                onChange={(e) => setEditorForm({ ...editorForm, timezone: e.target.value })}
              />
              <datalist id="pier-cron-tz-options">
                {[...new Set([defaultTz, ...COMMON_TIMEZONES])].map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </div>

            <div className="pier-cron-field">
              <label htmlFor="cron-maxruns-input">
                {isEn ? 'Max Runs (optional)' : '最大执行次数（可选）'}
              </label>
              <input
                id="cron-maxruns-input"
                type="number"
                min={1}
                max={1000000}
                placeholder={isEn ? 'Unlimited' : '不限制'}
                value={editorForm.maxRuns}
                data-testid="cron-field-maxruns"
                onChange={(e) => setEditorForm({ ...editorForm, maxRuns: e.target.value })}
              />
            </div>
          </div>

          <div className="pier-cron-field">
            <span className="pier-cron-field-label">{isEn ? 'Target' : '执行目标'}</span>
            <div className="pier-cron-seg">
              <button
                type="button"
                className={editorForm.targetMode === 'existing-session' ? 'is-active' : undefined}
                data-testid="cron-target-existing"
                onClick={() => setEditorForm({ ...editorForm, targetMode: 'existing-session' })}
              >
                {isEn ? 'Existing Session' : '既有会话'}
              </button>
              <button
                type="button"
                className={editorForm.targetMode === 'new-session' ? 'is-active' : undefined}
                data-testid="cron-target-new"
                onClick={() => setEditorForm({ ...editorForm, targetMode: 'new-session' })}
              >
                {isEn ? 'New Session' : '新建会话'}
              </button>
            </div>
          </div>

          {editorForm.targetMode === 'existing-session' ? (
            <div className="pier-cron-field">
              <label htmlFor="cron-session-select">{isEn ? 'Target Session' : '目标会话'}</label>
              {sessions.length > 0 && (
                <PierSelect
                  id="cron-session-select"
                  ariaLabel={isEn ? 'Target Session' : '目标会话'}
                  title={isEn ? 'Target Session' : '选择目标会话'}
                  testId="cron-field-session-select"
                  locale={isEn ? 'en' : 'zh'}
                  value={
                    sessions.some((s) => s.id === editorForm.sessionId) ? editorForm.sessionId : ''
                  }
                  options={[
                    { value: '', label: isEn ? 'Select a session…' : '选择现有会话…' },
                    ...sessions.map((s) => ({
                      value: s.id,
                      label: `${s.title || shortId(s.id)} (${s.agent}${s.device ? ` · ${s.device.name}` : ''})`,
                    })),
                  ]}
                  onChange={(next) => {
                    if (next) {
                      setEditorForm({ ...editorForm, sessionId: next });
                    }
                  }}
                />
              )}
              <input
                type="text"
                className="pier-cron-mono-input"
                placeholder={isEn ? 'Session ID' : '会话 ID'}
                value={editorForm.sessionId}
                data-testid="cron-field-session-id"
                onChange={(e) => setEditorForm({ ...editorForm, sessionId: e.target.value })}
              />
            </div>
          ) : (
            <div className="pier-cron-new-target-box">
              <div className="pier-cron-row-2">
                <div className="pier-cron-field">
                  <label htmlFor="cron-agent-input">{isEn ? 'Runtime Agent' : '运行时'}</label>
                  <input
                    id="cron-agent-input"
                    type="text"
                    list="pier-cron-agent-options"
                    placeholder="claude"
                    value={editorForm.agent}
                    data-testid="cron-field-agent"
                    onChange={(e) => setEditorForm({ ...editorForm, agent: e.target.value })}
                  />
                  <datalist id="pier-cron-agent-options">
                    {(creatableRuntimes.length ? creatableRuntimes : runtimes).map((rt) => (
                      <option key={rt.id} value={rt.id}>
                        {rt.label}
                      </option>
                    ))}
                  </datalist>
                </div>

                <div className="pier-cron-field">
                  <label htmlFor="cron-device-select">
                    {isEn ? 'Device (optional)' : '目标设备（可选）'}
                  </label>
                  <PierSelect
                    id="cron-device-select"
                    ariaLabel={isEn ? 'Device (optional)' : '目标设备（可选）'}
                    title={isEn ? 'Target device' : '选择目标设备'}
                    testId="cron-field-device"
                    locale={isEn ? 'en' : 'zh'}
                    value={editorForm.deviceId}
                    options={[
                      { value: '', label: isEn ? 'Local hub' : '本机' },
                      ...devices.map((dev) => ({
                        value: dev.id,
                        label: `${dev.name}${dev.online ? '' : isEn ? ' (offline)' : '（离线）'}`,
                      })),
                    ]}
                    onChange={(next) => setEditorForm({ ...editorForm, deviceId: next })}
                  />
                </div>
              </div>

              <div className="pier-cron-row-2">
                <div className="pier-cron-field">
                  <label htmlFor="cron-cwd-input">
                    {isEn ? 'Working Directory (cwd)' : '工作目录（绝对路径）'}
                  </label>
                  <input
                    id="cron-cwd-input"
                    type="text"
                    className="pier-cron-mono-input"
                    placeholder="/path/to/workspace"
                    value={editorForm.cwd}
                    data-testid="cron-field-cwd"
                    onChange={(e) => setEditorForm({ ...editorForm, cwd: e.target.value })}
                  />
                </div>

                <div className="pier-cron-field">
                  <label htmlFor="cron-perm-input">
                    {isEn ? 'Permission Mode (optional)' : '权限模式（可选）'}
                  </label>
                  <input
                    id="cron-perm-input"
                    type="text"
                    placeholder={isEn ? 'Runtime default' : '沿用运行时默认'}
                    value={editorForm.permissionMode}
                    data-testid="cron-field-permission"
                    onChange={(e) =>
                      setEditorForm({ ...editorForm, permissionMode: e.target.value })
                    }
                  />
                </div>
              </div>
            </div>
          )}

          <div className="pier-cron-field">
            <label htmlFor="cron-prompt-input">{isEn ? 'Prompt' : '触发指令'}</label>
            <textarea
              id="cron-prompt-input"
              rows={3}
              required
              placeholder={
                isEn
                  ? 'Message delivered to the session when triggered…'
                  : '到点后投递给目标会话的指令内容…'
              }
              value={editorForm.prompt}
              data-testid="cron-field-prompt"
              onChange={(e) => setEditorForm({ ...editorForm, prompt: e.target.value })}
            />
          </div>

          <div className="pier-cron-row-2">
            <div className="pier-cron-field">
              <label htmlFor="cron-misfire-select">
                {isEn ? 'Missed Window Policy' : '漏点补跑策略'}
              </label>
              <PierSelect
                id="cron-misfire-select"
                ariaLabel={isEn ? 'Missed Window Policy' : '漏点补跑策略'}
                title={isEn ? 'Missed Window Policy' : '选择漏点补跑策略'}
                testId="cron-field-misfire"
                locale={isEn ? 'en' : 'zh'}
                value={editorForm.misfirePolicy}
                options={[
                  { value: 'skip', label: isEn ? 'Skip missed window' : '跳过漏点（推荐）' },
                  { value: 'run-once', label: isEn ? 'Catch up once' : '唤醒后补跑一次' },
                ]}
                onChange={(next) =>
                  setEditorForm({
                    ...editorForm,
                    misfirePolicy: next as CronMisfirePolicy,
                  })
                }
              />
            </div>

            <div className="pier-cron-field pier-cron-checkbox-field">
              <label className="pier-cron-checkbox-label">
                <input
                  type="checkbox"
                  checked={editorForm.enabled}
                  data-testid="cron-field-enabled"
                  onChange={(e) => setEditorForm({ ...editorForm, enabled: e.target.checked })}
                />
                <span>{isEn ? 'Enable immediately' : '保存后立即启用'}</span>
              </label>
            </div>
          </div>

          {editorError && (
            <div className="pier-cron-alert is-danger" role="alert" data-testid="cron-editor-error">
              <span>{editorError}</span>
            </div>
          )}

          <div className="pier-cron-modal-foot">
            <button
              type="button"
              className="pier-cron-btn"
              disabled={editorSaving}
              data-testid="cron-editor-cancel"
              onClick={() => onClose()}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className="pier-cron-btn is-primary"
              disabled={editorSaving}
              data-testid="cron-editor-submit"
            >
              {editorSaving
                ? isEn
                  ? 'Saving…'
                  : '保存中…'
                : editorForm.original
                  ? isEn
                    ? 'Save Changes'
                    : '保存修改'
                  : isEn
                    ? 'Create Job'
                    : '创建任务'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
