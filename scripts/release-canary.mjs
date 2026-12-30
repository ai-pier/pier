#!/usr/bin/env node
// Release Confidence Layer 3: Shadow Canary pre-release health check.
// Safely snapshots a read-only source state directory (or synthesizes heavy scale state)
// into a fresh mkdtemp workspace, boots an isolated `pier serve` on an ephemeral port,
// collects steady-state CPU/RSS/IO/API telemetry, cleans up all processes/files (including
// on SIGINT/SIGTERM), and prints a one-page Markdown + JSON health report.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  BASELINE_SANITY_THRESHOLDS,
  STRICT_SLO_THRESHOLDS,
  computePercentile,
  evaluateSloReport,
  formatCanaryHealthMarkdown,
} from './release-confidence/slo.ts';
import {
  buildAllOfficialPluginManifest,
  findFreePort,
  isPidAlive,
  primeFailedSessionDetails,
  probeWorldSnapshotWithReadCursor,
  sampleSteadyState,
  spawnIsolatedPierServe,
} from './release-confidence/process-harness.ts';
import { seedHeavyScaleWorkspace } from './release-confidence/scale-seeder.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Strict read-only whitelist: never copy credentials, tokens, locks, or sockets.
const READONLY_STATE_WHITELIST = [
  'matters.sqlite',
  'events.sqlite',
  'cron.sqlite',
  'usage.sqlite',
  'world/world.sqlite',
];

function parseCliArgs(argv) {
  const opts = {
    sourceState: undefined,
    synthetic: false,
    scale: 'heavy',
    durationSec: 20,
    port: 0,
    json: false,
    strictSlo: false,
    screenshotsDir: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--synthetic') {
      opts.synthetic = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--strict-slo') {
      opts.strictSlo = true;
    } else if (arg === '--source-state') {
      opts.sourceState = argv[++i];
    } else if (arg.startsWith('--source-state=')) {
      opts.sourceState = arg.slice('--source-state='.length);
    } else if (arg === '--scale') {
      opts.scale = argv[++i];
    } else if (arg.startsWith('--scale=')) {
      opts.scale = arg.slice('--scale='.length);
    } else if (arg === '--duration') {
      opts.durationSec = Number(argv[++i]);
    } else if (arg.startsWith('--duration=')) {
      opts.durationSec = Number(arg.slice('--duration='.length));
    } else if (arg === '--port') {
      opts.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
    } else if (arg === '--screenshots') {
      opts.screenshotsDir = argv[++i];
    } else if (arg.startsWith('--screenshots=')) {
      opts.screenshotsDir = arg.slice('--screenshots='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.synthetic && !opts.sourceState) {
    opts.synthetic = true;
  }
  if (opts.scale !== 'light' && opts.scale !== 'heavy') {
    throw new Error(`Invalid --scale "${opts.scale}": expected "light" or "heavy".`);
  }
  if (!Number.isFinite(opts.durationSec) || opts.durationSec < 1 || opts.durationSec > 600) {
    throw new Error(`Invalid --duration "${opts.durationSec}": expected 1..600 seconds.`);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error(`Invalid --port "${opts.port}": expected 0..65535.`);
  }
  if (opts.port === 4477) {
    throw new Error('Refusing to bind shadow canary on default host port 4477.');
  }
  return opts;
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/release-canary.mjs [options]',
      '',
      'Options:',
      '  --source-state <dir>   Copy whitelisted read-only SQLite snapshots from <dir>',
      '  --synthetic            Synthesize isolated heavy-scale state (default if no --source-state)',
      '  --scale <light|heavy>  Synthetic scale preset (default: heavy)',
      '  --duration <sec>       Steady-state sampling duration in seconds (default: 20)',
      '  --port <port>          Localhost port (default: random free port; 4477 forbidden)',
      '  --json                 Emit machine-readable JSON only',
      '  --strict-slo           Enforce strict release SLO thresholds (exit 1 on violation)',
      '  --screenshots <dir>    Capture desktop/mobile light & dark screenshots via Playwright',
    ].join('\n'),
  );
}

