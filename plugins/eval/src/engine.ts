import { randomUUID } from 'node:crypto';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { runLiveCoordinatorScenario, runLiveWorkerSandbox } from './live-runner.ts';
import {
  defaultSafetyLimits,
  emptyTelemetry,
  evalPresetDefinitions,
  startEvalRunInputSchema,
  type AppliedProfileRecord,
  type CoordinatorScenarioCode,
  type DispatchSettingsTarget,
  type EvalPluginOptions,
  type EvalRunRecord,
  type EvalSubject,
  type EvalUnitRecord,
  type StartEvalRunInput,
  type WorkerTrackCode,
} from './model.ts';
import { applyRecommendedProfilesToTarget } from './profile-applier.ts';
import {
  discoverProviders,
  resolveProviderRuntimeSecrets,
  type DiscoveredProvider,
  type ProviderRuntimeSecret,
} from './provider-discovery.ts';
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
  abortController: AbortController;
  safety: EvalSafetyController;
  promise: Promise<void>;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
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
      input.coordinatorScenarios !== undefined
        ? [...input.coordinatorScenarios]
        : [...presetDef.coordinatorScenarios];
    const workerTracks: WorkerTrackCode[] =
      input.workerTracks !== undefined ? [...input.workerTracks] : [...presetDef.workerTracks];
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
      abortController: new AbortController(),
      safety: safetyCtrl,
      promise: Promise.resolve(),
    };
    // Defer execution to the next event-loop turn so POST /runs returns promptly
    // and health/cancel requests can always be serviced before worker loops start.
    handle.promise = new Promise<void>((resolveImmediate) => {
      setImmediate(resolveImmediate);
    })
      .then(() => this.executeRun(run, units, handle))
      .finally(() => {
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
      handle.abortController.abort();
    }
    const cancelled = this.store.cancelRun(runId, 'cancelled_by_user', this.now().toISOString());
    if (cancelled) this.host.notifyWorkspaceChange();
    return cancelled;
  }

  getReport(runId: string): EvalRunReport | undefined {
    const run = this.store.getRun(runId);
    if (!run) return undefined;
    const units = this.store.listUnits(runId);
    return buildEvalReport(run, units, () => this.now());
  }

  async applyRecommendedProfile(options: {
    ownerId: string;
    runId: string;
    tier: 'cost_efficient' | 'high_performance';
    confirm: boolean;
    preserveExisting: boolean;
    dispatchTarget?: DispatchSettingsTarget;
  }): Promise<AppliedProfileRecord> {
    const report = this.getReport(options.runId);
    if (!report) {
      throw new Error(`Eval run not found: ${options.runId}`);
    }
    const record = await applyRecommendedProfilesToTarget({
      ownerId: options.ownerId,
      report,
      tier: options.tier,
      confirm: options.confirm,
      preserveExisting: options.preserveExisting,
      target: options.dispatchTarget,
      now: () => this.now(),
    });
    if (record.applyMode !== 'unchanged') this.store.recordAppliedProfile(record);
    return record;
  }

  async close(): Promise<void> {
    for (const [runId, handle] of this.activeRuns) {
      handle.cancelRequested = true;
      handle.safety.halt('daemon_shutdown');
      handle.abortController.abort();
      this.store.cancelRun(runId, 'daemon_shutdown', this.now().toISOString());
    }
    await Promise.allSettled(Array.from(this.activeRuns.values()).map((h) => h.promise));
  }

  private async waitForRpmSlot(
    handle: ActiveRunHandle,
    mode: EvalRunRecord['mode'],
  ): Promise<boolean> {
    while (
      !handle.cancelRequested &&
      !handle.safety.isHalted &&
      !handle.abortController.signal.aborted
    ) {
      const rpm = handle.safety.reserveRpmSlot();
      if (rpm.allowed) return true;
      if (mode === 'dry-run') return true;
      await sleepAbortable(rpm.waitMs, handle.abortController.signal);
    }
    return false;
  }

  private async executeRun(
    run: EvalRunRecord,
    units: readonly EvalUnitRecord[],
    handle: ActiveRunHandle,
  ): Promise<void> {
    try {
      if (handle.cancelRequested || handle.abortController.signal.aborted) {
        this.store.cancelRun(
          run.id,
          handle.safety.haltReason ?? 'cancelled_by_user',
          this.now().toISOString(),
        );
        return;
      }
      this.store.updateRunState(run.id, {
        status: 'running',
        startedAt: this.now().toISOString(),
      });
      this.host.notifyWorkspaceChange();

      const subjectMap = new Map<string, EvalSubject>(run.subjects.map((s) => [s.id, s]));
      // Cache provider discovery & secrets once per run to avoid repeated disk reads.
      const providerSecrets: ReadonlyMap<string, ProviderRuntimeSecret> =
        run.mode === 'live'
          ? resolveProviderRuntimeSecrets({
              stateDir: this.host.stateDir,
              providersFile: this.options.providersFile,
              hostProviders: this.host.listProviders(),
            })
          : new Map();

      const concurrency = Math.max(1, Math.min(run.safety.maxConcurrency, units.length || 1));
      let cursor = 0;

      const workerLoop = async () => {
        while (true) {
          // Yield to the event loop between units so HTTP health, SSE, and cancel
          // requests are never starved even during large synchronous dry-run matrices.
          await new Promise<void>((resolveImmediate) => {
            setImmediate(resolveImmediate);
          });
          const idx = cursor;
          if (idx >= units.length) return;
          cursor += 1;
          const unit = units[idx]!;

          if (handle.cancelRequested || handle.safety.isHalted) {
            if (!handle.cancelRequested) {
              this.store.saveUnit({
                ...unit,
                status: 'infrastructure_blocked',
                infrastructureCode: handle.safety.haltReason,
                finishedAt: this.now().toISOString(),
              });
              this.host.notifyWorkspaceChange();
            }
            continue;
          }

          const subject = subjectMap.get(unit.subjectId);
          if (!subject) continue;

          let acquired = false;
          try {
            await handle.safety.acquireModelSlot(subject.model);
            acquired = true;
            if (handle.cancelRequested || handle.abortController.signal.aborted) continue;
            this.store.saveUnit({
              ...unit,
              status: 'running',
              startedAt: this.now().toISOString(),
            });
            const updated = await this.executeSingleUnit(
              run,
              subject,
              unit,
              handle,
              providerSecrets.get(subject.providerId),
            );
            if (handle.cancelRequested || handle.abortController.signal.aborted) continue;
            this.store.saveUnit(updated);
          } catch (err) {
            if (!handle.cancelRequested) {
              this.store.saveUnit({
                ...unit,
                status: 'infrastructure_blocked',
                infrastructureCode:
                  handle.safety.haltReason ??
                  (err instanceof Error ? err.message.slice(0, 120) : 'execution_error'),
                finishedAt: this.now().toISOString(),
              });
            }
          } finally {
            if (acquired) handle.safety.releaseModelSlot(subject.model);
            this.host.notifyWorkspaceChange();
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

      if (handle.cancelRequested) {
        this.store.cancelRun(
          run.id,
          handle.safety.haltReason ?? 'cancelled_by_user',
          this.now().toISOString(),
        );
      } else {
        const finalStatus = handle.safety.isHalted ? 'halted_safety' : 'completed';
        this.store.updateRunState(run.id, {
          status: finalStatus,
          haltReason: handle.safety.haltReason,
          finishedAt: this.now().toISOString(),
        });
      }
    } catch (err) {
      this.host.log('error', 'EvalEngine executeRun failed unexpectedly', {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
      this.store.updateRunState(run.id, {
        status: 'failed',
        haltReason: err instanceof Error ? err.message.slice(0, 160) : 'unexpected_error',
        finishedAt: this.now().toISOString(),
      });
    }
  }

  private async executeSingleUnit(
    run: EvalRunRecord,
    subject: EvalSubject,
    unit: EvalUnitRecord,
    handle: ActiveRunHandle,
    secret?: ProviderRuntimeSecret,
  ): Promise<EvalUnitRecord> {
    const startedAt = this.now().toISOString();
    const telemetry = emptyTelemetry();

    if (run.mode === 'live') {
      const transport = this.transportOverride ?? this.liveTransport;
      const deps = {
        transport,
        safety: handle.safety,
        limits: run.safety,
        baseUrl: secret?.baseUrl,
        apiKey: secret?.apiKey,
        signal: handle.abortController.signal,
        waitForRpmSlot: () => this.waitForRpmSlot(handle, 'live'),
      };

      if (unit.kind === 'coordinator') {
        const res = await runLiveCoordinatorScenario(
          unit.code as CoordinatorScenarioCode,
          subject,
          deps,
          telemetry,
        );
        return {
          ...unit,
          status: res.status,
          score: res.score,
          assertions: res.assertions,
          hardViolations: res.hardViolations,
          infrastructureCode: res.infrastructureCode,
          telemetry: res.telemetry,
          startedAt,
          finishedAt: this.now().toISOString(),
        };
      }

      const res = await runLiveWorkerSandbox(
        unit.code as WorkerTrackCode,
        subject,
        deps,
        telemetry,
      );
      return {
        ...unit,
        status: res.status,
        score: res.score,
        firstPassPassed: res.firstPassPassed,
        reworkConverged: res.reworkConverged,
        regressedChecks: res.regressedChecks,
        failureModes: res.failureModes,
        assertions: res.assertions,
        infrastructureCode: res.infrastructureCode,
        telemetry: res.telemetry,
        startedAt,
        finishedAt: this.now().toISOString(),
      };
    }

    // Dry-Run Synthetic Preview: zero outbound network requests.
    const t0 = Date.now();
    const transport = this.transportOverride ?? this.dryRunTransport;
    const resp = await transport.send({
      providerId: subject.providerId,
      harness: subject.harness,
      model: subject.model,
      prompt: `dry-run:${unit.kind}:${unit.code}:${subject.id}`,
      timeoutMs: run.safety.turnTimeoutMs,
      signal: handle.abortController.signal,
    });
    telemetry.usage = addTokenUsage(telemetry.usage, resp.usage);
    telemetry.ttfbMs = resp.ttfbMs;
    telemetry.outputTokensPerSec =
      resp.totalMs > 0
        ? Number(((resp.usage.outputTokens * 1000) / resp.totalMs).toFixed(1))
        : null;

    if (unit.kind === 'coordinator') {
      const code = unit.code as CoordinatorScenarioCode;
      const spec = getCoordinatorScenario(code);
      if (!spec) throw new Error(`Missing scenario ${code}`);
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
      signal: handle.abortController.signal,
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
