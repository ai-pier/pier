import { useEffect, useState, type FormEvent } from 'react';
import { pick, type BriefingCoordinatorPatch, type BriefingCoordinatorSummary } from './types.ts';

export interface InboxBatchingTabProps {
  open: boolean;
  isEn: boolean;
  activeCoordinator: BriefingCoordinatorSummary | null;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
}

export function InboxBatchingTab({
  open,
  isEn,
  activeCoordinator,
  onUpdateCoordinator,
}: InboxBatchingTabProps) {
  const [debounceSec, setDebounceSec] = useState('10');
  const [maxWaitSec, setMaxWaitSec] = useState('30');
  const [maxBatchSize, setMaxBatchSize] = useState('10');
  const [allowAutoReply, setAllowAutoReply] = useState(false);
  const [savingBatch, setSavingBatch] = useState(false);
  const [batchSaved, setBatchSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const coordId = activeCoordinator?.id;
  const coordDebounce = activeCoordinator?.debounceSeconds;
  const coordMaxWait = activeCoordinator?.maxWaitSeconds;
  const coordMaxBatch = activeCoordinator?.maxBatchSize;
  const coordAllowAutoReply = activeCoordinator?.allowAutoReply;

  useEffect(() => {
    if (!open || !coordId) return;
    setDebounceSec(String(coordDebounce ?? 10));
    setMaxWaitSec(String(coordMaxWait ?? 30));
    setMaxBatchSize(String(coordMaxBatch ?? 10));
    setAllowAutoReply(Boolean(coordAllowAutoReply));
  }, [open, coordId, coordDebounce, coordMaxWait, coordMaxBatch, coordAllowAutoReply]);

  useEffect(() => {
    if (open) setBatchSaved(false);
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
    <form className="pier-briefing-form" onSubmit={handleSaveBatching}>
      {!activeCoordinator ? (
        <p className="pier-briefing-empty-hint">
          {pick(
            isEn,
            '请先创建或绑定默认分拣会话，再调整防抖合批参数（默认 10s 防抖 / 30s 最大等待 / 10 条合批）。',
            'Create or bind a default triage session to customize batching (defaults: 10s debounce / 30s max wait / 10 batch size).',
          )}
        </p>
      ) : (
        <>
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
        </>
      )}
    </form>
  );
}
