import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Session } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { withDaemonControl } from '../apps/daemon/src/daemon-control.ts';
import { saveUpgrade } from '../apps/daemon/src/upgrade-state.ts';
import {
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  autoUpdateConfigFile,
  evaluateAutoUpdateEligibility,
  isLocalGitSourceWorkspace,
  patchAutoUpdateConfig,
  readAutoUpdateState,
  reconcilePostRestartUpgradeState,
  writeAutoUpdateState,
} from '../apps/daemon/src/auto-update-config.ts';
import {
  assertSafeRegistryUrl,
  assertSafeRegistryUrlResolved,
  checkForUpdates,
  fetchLatestRegistryVersion,
  isSafeAutoUpdateVersion,
  parseStableSemver,
} from '../apps/daemon/src/auto-update-checker.ts';
import { upgradePendingExtensions } from '../apps/daemon/src/auto-update-extensions.ts';
import {
  createAutoUpdateScheduler,
  isDaemonIdleForUpdate,
  type AutoUpdateApplyPlan,
} from '../apps/daemon/src/auto-update-scheduler.ts';
import { createAutoUpdateProgram } from '../apps/daemon/src/cli-auto-update.ts';
import { upsertRuntimePackage } from '../apps/daemon/src/runtime-package-metadata.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { WebSocket: DaemonWebSocket } = daemonRequire('ws') as {
  WebSocket: new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => {
    once(event: string, listener: (...args: unknown[]) => void): void;
    close(): void;
  };
};

function fakeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    nativeId: 'native-1',
    agent: 'codex',
    title: 'Test Session',
    cwd: '/tmp',
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
    ...overrides,
  };
}

test('auto-update config defaults, strict validation, and 0600 permissions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const initial = readAutoUpdateState(dir);
  assert.equal(initial.enabled, false);
  assert.equal(initial.mode, 'countdown');
  assert.equal(initial.countdownSec, 60);
  assert.equal(initial.scheduledApplyAt, null);
  assert.equal(initial.snoozedUntil, null);
  assert.equal(initial.checkIntervalMin, 30);
  assert.equal(initial.idleGraceSec, 120);
  assert.equal(initial.includeExtensions, true);
  assert.equal(initial.phase, 'idle');
  assert.deepEqual(initial.skippedVersions, []);

  // Legacy 0.16.15 auto-update.json without mode/countdownSec/scheduledApplyAt/snoozedUntil loads seamlessly
  writeFileSync(
    autoUpdateConfigFile(dir),
    JSON.stringify({
      enabled: true,
      checkIntervalMin: 30,
      idleGraceSec: 120,
      includeExtensions: true,
      lastCheckedAt: null,
      lastKnownLatest: null,
      pendingExtensions: [],
      phase: 'idle',
      lastAttemptAt: null,
      lastUpgradedAt: null,
      lastUpgradedVersion: null,
      lastConsumedUpgradeKey: null,
      lastError: null,
      pausedUntil: null,
      skippedVersions: [],
    }),
  );
  const migrated = readAutoUpdateState(dir);
  assert.equal(migrated.enabled, true);
  assert.equal(migrated.mode, 'countdown');
  assert.equal(migrated.countdownSec, 60);
  assert.equal(migrated.scheduledApplyAt, null);
  assert.equal(migrated.snoozedUntil, null);

  const updated = patchAutoUpdateConfig(dir, {
    enabled: true,
    mode: 'idle',
    countdownSec: 90,
    checkIntervalMin: 45,
    idleGraceSec: 180,
    includeExtensions: false,
  });
  assert.equal(updated.enabled, true);
  assert.equal(updated.mode, 'idle');
  assert.equal(updated.countdownSec, 90);
  assert.equal(updated.checkIntervalMin, 45);
  assert.equal(updated.idleGraceSec, 180);
  assert.equal(updated.includeExtensions, false);

  if (process.platform !== 'win32') {
    const mode = statSync(autoUpdateConfigFile(dir)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  assert.throws(() => patchAutoUpdateConfig(dir, { checkIntervalMin: 5 }));
  assert.throws(() => patchAutoUpdateConfig(dir, { idleGraceSec: 10 }));
  assert.throws(() => patchAutoUpdateConfig(dir, { countdownSec: 10 }));
  assert.throws(() => patchAutoUpdateConfig(dir, { countdownSec: 601 }));
  assert.throws(() =>
    patchAutoUpdateConfig(dir, { enabled: true, extra: 1 } as unknown as { enabled: boolean }),
  );
});

test('auto-update eligibility guard blocks all four forbidden zones', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-elig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(
    dir,
    'global',
    'node_modules',
    '@ai-pier',
    'cli',
    'apps',
    'daemon',
    'src',
    'cli.js',
  );
  mkdirSync(join(dir, 'global', 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  const repoEntry = join(dir, 'repo', 'apps', 'daemon', 'src', 'cli.ts');
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
  mkdirSync(join(dir, 'repo', 'apps', 'daemon', 'src'), { recursive: true });
  writeFileSync(repoEntry, '// source\n');

  assert.equal(isLocalGitSourceWorkspace(repoEntry), true);
  assert.equal(isLocalGitSourceWorkspace(npmEntry), false);

  // 1. Not a managed daemon
  const notManaged = await evaluateAutoUpdateEligibility({
    stateDir: dir,
    env: {},
    selfRestart: { canSelfRestart: false },
  });
  assert.equal(notManaged.eligible, false);
  assert.equal(notManaged.ineligibleReason, 'not_managed_daemon');

  // 2. Local git source workspace
  const inRepo = await evaluateAutoUpdateEligibility({
    stateDir: dir,
    env: {},
    selfRestart: { canSelfRestart: true, entryScript: repoEntry },
  });
  assert.equal(inRepo.eligible, false);
  assert.equal(inRepo.ineligibleReason, 'git_source_workspace');

  // 3. External database mode (PIER_DATABASE_URL)
  const extDb = await evaluateAutoUpdateEligibility({
    stateDir: dir,
    env: { PIER_DATABASE_URL: 'postgres://user:pass@localhost:5432/pier' },
    selfRestart: { canSelfRestart: true, entryScript: npmEntry },
  });
  assert.equal(extDb.eligible, false);
  assert.equal(extDb.ineligibleReason, 'external_database_mode');

  // 4a. Interrupted upgrade in upgrade-state.json
  const now = new Date().toISOString();
  saveUpgrade(dir, {
    kind: 'upgrade',
    phase: 'installing',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: now,
    updatedAt: now,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: 12345,
  });
  const interrupted = await evaluateAutoUpdateEligibility({
    stateDir: dir,
    env: {},
    selfRestart: { canSelfRestart: true, entryScript: npmEntry },
  });
  assert.equal(interrupted.eligible, false);
  assert.equal(interrupted.ineligibleReason, 'interrupted_upgrade');

  // Clear interrupted state -> completed
  saveUpgrade(dir, {
    kind: 'upgrade',
    phase: 'completed',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: now,
    updatedAt: now,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: 12345,
  });

  // 4b. Control lock held
  await withDaemonControl(dir, async () => {
    const locked = await evaluateAutoUpdateEligibility({
      stateDir: dir,
      env: {},
      selfRestart: { canSelfRestart: true, entryScript: npmEntry },
    });
    assert.equal(locked.eligible, false);
    assert.equal(locked.ineligibleReason, 'control_lock_held');
  });

  // Eligible when all checks pass
  const ok = await evaluateAutoUpdateEligibility({
    stateDir: dir,
    env: {},
    selfRestart: { canSelfRestart: true, entryScript: npmEntry },
  });
  assert.equal(ok.eligible, true);
  assert.equal(ok.ineligibleReason, null);
});

test('strict SemVer guard forbids cross-major bumps, prereleases, and skipped versions', () => {
  assert.equal(parseStableSemver('0.16.13')?.patch, 13);
  assert.equal(parseStableSemver('0.16.13-rc.1'), null);
  assert.equal(parseStableSemver('1.0.0-alpha.0'), null);

  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.16.13'), true);
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.17.0'), true);
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.16.12'), false);
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.16.11'), false);
  // Cross-major forbidden
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '1.0.0'), false);
  assert.equal(isSafeAutoUpdateVersion('1.4.2', '2.0.0'), false);
  // Prerelease forbidden
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.16.13-beta.1'), false);
  // Skipped blacklist respected
  assert.equal(isSafeAutoUpdateVersion('0.16.12', '0.16.13', ['0.16.13']), false);
  assert.equal(
    isSafeAutoUpdateVersion(
      '0.5.4',
      '0.5.5',
      ['@example/plugin-demo@0.5.5'],
      '@example/plugin-demo',
    ),
    false,
  );
});

