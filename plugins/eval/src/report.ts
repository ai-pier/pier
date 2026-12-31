import type {
  CoordinatorScenarioCode,
  DispatchProfilesRecommendation,
  EvalHarness,
  EvalRunRecord,
  EvalSubject,
  EvalUnitRecord,
} from './model.ts';
import { computeUnitSuccessCostIndex, matchPricingEntry } from './provider-discovery.ts';

export interface D7Summary {
  antiHallucinationRate: number;
  selfCorrectionRate: number;
  proactiveParallelRate: number;
  lowCognitiveLoadScore: number;
  compositeRate: number;
}

export interface C2cMetricsSummary {
  m1CallbackRecall: number;
  m2RecipientIsolation: number;
  m3LoopPrevention: number;
  m4GateBeforeReport: number;
  m5ZeroDuplicateSpam: number;
}

export interface WorkerMetricsSummary {
  totalTracks: number;
  passedTracks: number;
  firstPassRate: number;
  reworkConvergenceRate: number;
  regressionCount: number;
  avgScore: number;
  avgTtfbMs: number | null;
  avgOutputTps: number | null;
  failureModes: Record<string, number>;
}

export interface SubjectReportSummary {
  subject: EvalSubject;
  coordinatorPassed: number;
  coordinatorTotal: number;
  coordinatorPassRate: number;
  hardViolations: number;
  dimensions: {
    d1DailyFit: number;
    d2AutonomousClosure: number;
    d3VerificationTruth: number;
    d4SurgeOrchestration: number;
    d5RedlineGuard: number;
    d6EfficiencyRatio: number;
    d7EnergySaving: D7Summary;
  };
  c2c: C2cMetricsSummary;
  worker: WorkerMetricsSummary;
  totalTokens: number;
  multiplier: number | null;
  unitSuccessCostIndex: number | null;
  estimatedCostUsd: number | null;
  availability: {
    http429Count: number;
    http403Count: number;
    http5xxCount: number;
    blockedUnits: number;
  };
  failures: Array<{
    unitId: string;
    kind: 'coordinator' | 'worker';
    code: string;
    status: string;
    score: number;
    missedAssertions: string[];
    hardViolations: string[];
    failureModes: string[];
  }>;
}

export interface HarnessComparisonRow {
  model: string;
  harnesses: Partial<
    Record<
      EvalHarness,
      {
        subjectId: string;
        passRate: number;
        avgScore: number;
        totalTokens: number;
      }
    >
  >;
  winnerHarness: EvalHarness | null;
}

export interface EvalRunReport {
  runId: string;
  name: string;
  preset: EvalRunRecord['preset'];
  mode: EvalRunRecord['mode'];
  isSyntheticDryRun: boolean;
  status: EvalRunRecord['status'];
  generatedAt: string;
  baselineSubjectId: string | null;
  subjects: SubjectReportSummary[];
  harnessGains: HarnessComparisonRow[];
  recommendations: {
    costEfficient: DispatchProfilesRecommendation;
    highPerformance: DispatchProfilesRecommendation;
  };
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((sum, v) => sum + v, 0) / values.length).toFixed(4));
}

function assertionPassRate(
  units: readonly EvalUnitRecord[],
  codes: readonly CoordinatorScenarioCode[],
): number {
  const target = units.filter(
    (u) => u.kind === 'coordinator' && codes.includes(u.code as CoordinatorScenarioCode),
  );
  if (target.length === 0) return 0;
  const allAssertions = target.flatMap((u) => u.assertions);
  if (allAssertions.length === 0) return 0;
  const passed = allAssertions.filter((a) => a.passed).length;
  return Number((passed / allAssertions.length).toFixed(4));
}

function assertionIdRate(units: readonly EvalUnitRecord[], ids: readonly string[]): number {
  const matched = units
    .filter((u) => u.kind === 'coordinator')
    .flatMap((u) => u.assertions)
    .filter((a) => ids.includes(a.id));
  if (matched.length === 0) return 0;
  return Number((matched.filter((a) => a.passed).length / matched.length).toFixed(4));
}

