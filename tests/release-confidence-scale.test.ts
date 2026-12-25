import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';
import {
  BASELINE_SANITY_THRESHOLDS,
  STRICT_SLO_THRESHOLDS,
  computePercentile,
  evaluateSloReport,
  type SloMetrics,
} from '../scripts/release-confidence/slo.ts';
import { seedHeavyScaleWorkspace } from '../scripts/release-confidence/scale-seeder.ts';
import {
  isPidAlive,
  primeFailedSessionDetails,
  probeWorldSnapshotWithReadCursor,
  sampleSteadyState,
  spawnIsolatedPierServe,
  waitForCondition,
} from '../scripts/release-confidence/process-harness.ts';

const repoRoot = resolve(import.meta.dirname, '..');

test('evaluateSloReport reliably catches strict SLO violations, world cursor degradation, and baseline 5xx', () => {
  const healthy: SloMetrics = {
    idleCpuPercent: 2.1,
    idleRcharMbPerSec: 0.15,
    rssMb: 180,
    spuriousEventsDelta: 0,
    coreApi5xxCount: 0,
    sessionsColdP95Ms: 42,
    sessionsHotP95Ms: 18,
    mattersWorkspaceInitialP95Ms: 28,
    mattersWorkspaceRevalidateP95Ms: 4.5,
    mattersWorkspaceBytes: 120_000,
    mattersWorkspaceEtagSupported: true,
    mattersWorkspace304Hit: true,
    worldSnapshotStatus: 200,
    worldSnapshotError: null,
    worldSnapshotMs: 12,
    worldReadCursorHit: true,
    worldReadCursorDegraded: false,
    typingSetItemCalls: 2,
    typingKeyCalls: 0,
    typingKeystrokeP95Ms: 9.4,
    typingDroppedChars: 0,
  };

  const passResult = evaluateSloReport(healthy, STRICT_SLO_THRESHOLDS);
  assert.equal(passResult.passed, true);
  assert.deepEqual(passResult.violations, []);

  // Baseline mode must still fail-closed on HTTP 5xx from core APIs or world snapshot.
  const baseline5xx = evaluateSloReport(
    { ...healthy, coreApi5xxCount: 1 },
    BASELINE_SANITY_THRESHOLDS,
  );
  assert.equal(baseline5xx.passed, false);
  assert.ok(baseline5xx.violations.some((v) => v.metric === 'coreApi5xxCount'));

  const baselineWorld500 = evaluateSloReport(
    { ...healthy, worldSnapshotStatus: 500 },
    BASELINE_SANITY_THRESHOLDS,
  );
  assert.equal(baselineWorld500.passed, false);
  assert.ok(baselineWorld500.violations.some((v) => v.metric === 'worldSnapshotStatus'));

  const failingCases: Array<{
    name: string;
    patch: Partial<SloMetrics>;
    expectedMetric: keyof SloMetrics;
  }> = [
    {
      name: 'spurious events storm',
      patch: { spuriousEventsDelta: 50 },
      expectedMetric: 'spuriousEventsDelta',
    },
    {
      name: 'idle CPU runaway',
      patch: { idleCpuPercent: 42.5 },
      expectedMetric: 'idleCpuPercent',
    },
    {
      name: 'idle disk read storm',
      patch: { idleRcharMbPerSec: 12.4 },
      expectedMetric: 'idleRcharMbPerSec',
    },
    {
      name: 'slow sessions hot read',
      patch: { sessionsHotP95Ms: 145 },
      expectedMetric: 'sessionsHotP95Ms',
    },
    {
      name: 'missing matters 304 ETag hit',
      patch: { mattersWorkspace304Hit: false },
      expectedMetric: 'mattersWorkspace304Hit',
    },
    {
      name: 'slow matters workspace revalidation',
      patch: { mattersWorkspaceRevalidateP95Ms: 48 },
      expectedMetric: 'mattersWorkspaceRevalidateP95Ms',
    },
    {
      name: 'excessive localStorage setItem writes while typing',
      patch: { typingSetItemCalls: 90 },
      expectedMetric: 'typingSetItemCalls',
    },
    {
      name: 'laggy keystroke P95',
      patch: { typingKeystrokeP95Ms: 65 },
      expectedMetric: 'typingKeystrokeP95Ms',
    },
    {
      name: 'dropped typed characters',
      patch: { typingDroppedChars: 3 },
      expectedMetric: 'typingDroppedChars',
    },
    {
      name: 'world snapshot HTTP 500',
      patch: { worldSnapshotStatus: 500, worldSnapshotError: 'cursor > 500 failed' },
      expectedMetric: 'worldSnapshotStatus',
    },
    {
      name: 'world silent >500 read-cursor degradation (cursor miss)',
      patch: { worldReadCursorHit: false },
      expectedMetric: 'worldReadCursorHit',
    },
    {
      name: 'world silent >500 read-cursor degradation (stderr degraded log)',
      patch: { worldReadCursorDegraded: true },
      expectedMetric: 'worldReadCursorDegraded',
    },
  ];

  for (const tc of failingCases) {
    const res = evaluateSloReport({ ...healthy, ...tc.patch }, STRICT_SLO_THRESHOLDS);
    assert.equal(res.passed, false, `Expected strict SLO failure for: ${tc.name}`);
    assert.ok(
      res.violations.some((v) => v.metric === tc.expectedMetric),
      `Expected violation metric ${tc.expectedMetric} for ${tc.name}, got ${JSON.stringify(res.violations)}`,
    );
  }
});