test('checker queries CLI + installed plugins & runtimes using recorded registries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-chk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Fixture plugin in plugins.json with custom registry & options
  const pluginPkgDir = join(
    dir,
    'plugin-packages',
    'install-abc',
    'node_modules',
    '@acme',
    'plugin-alpha',
  );
  mkdirSync(pluginPkgDir, { recursive: true });
  writeFileSync(
    join(pluginPkgDir, 'package.json'),
    JSON.stringify({ name: '@acme/plugin-alpha', version: '0.5.4', main: 'index.js' }),
  );
  writeFileSync(join(pluginPkgDir, 'index.js'), 'export default {};\n');
  writeFileSync(
    join(dir, 'plugins.json'),
    JSON.stringify([
      {
        id: 'alpha',
        module: join(pluginPkgDir, 'index.js'),
        source: '@acme/plugin-alpha',
        registry: 'https://registry.example.test/',
        options: { mode: 'safe' },
      },
    ]),
  );

  // Fixture runtime in runtimes.json + runtime-packages/metadata.json
  const rtPkgDir = join(dir, 'runtime-packages', 'node_modules', '@acme', 'runtime-beta');
  mkdirSync(rtPkgDir, { recursive: true });
  writeFileSync(
    join(rtPkgDir, 'package.json'),
    JSON.stringify({ name: '@acme/runtime-beta', version: '1.2.0', main: 'index.js' }),
  );
  writeFileSync(join(rtPkgDir, 'index.js'), 'export default {};\n');
  writeFileSync(
    join(dir, 'runtimes.json'),
    JSON.stringify([{ module: join(rtPkgDir, 'index.js'), options: { preset: 'custom' } }]),
  );
  await upsertRuntimePackage(dir, '@acme/runtime-beta', 'https://rt.example.test/');

  const requestedUrls: string[] = [];
  const fetchImpl = async (input: string | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes(encodeURIComponent('@ai-pier/cli'))) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { version: '0.16.13' };
        },
      };
    }
    if (url.startsWith('https://registry.example.test/')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { version: '0.5.6' };
        },
      };
    }
    if (url.startsWith('https://rt.example.test/')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { version: '1.3.0' };
        },
      };
    }
    return {
      ok: false,
      status: 404,
      async json() {
        return {};
      },
    };
  };

  const result = await checkForUpdates({
    stateDir: dir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: 'https://registry.npmjs.org/',
    fetchImpl,
  });

  assert.equal(result.cliUpdateAvailable, true);
  assert.equal(result.cliLatest, '0.16.13');
  assert.equal(result.pendingExtensions.length, 2);
  assert.deepEqual(
    result.pendingExtensions.map((e) => [
      e.kind,
      e.packageName,
      e.currentVersion,
      e.latestVersion,
      e.registry,
    ]),
    [
      ['plugin', '@acme/plugin-alpha', '0.5.4', '0.5.6', 'https://registry.example.test/'],
      ['runtime', '@acme/runtime-beta', '1.2.0', '1.3.0', 'https://rt.example.test/'],
    ],
  );
  assert.ok(requestedUrls.some((u) => u.startsWith('https://registry.example.test/')));
  assert.ok(requestedUrls.some((u) => u.startsWith('https://rt.example.test/')));
});

test('upgradePendingExtensions preserves recorded registry and --options for plugins and runtimes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pluginModule = join(
    dir,
    'plugin-packages',
    'install-1',
    'node_modules',
    '@acme',
    'plugin-a',
    'index.js',
  );
  mkdirSync(join(dir, 'plugin-packages', 'install-1', 'node_modules', '@acme', 'plugin-a'), {
    recursive: true,
  });
  writeFileSync(pluginModule, 'export default {};\n');
  writeFileSync(
    join(dir, 'plugins.json'),
    JSON.stringify([
      {
        id: 'plugin-a',
        module: pluginModule,
        source: '@acme/plugin-a',
        registry: 'https://custom-plugins.example.test/',
        options: { channel: 'team', retries: 3 },
      },
    ]),
  );

  const rtModule = join(
    dir,
    'runtime-packages',
    'node_modules',
    '@acme',
    'runtime-multi',
    'index.js',
  );
  mkdirSync(join(dir, 'runtime-packages', 'node_modules', '@acme', 'runtime-multi'), {
    recursive: true,
  });
  writeFileSync(rtModule, 'export default {};\n');
  writeFileSync(
    join(dir, 'runtimes.json'),
    JSON.stringify([
      { module: rtModule, options: { preset: 'one' } },
      { module: rtModule, options: { preset: 'two' } },
    ]),
  );
  await upsertRuntimePackage(dir, '@acme/runtime-multi', 'https://custom-rt.example.test/');

  const pluginCalls: Array<{ targets: readonly string[]; opts: Record<string, unknown> }> = [];
  const runtimeCalls: Array<{ targets: readonly string[]; opts: Record<string, unknown> }> = [];

  const outcomes = await upgradePendingExtensions(
    dir,
    [
      {
        kind: 'plugin',
        id: 'plugin-a',
        packageName: '@acme/plugin-a',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
        registry: 'https://custom-plugins.example.test/',
      },
      {
        kind: 'runtime',
        id: '@acme/runtime-multi',
        packageName: '@acme/runtime-multi',
        currentVersion: '1.0.0',
        latestVersion: '1.2.0',
        registry: 'https://custom-rt.example.test/',
      },
    ],
    {
      resolveDns: false,
      addPlugins: async (_state, targets, opts) => {
        pluginCalls.push({ targets, opts: (opts ?? {}) as Record<string, unknown> });
        return { file: join(dir, 'plugins.json'), added: [], restartRequired: true };
      },
      addRuntimes: async (_state, targets, opts) => {
        runtimeCalls.push({ targets, opts: (opts ?? {}) as Record<string, unknown> });
        return { file: join(dir, 'runtimes.json'), added: [], restartRequired: true };
      },
    },
  );

  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].preservedOptions, true);
  assert.equal(outcomes[1].preservedOptions, true);

  assert.equal(pluginCalls.length, 1);
  assert.deepEqual(pluginCalls[0].targets, ['@acme/plugin-a@1.1.0']);
  assert.equal(pluginCalls[0].opts.registry, 'https://custom-plugins.example.test/');
  assert.deepEqual(pluginCalls[0].opts.options, { channel: 'team', retries: 3 });

  assert.equal(runtimeCalls.length, 2);
  assert.deepEqual(runtimeCalls[0].targets, ['@acme/runtime-multi@1.2.0']);
  assert.equal(runtimeCalls[0].opts.upgrade, true);
  assert.equal(runtimeCalls[0].opts.registry, 'https://custom-rt.example.test/');
  assert.deepEqual(runtimeCalls[0].opts.options, { preset: 'one' });
  assert.equal(runtimeCalls[1].opts.upgrade, false);
  assert.deepEqual(runtimeCalls[1].opts.options, { preset: 'two' });
});

test('idle detection, deferred_busy, consecutive idleGraceSec, and rollback blacklist loop guard', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-sched-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  // Direct isDaemonIdleForUpdate checks
  assert.equal(
    (
      await isDaemonIdleForUpdate({
        listLocalSessions: async () => [fakeSession({ activity: { state: 'running' } })],
      })
    ).reason,
    'session_running',
  );
  assert.equal(
    (
      await isDaemonIdleForUpdate({
        listLocalSessions: async () => [
          fakeSession({
            activity: {
              state: 'idle',
              waiting: [{ id: 'w1', kind: 'subagent', label: 'Worker' }],
            },
          }),
        ],
      })
    ).reason,
    'session_waiting',
  );
  assert.equal(
    (
      await isDaemonIdleForUpdate({
        listLocalSessions: async () => [fakeSession()],
        hasActiveInteractions: () => true,
      })
    ).reason,
    'active_interactions',
  );
  assert.equal(
    (await isDaemonIdleForUpdate({ listLocalSessions: async () => [fakeSession()] })).idle,
    true,
  );

  // Scheduler flow: busy -> deferred_busy -> idle (< grace) -> activity resets -> idle (>= grace) -> apply
  let clock = Date.parse('2026-12-22T08:00:00.000Z');
  let sessions: Session[] = [fakeSession({ activity: { state: 'running' } })];
  const appliedPlans: AutoUpdateApplyPlan[] = [];

  patchAutoUpdateConfig(dir, {
    enabled: true,
    mode: 'idle',
    checkIntervalMin: 30,
    idleGraceSec: 120,
  });

  const scheduler = createAutoUpdateScheduler({
    stateDir: dir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => sessions,
    now: () => clock,
    random: () => 0.5,
    busyRetryMs: 60_000,
    initialDelayMs: 60_000,
    checkUpdatesImpl: async ({ skippedVersions = [] }) => {
      const allowed = isSafeAutoUpdateVersion(
        '0.16.12',
        '0.16.13',
        skippedVersions,
        '@ai-pier/cli',
      );
      return {
        checkedAt: new Date(clock).toISOString(),
        cliLatest: allowed ? '0.16.13' : null,
        cliUpdateAvailable: allowed,
        pendingExtensions: [],
        hasUpdate: allowed,
        errors: [],
      };
    },
    triggerUpgrade: async (plan) => {
      appliedPlans.push(plan);
    },
  });
  t.after(() => scheduler.close());

  // Tick 1: busy running session -> deferred_busy
  await scheduler.runCycleNow();
  assert.equal(readAutoUpdateState(dir).phase, 'deferred_busy');
  assert.equal(appliedPlans.length, 0);

  // Tick 2: becomes idle at t=60s -> starts grace window, does NOT apply yet
  clock += 60_000;
  sessions = [fakeSession({ activity: { state: 'idle' } })];
  await scheduler.runCycleNow();
  assert.equal(readAutoUpdateState(dir).phase, 'update_available');
  assert.equal(appliedPlans.length, 0);

  // Activity arrives at t=120s -> resets grace window!
  clock += 60_000;
  scheduler.notifyActivity();
  await scheduler.runCycleNow();
  assert.equal(appliedPlans.length, 0);

  // Still only 60s elapsed since reset -> does NOT apply
  clock += 60_000;
  await scheduler.runCycleNow();
  assert.equal(appliedPlans.length, 0);

  // Full 120s continuous idle elapsed -> applies upgrade!
  clock += 60_000;
  await scheduler.runCycleNow();
  assert.equal(appliedPlans.length, 1);
  assert.equal(appliedPlans[0].targetVersion, '0.16.13');

  // Simulate post-restart rollback recorded in upgrade-state.json
  clock += 10_000;
  const rollbackAt = new Date(clock).toISOString();
  saveUpgrade(dir, {
    kind: 'upgrade',
    phase: 'rolled_back',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: rollbackAt,
    updatedAt: rollbackAt,
    expectedReturnSec: 180,
    lastError: 'plugin diagnostics failed',
    rollbackVersion: '0.16.12',
    activePid: 4242,
  });

  const reconciled = reconcilePostRestartUpgradeState(dir, '0.16.12', clock);
  assert.equal(reconciled.phase, 'failed');
  assert.ok(reconciled.skippedVersions.includes('0.16.13'));
  assert.equal(Date.parse(reconciled.pausedUntil!), clock + AUTO_UPDATE_FAILURE_BACKOFF_MS);

  // Even after backoff expires, 0.16.13 stays blacklisted and is NEVER retried!
  clock += AUTO_UPDATE_FAILURE_BACKOFF_MS + 3_600_000;
  await scheduler.runCycleNow();
  assert.equal(appliedPlans.length, 1);
  assert.equal(readAutoUpdateState(dir).lastKnownLatest, null);
});