async function copyWhitelistedSourceState(sourceDir, targetStateDir) {
  const info = await stat(sourceDir);
  if (!info.isDirectory()) {
    throw new Error(`--source-state is not a directory: ${sourceDir}`);
  }
  await mkdir(targetStateDir, { recursive: true, mode: 0o700 });
  for (const rel of READONLY_STATE_WHITELIST) {
    const src = join(sourceDir, rel);
    if (!existsSync(src)) continue;
    const dst = join(targetStateDir, rel);
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    await copyFile(src, dst);
  }
  const pluginsManifest = buildAllOfficialPluginManifest(repoRoot);
  await writeFile(
    join(targetStateDir, 'plugins.json'),
    JSON.stringify(pluginsManifest, null, 2),
    'utf8',
  );
}

async function captureScreenshots(baseUrl, token, screenshotsDir) {
  await mkdir(screenshotsDir, { recursive: true });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const saved = [];
  const targets = [
    { name: 'desktop-light.png', viewport: { width: 1440, height: 900 }, theme: 'light' },
    { name: 'desktop-dark.png', viewport: { width: 1440, height: 900 }, theme: 'dark' },
    { name: 'mobile-390-light.png', viewport: { width: 390, height: 844 }, theme: 'light' },
    { name: 'mobile-390-dark.png', viewport: { width: 390, height: 844 }, theme: 'dark' },
  ];
  try {
    for (const target of targets) {
      const ctx = await browser.newContext({ viewport: target.viewport });
      await ctx.addInitScript((theme) => {
        window.localStorage.setItem('ai-pier.theme', theme);
      }, target.theme);
      const page = await ctx.newPage();
      await page.goto(`${baseUrl}/#token=${encodeURIComponent(token)}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.waitForFunction(
        (expected) => document.documentElement.dataset.theme === expected,
        target.theme,
        { timeout: 15_000 },
      );
      const outPath = join(screenshotsDir, target.name);
      await page.screenshot({ path: outPath, fullPage: false });
      saved.push(outPath);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  return saved;
}

async function runCanary() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return 0;
  }

  const workDir = await mkdtemp(join(tmpdir(), 'pier-shadow-canary-'));
  let daemon;
  let daemonPid = 0;
  let cleanupPromise;
  let signalReceived = false;

  const cleanupResources = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const activeDaemon = daemon;
      daemon = undefined;
      if (activeDaemon) {
        await activeDaemon.stopGracefully(5_000).catch(() => undefined);
      }
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    })();
    return cleanupPromise;
  };

  const onSignal = (signal) => {
    signalReceived = true;
    const code = signal === 'SIGINT' ? 130 : 143;
    void cleanupResources().finally(() => {
      process.exit(code);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    let stateDir = join(workDir, 'state');
    let homeDir = join(workDir, 'home');
    let projectDir = join(workDir, 'project');
    let runtimeConfig;
    let failedSessionPublicIds = [];
    let targetWorldSessionId;

    if (opts.synthetic) {
      const seed = await seedHeavyScaleWorkspace({
        workDir,
        repoRoot,
        preset: opts.scale,
      });
      stateDir = seed.stateDir;
      homeDir = seed.homeDir;
      projectDir = seed.projectDir;
      runtimeConfig = seed.runtimeConfig;
      failedSessionPublicIds = seed.failedSessionPublicIds;
      targetWorldSessionId = seed.targetLongSessionPublicId;
    } else {
      await Promise.all([
        mkdir(homeDir, { recursive: true }),
        mkdir(projectDir, { recursive: true }),
      ]);
      await copyWhitelistedSourceState(resolve(opts.sourceState), stateDir);
    }

    const port = opts.port > 0 ? opts.port : await findFreePort();
    daemon = await spawnIsolatedPierServe({
      repoRoot,
      stateDir,
      homeDir,
      projectDir,
      port,
      runtimeConfig,
      readyTimeoutMs: 45_000,
      onSpawned: (handle) => {
        daemon = handle;
        if (signalReceived) {
          void handle.stopGracefully(5_000).catch(() => undefined);
        }
      },
    });
    daemonPid = daemon.pid;
    const startupMs = daemon.startupMs;
    const authHeaders = { authorization: `Bearer ${daemon.token}` };
    let coreApi5xxCount = 0;

    // Cold sessions read
    const coldStart = performance.now();
    const coldRes = await fetch(`${daemon.baseUrl}/api/sessions`, { headers: authHeaders });
    if (coldRes.status >= 500) coreApi5xxCount += 1;
    const coldBody = coldRes.ok ? await coldRes.json() : { sessions: [] };
    const coldMs = Number((performance.now() - coldStart).toFixed(2));
    const sessionsList = Array.isArray(coldBody.sessions) ? coldBody.sessions : [];
    const sessionCount = sessionsList.length;
    if (
      !targetWorldSessionId &&
      sessionsList.length > 0 &&
      typeof sessionsList[0]?.id === 'string'
    ) {
      targetWorldSessionId = sessionsList[0].id;
    }

    // Prime failed session detail reads so local_catalog records initial lastFailure
    // before the steady-state Observer cycles run.
    if (failedSessionPublicIds.length > 0) {
      const primed = await primeFailedSessionDetails(
        daemon.baseUrl,
        daemon.token,
        failedSessionPublicIds,
        10,
        stateDir,
      );
      coreApi5xxCount += primed.error5xx;
    }

    // Steady-state sampling window
    const steady = await sampleSteadyState(daemon.pid, stateDir, opts.durationSec * 1000);

    // Hot sessions P95
    const hotDurations = [];
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/sessions`, { headers: authHeaders });
      if (res.status >= 500) coreApi5xxCount += 1;
      await res.arrayBuffer();
      hotDurations.push(performance.now() - t0);
    }

    // Matters workspace initial + ETag revalidation
    const mattersInitDurations = [];
    let workspaceEtag = null;
    let mattersWorkspaceBytes = 0;
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/matters/workspace`, { headers: authHeaders });
      if (res.status >= 500) coreApi5xxCount += 1;
      const buf = await res.arrayBuffer();
      mattersInitDurations.push(performance.now() - t0);
      mattersWorkspaceBytes = buf.byteLength;
      workspaceEtag = res.headers.get('etag');
    }

    const mattersRevalDurations = [];
    let mattersWorkspace304Hit = false;
    for (let i = 0; i < 4; i++) {
      const t0 = performance.now();
      const res = await fetch(`${daemon.baseUrl}/api/matters/workspace`, {
        headers: {
          ...authHeaders,
          ...(workspaceEtag ? { 'if-none-match': workspaceEtag } : {}),
        },
      });
      if (res.status >= 500) coreApi5xxCount += 1;
      if (res.status === 304) mattersWorkspace304Hit = true;
      await res.arrayBuffer();
      mattersRevalDurations.push(performance.now() - t0);
    }

    // World snapshot + read-cursor hit probe
    const worldProbe = await probeWorldSnapshotWithReadCursor(
      daemon.baseUrl,
      daemon.token,
      targetWorldSessionId,
      () => daemon.stderr() + daemon.stdout(),
    );
    if (worldProbe.had5xx) coreApi5xxCount += 1;

    const screenshots = opts.screenshotsDir
      ? await captureScreenshots(daemon.baseUrl, daemon.token, resolve(opts.screenshotsDir))
      : [];

    const stderrErrors = daemon.stderrErrorCount();
    const stopRes = await daemon.stopGracefully(10_000);
    daemon = undefined;

    const hotP95 = computePercentile(hotDurations, 95);
    const mattersInitP95 = computePercentile(mattersInitDurations, 95);
    const mattersRevalP95 = computePercentile(mattersRevalDurations, 95);

    // Reuse slo.ts evaluation for both baseline fail-closed 5xx checks and strict SLO checks.
    const sloEvaluation = evaluateSloReport(
      {
        idleCpuPercent: steady.idleCpuPercent,
        idleRcharMbPerSec: steady.idleRcharMbPerSec,
        rssMb: steady.rssMb,
        spuriousEventsDelta: steady.spuriousEventsDelta,
        coreApi5xxCount,
        sessionsColdP95Ms: coldMs,
        sessionsHotP95Ms: hotP95,
        mattersWorkspaceInitialP95Ms: mattersInitP95,
        mattersWorkspaceRevalidateP95Ms: mattersRevalP95,
        mattersWorkspaceBytes,
        mattersWorkspaceEtagSupported: Boolean(workspaceEtag),
        mattersWorkspace304Hit,
        worldSnapshotStatus: worldProbe.status,
        worldSnapshotError: worldProbe.error,
        worldSnapshotMs: worldProbe.ms,
        worldReadCursorHit: worldProbe.readCursorHit,
        worldReadCursorDegraded: worldProbe.readCursorDegraded,
        typingSetItemCalls: 0,
        typingKeyCalls: 0,
        typingKeystrokeP95Ms: 0,
        typingDroppedChars: 0,
      },
      opts.strictSlo ? STRICT_SLO_THRESHOLDS : BASELINE_SANITY_THRESHOLDS,
    );

    const violations = sloEvaluation.violations.map((v) => v.message);
    if (coldRes.status !== 200) {
      violations.push(`GET /api/sessions cold probe returned HTTP ${coldRes.status}`);
    }
    if (daemonPid > 0 && isPidAlive(daemonPid)) {
      violations.push(`Shadow daemon PID ${daemonPid} remained alive after shutdown`);
    }
    if (opts.strictSlo && stderrErrors > 0) {
      violations.push(`Daemon stderr recorded ${stderrErrors} error line(s)`);
    }

    const report = {
      verdict: violations.length === 0 ? 'PASS' : 'FAIL',
      mode: opts.synthetic ? 'synthetic' : 'source-state',
      strictSlo: opts.strictSlo,
      durationSec: opts.durationSec,
      port,
      startupMs,
      shutdownMs: stopRes.elapsedMs,
      stderrErrorCount: stderrErrors,
      steadyState: {
        idleCpuPercent: steady.idleCpuPercent,
        idleRcharMbPerSec: steady.idleRcharMbPerSec,
        rssMb: steady.rssMb,
        totalEventsDelta: steady.totalEventsDelta,
        spuriousEventsDelta: steady.spuriousEventsDelta,
      },
      api: {
        coreApi5xxCount,
        sessionsColdP95Ms: coldMs,
        sessionsHotP95Ms: hotP95,
        sessionCount,
        mattersWorkspaceInitialP95Ms: mattersInitP95,
        mattersWorkspaceRevalidateP95Ms: mattersRevalP95,
        mattersWorkspaceBytes,
        mattersWorkspace304Hit,
        worldSnapshotStatus: worldProbe.status,
        worldSnapshotMs: worldProbe.ms,
        worldSnapshotError: worldProbe.error,
        worldReadCursorHit: worldProbe.readCursorHit,
        worldReadCursorDegraded: worldProbe.readCursorDegraded,
      },
      screenshots,
      violations,
    };

    return { report, opts };
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanupResources();
  }
}

async function main() {
  const result = await runCanary();
  if (typeof result === 'number') {
    process.exitCode = result;
    return;
  }
  const { report, opts } = result;

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCanaryHealthMarkdown(report));
    console.log('\n```json\n' + JSON.stringify(report, null, 2) + '\n```');
  }

  process.exitCode = report.verdict === 'PASS' ? 0 : 1;
}

main().catch((err) => {
  console.error('[release-canary] Fatal error:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
