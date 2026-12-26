import { useState } from 'react';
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
  }): Promise<void>;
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

  if (!report) {
    return (
      <div className="peval-empty">
        {isZh
          ? '请先完成至少一次评测批次，再生成并应用 dispatchProfiles。'
          : 'Complete an evaluation run first to preview and apply dispatchProfiles.'}
      </div>
    );
  }

  const selected =
    tier === 'cost_efficient'
      ? report.recommendations.costEfficient
      : report.recommendations.highPerformance;
  const jsonPayload = JSON.stringify(
    { enabled: true, dispatchProfiles: selected.profiles },
    null,
    2,
  );
  const cliCommand = `pier matter settings --set '${JSON.stringify({ enabled: true, dispatchProfiles: selected.profiles })}'`;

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
        <h3>{isZh ? 'dispatchProfiles JSON 预览与一键复制' : 'dispatchProfiles JSON Preview'}</h3>
        <div className="peval-segmented">
          <button
            type="button"
            className={tier === 'cost_efficient' ? 'is-active' : ''}
            onClick={() => setTier('cost_efficient')}
          >
            {isZh ? '性价比档' : 'Cost-Efficient'}
          </button>
          <button
            type="button"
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
        <h3>
          {isZh ? '显式确认应用（共存不静默覆写）' : 'Explicit Confirm Apply (Coexistence Safe)'}
        </h3>
        <p className="peval-muted">
          {isZh
            ? '遵循共存原则：默认仅填充尚未自定义的角色，绝不静默覆盖用户已手动配置的模型。'
            : 'Follows coexistence guardrails: preserves existing user-customized role bindings by default and never overwrites silently.'}
        </p>

        <label className="peval-checkbox">
          <input
            type="checkbox"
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
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          <span>
            {isZh
              ? `我已核对上方 ${tier} 档位 JSON，显式确认应用`
              : `I have reviewed the ${tier} JSON above and explicitly confirm applying it`}
          </span>
        </label>

        <button
          type="button"
          className="peval-btn peval-btn-primary peval-btn-full"
          disabled={!confirmed || busy}
          onClick={() =>
            void onApply({
              runId: report.runId,
              tier,
              confirm: confirmed,
              preserveExisting,
            })
          }
        >
          {busy
            ? isZh
              ? '应用中...'
              : 'Applying...'
            : isZh
              ? '确认应用推荐配置'
              : 'Confirm & Apply Profile'}
        </button>

        <h4 className="peval-subhead">
          {isZh ? 'CLI 一键命令（未安装 Matters 时可手动执行）' : 'CLI Fallback Command'}
        </h4>
        <pre className="peval-code-block">{cliCommand}</pre>

        <h4 className="peval-subhead">{isZh ? '最近应用记录' : 'Recent Apply History'}</h4>
        {history.length === 0 ? (
          <div className="peval-muted">{isZh ? '尚无应用记录。' : 'No applied profiles yet.'}</div>
        ) : (
          <ul className="peval-history-list">
            {history.map((h) => (
              <li key={h.id}>
                <span>
                  <strong>{h.tier}</strong> <em className="peval-badge">{h.applyMode}</em> ·{' '}
                  {h.runId} · {Object.keys(h.appliedProfiles).join(', ') || 'none'}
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