test('HTTP routes enforce admin auth, return 202 on apply, and CLI commands wire cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  const applied: AutoUpdateApplyPlan[] = [];
  const scheduler = createAutoUpdateScheduler({
    stateDir: dir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    checkUpdatesImpl: async () => ({
      checkedAt: new Date().toISOString(),
      cliLatest: '0.16.13',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async (plan) => {
      applied.push(plan);
    },
  });

  const journal = new SendJournal(dir);
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: scheduler,
    policy: {
      resolvePrincipal: async (req) => {
        const header = (req as { headers?: Record<string, string | undefined> }).headers
          ?.authorization;
        if (header === 'Bearer user-token') return { id: 'user-1', role: 'user' };
        return undefined;
      },
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const adminHeaders = { authorization: `Bearer ${journal.token}` };
  const userHeaders = { authorization: 'Bearer user-token' };

  // Non-admin receives 403 on all 5 routes
  for (const [method, path] of [
    ['GET', '/api/system/auto-update'],
    ['PATCH', '/api/system/auto-update'],
    ['POST', '/api/system/auto-update/check'],
    ['POST', '/api/system/auto-update/defer'],
    ['POST', '/api/system/auto-update/apply'],
  ] as const) {
    const hasBody = method === 'PATCH' || path.endsWith('/apply') || path.endsWith('/defer');
    const res = await fetch(baseUrl + path, {
      method,
      headers: { ...userHeaders, ...(hasBody ? { 'content-type': 'application/json' } : {}) },
      ...(method === 'PATCH' ? { body: JSON.stringify({ enabled: true }) } : {}),
      ...(path.endsWith('/apply') || path.endsWith('/defer') ? { body: JSON.stringify({}) } : {}),
    });
    assert.equal(res.status, 403, `${method} ${path} must reject non-admin`);
  }

  // Admin PATCH enable
  const patchRes = await fetch(baseUrl + '/api/system/auto-update', {
    method: 'PATCH',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, checkIntervalMin: 20, countdownSec: 45 }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as {
    enabled: boolean;
    mode: string;
    checkIntervalMin: number;
    countdownSec: number;
  };
  assert.equal(patched.enabled, true);
  assert.equal(patched.mode, 'countdown');
  assert.equal(patched.checkIntervalMin, 20);
  assert.equal(patched.countdownSec, 45);

  // Admin POST check
  const checkRes = await fetch(baseUrl + '/api/system/auto-update/check', {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(checkRes.status, 200);
  const checked = (await checkRes.json()) as { hasUpdate: boolean; lastKnownLatest: string };
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.lastKnownLatest, '0.16.13');

  // Admin POST defer validation (400 on out-of-range minutes or conflicting skipVersion+minutes)
  assert.equal(
    (
      await fetch(baseUrl + '/api/system/auto-update/defer', {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ minutes: 3 }),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(baseUrl + '/api/system/auto-update/defer', {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ minutes: 30, skipVersion: true }),
      })
    ).status,
    400,
  );
  // P1-6: unknown extra field strictly rejected with 400
  assert.equal(
    (
      await fetch(baseUrl + '/api/system/auto-update/defer', {
        method: 'POST',
        headers: { ...adminHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ minutes: 60, extra: true }),
      })
    ).status,
    400,
  );
  const deferRes = await fetch(baseUrl + '/api/system/auto-update/defer', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ minutes: 30 }),
  });
  assert.equal(deferRes.status, 200);
  const deferred = (await deferRes.json()) as {
    snoozedUntil: string | null;
    scheduledApplyAt: string | null;
  };
  assert.ok(deferred.snoozedUntil);
  assert.equal(deferred.scheduledApplyAt, null);

  // Admin POST apply -> 202 + expectedReturnSec
  const applyRes = await fetch(baseUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(applyRes.status, 202);
  const applyPayload = (await applyRes.json()) as {
    updating: boolean;
    expectedReturnSec: number;
    targetVersion: string;
  };
  assert.equal(applyPayload.updating, true);
  assert.equal(applyPayload.expectedReturnSec, 180);
  assert.equal(applyPayload.targetVersion, '0.16.13');

  // Second concurrent apply during installing (before restarting) hits 409 restart_in_progress
  const dupRes = await fetch(baseUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(dupRes.status, 409);
  assert.equal(
    ((await dupRes.json()) as { error?: { code?: string } }).error?.code,
    'restart_in_progress',
  );

  // Wait a tick for setImmediate trigger
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(applied.length, 1);
  assert.equal(applied[0].targetVersion, '0.16.13');

  // CLI unit test (offline mode)
  const offlineDir = await mkdtemp(join(tmpdir(), 'pier-au-cli-'));
  t.after(() => rm(offlineDir, { recursive: true, force: true }));
  const outputs: unknown[] = [];
  const program = createAutoUpdateProgram({
    config: { state: offlineDir, port: 59999 },
    cliVersion: '0.16.12',
    entryScript: npmEntry,
    client: () => ({
      requestJson: async () => {
        throw new Error('should not call online client when offline');
      },
    }),
    output: (value) => outputs.push(value),
    isReachable: async () => false,
  });

  await program.parseAsync([
    'node',
    'pier',
    'auto-update',
    'enable',
    '--mode',
    'countdown',
    '--countdown-sec',
    '45',
    '--interval',
    '45',
    '--idle-sec',
    '180',
    '--no-extensions',
  ]);
  const enabledCli = outputs.at(-1) as {
    enabled: boolean;
    mode: string;
    countdownSec: number;
    checkIntervalMin: number;
    idleGraceSec: number;
    includeExtensions: boolean;
  };
  assert.equal(enabledCli.enabled, true);
  assert.equal(enabledCli.mode, 'countdown');
  assert.equal(enabledCli.countdownSec, 45);
  assert.equal(enabledCli.checkIntervalMin, 45);
  assert.equal(enabledCli.idleGraceSec, 180);
  assert.equal(enabledCli.includeExtensions, false);

  // Offline defer --minutes and --skip
  writeAutoUpdateState(offlineDir, {
    ...readAutoUpdateState(offlineDir),
    lastKnownLatest: '0.16.13',
    phase: 'scheduled',
    scheduledApplyAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await program.parseAsync(['node', 'pier', 'auto-update', 'defer', '--minutes', '90']);
  const deferredCli = outputs.at(-1) as {
    phase: string;
    scheduledApplyAt: string | null;
    snoozedUntil: string | null;
  };
  assert.equal(deferredCli.phase, 'update_available');
  assert.equal(deferredCli.scheduledApplyAt, null);
  assert.ok(deferredCli.snoozedUntil);

  await program.parseAsync(['node', 'pier', 'auto-update', 'defer', '--skip']);
  const skippedCli = outputs.at(-1) as {
    phase: string;
    skippedVersions: string[];
    lastKnownLatest: string | null;
  };
  assert.equal(skippedCli.phase, 'idle');
  assert.ok(skippedCli.skippedVersions.includes('0.16.13'));
  assert.equal(skippedCli.lastKnownLatest, null);

  await assert.rejects(() =>
    program.parseAsync(['node', 'pier', 'auto-update', 'defer', '--minutes', '30', '--skip']),
  );

  await program.parseAsync(['node', 'pier', 'auto-update', 'disable']);
  assert.equal((outputs.at(-1) as { enabled: boolean }).enabled, false);

  await program.parseAsync(['node', 'pier', 'auto-update', 'status']);
  assert.equal((outputs.at(-1) as { currentVersion: string }).currentVersion, '0.16.12');

  // Keep writeAutoUpdateState imported/exercised with chmod sanity check
  writeAutoUpdateState(offlineDir, readAutoUpdateState(offlineDir));
  if (process.platform !== 'win32') {
    chmodSync(autoUpdateConfigFile(offlineDir), 0o600);
  }
});

test('R2 P0/P1/P2 regressions: delayed reconcile, SSRF, leading zeros, fault isolation, concurrent config, busy/backoff apply, 503 guard', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-r2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  // P2-3: SemVer leading zeros rejected
  assert.equal(parseStableSemver('01.2.3'), null);
  assert.equal(parseStableSemver('0.01.0'), null);
  assert.equal(parseStableSemver('0.1.02'), null);
  assert.equal(parseStableSemver('0.0.0')?.raw, '0.0.0');

  // P1-4: SSRF protection blocks metadata IPs, non-loopback HTTP, and cross-origin redirects
  assert.throws(() => assertSafeRegistryUrl('http://169.254.169.254/latest'));
  assert.throws(() => assertSafeRegistryUrl('https://169.254.169.254/'));
  assert.throws(() => assertSafeRegistryUrl('http://registry.example.test/'));
  assert.equal(assertSafeRegistryUrl('http://127.0.0.1:4873/'), 'http://127.0.0.1:4873/');
  assert.equal(assertSafeRegistryUrl('https://registry.npmjs.org/'), 'https://registry.npmjs.org/');
  await assert.rejects(
    () =>
      fetchLatestRegistryVersion('@ai-pier/cli', 'https://registry.example.test/', {
        fetchImpl: async () => ({
          ok: false,
          status: 302,
          headers: {
            get: (k) => (k.toLowerCase() === 'location' ? 'http://169.254.169.254/latest' : null),
          },
          json: async () => ({}),
        }),
      }),
    /Unsafe registry host rejected|cross-origin redirect rejected/,
  );

  // Docker Bug #1: legacy runtime under runtime-packages/node_modules without metadata.json is discovered
  const legacyDir = join(dir, 'legacy-rt');
  const legacyMod = join(
    legacyDir,
    'runtime-packages',
    'node_modules',
    '@acme',
    'rt-legacy',
    'index.js',
  );
  mkdirSync(join(legacyDir, 'runtime-packages', 'node_modules', '@acme', 'rt-legacy'), {
    recursive: true,
  });
  writeFileSync(
    join(legacyDir, 'runtime-packages', 'node_modules', '@acme', 'rt-legacy', 'package.json'),
    JSON.stringify({ name: '@acme/rt-legacy', version: '1.0.0', main: 'index.js' }),
  );
  writeFileSync(legacyMod, 'export default {};\n');
  writeFileSync(join(legacyDir, 'runtimes.json'), JSON.stringify([{ module: legacyMod }]));
  const legacyCheck = await checkForUpdates({
    stateDir: legacyDir,
    currentVersion: '0.16.12',
    includeExtensions: true,
    cliRegistry: 'https://registry.npmjs.org/',
    fetchImpl: async (input) => {
      const u = String(input);
      if (u.includes(encodeURIComponent('@acme/rt-legacy'))) {
        return { ok: true, status: 200, json: async () => ({ version: '1.1.0' }) };
      }
      return { ok: true, status: 200, json: async () => ({ version: '0.16.12' }) };
    },
  });
  assert.equal(legacyCheck.pendingExtensions.length, 1);
  assert.equal(legacyCheck.pendingExtensions[0].packageName, '@acme/rt-legacy');

  // P1-3: Single extension install failure is isolated without aborting remaining extensions
  const isoDir = join(dir, 'iso-ext');
  const p1Mod = join(isoDir, 'plugin-packages', 'i1', 'node_modules', '@acme', 'p1', 'index.js');
  const p2Mod = join(isoDir, 'plugin-packages', 'i2', 'node_modules', '@acme', 'p2', 'index.js');
  mkdirSync(join(isoDir, 'plugin-packages', 'i1', 'node_modules', '@acme', 'p1'), {
    recursive: true,
  });
  mkdirSync(join(isoDir, 'plugin-packages', 'i2', 'node_modules', '@acme', 'p2'), {
    recursive: true,
  });
  writeFileSync(p1Mod, '');
  writeFileSync(p2Mod, '');
  writeFileSync(
    join(isoDir, 'plugins.json'),
    JSON.stringify([
      { id: 'p1', module: p1Mod, source: '@acme/p1', registry: 'https://reg.example.test/' },
      { id: 'p2', module: p2Mod, source: '@acme/p2', registry: 'https://reg.example.test/' },
    ]),
  );
  const extRes = await upgradePendingExtensions(
    isoDir,
    [
      {
        kind: 'plugin',
        id: 'p1',
        packageName: '@acme/p1',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
      {
        kind: 'plugin',
        id: 'p2',
        packageName: '@acme/p2',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
    ],
    {
      resolveDns: false,
      addPlugins: async (_state, targets) => {
        if (targets[0].startsWith('@acme/p1@')) throw new Error('broken tarball');
        return { file: join(isoDir, 'plugins.json'), added: [], restartRequired: true };
      },
    },
  );
  assert.equal(extRes[0].upgraded, false);
  assert.match(extRes[0].error ?? '', /broken tarball/);
  assert.equal(extRes[1].upgraded, true);

  // P0-1: Delayed rolled_back written AFTER start() is reconciled by post-restart timer & getStatus()
  const rbDir = join(dir, 'delayed-rb');
  mkdirSync(rbDir, { recursive: true });
  const now = Date.now();
  const startedIso = new Date(now).toISOString();
  saveUpgrade(rbDir, {
    kind: 'upgrade',
    phase: 'rolling_back',
    fromVersion: '0.16.13',
    targetVersion: '0.16.14',
    startedAt: startedIso,
    updatedAt: startedIso,
    expectedReturnSec: 180,
    lastError: 'startup failed',
    rollbackVersion: '0.16.13',
    activePid: null,
  });
  patchAutoUpdateConfig(rbDir, { enabled: true });

  let appliedDelayed = 0;
  const delayedSched = createAutoUpdateScheduler({
    stateDir: rbDir,
    currentVersion: '0.16.13',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    postRestartReconcileDelayMs: 40,
    initialDelayMs: 60_000,
    triggerUpgrade: async () => {
      appliedDelayed += 1;
    },
  });
  t.after(() => delayedSched.close());
  delayedSched.start();

  // While upgrade-state is still rolling_back, runCycleNow must NOT launch a new upgrade
  await delayedSched.runCycleNow();
  assert.equal(appliedDelayed, 0);

  // Simulate upgrade-guard writing terminal rolled_back 15ms AFTER start()
  saveUpgrade(rbDir, {
    kind: 'upgrade',
    phase: 'rolled_back',
    fromVersion: '0.16.13',
    targetVersion: '0.16.14',
    startedAt: startedIso,
    updatedAt: new Date(now + 2500).toISOString(),
    expectedReturnSec: 180,
    lastError: 'restarting: daemon startup failed',
    rollbackVersion: '0.16.13',
    activePid: 9999,
  });

  await new Promise((r) => setTimeout(r, 80));
  const reconciled = readAutoUpdateState(rbDir);
  assert.equal(reconciled.phase, 'failed');
  assert.ok(reconciled.skippedVersions.includes('0.16.14'));
  assert.ok(reconciled.pausedUntil);

  // P1-2: Disabling enabled/includeExtensions during async check is never overwritten by stale check
  const raceDir = join(dir, 'cfg-race');
  patchAutoUpdateConfig(raceDir, { enabled: true, includeExtensions: true });
  let releaseCheck!: () => void;
  const checkStarted = new Promise<void>((r) => {
    releaseCheck = r;
  });
  let finishCheck!: () => void;
  const holdCheck = new Promise<void>((r) => {
    finishCheck = r;
  });
  const raceSched = createAutoUpdateScheduler({
    stateDir: raceDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    checkUpdatesImpl: async () => {
      releaseCheck();
      await holdCheck;
      return {
        checkedAt: new Date().toISOString(),
        cliLatest: '0.16.13',
        cliUpdateAvailable: true,
        pendingExtensions: [
          {
            kind: 'plugin',
            id: 'p',
            packageName: '@acme/p',
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
          },
        ],
        hasUpdate: true,
        errors: [],
      };
    },
    triggerUpgrade: async () => {},
  });
  const pendingCheck = raceSched.checkNow();
  await checkStarted;
  await raceSched.updateConfig({ enabled: false, includeExtensions: false });
  finishCheck();
  const afterRace = await pendingCheck;
  assert.equal(afterRace.enabled, false);
  assert.equal(afterRace.includeExtensions, false);
  assert.deepEqual(afterRace.pendingExtensions, []);

  // P0-2 + P1-1: Activity during pre-handoff aborts cleanly & releases claim without failure/backoff (idle mode)
  const preDir = join(dir, 'pre-handoff');
  let preClock = Date.parse('2026-12-22T09:00:00.000Z');
  patchAutoUpdateConfig(preDir, { enabled: true, mode: 'idle', idleGraceSec: 60 });
  writeAutoUpdateState(preDir, {
    ...readAutoUpdateState(preDir),
    lastCheckedAt: new Date(preClock).toISOString(),
    lastKnownLatest: '0.16.13',
    phase: 'update_available',
  });
  let claimCount = 0;
  let releaseCount = 0;
  let preApplied = 0;
  const preSched = createAutoUpdateScheduler({
    stateDir: preDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    now: () => preClock,
    claimRestart: async () => {
      claimCount += 1;
      // Simulate activity arriving right during pre-handoff claim!
      preSched.notifyActivity();
      return { ok: true };
    },
    releaseRestartClaim: () => {
      releaseCount += 1;
    },
    triggerUpgrade: async () => {
      preApplied += 1;
    },
  });
  await preSched.runCycleNow();
  preClock += 65_000;
  await preSched.runCycleNow();
  assert.equal(claimCount, 1);
  assert.equal(releaseCount, 1);
  assert.equal(preApplied, 0);
  assert.equal(readAutoUpdateState(preDir).phase, 'deferred_busy');
  assert.equal(readAutoUpdateState(preDir).pausedUntil, null);

  // P1-5 & P2-3 & narrowed 503 guard: idle mode apply respects busy unless force:true;
  // installing phase keeps writes 200, restarting phase enforces 503 daemon_restarting_for_update!
  const httpDir = join(dir, 'http-r2');
  patchAutoUpdateConfig(httpDir, { mode: 'idle' });
  let busyFlag = true;
  let holdUpgradeResolve: (() => void) | undefined;
  const httpSched = createAutoUpdateScheduler({
    stateDir: httpDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () =>
      busyFlag ? [fakeSession({ activity: { state: 'running' } })] : [fakeSession()],
    checkUpdatesImpl: async () => ({
      checkedAt: new Date().toISOString(),
      cliLatest: '0.16.13',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async () =>
      new Promise<void>((r) => {
        holdUpgradeResolve = r;
      }),
  });
  const journal = new SendJournal(httpDir);
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: httpSched,
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    holdUpgradeResolve?.();
    await app.close();
  });
  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  // P2-3: invalid body on POST /check -> 400
  const badCheck = await fetch(baseUrl + '/api/system/auto-update/check', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ unexpected: true }),
  });
  assert.equal(badCheck.status, 400);

  // Seed update available
  assert.equal(
    (
      await fetch(baseUrl + '/api/system/auto-update/check', {
        method: 'POST',
        headers: adminHeaders,
      })
    ).status,
    200,
  );

  // P1-5: non-force apply while busy -> 409 daemon_busy
  const busyApply = await fetch(baseUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(busyApply.status, 409);
  const busyBody = (await busyApply.json()) as { error?: { code?: string } };
  assert.equal(busyBody.error?.code, 'daemon_busy');

  // Force apply -> 202. During preparing/installing writes MUST stay 200 (zero 15-30s outage)!
  const forceApply = await fetch(baseUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(forceApply.status, 202);
  await new Promise((r) => setTimeout(r, 30));

  const installAt = new Date().toISOString();
  saveUpgrade(httpDir, {
    kind: 'upgrade',
    phase: 'installing',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: installAt,
    updatedAt: installAt,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: process.pid,
  });
  assert.equal(
    (
      await fetch(baseUrl + '/api/devices/maintenance', {
        method: 'POST',
        headers: adminHeaders,
      })
    ).status,
    200,
  );
  const writeDuringInstall = await fetch(baseUrl + '/api/workspace/permission-default', {
    method: 'PUT',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultDispatchPermissionMode: 'auto' }),
  });
  assert.equal(writeDuringInstall.status, 200);

  // Entering restarting phase narrows 503 freeze exclusively to the 1-2s process switch!
  saveUpgrade(httpDir, {
    kind: 'upgrade',
    phase: 'restarting',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: installAt,
    updatedAt: new Date().toISOString(),
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: process.pid,
  });
  assert.equal(
    (
      await fetch(baseUrl + '/api/devices/maintenance', {
        method: 'POST',
        headers: adminHeaders,
      })
    ).status,
    200,
  );
  const writeDuringRestart = await fetch(baseUrl + '/api/workspace/permission-default', {
    method: 'PUT',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultDispatchPermissionMode: 'auto' }),
  });
  assert.equal(writeDuringRestart.status, 503);
  const wBody = (await writeDuringRestart.json()) as { error?: { code?: string } };
  assert.equal(wBody.error?.code, 'daemon_restarting_for_update');
  busyFlag = false;
});

