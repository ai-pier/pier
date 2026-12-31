import { useEffect, useState } from 'react';
import type { AppliedProfileRecord } from '../model.ts';
import type { EvalRunReport } from '../report.ts';

export interface ApplyProfileViewProps {
  locale: 'zh' | 'en';
  report: EvalRunReport | null;
  history: readonly AppliedProfileRecord[];
  busy: boolean;
  onApply(input: {
    runId: string;
    tier: 'cost_efficient' | 'high_performance';
    confirm: boolean;
    preserveExisting: boolean;
  }): Promise<AppliedProfileRecord | undefined>;
}

export function ApplyProfileView({
  locale,
  report,
  history,
  busy,
  onApply,
}: ApplyProfileViewProps) {
  const isZh = locale === 'zh';
  const [tier, setTier] = useState<'cost_efficient' | 'high_performance'>('cost_efficient');
  const [preserveExisting, setPreserveExisting] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [result, setResult] = useState<AppliedProfileRecord>();
  const selected =
    tier === 'cost_efficient'
      ? report?.recommendations.costEfficient
      : report?.recommendations.highPerformance;
  const jsonPayload = JSON.stringify({ profiles: selected?.profiles, preserveExisting }, null, 2);

  useEffect(() => {
    setConfirmed(false);
    setResult(undefined);
  }, [report?.runId, tier, jsonPayload]);

  if (!report || report.status !== 'completed' || !selected) {
    return (
      <div className="peval-empty">
        {isZh
          ? '请先完成至少一次评测批次，再生成并应用 dispatchProfiles。'
          : 'Complete an evaluation run first to preview and apply dispatchProfiles.'}
      </div>
    );
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonPayload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="peval-grid-2">
      <section className="peval-card">
        <h3>{isZh ? '推荐搭配 JSON' : 'Recommended profiles JSON'}</h3>
        <div className="peval-segmented">
          <button
            type="button"
            disabled={busy}
            className={tier === 'cost_efficient' ? 'is-active' : ''}
            onClick={() => setTier('cost_efficient')}
          >
            {isZh ? '性价比档' : 'Cost-Efficient'}
          </button>
          <button
            type="button"
            disabled={busy}
            className={tier === 'high_performance' ? 'is-active' : ''}
            onClick={() => setTier('high_performance')}
          >
            {isZh ? '性能档' : 'High-Performance'}
          </button>
        </div>

        <pre className="peval-code-block">{jsonPayload}</pre>

        <div className="peval-actions">
          <button type="button" className="peval-btn" onClick={() => void handleCopy()}>
            {copied
              ? isZh
                ? '已复制 JSON'
                : 'Copied JSON'
              : isZh
                ? '一键复制 dispatchProfiles JSON'
                : 'Copy dispatchProfiles JSON'}
          </button>
        </div>
      </section>

      <section className="peval-card">
        <h3>{isZh ? '应用推荐搭配' : 'Apply recommended profiles'}</h3>
        <p className="peval-muted">
          {isZh
            ? 'Matters 会先预览并校验整套推荐。默认跳过已手动配置的角色。未启用 Matters 时仅导出 JSON。'
            : 'Matters previews and validates the whole recommendation first. Custom roles are skipped by default. Without Matters, only JSON is exported.'}
        </p>

        <label className="peval-checkbox">
          <input
            type="checkbox"
            disabled={busy}
            checked={preserveExisting}
            onChange={(e) => setPreserveExisting(e.target.checked)}
          />
          <span>
            {isZh
              ? '保留已有自定义角色配置（preserveExisting = true）'
              : 'Preserve existing custom role profiles (preserveExisting = true)'}
          </span>
        </label>

        <label className="peval-checkbox">
          <input
            type="checkbox"
            disabled={busy}
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>
            {isZh
              ? '我确认应用所选搭配，同意按需开启实验增强，并在登录状态未核实时继续。'
              : 'I approve applying these profiles, enabling experiments if needed and proceeding with unverified logins.'}
          </span>
        </label>

        <button
          type="button"
          className="peval-btn peval-btn-primary peval-btn-full"
          disabled={!confirmed || busy || !Object.keys(selected.profiles).length}
          onClick={async () => {
            setConfirmed(false);
            setResult(undefined);
            setResult(
              await onApply({ runId: report.runId, tier, confirm: confirmed, preserveExisting }),
            );
          }}
        >
          {busy
            ? isZh
              ? '应用中...'
              : 'Applying...'
            : isZh
              ? '确认应用推荐配置'
              : 'Confirm & Apply Profile'}
        </button>

        {result ? (
          <p role="status">
            {result.applyMode === 'applied_live'
              ? (isZh ? '已应用 ' : 'Applied ') + Object.keys(result.appliedProfiles).join(', ')
              : result.applyMode === 'exported_only'
                ? isZh
                  ? '仅导出 JSON，未写入设置。'
                  : 'Exported JSON only. No settings changed.'
                : isZh
                  ? '设置未变更。'
                  : 'No settings changed.'}
            {result.skippedRoles.length
              ? (isZh ? ' 已跳过 ' : ' Skipped ') + result.skippedRoles.join(', ')
              : null}
          </p>
        ) : null}

        <h4 className="peval-subhead">{isZh ? '最近应用记录' : 'Recent Apply History'}</h4>
        {history.length === 0 ? (
          <div className="peval-muted">{isZh ? '尚无应用记录。' : 'No applied profiles yet.'}</div>
        ) : (
          <ul className="peval-history-list">
            {history.map((h) => (
              <li key={h.id}>
                <span>
                  <strong>{h.tier}</strong> <em className="peval-badge">{h.applyMode}</em> ·{' '}
                  {h.runId} ·{' '}
                  {Object.keys(h.exportedProfiles ?? h.appliedProfiles).join(', ') || 'none'}
                </span>
                <small>{h.appliedAt}</small>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
