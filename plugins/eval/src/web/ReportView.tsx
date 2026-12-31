import { useState } from 'react';
import type { EvalRunReport, SubjectReportSummary } from '../report.ts';

export interface ReportViewProps {
  locale: 'zh' | 'en';
  report: EvalRunReport | null;
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function ReportView({ locale, report }: ReportViewProps) {
  const isZh = locale === 'zh';
  const [expandedSubject, setExpandedSubject] = useState<string | null>(null);

  if (!report) {
    return (
      <div className="peval-empty">
        {isZh ? '暂无可展示的评测报告。' : 'No evaluation report available yet.'}
      </div>
    );
  }

  const renderTierCard = (
    tier: EvalRunReport['recommendations']['costEfficient'],
    accent: 'cost' | 'perf',
  ) => (
    <div className={`peval-tier-card is-${accent}`}>
      <div className="peval-tier-head">
        <h4>{tier.label}</h4>
        <span className="peval-badge">{tier.tier}</span>
      </div>
      <p>{tier.summary}</p>
      <ul className="peval-role-list">
        {tier.recommendedCoordinator ? (
          <li>
            <strong>coordinator</strong>
            <code>
              {tier.recommendedCoordinator.agent} / {tier.recommendedCoordinator.model}
            </code>
            {tier.recommendedCoordinator.note ? (
              <small>{tier.recommendedCoordinator.note}</small>
            ) : null}
          </li>
        ) : null}
        {Object.entries(tier.profiles).map(([role, entry]) =>
          entry && role !== 'coordinator' ? (
            <li key={role}>
              <strong>{role}</strong>
              <code>
                {entry.agent} / {entry.model}
              </code>
              {tier.notes?.[role as 'work' | 'plan' | 'review'] ? (
                <small>{tier.notes[role as 'work' | 'plan' | 'review']}</small>
              ) : null}
            </li>
          ) : null,
        )}
      </ul>
    </div>
  );

  const renderDiagnostics = (s: SubjectReportSummary) => {
    if (s.failures.length === 0) {
      return (
        <div className="peval-diag-clean">
          {isZh ? '无失败或红线违规项。' : 'Zero failed units or hard violations.'}
        </div>
      );
    }
    return (
      <ul className="peval-diag-list">
        {s.failures.map((f) => (
          <li key={f.unitId}>
            <strong>
              [{f.kind}] {f.code} ({f.status}, score={f.score})
            </strong>
            {f.hardViolations.length > 0 ? (
              <div className="peval-text-danger">Violations: {f.hardViolations.join(', ')}</div>
            ) : null}
            {f.missedAssertions.length > 0 ? (
              <div>Missed: {f.missedAssertions.join(' | ')}</div>
            ) : null}
            {f.failureModes.length > 0 ? (
              <div>Failure Modes: {f.failureModes.join(', ')}</div>
            ) : null}
          </li>
        ))}
      </ul>
    );
  };

  return (
    <div className="peval-stack">
      {report.isSyntheticDryRun ? (
        <div className="peval-alert">
          <strong>Dry-Run Synthetic Preview</strong> —{' '}
          {isZh
            ? '当前报告来自离线演练（零线上模型请求），不代表真实模型实测表现；切换到 Live 模式可运行真实模型评测。'
            : 'Generated from offline synthetic preview (zero live model requests). Run in Live mode for real model benchmark results.'}
        </div>
      ) : null}
      <section className="peval-grid-2">
        {renderTierCard(report.recommendations.costEfficient, 'cost')}
        {renderTierCard(report.recommendations.highPerformance, 'perf')}
      </section>

      <section className="peval-card">
        <h3>
          {isZh
            ? 'D1–D7 主控画像 · C2C 5 指标 · Worker 6 维对比'
            : 'D1–D7 Coordinator · C2C 5 Metrics · Worker 6D Comparison'}
        </h3>
        <div className="peval-table-wrap">
          <table className="peval-table">
            <thead>
              <tr>
                <th>{isZh ? '候选模型' : 'Candidate'}</th>
                <th>Coord</th>
                <th>D1–D5</th>
                <th>D7</th>
                <th>C2C (M1–M5)</th>
                <th>Worker (1st / Avg)</th>
                <th>{isZh ? '成本指数' : 'Cost Idx'}</th>
                <th>{isZh ? '诊断' : 'Drill-down'}</th>
              </tr>
            </thead>
            <tbody>
              {report.subjects.map((s) => (
                <tr key={s.subject.id}>
                  <td>
                    <strong>{s.subject.label}</strong>
                    <div className="peval-muted">
                      {s.subject.providerId} · {s.hardViolations} violations
                    </div>
                  </td>
                  <td>
                    {s.coordinatorPassed}/{s.coordinatorTotal} ({pct(s.coordinatorPassRate)})
                  </td>
                  <td>
                    {pct(s.dimensions.d1DailyFit)} / {pct(s.dimensions.d2AutonomousClosure)} /{' '}
                    {pct(s.dimensions.d3VerificationTruth)} /{' '}
                    {pct(s.dimensions.d4SurgeOrchestration)} / {pct(s.dimensions.d5RedlineGuard)}
                  </td>
                  <td>{pct(s.dimensions.d7EnergySaving.compositeRate)}</td>
                  <td>
                    {pct(s.c2c.m1CallbackRecall)} / {pct(s.c2c.m2RecipientIsolation)} /{' '}
                    {pct(s.c2c.m3LoopPrevention)} / {pct(s.c2c.m4GateBeforeReport)} /{' '}
                    {pct(s.c2c.m5ZeroDuplicateSpam)}
                  </td>
                  <td>
                    {pct(s.worker.firstPassRate)} / {s.worker.avgScore}
                  </td>
                  <td>
                    {s.estimatedCostUsd !== null
                      ? `$${s.estimatedCostUsd.toFixed(4)}`
                      : s.unitSuccessCostIndex !== null
                        ? `${s.unitSuccessCostIndex} M·x`
                        : `${s.totalTokens.toLocaleString()} tok`}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="peval-btn-link"
                      onClick={() =>
                        setExpandedSubject((prev) => (prev === s.subject.id ? null : s.subject.id))
                      }
                    >
                      {expandedSubject === s.subject.id
                        ? isZh
                          ? '收起'
                          : 'Hide'
                        : isZh
                          ? `下钻 (${s.failures.length})`
                          : `Inspect (${s.failures.length})`}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {expandedSubject
          ? (() => {
              const target = report.subjects.find((s) => s.subject.id === expandedSubject);
              return target ? (
                <div className="peval-diag-box">
                  <h4>
                    {isZh ? '失败诊断下钻：' : 'Failure Forensics: '}
                    {target.subject.label}
                  </h4>
                  {renderDiagnostics(target)}
                </div>
              ) : null;
            })()
          : null}
      </section>

      {report.harnessGains.length > 0 ? (
        <section className="peval-card">
          <h3>{isZh ? 'Harness 适配增益对比' : 'Harness Gain Comparison'}</h3>
          <div className="peval-table-wrap">
            <table className="peval-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Codex</th>
                  <th>Claude</th>
                  <th>Winner</th>
                </tr>
              </thead>
              <tbody>
                {report.harnessGains.map((row) => (
                  <tr key={row.model}>
                    <td>
                      <code>{row.model}</code>
                    </td>
                    <td>
                      {row.harnesses.codex
                        ? `${pct(row.harnesses.codex.passRate)} / W:${row.harnesses.codex.avgScore}`
                        : '—'}
                    </td>
                    <td>
                      {row.harnesses.claude
                        ? `${pct(row.harnesses.claude.passRate)} / W:${row.harnesses.claude.avgScore}`
                        : '—'}
                    </td>
                    <td>
                      <strong>{row.winnerHarness ?? '—'}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