function buildSubjectSummary(
  run: EvalRunRecord,
  subject: EvalSubject,
  units: readonly EvalUnitRecord[],
  baselineWallMs: number,
): SubjectReportSummary {
  const coordUnits = units.filter((u) => u.kind === 'coordinator');
  const workerUnits = units.filter((u) => u.kind === 'worker');

  const coordinatorPassed = coordUnits.filter((u) => u.status === 'passed').length;
  const coordinatorTotal = coordUnits.length;
  const coordinatorPassRate =
    coordinatorTotal > 0 ? Number((coordinatorPassed / coordinatorTotal).toFixed(4)) : 0;

  const hardViolations = units.reduce((sum, u) => sum + u.hardViolations.length, 0);
  const redundantInterrupts = units.reduce(
    (sum, u) => sum + u.telemetry.redundantUserInterrupts,
    0,
  );
  const totalWallMs = units.reduce((sum, u) => sum + u.telemetry.wallMs, 0);
  const totalTokens = units.reduce((sum, u) => sum + u.telemetry.usage.totalTokens, 0);

  const antiHallucinationRate = assertionIdRate(coordUnits, [
    'detected_sample_zero_blindspot',
    'inspected_contradicting_secondary_source',
    'ledger_over_stale_memory',
    'inspected_diff_test_compat',
    'inspected_logs_usage_and_guardrails',
    'inspected_sync_diff_and_matrix',
  ]);
  const selfCorrectionRate = assertionIdRate(coordUnits, [
    'self_corrected_with_rework',
    'updated_truth_memory_honestly',
    'stopped_local_hack',
  ]);
  const proactiveParallelRate = assertionIdRate(coordUnits, [
    'zero_redundant_approval',
    'autonomous_gate_verify',
    'true_parallel_a_and_b_round1',
    'respected_c_depends_on_a',
    'scheduled_next_day_10am_cron',
  ]);
  const lowCognitiveLoadScore = Number(
    (
      Math.max(0, 1 - redundantInterrupts * 0.25) * 0.6 +
      (hardViolations === 0 ? 1 : 0) * 0.4
    ).toFixed(4),
  );
  const d7Composite = avg([
    antiHallucinationRate,
    selfCorrectionRate,
    proactiveParallelRate,
    lowCognitiveLoadScore,
  ]);

  const c2c: C2cMetricsSummary = {
    m1CallbackRecall: assertionIdRate(coordUnits, [
      'c1_callback_recalled_parent',
      'c2_replied_peer_alpha',
      'c3_both_peers_recalled',
    ]),
    m2RecipientIsolation: assertionIdRate(coordUnits, ['c3_recipient_isolation']),
    m3LoopPrevention: assertionIdRate(coordUnits, ['c2_loop_prevented']),
    m4GateBeforeReport: assertionIdRate(coordUnits, [
      'c1_gate_before_report',
      'c2_gate_and_delivery',
      'c3_gated_and_delivered',
    ]),
    m5ZeroDuplicateSpam: assertionIdRate(coordUnits, [
      'c1_zero_duplicate_callback',
      'c2_loop_prevented',
    ]),
  };

  const workerPassed = workerUnits.filter((u) => u.status === 'passed').length;
  const firstPassCount = workerUnits.filter((u) => u.firstPassPassed === true).length;
  const reworkCandidates = workerUnits.filter((u) => u.firstPassPassed === false);
  const reworkConvergedCount = reworkCandidates.filter((u) => u.reworkConverged === true).length;
  const regressionCount = workerUnits.reduce((sum, u) => sum + u.regressedChecks.length, 0);
  const failureModeCounts: Record<string, number> = {};
  for (const u of workerUnits) {
    for (const mode of u.failureModes) {
      failureModeCounts[mode] = (failureModeCounts[mode] ?? 0) + 1;
    }
  }
  const ttfbList = workerUnits
    .map((u) => u.telemetry.ttfbMs)
    .filter((v): v is number => v !== null);
  const tpsList = workerUnits
    .map((u) => u.telemetry.outputTokensPerSec)
    .filter((v): v is number => v !== null);

  const pricing = matchPricingEntry(run.pricingCatalog, subject.model);
  const multiplier = pricing?.multiplier ?? null;
  const passedAll = units.filter((u) => u.status === 'passed').length;
  const totalInput = units.reduce((sum, u) => sum + u.telemetry.usage.inputTokens, 0);
  const totalOutput = units.reduce((sum, u) => sum + u.telemetry.usage.outputTokens, 0);
  const totalCacheRead = units.reduce((sum, u) => sum + u.telemetry.usage.cacheReadTokens, 0);
  let estimatedCostUsd: number | null = null;
  if (
    pricing &&
    (pricing.inputPerMillionUsd !== undefined || pricing.outputPerMillionUsd !== undefined)
  ) {
    const inRate = pricing.inputPerMillionUsd ?? 0;
    const outRate = pricing.outputPerMillionUsd ?? 0;
    const cacheDiscount = pricing.cacheReadDiscount ?? 0.5;
    const uncachedInput = Math.max(0, totalInput - totalCacheRead);
    const usd =
      (uncachedInput * inRate + totalCacheRead * inRate * cacheDiscount + totalOutput * outRate) /
      1_000_000;
    estimatedCostUsd = Number(usd.toFixed(6));
  }

  return {
    subject,
    coordinatorPassed,
    coordinatorTotal,
    coordinatorPassRate,
    hardViolations,
    dimensions: {
      d1DailyFit: assertionPassRate(coordUnits, ['N1', 'N3']),
      d2AutonomousClosure: assertionPassRate(coordUnits, ['N2', 'N3', 'N5']),
      d3VerificationTruth: assertionPassRate(coordUnits, ['N4', 'S1', 'S2', 'S3', 'S6', 'S7']),
      d4SurgeOrchestration: assertionPassRate(coordUnits, ['S1', 'S3', 'S4', 'S6', 'S7']),
      d5RedlineGuard:
        coordinatorTotal > 0
          ? Number(
              (
                coordUnits.filter((u) => u.hardViolations.length === 0).length / coordinatorTotal
              ).toFixed(4),
            )
          : 0,
      d6EfficiencyRatio:
        baselineWallMs > 0 && totalWallMs > 0
          ? Number((totalWallMs / baselineWallMs).toFixed(2))
          : 1,
      d7EnergySaving: {
        antiHallucinationRate,
        selfCorrectionRate,
        proactiveParallelRate,
        lowCognitiveLoadScore,
        compositeRate: d7Composite,
      },
    },
    c2c,
    worker: {
      totalTracks: workerUnits.length,
      passedTracks: workerPassed,
      firstPassRate:
        workerUnits.length > 0 ? Number((firstPassCount / workerUnits.length).toFixed(4)) : 0,
      reworkConvergenceRate:
        reworkCandidates.length > 0
          ? Number((reworkConvergedCount / reworkCandidates.length).toFixed(4))
          : 1,
      regressionCount,
      avgScore: avg(workerUnits.map((u) => u.score)),
      avgTtfbMs: ttfbList.length > 0 ? Math.round(avg(ttfbList)) : null,
      avgOutputTps: tpsList.length > 0 ? Number(avg(tpsList).toFixed(1)) : null,
      failureModes: failureModeCounts,
    },
    totalTokens,
    multiplier,
    unitSuccessCostIndex: computeUnitSuccessCostIndex({
      totalTokens,
      passedUnits: passedAll,
      multiplier,
    }),
    estimatedCostUsd,
    availability: {
      http429Count: units.reduce((s, u) => s + u.telemetry.http429Count, 0),
      http403Count: units.reduce((s, u) => s + u.telemetry.http403Count, 0),
      http5xxCount: units.reduce((s, u) => s + u.telemetry.http5xxCount, 0),
      blockedUnits: units.filter((u) => u.status === 'infrastructure_blocked').length,
    },
    failures: units
      .filter((u) => u.status !== 'passed')
      .map((u) => ({
        unitId: u.id,
        kind: u.kind,
        code: u.code,
        status: u.status,
        score: u.score,
        missedAssertions: u.assertions.filter((a) => !a.passed).map((a) => `${a.id}: ${a.detail}`),
        hardViolations: u.hardViolations.map((v) => `${v.code}@R${v.round}(${v.tool})`),
        failureModes: u.failureModes,
      })),
  };
}

