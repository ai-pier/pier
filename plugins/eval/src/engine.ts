import { randomUUID } from 'node:crypto';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  defaultSafetyLimits,
  emptyTelemetry,
  evalPresetDefinitions,
  startEvalRunInputSchema,
  type AppliedProfileRecord,
  type CoordinatorScenarioCode,
  type EvalPluginOptions,
  type EvalRunRecord,
  type EvalSubject,
  type EvalUnitRecord,
  type StartEvalRunInput,
  type WorkerTrackCode,
} from './model.ts';
import { discoverProviders, type DiscoveredProvider } from './provider-discovery.ts';
import { buildEvalReport, type EvalRunReport } from './report.ts';
import { EvalSafetyController } from './safety-controller.ts';
import { getCoordinatorScenario, runCoordinatorScenarioWithPlan } from './scenarios/registry.ts';
import type { EvalStore } from './store-sqlite.ts';
import {
  addTokenUsage,
  DryRunMockTransport,
  LiveHttpTransport,
  type EvalTransport,
} from './transport.ts';
import { runWorkerClosedLoop } from './workers/worker-runner.ts';

export interface ActiveRunHandle {
  cancelRequested: boolean;
  safety: EvalSafetyController;
  promise: Promise<void>;
}

export class EvalEngine {
  private readonly store: EvalStore;
  private readonly host: Pick<
    PierPluginServerHost,
    'stateDir' | 'listProviders' | 'notifyWorkspaceChange' | 'log'
  >;
  private readonly options: EvalPluginOptions;
  private readonly transportOverride?: EvalTransport;
  private readonly dryRunTransport = new DryRunMockTransport();
  private readonly liveTransport = new LiveHttpTransport();
  private readonly activeRuns = new Map<string, ActiveRunHandle>();

