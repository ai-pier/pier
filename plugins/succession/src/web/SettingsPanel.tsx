import { useCallback, useEffect, useState } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { SuccessionClient } from '../client.ts';
import type { SuccessionPolicy, SuccessionProfileMode, SuccessionProposal } from '../model.ts';
import { ProfileMatrixSection } from './ProfileMatrixSection.tsx';

export interface SettingsPanelProps {
  host: PierWebPluginHost;
  isEn: boolean;
}

const MB = 1024 * 1024;

export function SettingsPanel({ host, isEn }: SettingsPanelProps) {
  const [policy, setPolicy] = useState<SuccessionPolicy | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [history, setHistory] = useState<SuccessionProposal[]>([]);
  const [exemptInput, setExemptInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const client = new SuccessionClient(host);
      const [policyRes, historyRes] = await Promise.all([
        client.getPolicy(),
        client.listHistory(20),
      ]);
      setPolicy(policyRes.policy);
      setCanEdit(policyRes.canEdit);
      setExemptInput(policyRes.policy.exemptGroupIds.join(', '));
      setHistory(historyRes.history);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [host]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    if (!policy) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      const client = new SuccessionClient(host);
      const exemptGroupIds = exemptInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await client.updatePolicy({
        autoEnabled: policy.autoEnabled,
        graceMinutes: policy.graceMinutes,
        quietWindowMinutes: policy.quietWindowMinutes,
        distillBeforeCutover: policy.distillBeforeCutover,
        exemptGroupIds,
        thresholds: policy.thresholds,
        profiles: policy.profiles,
      });
      setPolicy(res.policy);
      setExemptInput(res.policy.exemptGroupIds.join(', '));
      setMessage(isEn ? 'Policy saved.' : '策略已持久化保存。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (!policy) {
    return (
      <div className="psuc-settings" data-testid="succession-settings-panel">
        <div className="psuc-muted">
          {error ?? (isEn ? 'Loading succession settings…' : '正在加载主控自动换代策略…')}
        </div>
      </div>
    );
  }

  const updateThreshold = (key: keyof SuccessionPolicy['thresholds'], value: number) => {
    if (!Number.isFinite(value)) return;
    setPolicy({
      ...policy,
      thresholds: { ...policy.thresholds, [key]: Math.trunc(value) },
    });
  };

  const updateProfileMode = (profileId: string, mode: SuccessionProfileMode) => {
    setPolicy({
      ...policy,
      profiles: policy.profiles.map((p) => (p.id === profileId ? { ...p, mode } : p)),
    });
  };

  return (
    <div className="psuc-settings" data-testid="succession-settings-panel">
      <div className="psuc-settings-header">
        <div>
          <h4 className="psuc-title">
            {isEn ? 'Coordinator Auto-Succession' : '主控自动退休换代策略'}
          </h4>
          <p className="psuc-muted">
            {isEn
              ? '4-dimension health thresholds with non-blocking grace countdown and KV-cache quiet-window cutover.'
              : '四维正交健康阈值 + 非阻塞宽限倒计时 + KV-Cache 静默期自动切换（全链路零漏报）。'}
          </p>
        </div>
        {canEdit && (
          <button
            type="button"
            className="psuc-btn psuc-btn-primary"
            disabled={saving}
            data-testid="succession-save-policy"
            onClick={() => void handleSave()}
          >
            {saving ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save Policy' : '保存策略'}
          </button>
        )}
      </div>

      {message && <div className="psuc-notice-ok">{message}</div>}
      {error && <div className="psuc-error">{error}</div>}

      <div className="psuc-grid">
        <label className="psuc-field psuc-toggle">
          <input
            type="checkbox"
            checked={policy.autoEnabled}
            disabled={!canEdit}
            onChange={(e) => setPolicy({ ...policy, autoEnabled: e.target.checked })}
          />
          <span>{isEn ? 'Enable automatic retirement cutover' : '启用到期静默期自动换代'}</span>
        </label>

        <label className="psuc-field psuc-toggle">
          <input
            type="checkbox"
            checked={policy.distillBeforeCutover}
            disabled={!canEdit}
            onChange={(e) => setPolicy({ ...policy, distillBeforeCutover: e.target.checked })}
          />
          <span>
            {isEn ? 'Pre-retirement memory distillation (<=60s)' : '退位前有界记忆精馏（≤60s）'}
          </span>
        </label>

        <label className="psuc-field">
          <span className="psuc-label">{isEn ? 'Grace period (min)' : '提醒宽限时长（分钟）'}</span>
          <input
            className="psuc-input"
            type="number"
            min={1}
            max={1440}
            disabled={!canEdit}
            value={policy.graceMinutes}
            onChange={(e) => setPolicy({ ...policy, graceMinutes: Number(e.target.value) })}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'KV-Cache quiet window (min)' : 'KV-Cache 静默窗口（分钟）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            min={0}
            max={120}
            disabled={!canEdit}
            value={policy.quietWindowMinutes}
            onChange={(e) => setPolicy({ ...policy, quietWindowMinutes: Number(e.target.value) })}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? '200k retire context (tokens)' : '200k 档退休上下文（tokens）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            step={10000}
            disabled={!canEdit}
            value={policy.thresholds.context200kRetireTokens}
            onChange={(e) => updateThreshold('context200kRetireTokens', Number(e.target.value))}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'Codex retire context (tokens)' : 'Codex 档退休上下文（tokens）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            step={10000}
            disabled={!canEdit}
            value={policy.thresholds.contextMediumRetireTokens}
            onChange={(e) => updateThreshold('contextMediumRetireTokens', Number(e.target.value))}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'Large-window retire context' : '大窗档退休上下文（tokens）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            step={10000}
            disabled={!canEdit}
            value={policy.thresholds.contextLargeRetireTokens}
            onChange={(e) => updateThreshold('contextLargeRetireTokens', Number(e.target.value))}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'Post-compact floor retire' : '压后地板退休线（tokens）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            step={5000}
            disabled={!canEdit}
            value={policy.thresholds.postCompactFloorRetireTokens}
            onChange={(e) =>
              updateThreshold('postCompactFloorRetireTokens', Number(e.target.value))
            }
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'JSONL disk retire (MB)' : 'JSONL 磁盘退休线（MB）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            min={5}
            disabled={!canEdit}
            value={Math.round(policy.thresholds.diskJsonlRetireBytes / MB)}
            onChange={(e) => updateThreshold('diskJsonlRetireBytes', Number(e.target.value) * MB)}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">
            {isEn ? 'SQLite disk retire (MB)' : 'SQLite 磁盘退休线（MB）'}
          </span>
          <input
            className="psuc-input"
            type="number"
            min={10}
            disabled={!canEdit}
            value={Math.round(policy.thresholds.diskSqliteRetireBytes / MB)}
            onChange={(e) => updateThreshold('diskSqliteRetireBytes', Number(e.target.value) * MB)}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">{isEn ? 'Human turns retire' : '人机轮次退休线'}</span>
          <input
            className="psuc-input"
            type="number"
            min={10}
            disabled={!canEdit}
            value={policy.thresholds.humanTurnsRetire}
            onChange={(e) => updateThreshold('humanTurnsRetire', Number(e.target.value))}
          />
        </label>

        <label className="psuc-field">
          <span className="psuc-label">{isEn ? 'Model calls retire' : '调用次数退休线'}</span>
          <input
            className="psuc-input"
            type="number"
            min={20}
            disabled={!canEdit}
            value={policy.thresholds.callCountRetire}
            onChange={(e) => updateThreshold('callCountRetire', Number(e.target.value))}
          />
        </label>
      </div>

      <label className="psuc-field psuc-field-full">
        <span className="psuc-label">
          {isEn
            ? 'Exempt group/matter IDs (comma-separated)'
            : '按事项/群组豁免自动换代（逗号分隔 ID）'}
        </span>
        <input
          className="psuc-input"
          type="text"
          disabled={!canEdit}
          placeholder="matter-id-1, matter-id-2"
          value={exemptInput}
          onChange={(e) => setExemptInput(e.target.value)}
        />
      </label>

      <ProfileMatrixSection
        profiles={policy.profiles}
        canEdit={canEdit}
        isEn={isEn}
        onChangeMode={updateProfileMode}
      />

      <div className="psuc-history">
        <h5 className="psuc-subtitle">
          {isEn ? 'Recent Succession & Verification Receipts' : '历史换代与完整性核验回执'}
        </h5>
        {history.length === 0 ? (
          <div className="psuc-muted">
            {isEn ? 'No completed or skipped successions yet.' : '暂无历史换代记录。'}
          </div>
        ) : (
          <div className="psuc-history-list">
            {history.map((item) => {
              const receipt = item.verificationReceipt;
              return (
                <div key={item.id} className="psuc-history-row">
                  <div className="psuc-history-head">
                    <span className="psuc-history-group">{item.groupTitle}</span>
                    <span
                      className={`psuc-badge ${
                        item.status === 'completed'
                          ? receipt?.ok === false
                            ? 'psuc-badge-warning'
                            : 'psuc-badge-success'
                          : 'psuc-badge-info'
                      }`}
                    >
                      {item.status === 'completed'
                        ? receipt
                          ? receipt.ok
                            ? isEn
                              ? `Verified (${receipt.checks.length}/${receipt.checks.length})`
                              : `核验全绿 (${receipt.checks.length}/${receipt.checks.length})`
                            : isEn
                              ? 'Verify Warning'
                              : '核验异常'
                          : isEn
                            ? 'Completed'
                            : '已完成'
                        : item.status}
                    </span>
                  </div>
                  <div className="psuc-history-meta">
                    <span>{item.triggeredReasons.join(' · ') || item.reason}</span>
                    {item.toSessionId && (
                      <button
                        type="button"
                        className="psuc-link-btn"
                        onClick={() => host.selectSession(item.toSessionId!)}
                      >
                        {isEn ? 'Open successor' : '查看接班主控'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