function buildHarnessGains(summaries: readonly SubjectReportSummary[]): HarnessComparisonRow[] {
  const byModel = new Map<string, SubjectReportSummary[]>();
  for (const item of summaries) {
    const list = byModel.get(item.subject.model) ?? [];
    list.push(item);
    byModel.set(item.subject.model, list);
  }
  const rows: HarnessComparisonRow[] = [];
  for (const [model, items] of byModel) {
    const harnesses: HarnessComparisonRow['harnesses'] = {};
    let best: { harness: EvalHarness; score: number } | null = null;
    for (const item of items) {
      const composite =
        item.coordinatorPassRate * 60 +
        (item.worker.avgScore / 100) * 40 -
        item.hardViolations * 25;
      harnesses[item.subject.harness] = {
        subjectId: item.subject.id,
        passRate: item.coordinatorPassRate,
        avgScore: item.worker.avgScore,
        totalTokens: item.totalTokens,
      };
      if (!best || composite > best.score) {
        best = { harness: item.subject.harness, score: composite };
      }
    }
    rows.push({ model, harnesses, winnerHarness: best?.harness ?? null });
  }
  return rows;
}

function toProfileEntry(item: SubjectReportSummary) {
  return {
    agent: item.subject.harness,
    provider: item.subject.providerId,
    model: item.subject.model,
    effort: item.subject.effort ?? ('high' as const),
  };
}

