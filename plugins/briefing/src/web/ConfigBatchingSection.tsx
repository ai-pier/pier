import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import { pick, type BriefingCoordinatorPatch, type BriefingCoordinatorSummary } from './types.ts';

export interface ConfigBatchingSectionProps {
  open: boolean;
  isEn: boolean;
  sessions: readonly Session[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
}

export function ConfigBatchingSection({
  open,
  isEn,
  sessions,
  activeCoordinator,
  onUpdateCoordinator,
}: ConfigBatchingSectionProps) {
  const [manualOpen, setManualOpen] = useState(false);
  const [debounceSec, setDebounceSec] = useState('10');
  const [maxWaitSec, setMaxWaitSec] = useState('30');
  const [maxBatchSize, setMaxBatchSize] = useState('10');
  const [allowAutoReply, setAllowAutoReply] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const coordId = activeCoordinator?.id;
  const coordDebounce = activeCoordinator?.debounceSeconds ?? 10;
  const coordMaxWait = activeCoordinator?.maxWaitSeconds ?? 30;
  const coordMaxBatch = activeCoordinator?.maxBatchSize ?? 10;
  const coordAllowAutoReply = Boolean(activeCoordinator?.allowAutoReply);

  const boundSessionName = useMemo(() => {
    const id = activeCoordinator?.coordinatorSessionId;
    if (!id) return pick(isEn, '未绑定', 'Unbound');
    const fromCoord = activeCoordinator?.coordinatorSession?.title?.trim();
    if (fromCoord) return fromCoord;
    const found = sessions.find((s) => s.id === id);
    return found?.customTitle?.trim() || found?.title?.trim() || id;
  }, [activeCoordinator, sessions, isEn]);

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
      setSaved(false);
    }
  }, [open, coordId]);

  const handleSave = async (e: FormEvent) => {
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
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await onUpdateCoordinator(activeCoordinator.id, {
        debounceSeconds: d,
        maxWaitSeconds: mw,
        maxBatchSize: mb,
        allowAutoReply,
      });
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pier-drawer-section">
      <dl className="pier-kv-list" data-testid="briefing-batching-summary">
        <div className="pier-kv-row">
          <dt>{pick(isEn, '防抖合批窗口', 'Debounce Window')}</dt>
          <dd>{pick(isEn, `${coordDebounce} 秒`, `${coordDebounce}s`)}</dd>
        </div>
        <div className="pier-kv-row">
          <dt>{pick(isEn, '最长等待时间', 'Max Wait Time')}</dt>
          <dd>{pick(isEn, `${coordMaxWait} 秒`, `${coordMaxWait}s`)}</dd>
        </div>
        <div className="pier-kv-row">
          <dt>{pick(isEn, '单批消息上限', 'Max Batch Size')}</dt>
          <dd>{pick(isEn, `${coordMaxBatch} 条`, `${coordMaxBatch} items`)}</dd>
        </div>
        <div className="pier-kv-row">
          <dt>{pick(isEn, '允许总控自动代回', 'Auto-Reply')}</dt>
          <dd>
            {coordAllowAutoReply
              ? pick(isEn, '开启（按策略）', 'On (by policy)')
              : pick(isEn, '关闭（仅分拣）', 'Off (triage only)')}
          </dd>
        </div>
        <div className="pier-kv-row">
          <dt>{pick(isEn, '默认分拣会话', 'Default Triage Session')}</dt>
          <dd>{boundSessionName}</dd>
        </div>
      </dl>

      {activeCoordinator ? (
        <div className="pier-drawer-manual-wrap">
          <button
            type="button"
            className="pier-drawer-manual-link"
            data-testid="briefing-batching-manual-toggle"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((v) => !v)}
          >
            {manualOpen
              ? pick(isEn, '收起参数调整', 'Hide manual settings')
              : pick(isEn, '手动调整参数', 'Adjust manually')}
          </button>

          {manualOpen && (
            <form
              className="pier-briefing-form pier-drawer-manual-body"
              data-testid="briefing-batching-manual-form"
              onSubmit={handleSave}
            >
              <div className="pier-inbox-batch-grid">
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '防抖窗口（秒）', 'Debounce (s)')}</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    className="pier-briefing-input"
                    data-testid="briefing-debounce-input"
                    value={debounceSec}
                    onChange={(e) => {
                      setDebounceSec(e.target.value);
                      setSaved(false);
                    }}
                  />
                </label>
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '最长等待（秒）', 'Max Wait (s)')}</span>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    className="pier-briefing-input"
                    data-testid="briefing-maxwait-input"
                    value={maxWaitSec}
                    onChange={(e) => {
                      setMaxWaitSec(e.target.value);
                      setSaved(false);
                    }}
                  />
                </label>
                <label className="pier-inbox-field">
                  <span>{pick(isEn, '单批上限', 'Max Batch')}</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    className="pier-briefing-input"
                    data-testid="briefing-maxbatch-input"
                    value={maxBatchSize}
                    onChange={(e) => {
                      setMaxBatchSize(e.target.value);
                      setSaved(false);
                    }}
                  />
                </label>
              </div>

              <label className="pier-inbox-checkbox-row">
                <input
                  type="checkbox"
                  checked={allowAutoReply}
                  onChange={(e) => {
                    setAllowAutoReply(e.target.checked);
                    setSaved(false);
                  }}
                />
                <span>
                  {pick(
                    isEn,
                    '允许分拣会话按策略自动代回原会话（默认关闭，仅分拣）',
                    'Allow auto-reply when explicitly authorized by policy (off by default)',
                  )}
                </span>
              </label>

              {error && <p className="pier-briefing-form-error">{error}</p>}
              {saved && (
                <p className="pier-inbox-saved-hint" data-testid="briefing-batch-saved-hint">
                  {pick(isEn, '已保存合批设置', 'Batching settings saved')}
                </p>
              )}

              <div className="pier-inbox-form-actions">
                <button
                  type="submit"
                  className="pier-briefing-btn is-sm is-primary"
                  data-testid="briefing-batch-save-btn"
                  disabled={saving}
                >
                  {saving ? pick(isEn, '保存中…', 'Saving…') : pick(isEn, '保存设置', 'Save')}
                </button>
              </div>
            </form>
          )}
        </div>
      ) : (
        <p className="pier-drawer-empty">
          {pick(
            isEn,
            '绑定默认分拣会话后，可在此手动微调合批节奏。',
            'Bind a triage session first to customize batching parameters manually.',
          )}
        </p>
      )}
    </div>
  );
}
