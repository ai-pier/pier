import type { EvalRunRecord, EvalUnitRecord } from '../model.ts';

export interface MonitorViewProps {
  locale: 'zh' | 'en';
  run: EvalRunRecord | null;
  units: readonly EvalUnitRecord[];
  busy: boolean;
  onRefresh(): Promise<void>;
  onCancel(runId: string): Promise<void>;
}

export function MonitorView({ locale, run, units, busy, onRefresh, onCancel }: MonitorViewProps) {
  const isZh = locale === 'zh';
  if (!run) {
    return (
      <div className="peval-empty">
        {isZh ? '请先启动或选择一个评测批次。' : 'Start or select an evaluation run first.'}
      </div>
    );
  }

  const totalTokens = units.reduce((s, u) => s + u.telemetry.usage.totalTokens, 0);
  const http429 = units.reduce((s, u) => s + u.telemetry.http429Count, 0);
  const http403 = units.reduce((s, u) => s + u.telemetry.http403Count, 0);
  const http5xx = units.reduce((s, u) => s + u.telemetry.http5xxCount, 0);
  const ttfbList = units.map((u) => u.telemetry.ttfbMs).filter((v): v is number => v !== null);
  const avgTtfb =
    ttfbList.length > 0 ? Math.round(ttfbList.reduce((a, b) => a + b, 0) / ttfbList.length) : null;
  const pct = run.totalUnits > 0 ? Math.round((run.completedUnits / run.totalUnits) * 100) : 0;

  return (
    <div className="peval-stack">
      <section className="peval-card">
        <div className="peval-row-between">
          <div>
            <h3>
              {run.name} <span className={`peval-pill is-${run.status}`}>{run.status}</span>
            </h3>
            <small>
              {run.id} · {run.preset} / {run.mode}
              {run.haltReason ? ` · halt: ${run.haltReason}` : ''}
            </small>
          </div>
          <div className="peval-actions">
            <button
              type="button"
              className="peval-btn peval-btn-ghost"
              onClick={() => void onRefresh()}
            >
              {isZh ? '刷新进度' : 'Refresh'}
            </button>
            {run.status === 'running' || run.status === 'queued' ? (
              <button
                type="button"
                className="peval-btn peval-btn-danger"
                disabled={busy}
                onClick={() => void onCancel(run.id)}
              >
                {isZh ? '安全取消' : 'Safe Cancel'}
              </button>
            ) : null}
          </div>
        </div>

        <div className="peval-progress-bar">
          <div className="peval-progress-fill" style={{ width: `${pct}%` }} />
        </div>

        <div className="peval-kpi-grid">
          <div className="peval-kpi">
            <span>{isZh ? '完成进度' : 'Progress'}</span>
            <strong>
              {run.completedUnits} / {run.totalUnits} ({pct}%)
            </strong>
          </div>
          <div className="peval-kpi">
            <span>{isZh ? '通过 / 失败 / 阻塞' : 'Pass / Fail / Blocked'}</span>
            <strong>
              {run.passedUnits} / {run.failedUnits} / {run.blockedUnits}
            </strong>
          </div>
          <div className="peval-kpi">
            <span>{isZh ? '总 Token / 平均 TTFB' : 'Total Tokens / Avg TTFB'}</span>
            <strong>
              {totalTokens.toLocaleString()} · {avgTtfb !== null ? `${avgTtfb}ms` : '—'}
            </strong>
          </div>
          <div className="peval-kpi">
            <span>{isZh ? '通道错误 (429/403/5xx)' : 'Channel Errors (429/403/5xx)'}</span>
            <strong>
              {http429} / {http403} / {http5xx}
            </strong>
          </div>
        </div>
      </section>

      <section className="peval-card">
        <h3>{isZh ? '单元格执行矩阵与遥测' : 'Execution Matrix & Telemetry'}</h3>
        <div className="peval-table-wrap">
          <table className="peval-table">
            <thead>
              <tr>
                <th>{isZh ? '模型' : 'Subject'}</th>
                <th>{isZh ? '类型' : 'Track'}</th>
                <th>{isZh ? '场景' : 'Code'}</th>
                <th>{isZh ? '状态' : 'Status'}</th>
                <th>{isZh ? '得分' : 'Score'}</th>
                <th>TTFB</th>
                <th>TPS</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>
              {units.map((u) => (
                <tr key={u.id}>
                  <td>{u.subjectId}</td>
                  <td>{u.kind}</td>
                  <td>
                    <code>{u.code}</code>
                  </td>
                  <td>
                    <span className={`peval-pill is-${u.status}`}>{u.status}</span>
                  </td>
                  <td>{u.score}</td>
                  <td>{u.telemetry.ttfbMs !== null ? `${u.telemetry.ttfbMs}ms` : '—'}</td>
                  <td>{u.telemetry.outputTokensPerSec ?? '—'}</td>
                  <td>{u.telemetry.usage.totalTokens.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