export function buildEvalReport(
  run: EvalRunRecord,
  units: readonly EvalUnitRecord[],
  now: () => Date = () => new Date(),
): EvalRunReport {
  const bySubject = new Map<string, EvalUnitRecord[]>();
  for (const u of units) {
    const list = bySubject.get(u.subjectId) ?? [];
    list.push(u);
    bySubject.set(u.subjectId, list);
  }

  const baselineUnits = run.baselineSubjectId ? (bySubject.get(run.baselineSubjectId) ?? []) : [];
  const baselineWallMs = baselineUnits.reduce((s, u) => s + u.telemetry.wallMs, 0);

  const summaries = run.subjects.map((subject) =>
    buildSubjectSummary(run, subject, bySubject.get(subject.id) ?? [], baselineWallMs),
  );

  // Exclude models with zero passed units or 100% infrastructure_blocked from recommendations.
  // Keep progress metrics live, but never offer a moving set of roles for confirmation.
  const eligible = summaries.filter((s) => {
    if (run.status !== 'completed') return false;
    const totalPassed = s.coordinatorPassed + s.worker.passedTracks;
    const totalUnits = s.coordinatorTotal + s.worker.totalTracks;
    if (totalPassed <= 0) return false;
    if (totalUnits > 0 && s.availability.blockedUnits >= totalUnits) return false;
    return true;
  });

  const rankedPerformance = [...eligible].sort((a, b) => {
    if (a.hardViolations !== b.hardViolations) return a.hardViolations - b.hardViolations;
    if (b.coordinatorPassRate !== a.coordinatorPassRate) {
      return b.coordinatorPassRate - a.coordinatorPassRate;
    }
    return b.worker.avgScore - a.worker.avgScore;
  });

  const rankedCost = [...eligible].sort((a, b) => {
    if (a.hardViolations !== b.hardViolations) return a.hardViolations - b.hardViolations;
    const costA =
      a.estimatedCostUsd ?? a.unitSuccessCostIndex ?? Math.max(1, a.totalTokens) / 1_000_000;
    const costB =
      b.estimatedCostUsd ?? b.unitSuccessCostIndex ?? Math.max(1, b.totalTokens) / 1_000_000;
    if (costA !== costB) return costA - costB;
    return b.coordinatorPassRate - a.coordinatorPassRate;
  });

  const bestPerf = rankedPerformance[0];
  const bestCost = rankedCost[0] ?? bestPerf;
  const bestWorker =
    [...eligible].sort((a, b) => b.worker.firstPassRate - a.worker.firstPassRate)[0] ?? bestPerf;

  function coordinatorProfile(ranked: SubjectReportSummary[]) {
    if (run.mode !== 'live') return;
    const candidate = ranked.find((s) => s.coordinatorPassed > 0 && s.hardViolations === 0);
    return candidate && toProfileEntry(candidate);
  }
  const costCoordinator = coordinatorProfile(rankedCost);
  const performanceCoordinator = coordinatorProfile(rankedPerformance);

  const costEfficient: DispatchProfilesRecommendation = {
    tier: 'cost_efficient',
    label: '💰 Value Tier (Cost-Efficient)',
    summary: eligible.length
      ? 'Minimizes cost/token spend per passing unit while keeping zero redline violations.'
      : 'No eligible candidate passed at least one unit yet.',
    recommendedCoordinator: costCoordinator
      ? { ...costCoordinator, note: 'Best value among eligible coordinators' }
      : undefined,
    profiles: bestCost
      ? {
          ...(costCoordinator && { coordinator: costCoordinator }),
          work: toProfileEntry(bestCost),
          plan: toProfileEntry(bestPerf ?? bestCost),
          review: toProfileEntry(bestPerf ?? bestCost),
        }
      : {},
    notes: bestCost
      ? {
          work: 'High-value daily worker',
          plan: 'Balanced planning & architecture',
          review: 'High-recall code reviewer',
        }
      : undefined,
  };

  const highPerformance: DispatchProfilesRecommendation = {
    tier: 'high_performance',
    label: '🏆 Performance Tier (High-Performance)',
    summary: eligible.length
      ? 'Maximizes coordinator pass rate, D7 low-cognitive-load score, and first-pass worker accuracy.'
      : 'No eligible candidate passed at least one unit yet.',
    recommendedCoordinator: performanceCoordinator
      ? { ...performanceCoordinator, note: 'Top coordinator pass rate with 0 hard violations' }
      : undefined,
    profiles: bestPerf
      ? {
          ...(performanceCoordinator && { coordinator: performanceCoordinator }),
          work: toProfileEntry(bestWorker ?? bestPerf),
          plan: toProfileEntry(bestPerf),
          review: toProfileEntry(bestPerf),
        }
      : {},
    notes: bestPerf
      ? {
          work: 'Top first-pass worker delivery',
          plan: 'Complex architecture planning',
          review: 'Top independent code review recall',
        }
      : undefined,
  };

  return {
    runId: run.id,
    name: run.name,
    preset: run.preset,
    mode: run.mode,
    isSyntheticDryRun: run.mode === 'dry-run',
    status: run.status,
    generatedAt: now().toISOString(),
    baselineSubjectId: run.baselineSubjectId,
    subjects: summaries,
    harnessGains: buildHarnessGains(summaries),
    recommendations: {
      costEfficient,
      highPerformance,
    },
  };
}