test('R3 final 6 guards: exact-once reconcile, SSE/WS 503 freeze, disable post-claim abort, DNS metadata SSRF, non-force apply busy abort', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-r3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  // 1. P0-1: Transient failure (not blacklisted) is consumed exactly once; repeated getStatus() + checkNow() never extends pausedUntil
  const onceDir = join(dir, 'exact-once');
  mkdirSync(onceDir, { recursive: true });
  const failTime = Date.parse('2026-12-22T10:00:00.000Z');
  const failIso = new Date(failTime).toISOString();
  saveUpgrade(onceDir, {
    kind: 'upgrade',
    phase: 'failed',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: failIso,
    updatedAt: failIso,
    expectedReturnSec: 180,
    lastError: 'installing: ETIMEDOUT',
    rollbackVersion: null,
    activePid: 1111,
  });

  let clock = failTime + 60_000;
  const onceSched = createAutoUpdateScheduler({
    stateDir: onceDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    now: () => clock,
    checkUpdatesImpl: async () => ({
      checkedAt: new Date(clock).toISOString(),
      cliLatest: '0.16.13',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async () => {},
  });

  const st1 = await onceSched.getStatus();
  assert.equal(st1.phase, 'failed');
  assert.equal(st1.skippedVersions.length, 0);
  const expectedPaused = new Date(failTime + AUTO_UPDATE_FAILURE_BACKOFF_MS).toISOString();
  assert.equal(st1.pausedUntil, expectedPaused);
  assert.ok(st1.lastConsumedUpgradeKey);

  // Advance clock by 1 hour, run checkNow() (which changes phase to update_available), then call getStatus() again:
  // pausedUntil MUST NOT slide forward and upgrade-state.json MUST NOT be re-consumed!
  clock += 3_600_000;
  const checked = await onceSched.checkNow();
  assert.equal(checked.phase, 'update_available');
  assert.equal(checked.pausedUntil, expectedPaused);
  clock += 3_600_000;
  const st2 = await onceSched.getStatus();
  assert.equal(st2.phase, 'update_available');
  assert.equal(st2.pausedUntil, expectedPaused);

  // 2. P1-4: DNS resolution returning cloud metadata / link-local IPs is blocked across checker & extension installer
  for (const badIp of ['169.254.169.254', '::ffff:169.254.169.254', 'fe80::1', '0.0.0.0']) {
    await assert.rejects(
      () =>
        assertSafeRegistryUrlResolved('https://evil-rebind.example.test/', {
          lookupImpl: async () => [{ address: badIp, family: badIp.includes(':') ? 6 : 4 }],
        }),
      /Unsafe registry DNS resolution rejected/,
    );
  }
  await assert.rejects(
    () =>
      fetchLatestRegistryVersion('@ai-pier/cli', 'https://evil-rebind.example.test/', {
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
        fetchImpl: async () => {
          throw new Error('fetch should not be called after DNS SSRF block');
        },
      }),
    /Unsafe registry DNS resolution rejected/,
  );
  const extDnsDir = join(dir, 'ext-dns');
  const extMod = join(
    extDnsDir,
    'plugin-packages',
    'i1',
    'node_modules',
    '@acme',
    'dns',
    'index.js',
  );
  mkdirSync(join(extDnsDir, 'plugin-packages', 'i1', 'node_modules', '@acme', 'dns'), {
    recursive: true,
  });
  writeFileSync(extMod, '');
  writeFileSync(
    join(extDnsDir, 'plugins.json'),
    JSON.stringify([
      {
        id: 'dns',
        module: extMod,
        source: '@acme/dns',
        registry: 'https://evil-rebind.example.test/',
      },
    ]),
  );
  let addPlugCalled = false;
  const dnsExtRes = await upgradePendingExtensions(
    extDnsDir,
    [
      {
        kind: 'plugin',
        id: 'dns',
        packageName: '@acme/dns',
        currentVersion: '1.0.0',
        latestVersion: '1.1.0',
      },
    ],
    {
      lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      addPlugins: async () => {
        addPlugCalled = true;
        return { file: join(extDnsDir, 'plugins.json'), added: [], restartRequired: true };
      },
    },
  );
  assert.equal(addPlugCalled, false);
  assert.equal(dnsExtRes[0].upgraded, false);
  assert.match(dnsExtRes[0].error ?? '', /Unsafe registry DNS resolution rejected/);

  // 3. P1-2: Disabling master toggle during claimRestart() aborts stale plan and releases claim (idle mode)
  const disDir = join(dir, 'disable-post-claim');
  let disClock = Date.parse('2026-12-22T11:00:00.000Z');
  patchAutoUpdateConfig(disDir, { enabled: true, mode: 'idle', idleGraceSec: 60 });
  writeAutoUpdateState(disDir, {
    ...readAutoUpdateState(disDir),
    lastCheckedAt: new Date(disClock).toISOString(),
    lastKnownLatest: '0.16.13',
    phase: 'update_available',
  });
  let disReleased = 0;
  let disApplied = 0;
  const disSched = createAutoUpdateScheduler({
    stateDir: disDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    now: () => disClock,
    claimRestart: async () => {
      // User flips enabled: false while claimRestart is awaiting!
      patchAutoUpdateConfig(disDir, { enabled: false });
      return { ok: true };
    },
    releaseRestartClaim: () => {
      disReleased += 1;
    },
    triggerUpgrade: async () => {
      disApplied += 1;
    },
  });
  await disSched.runCycleNow();
  disClock += 65_000;
  await disSched.runCycleNow();
  assert.equal(disReleased, 1);
  assert.equal(disApplied, 0);

  // 4. P1-5 & P0-2: Non-force manual apply becoming busy after 202 aborts + releases claim (idle mode);
  //    once restarting phase begins, SSE (/api/events) AND plugin WS upgrade get 503!
  const srvDir = join(dir, 'srv-r3');
  patchAutoUpdateConfig(srvDir, { mode: 'idle' });
  let idlePollCount = 0;
  let srvTriggerCount = 0;
  let releaseHold: (() => void) | undefined;
  const srvSched = createAutoUpdateScheduler({
    stateDir: srvDir,
    currentVersion: '0.16.12',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => {
      idlePollCount += 1;
      // 1st check (during prepareApply before HTTP 202): idle;
      // 2nd check (inside setImmediate right before handoff): running!
      return idlePollCount === 1
        ? [fakeSession()]
        : [fakeSession({ activity: { state: 'running' } })];
    },
    checkUpdatesImpl: async () => ({
      checkedAt: new Date().toISOString(),
      cliLatest: '0.16.13',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async () => {
      srvTriggerCount += 1;
      await new Promise<void>((r) => {
        releaseHold = r;
      });
    },
  });
  const srvJournal = new SendJournal(srvDir);
  const srvApp = buildServer({
    service: new PierService([], () => true),
    journal: srvJournal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: srvSched,
    plugins: [
      {
        protocolVersion: 1,
        id: 'ws-guard',
        name: 'WS Guard',
        server(host) {
          host.registerWebSocket('/live', () => {});
        },
      },
    ],
  });
  const srvBase = await srvApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    releaseHold?.();
    await srvApp.close();
  });
  const auth = { authorization: `Bearer ${srvJournal.token}` };

  await fetch(srvBase + '/api/system/auto-update/check', { method: 'POST', headers: auth });

  // Non-force apply: idle at prepareApply (returns 202), then busy in setImmediate before handoff!
  const res202 = await fetch(srvBase + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(res202.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(idlePollCount, 2);
  assert.equal(
    srvTriggerCount,
    0,
    'Non-force apply must abort when daemon becomes busy before handoff',
  );
  assert.equal(readAutoUpdateState(srvDir).phase, 'deferred_busy');

  // Claim must have been released so force apply now succeeds!
  const force202 = await fetch(srvBase + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(force202.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(srvTriggerCount, 1);

  // Announce restarting phase via authoritative upgrade-state.json + /api/devices/maintenance
  const restartIso = new Date().toISOString();
  saveUpgrade(srvDir, {
    kind: 'upgrade',
    phase: 'restarting',
    fromVersion: '0.16.12',
    targetVersion: '0.16.13',
    startedAt: restartIso,
    updatedAt: restartIso,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: process.pid,
  });
  assert.equal(
    (await fetch(srvBase + '/api/devices/maintenance', { method: 'POST', headers: auth })).status,
    200,
  );

  // P0-2: During restarting freeze, SSE (/api/events) AND plugin WS upgrade MUST return 503!
  const sseBlocked = await fetch(srvBase + '/api/events', {
    headers: { ...auth, accept: 'text/event-stream' },
  });
  assert.equal(sseBlocked.status, 503);
  assert.equal(
    ((await sseBlocked.json()) as { error?: { code?: string } }).error?.code,
    'daemon_restarting_for_update',
  );

  const wsBlocked = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      srvBase + '/api/plugins/ws-guard/live',
      {
        method: 'GET',
        headers: {
          ...auth,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
  assert.equal(wsBlocked.status, 503);
  assert.equal(
    (JSON.parse(wsBlocked.body) as { error?: { code?: string } }).error?.code,
    'daemon_restarting_for_update',
  );

  // P0-2: Auto-update write/action routes are also frozen with 503 during restart handoff;
  // only read-only GET /api/system/auto-update and health probes remain reachable.
  const patchBlocked = await fetch(srvBase + '/api/system/auto-update', {
    method: 'PATCH',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(patchBlocked.status, 503);
  const checkBlocked = await fetch(srvBase + '/api/system/auto-update/check', {
    method: 'POST',
    headers: auth,
  });
  assert.equal(checkBlocked.status, 503);

  // Health & auto-update status remain reachable (200)
  assert.equal((await fetch(srvBase + '/api/access/password/status')).status, 200);
  assert.equal((await fetch(srvBase + '/api/system/auto-update', { headers: auth })).status, 200);

  // P1-5: isDaemonIdleForUpdate re-checks hasActiveInteractions() AFTER async listLocalSessions().
  let becameBusyDuringList = false;
  const raceIdle = await isDaemonIdleForUpdate({
    listLocalSessions: async () => {
      becameBusyDuringList = true;
      return [];
    },
    hasActiveInteractions: () => becameBusyDuringList,
  });
  assert.equal(raceIdle.idle, false);
  assert.equal(raceIdle.reason, 'active_interactions');
});

test('countdown mode: runs through busy sessions/WS, persists across restart, drains HTTP writes, and user defer/skip/disable always wins', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-cd-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  // 1. Busy running+waiting sessions & active WS interactions do NOT block countdown;
  //    scheduledApplyAt persists across a fresh scheduler instance (restart recovery without drift).
  const persistDir = join(dir, 'persist');
  let clock = Date.parse('2026-12-23T02:00:00.000Z');
  patchAutoUpdateConfig(persistDir, { enabled: true, mode: 'countdown', countdownSec: 60 });

  let latestVer = '0.16.16';
  const applied: AutoUpdateApplyPlan[] = [];
  let activeHttpWrite = false;
  let writeDrainPolls = 0;

  const makeScheduler = () =>
    createAutoUpdateScheduler({
      stateDir: persistDir,
      currentVersion: '0.16.15',
      getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
      isControlLockHeld: async () => false,
      listLocalSessions: async () => [
        fakeSession({
          activity: {
            state: 'running',
            waiting: [{ id: 'w1', kind: 'subagent', label: 'Worker' }],
          },
        }),
      ],
      hasActiveInteractions: () => true,
      hasActiveWrites: () => {
        if (!activeHttpWrite) return false;
        writeDrainPolls += 1;
        if (writeDrainPolls >= 2) activeHttpWrite = false;
        return activeHttpWrite;
      },
      writeDrainMaxMs: 500,
      writeDrainPollMs: 10,
      now: () => clock,
      random: () => 0.5,
      checkUpdatesImpl: async ({ skippedVersions = [] }) => {
        const ok = isSafeAutoUpdateVersion('0.16.15', latestVer, skippedVersions, '@ai-pier/cli');
        return {
          checkedAt: new Date(clock).toISOString(),
          cliLatest: ok ? latestVer : null,
          cliUpdateAvailable: ok,
          pendingExtensions: [],
          hasUpdate: ok,
          errors: [],
        };
      },
      triggerUpgrade: async (plan) => {
        applied.push(plan);
      },
    });

  const sched1 = makeScheduler();
  t.after(() => sched1.close());

  await sched1.runCycleNow();
  const scheduled = readAutoUpdateState(persistDir);
  assert.equal(scheduled.phase, 'scheduled');
  assert.equal(scheduled.scheduledApplyAt, new Date(clock + 60_000).toISOString());
  assert.equal(applied.length, 0);

  // Restart into a brand-new scheduler 30s later: MUST keep original scheduledApplyAt without drift!
  sched1.close();
  clock += 30_000;
  const sched2 = makeScheduler();
  t.after(() => sched2.close());
  await sched2.runCycleNow();
  assert.equal(readAutoUpdateState(persistDir).scheduledApplyAt, scheduled.scheduledApplyAt);
  assert.equal(applied.length, 0);

  // Advance past deadline with an in-flight HTTP write: drains HTTP write briefly then applies despite running session & WS!
  clock += 31_000;
  activeHttpWrite = true;
  await sched2.runCycleNow();
  assert.equal(writeDrainPolls >= 2, true);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].targetVersion, '0.16.16');

  // 2. Last-second user defer / skip / disable during claimRestart 100% wins and releases claim!
  for (const kind of ['snooze', 'skip', 'disable'] as const) {
    const raceDir = join(dir, `race-${kind}`);
    let raceClock = Date.parse('2026-12-23T03:00:00.000Z');
    patchAutoUpdateConfig(raceDir, { enabled: true, mode: 'countdown', countdownSec: 30 });
    writeAutoUpdateState(raceDir, {
      ...readAutoUpdateState(raceDir),
      lastCheckedAt: new Date(raceClock).toISOString(),
      lastKnownLatest: '0.16.16',
      phase: 'scheduled',
      scheduledApplyAt: new Date(raceClock - 1000).toISOString(),
    });
    let released = 0;
    let triggered = 0;
    const raceSched = createAutoUpdateScheduler({
      stateDir: raceDir,
      currentVersion: '0.16.15',
      getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
      isControlLockHeld: async () => false,
      listLocalSessions: async () => [],
      now: () => raceClock,
      claimRestart: async () => {
        if (kind === 'snooze') await raceSched.deferUpdate({ minutes: 60 });
        else if (kind === 'skip') await raceSched.deferUpdate({ skipVersion: true });
        else await raceSched.updateConfig({ enabled: false });
        return { ok: true };
      },
      releaseRestartClaim: () => {
        released += 1;
      },
      triggerUpgrade: async () => {
        triggered += 1;
      },
    });
    t.after(() => raceSched.close());
    await raceSched.runCycleNow();
    assert.equal(released, 1, `${kind} must release restart claim`);
    assert.equal(triggered, 0, `${kind} must abort upgrade`);
    assert.equal(readAutoUpdateState(raceDir).scheduledApplyAt, null);
  }

  // 3. Snooze expires and re-schedules; skip blocks 0.16.16 forever until 0.16.17 arrives!
  const snoozeDir = join(dir, 'snooze-skip');
  let sClock = Date.parse('2026-12-23T04:00:00.000Z');
  let remoteVer = '0.16.16';
  patchAutoUpdateConfig(snoozeDir, { enabled: true, mode: 'countdown', countdownSec: 60 });
  const snoozeSched = createAutoUpdateScheduler({
    stateDir: snoozeDir,
    currentVersion: '0.16.15',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    now: () => sClock,
    checkUpdatesImpl: async ({ skippedVersions = [] }) => {
      const ok = isSafeAutoUpdateVersion('0.16.15', remoteVer, skippedVersions, '@ai-pier/cli');
      return {
        checkedAt: new Date(sClock).toISOString(),
        cliLatest: ok ? remoteVer : null,
        cliUpdateAvailable: ok,
        pendingExtensions: [],
        hasUpdate: ok,
        errors: [],
      };
    },
    triggerUpgrade: async () => {},
  });
  t.after(() => snoozeSched.close());

  await snoozeSched.runCycleNow();
  assert.equal(readAutoUpdateState(snoozeDir).phase, 'scheduled');

  // Snooze 60 min -> cancels countdown
  const snoozed = await snoozeSched.deferUpdate({ minutes: 60 });
  assert.equal(snoozed.phase, 'update_available');
  assert.equal(snoozed.scheduledApplyAt, null);
  assert.ok(snoozed.snoozedUntil);

  // 30 min later -> still snoozed, no countdown
  sClock += 30 * 60_000;
  await snoozeSched.runCycleNow();
  assert.equal(readAutoUpdateState(snoozeDir).phase, 'update_available');
  assert.equal(readAutoUpdateState(snoozeDir).scheduledApplyAt, null);

  // 31 min later -> snooze expired, countdown re-scheduled automatically!
  sClock += 31 * 60_000;
  await snoozeSched.runCycleNow();
  assert.equal(readAutoUpdateState(snoozeDir).phase, 'scheduled');
  assert.ok(readAutoUpdateState(snoozeDir).scheduledApplyAt);

  // Skip 0.16.16 -> goes idle and stays skipped
  const skipped = await snoozeSched.deferUpdate({ skipVersion: true });
  assert.equal(skipped.phase, 'idle');
  assert.ok(skipped.skippedVersions.includes('0.16.16'));

  // Newer version 0.16.17 arrives -> automatically recovers and schedules countdown!
  sClock += 35 * 60_000;
  remoteVer = '0.16.17';
  await snoozeSched.runCycleNow();
  const recovered = readAutoUpdateState(snoozeDir);
  assert.equal(recovered.phase, 'scheduled');
  assert.equal(recovered.lastKnownLatest, '0.16.17');

  // 4. Countdown mode manual POST /apply succeeds without 409 daemon_busy even with running sessions,
  //    while online CLI `pier auto-update defer` hits POST /api/system/auto-update/defer cleanly.
  const onlineDir = join(dir, 'online-cd');
  let onlineApplied = 0;
  const onlineSched = createAutoUpdateScheduler({
    stateDir: onlineDir,
    currentVersion: '0.16.15',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [fakeSession({ activity: { state: 'running' } })],
    checkUpdatesImpl: async () => ({
      checkedAt: new Date().toISOString(),
      cliLatest: '0.16.16',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async () => {
      onlineApplied += 1;
    },
  });
  const onlineJournal = new SendJournal(onlineDir);
  const onlineApp = buildServer({
    service: new PierService([], () => true),
    journal: onlineJournal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: onlineSched,
  });
  const onlineUrl = await onlineApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => onlineApp.close());
  const onlineAuth = { authorization: `Bearer ${onlineJournal.token}` };

  await fetch(onlineUrl + '/api/system/auto-update/check', { method: 'POST', headers: onlineAuth });

  // Online CLI defer hits HTTP POST /api/system/auto-update/defer
  const cliOutputs: unknown[] = [];
  const onlineCli = createAutoUpdateProgram({
    config: { state: onlineDir, port: Number(new URL(onlineUrl).port) },
    cliVersion: '0.16.15',
    entryScript: npmEntry,
    client: () => ({
      requestJson: async (path, init) => {
        const res = await fetch(onlineUrl + path, {
          ...init,
          headers: { ...(init?.headers as Record<string, string> | undefined), ...onlineAuth },
        });
        assert.equal(res.status, 200);
        return res.json();
      },
    }),
    output: (val) => cliOutputs.push(val),
    isReachable: async () => true,
  });
  await onlineCli.parseAsync(['node', 'pier', 'auto-update', 'defer', '--minutes', '45']);
  assert.ok((cliOutputs.at(-1) as { snoozedUntil: string | null }).snoozedUntil);

  // Manual non-force apply in countdown mode succeeds (202) even with running session & clears snoozedUntil!
  const cdApplyRes = await fetch(onlineUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...onlineAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(cdApplyRes.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(onlineApplied, 1);
  assert.equal(readAutoUpdateState(onlineDir).snoozedUntil, null);
});

test('SSD R1 regressions: expired countdown re-arms, claim never leaks on throw, drain honors defer/disable, 503 clears on failure, active WS closes 1012', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-au-r1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const npmEntry = join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src', 'cli.js');
  mkdirSync(join(dir, 'node_modules', '@ai-pier', 'cli', 'apps', 'daemon', 'src'), {
    recursive: true,
  });
  writeFileSync(npmEntry, '// entry\n');

  // P0-1: Expired scheduledApplyAt on start() or after host sleep MUST re-arm a fresh full countdown (never 10ms surprise restart)
  const expDir = join(dir, 'expired-boot');
  let expClock = Date.parse('2026-12-23T06:00:00.000Z');
  patchAutoUpdateConfig(expDir, { enabled: true, mode: 'countdown', countdownSec: 60 });
  writeAutoUpdateState(expDir, {
    ...readAutoUpdateState(expDir),
    lastCheckedAt: new Date(expClock - 600_000).toISOString(),
    lastKnownLatest: '0.16.16',
    phase: 'scheduled',
    scheduledApplyAt: new Date(expClock - 300_000).toISOString(),
  });
  let expApplied = 0;
  const expSched = createAutoUpdateScheduler({
    stateDir: expDir,
    currentVersion: '0.16.15',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    now: () => expClock,
    triggerUpgrade: async () => {
      expApplied += 1;
    },
  });
  t.after(() => expSched.close());
  expSched.start();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(expApplied, 0, 'expired scheduledApplyAt on boot must not fire in 10ms');
  const rearmed = readAutoUpdateState(expDir);
  assert.equal(rearmed.phase, 'scheduled');
  assert.equal(rearmed.scheduledApplyAt, new Date(expClock + 60_000).toISOString());

  // Live sleep drift (> countdownSec overdue) also re-arms a fresh countdown instead of firing unannounced
  expClock += 180_000;
  await expSched.runCycleNow();
  assert.equal(
    expApplied,
    0,
    'host sleep overdue countdown must re-arm rather than surprise restart',
  );
  assert.equal(
    readAutoUpdateState(expDir).scheduledApplyAt,
    new Date(expClock + 60_000).toISOString(),
  );

  // P0-2: Auto countdown & idle trigger failures release claim (without runClaimedTrigger),
  //       and HTTP manual apply (force + non-force) never permanently leaks workspaceRestart claim!
  for (const mode of ['countdown', 'idle'] as const) {
    const leakDir = join(dir, `auto-leak-${mode}`);
    let lClock = Date.parse('2026-12-23T07:00:00.000Z');
    patchAutoUpdateConfig(leakDir, { enabled: true, mode, countdownSec: 30, idleGraceSec: 30 });
    writeAutoUpdateState(leakDir, {
      ...readAutoUpdateState(leakDir),
      lastCheckedAt: new Date(lClock).toISOString(),
      lastKnownLatest: '0.16.16',
      phase: mode === 'countdown' ? 'scheduled' : 'update_available',
      scheduledApplyAt: mode === 'countdown' ? new Date(lClock - 1000).toISOString() : null,
    });
    let claims = 0;
    let releases = 0;
    const leakSched = createAutoUpdateScheduler({
      stateDir: leakDir,
      currentVersion: '0.16.15',
      getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
      isControlLockHeld: async () => false,
      listLocalSessions: async () => [],
      now: () => lClock,
      claimRestart: async () => {
        claims += 1;
        return { ok: true };
      },
      releaseRestartClaim: () => {
        releases += 1;
      },
      triggerUpgrade: async () => {
        throw new Error('ETIMEDOUT transient network failure');
      },
    });
    t.after(() => leakSched.close());
    await leakSched.runCycleNow();
    if (mode === 'idle') {
      lClock += 35_000;
      await leakSched.runCycleNow();
    }
    assert.equal(claims, 1, `${mode} cycle must claim restart`);
    assert.equal(
      releases,
      1,
      `${mode} cycle must release restart claim when triggerUpgrade throws`,
    );
  }

  // HTTP end-to-end: failed manual apply (both non-force and force) releases workspaceRestart claim
  const httpLeakDir = join(dir, 'http-leak');
  let failNextUpgrade = true;
  let httpUpgradeCalls = 0;
  const httpLeakSched = createAutoUpdateScheduler({
    stateDir: httpLeakDir,
    currentVersion: '0.16.15',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    checkUpdatesImpl: async () => ({
      checkedAt: new Date().toISOString(),
      cliLatest: '0.16.16',
      cliUpdateAvailable: true,
      pendingExtensions: [],
      hasUpdate: true,
      errors: [],
    }),
    triggerUpgrade: async () => {
      httpUpgradeCalls += 1;
      if (failNextUpgrade) throw new Error('ETIMEDOUT spawn failed');
    },
  });
  const httpLeakJournal = new SendJournal(httpLeakDir);
  const httpLeakApp = buildServer({
    service: new PierService([], () => true),
    journal: httpLeakJournal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: httpLeakSched,
  });
  const httpLeakUrl = await httpLeakApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => httpLeakApp.close());
  const httpLeakAuth = { authorization: `Bearer ${httpLeakJournal.token}` };

  await fetch(httpLeakUrl + '/api/system/auto-update/check', {
    method: 'POST',
    headers: httpLeakAuth,
  });
  const firstFail = await fetch(httpLeakUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...httpLeakAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: false }),
  });
  assert.equal(firstFail.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(httpUpgradeCalls, 1);

  // Retry immediately with force: true -> MUST return 202 (NOT 409 restart_in_progress!)
  const secondFail = await fetch(httpLeakUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...httpLeakAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(secondFail.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(httpUpgradeCalls, 2);

  // Third retry succeeds once failure clears -> claim was cleanly released after force failure too!
  failNextUpgrade = false;
  const thirdOk = await fetch(httpLeakUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...httpLeakAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(thirdOk.status, 202);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(httpUpgradeCalls, 3);

  // P0-3 + P2-8: Manual apply during 5s writeDrain aborts cleanly & releases claim if user defers or disables
  for (const action of ['defer', 'disable', 'mode_switch'] as const) {
    const drainDir = join(dir, `drain-${action}`);
    patchAutoUpdateConfig(drainDir, { enabled: true, mode: 'countdown', countdownSec: 60 });
    writeAutoUpdateState(drainDir, {
      ...readAutoUpdateState(drainDir),
      lastCheckedAt: new Date().toISOString(),
      lastKnownLatest: '0.16.16',
      phase: 'scheduled',
      scheduledApplyAt: new Date(Date.now() + 40_000).toISOString(),
    });
    let writeInFlight = true;
    let drainTriggered = 0;
    let drainAborted = 0;
    const drainSched = createAutoUpdateScheduler({
      stateDir: drainDir,
      currentVersion: '0.16.15',
      getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
      isControlLockHeld: async () => false,
      listLocalSessions: async () => [],
      hasActiveWrites: () => writeInFlight,
      writeDrainMaxMs: 2000,
      writeDrainPollMs: 15,
      triggerUpgrade: async () => {
        drainTriggered += 1;
      },
    });
    t.after(() => drainSched.close());
    const prepared = await drainSched.prepareApply({
      force: false,
      onAborted: () => {
        drainAborted += 1;
      },
    });
    assert.equal(prepared.applied, true);
    const runPromise = prepared.trigger!();
    await new Promise((r) => setTimeout(r, 30));
    if (action === 'defer') await drainSched.deferUpdate({ minutes: 60 });
    else if (action === 'disable') await drainSched.updateConfig({ enabled: false });
    else await drainSched.updateConfig({ mode: 'idle' });
    writeInFlight = false;
    await runPromise;
    assert.equal(drainTriggered, 0, `manual apply during writeDrain must abort on ${action}`);
    assert.equal(drainAborted, 1, `manual apply abort must release claim once on ${action}`);
  }

  // P1-4 + P1-5: Active plugin WS stays open during installing, closes with 1012 on restarting,
  //              new WS upgrade gets 503, and failed/rolled_back clears 503 back to 200!
  const wsDir = join(dir, 'ws-1012');
  const wsSched = createAutoUpdateScheduler({
    stateDir: wsDir,
    currentVersion: '0.16.15',
    getSelfRestart: () => ({ canSelfRestart: true, entryScript: npmEntry }),
    isControlLockHeld: async () => false,
    listLocalSessions: async () => [],
    triggerUpgrade: async () => {},
  });
  const wsJournal = new SendJournal(wsDir);
  const wsApp = buildServer({
    service: new PierService([], () => true),
    journal: wsJournal,
    canSelfRestart: true,
    triggerRestart: async () => {},
    autoUpdateScheduler: wsSched,
    plugins: [
      {
        protocolVersion: 1,
        id: 'ws-live',
        name: 'WS Live',
        server(host) {
          host.registerWebSocket('/stream', () => {}, { requireTicket: false });
        },
      },
    ],
  });
  const wsBase = await wsApp.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => wsApp.close());
  const wsAuth = { authorization: `Bearer ${wsJournal.token}` };
  const startedAt = new Date().toISOString();

  // Announce installing -> HTTP write 200 and active plugin WS stays open
  saveUpgrade(wsDir, {
    kind: 'upgrade',
    phase: 'installing',
    fromVersion: '0.16.15',
    targetVersion: '0.16.16',
    startedAt,
    updatedAt: startedAt,
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: process.pid,
  });
  assert.equal(
    (await fetch(wsBase + '/api/devices/maintenance', { method: 'POST', headers: wsAuth })).status,
    200,
  );
  const wsClient = new DaemonWebSocket(
    wsBase.replace(/^http:/, 'ws:') + '/api/plugins/ws-live/stream',
    { headers: wsAuth },
  );
  t.after(() => wsClient.close());
  await new Promise<void>((resolve, reject) => {
    wsClient.once('open', () => resolve());
    wsClient.once('error', (err) => reject(err));
  });
  const closeEventPromise = new Promise<{ code: number; reason: string }>((resolve) => {
    wsClient.once('close', (code, reasonBuf) => {
      resolve({
        code: Number(code),
        reason: Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? ''),
      });
    });
  });

  // Announce restarting -> active WS receives 1012 + HTTP write returns 503
  saveUpgrade(wsDir, {
    kind: 'upgrade',
    phase: 'restarting',
    fromVersion: '0.16.15',
    targetVersion: '0.16.16',
    startedAt,
    updatedAt: new Date().toISOString(),
    expectedReturnSec: 180,
    lastError: null,
    rollbackVersion: null,
    activePid: process.pid,
  });
  assert.equal(
    (await fetch(wsBase + '/api/devices/maintenance', { method: 'POST', headers: wsAuth })).status,
    200,
  );
  const closedInfo = await closeEventPromise;
  assert.equal(closedInfo.code, 1012);
  assert.equal(closedInfo.reason, 'daemon_restarting_for_update');

  const frozenWrite = await fetch(wsBase + '/api/workspace/permission-default', {
    method: 'PUT',
    headers: { ...wsAuth, 'content-type': 'application/json' },
    body: JSON.stringify({ defaultDispatchPermissionMode: 'auto' }),
  });
  assert.equal(frozenWrite.status, 503);

  // P1-4: Announce failed (and rolled_back) -> 503 freeze clears immediately, HTTP writes return 200!
  for (const terminalPhase of ['failed', 'rolled_back'] as const) {
    saveUpgrade(wsDir, {
      kind: 'upgrade',
      phase: 'restarting',
      fromVersion: '0.16.15',
      targetVersion: '0.16.16',
      startedAt,
      updatedAt: new Date().toISOString(),
      expectedReturnSec: 180,
      lastError: null,
      rollbackVersion: null,
      activePid: process.pid,
    });
    await fetch(wsBase + '/api/devices/maintenance', { method: 'POST', headers: wsAuth });
    assert.equal(
      (
        await fetch(wsBase + '/api/workspace/permission-default', {
          method: 'PUT',
          headers: { ...wsAuth, 'content-type': 'application/json' },
          body: JSON.stringify({ defaultDispatchPermissionMode: 'auto' }),
        })
      ).status,
      503,
    );

    saveUpgrade(wsDir, {
      kind: 'upgrade',
      phase: terminalPhase,
      fromVersion: '0.16.15',
      targetVersion: '0.16.16',
      startedAt,
      updatedAt: new Date().toISOString(),
      expectedReturnSec: 180,
      lastError: 'installing: ETIMEDOUT',
      rollbackVersion: terminalPhase === 'rolled_back' ? '0.16.15' : null,
      activePid: process.pid,
    });
    assert.equal(
      (await fetch(wsBase + '/api/devices/maintenance', { method: 'POST', headers: wsAuth }))
        .status,
      200,
    );
    const recoveredWrite = await fetch(wsBase + '/api/workspace/permission-default', {
      method: 'PUT',
      headers: { ...wsAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ defaultDispatchPermissionMode: 'auto' }),
    });
    assert.equal(
      recoveredWrite.status,
      200,
      `503 freeze must clear immediately after ${terminalPhase}`,
    );
  }
});