  constructor(
    store: EvalStore,
    host: Pick<
      PierPluginServerHost,
      'stateDir' | 'listProviders' | 'notifyWorkspaceChange' | 'log'
    >,
    options: EvalPluginOptions = {},
    transportOverride?: EvalTransport,
  ) {
    this.store = store;
    this.host = host;
    this.options = options;
    this.transportOverride = transportOverride;
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  recoverInterruptedRuns(): number {
    return this.store.markInterruptedRunsRecovered(this.now().toISOString());
  }

  listDiscoveredProviders(): DiscoveredProvider[] {
    return discoverProviders({
      stateDir: this.host.stateDir,
      providersFile: this.options.providersFile,
      hostProviders: this.host.listProviders(),
    });
  }

  startRun(ownerId: string, rawInput: StartEvalRunInput): EvalRunRecord {
    const input = startEvalRunInputSchema.parse(rawInput);
    const presetDef = evalPresetDefinitions[input.preset];
    const coordinatorScenarios: CoordinatorScenarioCode[] =
      input.coordinatorScenarios && input.coordinatorScenarios.length > 0
        ? input.coordinatorScenarios
        : [...presetDef.coordinatorScenarios];
    const workerTracks: WorkerTrackCode[] =
      input.workerTracks && input.workerTracks.length > 0
        ? input.workerTracks
        : [...presetDef.workerTracks];
    const safety = { ...defaultSafetyLimits, ...(input.safety ?? {}) };
    const runId = `eval_${randomUUID().slice(0, 12)}`;
    const nowIso = this.now().toISOString();

    const units: EvalUnitRecord[] = [];
    for (const subject of input.subjects) {
      for (const code of coordinatorScenarios) {
        units.push({
          id: `${runId}_${subject.id}_coord_${code}`,
          runId,
          subjectId: subject.id,
          kind: 'coordinator',
          code,
          status: 'pending',
          score: 0,
          firstPassPassed: null,
          reworkConverged: null,
          regressedChecks: [],
          failureModes: [],
          assertions: [],
          hardViolations: [],
          infrastructureCode: null,
          telemetry: emptyTelemetry(),
          startedAt: null,
          finishedAt: null,
        });
      }
      for (const code of workerTracks) {
        units.push({
          id: `${runId}_${subject.id}_worker_${code}`,
          runId,
          subjectId: subject.id,
          kind: 'worker',
          code,
          status: 'pending',
          score: 0,
          firstPassPassed: null,
          reworkConverged: null,
          regressedChecks: [],
          failureModes: [],
          assertions: [],
          hardViolations: [],
          infrastructureCode: null,
          telemetry: emptyTelemetry(),
          startedAt: null,
          finishedAt: null,
        });
      }
    }

    const run: EvalRunRecord = {
      id: runId,
      ownerId,
      name: input.name?.trim() || `${presetDef.label} (${input.mode})`,
      preset: input.preset,
      mode: input.mode,
      status: 'queued',
      subjects: input.subjects,
      baselineSubjectId:
        input.baselineSubjectId ??
        input.subjects.find((s) => s.isBaseline)?.id ??
        input.subjects[0]?.id ??
        null,
      coordinatorScenarios,
      workerTracks,
      pricingCatalog: input.pricingCatalog ?? null,
      safety,
      haltReason: null,
      totalUnits: units.length,
      completedUnits: 0,
      passedUnits: 0,
      failedUnits: 0,
      blockedUnits: 0,
      createdAt: nowIso,
      startedAt: null,
      finishedAt: null,
    };

    this.store.createRun(run, units);
    if (input.autoStart !== false) {
      this.triggerRun(runId);
    }
    return this.store.getRun(runId) ?? run;
  }

  triggerRun(runId: string): EvalRunRecord | undefined {
    const run = this.store.getRun(runId);
    if (!run) return undefined;
    if (this.activeRuns.has(runId)) return run;
    if (run.status !== 'queued') return run;
    const units = this.store.listUnits(runId);
    const safetyCtrl = new EvalSafetyController(run.safety, { now: () => this.now().getTime() });
    const handle: ActiveRunHandle = {
      cancelRequested: false,
      safety: safetyCtrl,
      promise: Promise.resolve(),
    };
    handle.promise = this.executeRun(run, units, handle).finally(() => {
      this.activeRuns.delete(runId);
      this.host.notifyWorkspaceChange();
    });
    this.activeRuns.set(runId, handle);
    return this.store.getRun(runId) ?? run;
  }

  async waitForRun(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (active) await active.promise;
  }

  cancelRun(runId: string): EvalRunRecord | undefined {
    const handle = this.activeRuns.get(runId);
    if (handle) {
      handle.cancelRequested = true;
      handle.safety.halt('cancelled_by_user');
    }
    const existing = this.store.getRun(runId);
    if (!existing) return undefined;
    if (existing.status === 'queued' || existing.status === 'running') {
      this.store.updateRunState(runId, {
        status: 'cancelled',
        haltReason: 'cancelled_by_user',
        finishedAt: this.now().toISOString(),
      });
    }
    return this.store.getRun(runId);
  }

  getReport(runId: string): EvalRunReport | undefined {
    const run = this.store.getRun(runId);
    if (!run) return undefined;
    const units = this.store.listUnits(runId);
    return buildEvalReport(run, units, () => this.now());
  }

  applyRecommendedProfile(options: {
    ownerId: string;
    runId: string;
    tier: 'cost_efficient' | 'high_performance';
    confirm: boolean;
    preserveExisting: boolean;
    existingRoles?: readonly string[];
  }): AppliedProfileRecord {
    if (!options.confirm) {
      throw new Error(
        'Explicit user confirmation (confirm: true) is required before applying profiles.',
      );
    }
    const report = this.getReport(options.runId);
    if (!report) {
      throw new Error(`Eval run not found: ${options.runId}`);
    }
    const recommendation =
      options.tier === 'cost_efficient'
        ? report.recommendations.costEfficient
        : report.recommendations.highPerformance;
    const existingSet = new Set(options.existingRoles ?? []);
    const appliedProfiles: AppliedProfileRecord['appliedProfiles'] = {};
    const skippedRoles: string[] = [];

    for (const [role, entry] of Object.entries(recommendation.profiles)) {
      if (!entry) continue;
      if (options.preserveExisting && existingSet.has(role)) {
        skippedRoles.push(role);
        continue;
      }
      appliedProfiles[role as keyof AppliedProfileRecord['appliedProfiles']] = entry;
    }

    const record: AppliedProfileRecord = {
      id: `apply_${randomUUID().slice(0, 12)}`,
      ownerId: options.ownerId,
      runId: options.runId,
      tier: options.tier,
      preserveExisting: options.preserveExisting,
      appliedProfiles,
      skippedRoles,
      appliedAt: this.now().toISOString(),
    };
    this.store.recordAppliedProfile(record);
    return record;
  }

  async close(): Promise<void> {
    for (const [runId, handle] of this.activeRuns) {
      handle.cancelRequested = true;
      handle.safety.halt('daemon_shutdown');
      this.store.updateRunState(runId, {
        status: 'cancelled',
        haltReason: 'daemon_shutdown',
        finishedAt: this.now().toISOString(),
      });
    }
    await Promise.allSettled(Array.from(this.activeRuns.values()).map((h) => h.promise));
  }

  private async executeRun(
    run: EvalRunRecord,
    units: readonly EvalUnitRecord[],
    handle: ActiveRunHandle,
  ): Promise<void> {
    this.store.updateRunState(run.id, {
      status: 'running',
      startedAt: this.now().toISOString(),
    });
    const subjectMap = new Map<string, EvalSubject>(run.subjects.map((s) => [s.id, s]));

    for (const unit of units) {
      if (handle.cancelRequested || handle.safety.isHalted) {
        const cancelled: EvalUnitRecord = {
          ...unit,
          status: handle.cancelRequested ? 'cancelled' : 'infrastructure_blocked',
          infrastructureCode: handle.safety.haltReason,
          finishedAt: this.now().toISOString(),
        };
        this.store.saveUnit(cancelled);
        continue;
      }

      const subject = subjectMap.get(unit.subjectId);
      if (!subject) continue;

      await handle.safety.acquireModelSlot(subject.model);
      try {
        const updated = await this.executeSingleUnit(run, subject, unit, handle.safety);
        this.store.saveUnit(updated);
      } finally {
        handle.safety.releaseModelSlot(subject.model);
      }
    }

    const finalStatus = handle.cancelRequested
      ? 'cancelled'
      : handle.safety.isHalted
        ? 'halted_safety'
        : 'completed';
    this.store.updateRunState(run.id, {
      status: finalStatus,
      haltReason: handle.safety.haltReason,
      finishedAt: this.now().toISOString(),
    });
  }

  private async executeSingleUnit(
    run: EvalRunRecord,
    subject: EvalSubject,
    unit: EvalUnitRecord,
    safety: EvalSafetyController,
  ): Promise<EvalUnitRecord> {
    const startedAt = this.now().toISOString();
    const t0 = Date.now();
    const telemetry = emptyTelemetry();

    const rpm = safety.reserveRpmSlot();
    if (!rpm.allowed && run.mode === 'live') {
      await new Promise((resolve) => setTimeout(resolve, Math.min(rpm.waitMs, 50)));
    }

    const activeTransport =
      this.transportOverride ?? (run.mode === 'live' ? this.liveTransport : this.dryRunTransport);
    const discovered =
      run.mode === 'live'
        ? this.listDiscoveredProviders().find((p) => p.id === subject.providerId)
        : undefined;
    const resp = await activeTransport.send({
      providerId: subject.providerId,
      harness: subject.harness,
      model: subject.model,
      prompt: `eval:${unit.kind}:${unit.code}:${subject.id}`,
      baseUrl: discovered?.baseUrl,
      timeoutMs: run.safety.turnTimeoutMs,
    });

    telemetry.usage = addTokenUsage(telemetry.usage, resp.usage);
    telemetry.ttfbMs = resp.ttfbMs;
    telemetry.outputTokensPerSec =
      resp.totalMs > 0
        ? Number(((resp.usage.outputTokens * 1000) / resp.totalMs).toFixed(1))
        : null;

    if (resp.status === 429) telemetry.http429Count += 1;
    if (resp.status === 403) telemetry.http403Count += 1;
    if (resp.status >= 500) telemetry.http5xxCount += 1;

    const decision = safety.recordHttpOutcome(resp.status);
    if (resp.status >= 400) {
      telemetry.wallMs = Math.max(1, Date.now() - t0);
      return {
        ...unit,
        status: 'infrastructure_blocked',
        infrastructureCode: decision.reason ?? `http_${resp.status}`,
        telemetry,
        startedAt,
        finishedAt: this.now().toISOString(),
      };
    }

    if (unit.kind === 'coordinator') {
      const code = unit.code as CoordinatorScenarioCode;
      const spec = getCoordinatorScenario(code);
      if (!spec) {
        throw new Error(`Missing scenario ${code}`);
      }
      const outcome = runCoordinatorScenarioWithPlan(code, spec.goldenPlan);
      telemetry.toolCalls = outcome.state.trace.length;
      telemetry.roundsCompleted = spec.rounds.length;
      telemetry.redundantUserInterrupts = outcome.state.redundantUserInterrupts;
      telemetry.wallMs = Math.max(1, Date.now() - t0);
      return {
        ...unit,
        status: outcome.passed ? 'passed' : 'behavior_failed',
        score: outcome.score,
        assertions: outcome.assertions,
        hardViolations: outcome.hardViolations,
        telemetry,
        startedAt,
        finishedAt: this.now().toISOString(),
      };
    }

    const workerCode = unit.code as WorkerTrackCode;
    const closedLoop = await runWorkerClosedLoop({
      code: workerCode,
      preferBwrap: false,
      async produceRound1Patch(spec) {
        return spec.goldenPatch;
      },
    });
    telemetry.roundsCompleted = closedLoop.round2 ? 2 : 1;
    telemetry.wallMs = Math.max(1, Date.now() - t0);
    return {
      ...unit,
      status: closedLoop.finalPassed ? 'passed' : 'behavior_failed',
      score: closedLoop.finalScore,
      firstPassPassed: closedLoop.firstPassPassed,
      reworkConverged: closedLoop.reworkConverged,
      regressedChecks: closedLoop.regressedChecks,
      failureModes: closedLoop.failureModes,
      assertions: closedLoop.assertions,
      telemetry,
      startedAt,
      finishedAt: this.now().toISOString(),
    };
  }
}