test(
  'Release Confidence Layer 2: heavy-scale synthesizer (2,000 sessions / 1,000 delegations / 50x10KB drafts) + steady-state & typing SLO benchmark',
  { timeout: 180_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-rc-scale-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const seed = await seedHeavyScaleWorkspace({
      workDir,
      repoRoot,
      preset: 'heavy',
    });

    assert.equal(seed.stats.sessionCount, 2000);
    assert.equal(seed.stats.failedSessionCount, 50);
    assert.equal(seed.stats.matterCount, 30);
    assert.equal(seed.stats.bindingCount, 1000);
    assert.equal(seed.stats.delegationCount, 1000);
    assert.equal(seed.stats.draftCount, 50);
    assert.ok(
      seed.stats.elapsedMs < 5_000,
      `Heavy scale seeder took ${seed.stats.elapsedMs}ms (target <2s, CI safety bound <5s)`,
    );

    const daemon = await spawnIsolatedPierServe({
      repoRoot,
      stateDir: seed.stateDir,
      homeDir: seed.homeDir,
      projectDir: seed.projectDir,
      runtimeConfig: seed.runtimeConfig,
      readyTimeoutMs: 45_000,
    });
    t.after(async () => {
      await daemon.stopGracefully(8_000).catch(() => undefined);
    });

    const authHeaders = { authorization: `Bearer ${daemon.token}` };
    let coreApi5xxCount = 0;

    // Wait until catalog has loaded all 2,000 synthetic sessions.
    let discoveredCount = 0;
    const coldSessionsDurations: number[] = [];
    await waitForCondition(
      async () => {
        const t0 = performance.now();
        const res = await fetch(`${daemon.baseUrl}/api/sessions`, { headers: authHeaders });
        const dt = performance.now() - t0;
        if (res.status >= 500) coreApi5xxCount += 1;
        if (!res.ok) return false;
        const body = (await res.json()) as { sessions?: unknown[] };
        discoveredCount = body.sessions?.length ?? 0;
        if (discoveredCount >= 2000) {
          coldSessionsDurations.push(dt);
          return true;
        }
        return false;
      },
      '2,000 synthetic sessions discovered',
      35_000,
      250,
    );

    // Prime detail observations for the 50 failed sessions (list() omits lastFailure, read() returns it)
    // so local_catalog stores initial lastFailure before the steady-state Observer cycles run.
    const primed = await primeFailedSessionDetails(
      daemon.baseUrl,
      daemon.token,
      seed.failedSessionPublicIds,
      10,
      seed.stateDir,
    );
    coreApi5xxCount += primed.error5xx;
    assert.equal(primed.primed, 50, 'All 50 failed sessions must be primed via detail read');

    // 1. Steady-state idle telemetry window (9s covers >= 2 full 4,000ms Observer cycles).
    const steady = await sampleSteadyState(daemon.pid, seed.stateDir, 9_000);

    // 2. Core API latency & payload probes.
    const hotSessionsDurations: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/sessions`, { headers: authHeaders });
      if (res.status >= 500) coreApi5xxCount += 1;
      assert.equal(res.status, 200);
      await res.arrayBuffer();
      hotSessionsDurations.push(performance.now() - t0);
    }

    const mattersInitialDurations: number[] = [];
    let workspaceEtag: string | null = null;
    let mattersWorkspaceBytes = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/matters/workspace`, { headers: authHeaders });
      if (res.status >= 500) coreApi5xxCount += 1;
      assert.equal(res.status, 200);
      const buf = await res.arrayBuffer();
      mattersInitialDurations.push(performance.now() - t0);
      mattersWorkspaceBytes = buf.byteLength;
      workspaceEtag = res.headers.get('etag');
    }

    const mattersRevalidateDurations: number[] = [];
    let mattersWorkspace304Hit = false;
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/matters/workspace`, {
        headers: {
          ...authHeaders,
          ...(workspaceEtag ? { 'if-none-match': workspaceEtag } : {}),
        },
      });
      if (res.status >= 500) coreApi5xxCount += 1;
      if (res.status === 304) {
        mattersWorkspace304Hit = true;
      } else {
        assert.equal(res.status, 200);
      }
      await res.arrayBuffer();
      mattersRevalidateDurations.push(performance.now() - t0);
    }

    // Seed a real read cursor on the lead session, then verify World snapshot honors it.
    const worldProbe = await probeWorldSnapshotWithReadCursor(
      daemon.baseUrl,
      daemon.token,
      seed.targetLongSessionPublicId,
      () => daemon.stderr() + daemon.stdout(),
    );
    if (worldProbe.had5xx) coreApi5xxCount += 1;

    // 3. Playwright typing responsiveness benchmark with 50x10KB pre-seeded drafts.
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'en-US',
    });
    t.after(() => context.close());

    await context.addInitScript(
      (draftEntries: Array<{ key: string; value: string }>) => {
        for (const entry of draftEntries) {
          window.localStorage.setItem(entry.key, entry.value);
        }
        const counters = { setItem: 0, key: 0, active: false, frameLatencies: [] as number[] };
        const origSetItem = Storage.prototype.setItem;
        const origKey = Storage.prototype.key;
        Storage.prototype.setItem = function patchedSetItem(k: string, v: string) {
          if (counters.active && this === window.localStorage) counters.setItem += 1;
          return origSetItem.call(this, k, v);
        };
        Storage.prototype.key = function patchedKey(index: number) {
          if (counters.active && this === window.localStorage) counters.key += 1;
          return origKey.call(this, index);
        };
        window.addEventListener(
          'keydown',
          () => {
            if (!counters.active) return;
            const started = performance.now();
            window.requestAnimationFrame(() => {
              counters.frameLatencies.push(performance.now() - started);
            });
          },
          true,
        );
        (window as unknown as { __rcTypingCounters: typeof counters }).__rcTypingCounters =
          counters;
      },
      seed.drafts.map((d) => ({ key: d.key, value: d.value })),
    );

    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(
      `${daemon.baseUrl}/#token=${encodeURIComponent(daemon.token)}&session=${encodeURIComponent(seed.targetLongSessionPublicId)}`,
      { waitUntil: 'domcontentloaded' },
    );
    const composerInput = page.getByTestId('reply-input');
    await composerInput.waitFor({ timeout: 25_000 });
    await composerInput.click();
    await new Promise((resolve) => setTimeout(resolve, 300));

    await page.evaluate(() => {
      const counters = (
        window as unknown as {
          __rcTypingCounters: {
            setItem: number;
            key: number;
            active: boolean;
            frameLatencies: number[];
          };
        }
      ).__rcTypingCounters;
      counters.setItem = 0;
      counters.key = 0;
      counters.frameLatencies.length = 0;
      counters.active = true;
    });

    const typedPayload =
      'Benchmark typing ninety characters smoothly under heavy scale with fifty ten-kilobyte drafts!';
    assert.ok(typedPayload.length >= 80 && typedPayload.length <= 100);

    for (const ch of typedPayload) {
      await page.keyboard.type(ch);
    }

    const typingStats = await page.evaluate(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      const counters = (
        window as unknown as {
          __rcTypingCounters: {
            setItem: number;
            key: number;
            active: boolean;
            frameLatencies: number[];
          };
        }
      ).__rcTypingCounters;
      counters.active = false;
      const text = document.querySelector('[data-testid="reply-input"]')?.textContent ?? '';
      return {
        setItem: counters.setItem,
        key: counters.key,
        text,
        frameLatencies: [...counters.frameLatencies],
      };
    });

    const typingDroppedChars = typingStats.text.includes(typedPayload)
      ? 0
      : Math.max(1, Math.abs(typedPayload.length - typingStats.text.length));

    assert.deepEqual(
      pageErrors,
      [],
      'Playwright typing benchmark must have zero uncaught pageerrors',
    );

    const metrics: SloMetrics = {
      idleCpuPercent: steady.idleCpuPercent,
      idleRcharMbPerSec: steady.idleRcharMbPerSec,
      rssMb: steady.rssMb,
      spuriousEventsDelta: steady.spuriousEventsDelta,
      coreApi5xxCount,
      sessionsColdP95Ms: computePercentile(coldSessionsDurations, 95),
      sessionsHotP95Ms: computePercentile(hotSessionsDurations, 95),
      mattersWorkspaceInitialP95Ms: computePercentile(mattersInitialDurations, 95),
      mattersWorkspaceRevalidateP95Ms: computePercentile(mattersRevalidateDurations, 95),
      mattersWorkspaceBytes,
      mattersWorkspaceEtagSupported: Boolean(workspaceEtag),
      mattersWorkspace304Hit,
      worldSnapshotStatus: worldProbe.status,
      worldSnapshotError: worldProbe.error,
      worldSnapshotMs: worldProbe.ms,
      worldReadCursorHit: worldProbe.readCursorHit,
      worldReadCursorDegraded: worldProbe.readCursorDegraded,
      typingSetItemCalls: typingStats.setItem,
      typingKeyCalls: typingStats.key,
      typingKeystrokeP95Ms: computePercentile(typingStats.frameLatencies, 95),
      typingDroppedChars,
    };

    const strictMode = process.env.PIER_STRICT_SLO === '1';
    const thresholds = strictMode ? STRICT_SLO_THRESHOLDS : BASELINE_SANITY_THRESHOLDS;
    const evaluation = evaluateSloReport(metrics, thresholds);

    console.log(
      '[release-confidence:scale-metrics]',
      JSON.stringify(
        {
          seed: seed.stats,
          discoveredSessions: discoveredCount,
          daemonStartupMs: daemon.startupMs,
          metrics,
          evaluation,
        },
        null,
        2,
      ),
    );

    const pid = daemon.pid;
    await daemon.stopGracefully(10_000);
    assert.equal(isPidAlive(pid), false, 'scale benchmark daemon must exit cleanly');

    assert.equal(
      evaluation.passed,
      true,
      `${evaluation.summary}\n${evaluation.violations.map((v) => `- ${v.message}`).join('\n')}`,
    );
  },
);
