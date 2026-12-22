import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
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
  checkForUpdates,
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
  assert.equal(initial.checkIntervalMin, 30);
  assert.equal(initial.idleGraceSec, 120);
  assert.equal(initial.includeExtensions, true);
  assert.equal(initial.phase, 'idle');
  assert.deepEqual(initial.skippedVersions, []);

  const updated = patchAutoUpdateConfig(dir, {
    enabled: true,
    checkIntervalMin: 45,
    idleGraceSec: 180,
    includeExtensions: false,
  });
  assert.equal(updated.enabled, true);
  assert.equal(updated.checkIntervalMin, 45);
  assert.equal(updated.idleGraceSec, 180);
  assert.equal(updated.includeExtensions, false);

  if (process.platform !== 'win32') {
    const mode = statSync(autoUpdateConfigFile(dir)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  assert.throws(() => patchAutoUpdateConfig(dir, { checkIntervalMin: 5 }));
  assert.throws(() => patchAutoUpdateConfig(dir, { idleGraceSec: 10 }));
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

  patchAutoUpdateConfig(dir, { enabled: true, checkIntervalMin: 30, idleGraceSec: 120 });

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

  // Non-admin receives 403 on all 4 routes
  for (const [method, path] of [
    ['GET', '/api/system/auto-update'],
    ['PATCH', '/api/system/auto-update'],
    ['POST', '/api/system/auto-update/check'],
    ['POST', '/api/system/auto-update/apply'],
  ] as const) {
    const hasBody = method === 'PATCH' || path.endsWith('/apply');
    const res = await fetch(baseUrl + path, {
      method,
      headers: { ...userHeaders, ...(hasBody ? { 'content-type': 'application/json' } : {}) },
      ...(method === 'PATCH' ? { body: JSON.stringify({ enabled: true }) } : {}),
      ...(path.endsWith('/apply') ? { body: JSON.stringify({}) } : {}),
    });
    assert.equal(res.status, 403, `${method} ${path} must reject non-admin`);
  }

  // Admin PATCH enable
  const patchRes = await fetch(baseUrl + '/api/system/auto-update', {
    method: 'PATCH',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, checkIntervalMin: 20 }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { enabled: boolean; checkIntervalMin: number };
  assert.equal(patched.enabled, true);
  assert.equal(patched.checkIntervalMin, 20);

  // Admin POST check
  const checkRes = await fetch(baseUrl + '/api/system/auto-update/check', {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(checkRes.status, 200);
  const checked = (await checkRes.json()) as { hasUpdate: boolean; lastKnownLatest: string };
  assert.equal(checked.hasUpdate, true);
  assert.equal(checked.lastKnownLatest, '0.16.13');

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

  // Second concurrent apply hits workspaceRestart lock guard -> 409
  const dupRes = await fetch(baseUrl + '/api/system/auto-update/apply', {
    method: 'POST',
    headers: { ...adminHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(dupRes.status, 409);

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
    '--interval',
    '45',
    '--idle-sec',
    '180',
    '--no-extensions',
  ]);
  const enabledCli = outputs.at(-1) as {
    enabled: boolean;
    checkIntervalMin: number;
    idleGraceSec: number;
    includeExtensions: boolean;
  };
  assert.equal(enabledCli.enabled, true);
  assert.equal(enabledCli.checkIntervalMin, 45);
  assert.equal(enabledCli.idleGraceSec, 180);
  assert.equal(enabledCli.includeExtensions, false);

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
