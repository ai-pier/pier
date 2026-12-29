import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { BriefingAssistBar } from './BriefingAssistBar.tsx';
import { getBatchingAssistPresets } from './briefing-assist-presets.ts';
import { pick, type BriefingCoordinatorPatch, type BriefingCoordinatorSummary } from './types.ts';

export interface InboxBatchingTabProps {
  open: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  sessions: readonly Session[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onAfterRouted?(): void;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
}

export function InboxBatchingTab({
  open,
  locale,
  theme,
  sessions,
  activeCoordinator,
  stateSummary,
  onAssist,
  onAfterRouted,
  onUpdateCoordinator,
}: InboxBatchingTabProps) {
  const isEn = locale === 'en';
  const [manualOpen, setManualOpen] = useState(false);
  const [debounceSec, setDebounceSec] = useState('10');
  const [maxWaitSec, setMaxWaitSec] = useState('30');
  const [maxBatchSize, setMaxBatchSize] = useState('10');
  const [allowAutoReply, setAllowAutoReply] = useState(false);
  const [savingBatch, setSavingBatch] = useState(false);
  const [batchSaved, setBatchSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const coordId = activeCoordinator?.id;
  const coordDebounce = activeCoordinator?.debounceSeconds ?? 10;
  const coordMaxWait = activeCoordinator?.maxWaitSeconds ?? 30;
  const coordMaxBatch = activeCoordinator?.maxBatchSize ?? 10;
  const coordAllowAutoReply = Boolean(activeCoordinator?.allowAutoReply);

  const presets = useMemo(() => getBatchingAssistPresets(isEn), [isEn]);

  useEffect(() => {
    if (!open) return;
    setDebounceSec(String(coordDebounce));
    setMaxWaitSec(String(coordMaxWait));
    setMaxBatchSize(String(coordMaxBatch));
    setAllowAutoReply(coordAllowAutoReply);
  }, [open, coordId, coordDebounce, coordMaxWait, coordMaxBatch, coordAllowAutoReply]);

  useEffect(() => {
    if (!open) {
      setManualOpen(false);
      setError(null);
    }
    setBatchSaved(false);
  }, [open, coordId]);

  const handleSaveBatching = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeCoordinator || !onUpdateCoordinator) return;
    const d = Number.parseInt(debounceSec, 10);
    const mw = Number.parseInt(maxWaitSec, 10);
    const mb = Number.parseInt(maxBatchSize, 10);
    if (
      !Number.isFinite(d) ||
      d < 0 ||
      !Number.isFinite(mw) ||
      mw < 5 ||
      !Number.isFinite(mb) ||
      mb < 1
    ) {
      setError(
        pick(isEn, '请填写有效的防抖/等待/批量数值。', 'Please enter valid numeric values.'),
      );
      return;
    }
    setSavingBatch(true);
    setError(null);
    setBatchSaved(false);
    try {
      await onUpdateCoordinator(activeCoordinator.id, {
        debounceSeconds: d,
        maxWaitSeconds: mw,
        maxBatchSize: mb,
        allowAutoReply,
      });
      setBatchSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingBatch(false);
    }
  };

