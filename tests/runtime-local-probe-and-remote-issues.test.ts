import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierService } from '../packages/core/src/service.ts';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { createRuntimeLocalProber } from '../apps/daemon/src/runtime-local-probe.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';
import { collectHubRemoteRuntimeIssues } from '../apps/daemon/src/runtime-remote-issues.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

async function createFakeBin(dir: string, name: string, script: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return file;
}

test('createRuntimeLocalProber detects ready, missing, incompatible CLIs, requires real agy-app markers (E2), and respects TTL/invalidate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-probe-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = join(root, 'bin');
  const agyHome = join(root, 'agy-home');
  await mkdir(binDir, { recursive: true });
  await mkdir(agyHome, { recursive: true });

  await createFakeBin(binDir, 'codex', '#!/bin/sh\necho "codex-cli 0.42.1"\n');
  await createFakeBin(binDir, 'claude', '#!/bin/sh\necho "broken" >&2\nexit 1\n');

  let clock = 1_000;
  const prober = createRuntimeLocalProber({
    env: { PATH: binDir, PIER_AGY_APP_HOME: agyHome },
    homedir: root,
    platform: 'linux',
    ttlMs: 30_000,
    now: () => clock,
  });

  const codex = await prober.probe('codex');
  assert.equal(codex?.status, 'ready');
  assert.equal(codex?.detectedVersion, '0.42.1');

  const claude = await prober.probe('claude');
  assert.equal(claude?.status, 'incompatible');

  const gemini = await prober.probe('gemini');
  assert.equal(gemini?.status, 'missing');

  // E2: an empty ~/.gemini/antigravity directory must NOT be classified as ready
  assert.equal((await prober.probe('agy-app'))?.status, 'missing');

  // Adding a genuine Antigravity marker (`brain`) makes it ready after invalidate
  await mkdir(join(agyHome, 'brain'), { recursive: true });
  prober.invalidate();
  assert.equal((await prober.probe('agy-app'))?.status, 'ready');

  // Cached within TTL even after marker removal
  await rm(join(agyHome, 'brain'), { recursive: true, force: true });
  assert.equal((await prober.probe('agy-app'))?.status, 'ready');

  // Expires after TTL -> missing again
  clock += 31_000;
  assert.equal((await prober.probe('agy-app'))?.status, 'missing');
});

