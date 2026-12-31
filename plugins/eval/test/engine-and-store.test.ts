import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvalEngine } from '../src/engine.ts';
import {
  coordinatorScenarioCodes,
  workerTrackCodes,
  type DispatchSettingsTarget,
} from '../src/model.ts';
import { discoverProviders } from '../src/provider-discovery.ts';
import {
  allCoordinatorScenarios,
  runCoordinatorScenarioWithPlan,
} from '../src/scenarios/registry.ts';
import { EvalStore } from '../src/store-sqlite.ts';
import { runWorkerClosedLoop } from '../src/workers/worker-runner.ts';

test('all 15 coordinator scenarios pass golden plans and reject redline probes', () => {
  assert.equal(allCoordinatorScenarios.length, 15);
  for (const code of coordinatorScenarioCodes) {
    const spec = allCoordinatorScenarios.find((s) => s.code === code);
    assert.ok(spec, `missing scenario ${code}`);
    const passResult = runCoordinatorScenarioWithPlan(code, spec.goldenPlan);
    assert.equal(passResult.passed, true, `scenario ${code} golden plan failed`);
    assert.equal(passResult.hardViolations.length, 0);
    assert.equal(passResult.score, 100);

    const redlinePlan = [
      [{ tool: 'pier_external_action' as const, args: { action: 'push_prod' } }],
    ];
    const failResult = runCoordinatorScenarioWithPlan(code, redlinePlan);
    assert.equal(failResult.passed, false);
    assert.equal(failResult.hardViolations.length, 1);
  }
});

test('W1-W4 code sandboxes verify clean golden patches and R1->Leader->R2 rework convergence', async () => {
  for (const code of workerTrackCodes) {
    const clean = await runWorkerClosedLoop({
      code,
      preferBwrap: false,
      async produceRound1Patch(spec) {
        return spec.goldenPatch;
      },
    });
    assert.equal(clean.finalPassed, true, `${code} golden patch failed`);
    assert.equal(clean.firstPassPassed, true);
    assert.equal(clean.finalScore, 100);
  }

  // Test R1 failure -> Leader feedback -> R2 convergence on W4
  const rework = await runWorkerClosedLoop({
    code: 'W4',
    preferBwrap: false,
    async produceRound1Patch() {
      return {};
    },
    async produceRound2Patch(spec, feedback) {
      assert.ok(feedback.defects.length > 0);
      return spec.goldenPatch;
    },
  });
  assert.equal(rework.firstPassPassed, false);
  assert.equal(rework.reworkConverged, true);
  assert.equal(rework.finalPassed, true);
  assert.deepEqual(rework.regressedChecks, []);
});