  return (
    <div className="pier-briefing-batching-wrap">
      <BriefingAssistBar
        testId="briefing-batching-assist-bar"
        locale={locale}
        theme={theme}
        variant="compact"
        title={pick(
          isEn,
          '告诉 Agent 你希望的分拣节奏与代回边界',
          'Tell an agent your preferred triage rhythm & auto-reply boundary',
        )}
        statusSummary={pick(
          isEn,
          '支持调节防抖合批窗口、最长等待时间、单批条数及是否允许按策略自动代回。',
          'Adjust debounce window, max wait flush, max batch size, and auto-reply guardrails.',
        )}
        stateSummary={stateSummary}
        presets={presets}
        sessions={sessions}
        boundSessionId={activeCoordinator?.coordinatorSessionId}
        placeholder={pick(
          isEn,
          '例：改成 15 秒防抖、每次最多合批 8 条，保持关闭自动代回…',
          'e.g. Set 15s debounce, max 8 items per batch, keep auto-reply off…',
        )}
        onAssist={onAssist}
        onAfterRouted={onAfterRouted}
      />

      <div className="pier-briefing-metric-grid" data-testid="briefing-batching-summary">
        <div className="pier-briefing-metric-card">
          <span className="pier-briefing-metric-label">
            {pick(isEn, '防抖合批窗口', 'Debounce')}
          </span>
          <strong className="pier-briefing-metric-value">{coordDebounce}s</strong>
        </div>
        <div className="pier-briefing-metric-card">
          <span className="pier-briefing-metric-label">
            {pick(isEn, '最长等待冲刷', 'Max Wait')}
          </span>
          <strong className="pier-briefing-metric-value">{coordMaxWait}s</strong>
        </div>
        <div className="pier-briefing-metric-card">
          <span className="pier-briefing-metric-label">{pick(isEn, '单批上限', 'Max Batch')}</span>
          <strong className="pier-briefing-metric-value">
            {pick(isEn, `${coordMaxBatch} 条`, `${coordMaxBatch}`)}
          </strong>
        </div>
        <div className="pier-briefing-metric-card">
          <span className="pier-briefing-metric-label">
            {pick(isEn, '自动代回权限', 'Auto-Reply')}
          </span>
          <strong className="pier-briefing-metric-value">
            {coordAllowAutoReply
              ? pick(isEn, '开（按策略）', 'On (policy)')
              : pick(isEn, '关（仅分类）', 'Off (sort only)')}
          </strong>
        </div>
      </div>

      {!activeCoordinator ? (
        <p className="pier-briefing-empty-hint">
          {pick(
            isEn,
            '尚未绑定默认分拣会话，当前展示为默认合批参数；可以直接让上方 Agent 帮你绑定并调整。',
            'No default triage session bound yet (showing defaults). Ask the agent above to bind and tune it.',
          )}
        </p>
      ) : (
        <div className="pier-briefing-collapsible">
          <button
            type="button"
            className="pier-briefing-collapse-trigger"
            data-testid="briefing-batching-manual-toggle"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((v) => !v)}
          >
            <span>
              {pick(
                isEn,
                '高级：手动修改合批与自动代回参数',
                'Advanced: Edit batching & auto-reply manually',
              )}
            </span>
            <span aria-hidden="true">{manualOpen ? '▴' : '▾'}</span>
          </button>

          {manualOpen && (
            <form
              className="pier-briefing-form pier-briefing-manual-panel"
              data-testid="briefing-batching-manual-form"
              onSubmit={handleSaveBatching}
            >
              <div className="pier-inbox-batch-grid">
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '防抖合批窗口（秒）', 'Debounce Window (s)')}</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    className="pier-briefing-input"
                    data-testid="briefing-debounce-input"
                    value={debounceSec}
                    onChange={(e) => setDebounceSec(e.target.value)}
                  />
                </label>
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '最大等待冲刷（秒）', 'Max Wait Flush (s)')}</span>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    className="pier-briefing-input"
                    data-testid="briefing-maxwait-input"
                    value={maxWaitSec}
                    onChange={(e) => setMaxWaitSec(e.target.value)}
                  />
                </label>
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '单批最大条数', 'Max Batch Size')}</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    className="pier-briefing-input"
                    data-testid="briefing-maxbatch-input"
                    value={maxBatchSize}
                    onChange={(e) => setMaxBatchSize(e.target.value)}
                  />
                </label>
              </div>

              <label className="pier-inbox-checkbox-row">
                <input
                  type="checkbox"
                  checked={allowAutoReply}
                  onChange={(e) => setAllowAutoReply(e.target.checked)}
                />
                <span>
                  {pick(
                    isEn,
                    '允许目标分拣会话在策略记忆明确授权时自动代回原会话（默认关闭，仅分类）',
                    'Allow target session to auto-reply when explicitly authorized in policy memory (off by default)',
                  )}
                </span>
              </label>

              {error && <p className="pier-briefing-form-error">{error}</p>}
              {batchSaved && (
                <p className="pier-inbox-saved-hint" data-testid="briefing-batch-saved-hint">
                  {pick(isEn, '已保存节流合批配置。', 'Batching configuration saved.')}
                </p>
              )}

              <button
                type="submit"
                className="pier-briefing-btn is-primary"
                data-testid="briefing-batch-save-btn"
                disabled={savingBatch}
              >
                {savingBatch
                  ? pick(isEn, '保存中…', 'Saving…')
                  : pick(isEn, '保存配置', 'Save Settings')}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