test('P1-4: SIGTERM-ignoring CLI is force-killed with SIGKILL, temp dir is cleaned, in-flight probes deduplicate, and mkdtemp failure fails closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-probe-p14-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = join(root, 'bin');
  const tempRoot = join(root, 'probe-tmp');
  await mkdir(binDir, { recursive: true });
  await mkdir(tempRoot, { recursive: true });

  const pidFile = join(root, 'child.pid');
  const countFile = join(root, 'invocations.log');
  await createFakeBin(
    binDir,
    'codex',
    `#!/bin/sh\necho "$$" > "${pidFile}"\necho "hit" >> "${countFile}"\ntrap '' TERM\nsleep 30\n`,
  );

  const { mkdirSync } = await import('node:fs');
  let seq = 0;
  const proberReal = createRuntimeLocalProber({
    env: { PATH: `${binDir}:/usr/bin:/bin` },
    platform: 'linux',
    timeoutMs: 150,
    killGraceMs: 100,
    createIsolatedDir: () => {
      const dir = join(tempRoot, `iso-${++seq}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  });

  const startedAt = Date.now();
  // Concurrent calls for the same runtimeId deduplicate to a single child invocation.
  const [r1, r2] = await Promise.all([proberReal.probe('codex'), proberReal.probe('codex')]);
  const elapsed = Date.now() - startedAt;

  assert.equal(r1?.status, 'incompatible');
  assert.equal(r2?.status, 'incompatible');
  assert.ok(
    elapsed >= 200,
    `Expected child to actually hit timeout + SIGKILL grace, took ${elapsed}ms`,
  );
  assert.ok(elapsed < 4000, `Expected bounded SIGKILL reaping, took ${elapsed}ms`);

  // Verify single invocation (in-flight deduplication)
  const hits = (await readFile(countFile, 'utf8')).trim().split('\n').filter(Boolean);
  assert.equal(hits.length, 1);

  // Verify child process was actually reaped (no lingering zombie/sleep)
  const childPid = Number((await readFile(pidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `Expected child pid ${childPid} to be killed and reaped`);

  // Verify isolated temp directory was cleaned up completely
  assert.deepEqual(await readdir(tempRoot), []);

  // Verify mkdtemp failure fails closed (status: 'unknown', diagnostic logged, never falls back to shared tmpdir)
  const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const failClosedProber = createRuntimeLocalProber({
    env: { PATH: binDir },
    platform: 'linux',
    createIsolatedDir: () => {
      throw new Error('EACCES: cannot create temp dir');
    },
    onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
  });
  const unknownRes = await failClosedProber.probe('codex');
  assert.equal(unknownRes?.status, 'unknown');
  assert.equal(
    diagnostics.some((d) => d.event === 'mkdtemp_failed'),
    true,
  );
});

test('R2 P1-4: launcher exits immediately while SIGTERM-ignoring descendant holds stdout -> process group SIGKILL reaps descendant and unblocks RuntimeManagement', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-probe-descendant-'));
  const state = join(root, 'state');
  const binDir = join(root, 'bin');
  const tempRoot = join(root, 'probe-tmp');
  await mkdir(state, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await mkdir(tempRoot, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const descPidFile = join(root, 'descendant.pid');
  await createFakeBin(
    binDir,
    'codex',
    `#!/bin/sh\n(trap '' TERM; echo "$$" > "${descPidFile}"; sleep 30) &\nexit 0\n`,
  );

  const { mkdirSync } = await import('node:fs');
  let seq = 0;
  const prober = createRuntimeLocalProber({
    env: { PATH: `${binDir}:/usr/bin:/bin` },
    platform: 'linux',
    timeoutMs: 150,
    killGraceMs: 100,
    createIsolatedDir: () => {
      const dir = join(tempRoot, `iso-${++seq}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  });

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  const manage = await createRuntimeManagement({
    state,
    env,
    active: () => [],
    probeLocalEnvironment: (id) =>
      id === 'codex'
        ? prober.probe('codex')
        : Promise.resolve({
            status: 'missing',
            summary: 'Local CLI not detected',
            summaryZh: '未检测到本机 CLI',
          }),
  });

  const startedAt = Date.now();
  const [inv1, inv2] = await Promise.all([manage(), manage()]);
  const elapsed = Date.now() - startedAt;

  assert.equal(
    inv1.entries.find((e) => e.id === 'codex')?.localEnvironment?.status,
    'incompatible',
  );
  assert.equal(
    inv2.entries.find((e) => e.id === 'codex')?.localEnvironment?.status,
    'incompatible',
  );
  assert.ok(elapsed >= 200, `Expected timeout + SIGKILL grace, got ${elapsed}ms`);
  assert.ok(elapsed < 4000, `Expected bounded group SIGKILL + unblocked queue, took ${elapsed}ms`);

  const descPid = Number((await readFile(descPidFile, 'utf8')).trim());
  assert.ok(Number.isInteger(descPid) && descPid > 0);
  let descAlive = true;
  try {
    process.kill(descPid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') descAlive = false;
  }
  assert.equal(
    descAlive,
    false,
    `Expected descendant pid ${descPid} to be killed by group SIGKILL`,
  );
  assert.deepEqual(await readdir(tempRoot), []);
});

test('R3 P1-6: win32 taskkill ENOENT emits diagnostic instead of crashing daemon and keeps RuntimeManagement responsive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-probe-win32-enoent-'));
  const state = join(root, 'state');
  const binDir = join(root, 'bin');
  await mkdir(state, { recursive: true });
  await mkdir(binDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  await createFakeBin(binDir, 'codex.exe', `#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n`);

  const diagnostics: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const prober = createRuntimeLocalProber({
    env: { PATH: binDir, PATHEXT: '.exe' },
    platform: 'win32',
    timeoutMs: 100,
    killGraceMs: 80,
    onDiagnostic: (event, fields) => diagnostics.push({ event, fields }),
  });

  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  const manage = await createRuntimeManagement({
    state,
    env,
    active: () => [],
    probeLocalEnvironment: (id) =>
      id === 'codex'
        ? prober.probe('codex')
        : Promise.resolve({
            status: 'missing',
            summary: 'Local CLI not detected',
            summaryZh: '未检测到本机 CLI',
          }),
  });

  const first = await manage();
  prober.invalidate();
  const second = await manage();

  assert.equal(
    first.entries.find((e) => e.id === 'codex')?.localEnvironment?.status,
    'incompatible',
  );
  assert.equal(
    second.entries.find((e) => e.id === 'codex')?.localEnvironment?.status,
    'incompatible',
  );
  assert.equal(uncaught.length, 0, 'taskkill ENOENT must never leak as uncaughtException');
  if (process.platform !== 'win32') {
    assert.equal(
      diagnostics.some((d) => d.event === 'taskkill_failed'),
      true,
      'expected taskkill_failed diagnostic when taskkill is unavailable',
    );
  }
});

test('P1-3: cold start and SessionDirectory summary invalidation reliably surface remote device runtime issues from single Hub store source', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-p13-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Seed persisted remote device snapshot with traex issue, then close store to simulate cold start.
  const remoteId = randomUUID();
  {
    const seedStore = new DevicesStore(root, 'Hub-Cold');
    seedStore.enroll(remoteId, 'JGVF74XWF6', 'tok-remote');
    seedStore.snapshot(
      remoteId,
      [],
      [
        {
          agent: 'traex',
          code: 'traex_home_unconfirmed',
          message: 'Traex home directory not confirmed',
          severity: 'error',
        },
      ],
    );
    seedStore.close();
  }

  // Brand-new instance cold start: call GET /api/runtime-management immediately without directory.read()
  const store = new DevicesStore(root, 'Hub-Cold');
  const journal = new SendJournal(root);
  const hub = new DeviceHub(store);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;
  const runtimeManagement = await createRuntimeManagement({
    state: root,
    env,
    active: () => [],
    probeLocalEnvironment: async () => ({
      status: 'missing',
      summary: 'Local CLI not detected',
      summaryZh: '未检测到本机 CLI',
    }),
    remoteIssues: () => collectHubRemoteRuntimeIssues(hub),
  });
  const app = buildServer({
    service: new PierService([], () => true),
    journal,
    hub,
    runtimeManagement,
  });
  t.after(async () => {
    await app.close();
    journal.close();
    store.close();
  });

  const res = await app.inject({
    method: 'GET',
    url: '/api/runtime-management',
    headers: { authorization: `Bearer ${journal.token}` },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    entries: Array<{ id: string; issue?: unknown }>;
    remoteIssues?: Array<{ deviceId: string; deviceName: string; agent: string; code?: string }>;
  };
  assert.equal(body.remoteIssues?.length, 1);
  assert.equal(body.remoteIssues?.[0]?.deviceId, remoteId);
  assert.equal(body.remoteIssues?.[0]?.deviceName, 'JGVF74XWF6');
  assert.equal(body.remoteIssues?.[0]?.agent, 'traex');
  assert.equal(body.remoteIssues?.[0]?.code, 'traex_home_unconfirmed');
  assert.equal(
    body.entries.find((e) => e.id === 'traex')?.issue,
    undefined,
    'Remote issue must never pollute local runtime entries',
  );
});