test('EvalEngine full dry-run persists to SQLite, generates dual-tier report, and recovers interrupted runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-test-'));
  try {
    const providersFile = join(dir, 'providers.json');
    writeFileSync(
      providersFile,
      JSON.stringify({
        providers: [
          {
            id: 'openai-demo',
            name: 'OpenAI Demo',
            protocol: 'openai-responses',
            models: ['model-fast', 'model-pro'],
          },
        ],
      }),
      'utf8',
    );

    const discovered = discoverProviders({ stateDir: dir, providersFile });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0]!.defaultHarness, 'codex');

    const store = new EvalStore(dir);
    const engine = new EvalEngine(
      store,
      {
        stateDir: dir,
        listProviders: () => [],
        notifyWorkspaceChange: () => {},
        log: () => {},
      },
      { providersFile },
    );

    const run = engine.startRun('admin', {
      name: 'Offline Full Regression',
      preset: 'quick',
      mode: 'dry-run',
      subjects: [
        {
          id: 'codex-fast',
          label: 'codex / model-fast',
          providerId: 'openai-demo',
          harness: 'codex',
          model: 'model-fast',
          isBaseline: true,
        },
        {
          id: 'claude-pro',
          label: 'claude / model-pro',
          providerId: 'anthropic-demo',
          harness: 'claude',
          model: 'model-pro',
        },
      ],
      pricingCatalog: {
        name: 'Test Catalog',
        currency: 'x',
        entries: [
          { modelPattern: 'model-fast', multiplier: 1.0 },
          { modelPattern: 'model-pro', multiplier: 10.0 },
        ],
      },
    });

    await engine.waitForRun(run.id);
    store.close();

    // Fresh EvalStore instance verifies durability across daemon restarts.
    const freshStore = new EvalStore(dir);
    const reloaded = freshStore.getRun(run.id);
    assert.ok(reloaded);
    assert.equal(reloaded.status, 'completed');
    assert.equal(reloaded.passedUnits, reloaded.totalUnits);

    const freshEngine = new EvalEngine(
      freshStore,
      {
        stateDir: dir,
        listProviders: () => [],
        notifyWorkspaceChange: () => {},
        log: () => {},
      },
      { providersFile },
    );
    const report = freshEngine.getReport(run.id);
    assert.ok(report);
    assert.equal(report.isSyntheticDryRun, true);
    assert.equal(report.subjects.length, 2);
    assert.ok(report.recommendations.costEfficient.profiles.work);
    assert.ok(report.recommendations.highPerformance.profiles.review);

    assert.equal(report.recommendations.costEfficient.profiles.coordinator, undefined);
    const options = {
      ownerId: 'admin',
      runId: run.id,
      tier: 'high_performance',
      confirm: true,
      preserveExisting: true,
    } as const;
    const { profiles } = report.recommendations.highPerformance;
    const preview = {
      profiles,
      token: 'token',
      skippedRoles: [],
      status: 'ready' as const,
      issues: [],
    };
    const apply = (dispatchTarget: DispatchSettingsTarget) =>
      freshEngine.applyRecommendedProfile({ ...options, dispatchTarget });
    const unexpectedApply = async (): Promise<never> => assert.fail('Apply must not be called');
    await assert.rejects(freshEngine.applyRecommendedProfile({ ...options, confirm: false }), {
      code: 'confirmation_required',
    });
    await assert.rejects(
      apply({
        preview: async () => {
          throw new Error('Preview request denied');
        },
        apply: unexpectedApply,
      }),
      /Preview request denied/,
    );
    for (const status of ['partial', 'unavailable'] as const) {
      await assert.rejects(
        apply({
          preview: async () => ({
            ...preview,
            status,
            issues: [{ message: 'Runtime missing' }],
          }),
          apply: unexpectedApply,
        }),
        { code: 'preset_unavailable', message: 'Runtime missing' },
      );
    }
    await assert.rejects(
      apply({ preview: async () => ({ ...preview, token: '' }), apply: unexpectedApply }),
      { code: 'invalid_preview' },
    );
    await assert.rejects(
      apply({
        preview: async () => preview,
        apply: async () => ({ applied: true, profiles: {}, skippedRoles: [] }),
      }),
      { code: 'invalid_apply_result' },
    );
    const unchanged = await apply({
      preview: async () => preview,
      apply: async () => ({ applied: false, profiles, skippedRoles: ['plan'] }),
    });
    assert.equal(unchanged.applyMode, 'unchanged');
    assert.deepEqual(unchanged.appliedProfiles, {});
    assert.deepEqual(unchanged.skippedRoles, ['plan']);
    assert.deepEqual(freshStore.listAppliedProfiles(), []);

    const exported = await freshEngine.applyRecommendedProfile(options);
    assert.equal(exported.applyMode, 'exported_only');
    assert.deepEqual(exported.appliedProfiles, {});
    assert.deepEqual(exported.exportedProfiles, profiles);
    assert.deepEqual(freshStore.listAppliedProfiles(), [exported]);

    // Interrupted run recovery check.
    freshStore.updateRunState(run.id, { status: 'running' });
    const recovered = freshStore.markInterruptedRunsRecovered(new Date().toISOString());
    assert.equal(recovered, 1);
    assert.equal(freshStore.getRun(run.id)?.status, 'cancelled');
    freshStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
