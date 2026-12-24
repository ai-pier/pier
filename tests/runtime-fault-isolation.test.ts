import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect as netConnect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import { agentIdPattern } from '../packages/core/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { QuotaStore } from '../apps/daemon/src/quota-store.ts';
import { loadRuntimesResilient, runtimeFailuresToIssues } from '../apps/daemon/src/runtime-load.ts';
import { loadRuntimes } from '../apps/daemon/src/runtimes.ts';
import { PierService } from '../packages/core/src/service.ts';

const execFileAsync = promisify(execFile);
const repoRoot = new URL('..', import.meta.url).pathname;
const cliPath = join(repoRoot, 'apps/daemon/src/cli.ts');

const healthyModule = `
export default {
  protocolVersion: 1,
  id: 'healthy-rt',
  label: 'Healthy Runtime',
  create({ options, peekQuotaScope }) {
    const profile = String(options && options.profile ? options.profile : 'healthy-profile');
    const session = { nativeId: 'ses_ok-1', title: 'Healthy session', cwd: profile, updatedAt: '2026-01-01T00:00:00Z' };
    return {
      source: profile,
      adapter: {
        agent: 'healthy-rt',
        async quotaScope() { return peekQuotaScope?.(profile, 'account-A'); },
        async list() { return [session]; },
        async lookup(id) { if (id !== session.nativeId) throw Object.assign(new Error('missing'), { code: 'session_not_found' }); return session; },
        async read() { return { session, access: { mode: 'reply' }, messages: [{ role: 'user', text: 'hello' }] }; },
        async send(id, text) { return { nativeId: id, clientMessageId: 'msg-1' }; },
      },
    };
  },
};
`;

const createThrowModule = `
export default {
  protocolVersion: 1,
  id: 'create-boom',
  label: 'Create Boom',
  create() { throw new Error('create exploded on purpose'); },
};
`;

const badExportModule = `
export default { protocolVersion: 99, id: 'bad-export', label: 'Bad Export' };
`;

const invalidAdapterModule = `
export default {
  protocolVersion: 1,
  id: 'validate-bad',
  label: 'Validate Bad',
  create() {
    return { source: 'validate-bad-source', adapter: { agent: 'validate-bad', async list() { return []; } } };
  },
};
`;

const doctorIssueModule = `
export default {
  protocolVersion: 1,
  id: 'doctor-issue',
  label: 'Doctor Issue',
  create() {
    return {
      source: 'doctor-issue',
      adapter: {
        agent: 'doctor-issue',
        async list(reportIssue) {
          if (process.env.DOCTOR_SCENARIO === 'error') {
            reportIssue({ code: 'source_timeout', message: 'doctor error issue', severity: 'error' });
          } else {
            reportIssue({ code: 'cli_not_installed', message: 'doctor warning issue', severity: 'warning' });
          }
          return [];
        },
        async lookup(id) {
          throw Object.assign(new Error('missing'), { code: 'session_not_found' });
        },
        async read() {
          return { session: null, access: { mode: 'reply' }, messages: [] };
        },
        async send(id) {
          return { nativeId: id, clientMessageId: 'msg-1' };
        },
      },
    };
  },
};
`;

async function writeFixture(root: string, name: string, source: string) {
  const path = join(root, name);
  await writeFile(path, source);
  return path;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('failed to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, timeoutMs = 25000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const reachable = await new Promise<boolean>((resolve) => {
      const socket = netConnect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.end();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (reachable) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('daemon did not listen on ' + port);
}

test('both runtime loaders scope peekQuotaScope to the runtime profile and forward the account', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-runtime-quota-'));
  const store = new QuotaStore(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const module = await writeFixture(root, 'healthy.mjs', healthyModule);
  await writeFile(
    join(root, 'runtimes.json'),
    JSON.stringify([{ module, options: { profile: root } }]),
  );
  const args = [
    root,
    {},
    () => {
      throw new Error('unexpected session MCP access');
    },
    undefined,
    store.scope.bind(store),
    store.peekVerifiedScope.bind(store),
  ] as const;
  const strict = await loadRuntimes(...args);
  const resilient = await loadRuntimesResilient(...args);
  assert.deepEqual(resilient.failures, []);
  const source = 'healthy-rt:' + root;
  const a = store.scope(source, 'account-A');
  for (const [binding] of [strict, resilient.bindings]) {
    assert.deepEqual(await binding.adapter.quotaScope?.(), a);
  }
  const b = store.scope(source, 'account-B');
  for (const [binding] of [strict, resilient.bindings]) {
    assert.equal(await binding.adapter.quotaScope?.(), undefined);
    assert.deepEqual(store.peekVerifiedScope(source, 'account-B'), b);
  }
});

test('resilient loading isolates import, identity, create and validate failures from a healthy runtime', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fault-load-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = new SendJournal(root);
  t.after(() => journal.close());

  const healthy = await writeFixture(root, 'healthy.mjs', healthyModule);
  const createBoom = await writeFixture(root, 'create-boom.mjs', createThrowModule);
  const badExport = await writeFixture(root, 'bad-export.mjs', badExportModule);
  const invalidAdapter = await writeFixture(root, 'invalid-adapter.mjs', invalidAdapterModule);
  const missing = join(root, 'missing-module.mjs');

  const config = join(root, 'runtimes.json');
  await writeFile(
    config,
    JSON.stringify([
      { module: healthy, options: { profile: root } },
      { module: createBoom },
      { module: missing },
      { module: badExport },
      { module: invalidAdapter },
    ]),
  );

  const provider = (identity: string) => journal.sessionMcp(identity, () => ({}));
  const { bindings, failures } = await loadRuntimesResilient(
    root,
    { PIER_RUNTIME_CONFIG: config },
    provider,
  );

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].adapter.agent, 'healthy-rt');
  assert.equal(failures.length, 4);

  const byStage = Object.fromEntries(failures.map((f) => [f.stage, f]));
  assert.ok(byStage.import);
  assert.ok(byStage.create);
  assert.ok(byStage.validate);

  const createFailure = failures.find((f) => f.id === 'create-boom');
  assert.ok(createFailure);
  assert.equal(createFailure.stage, 'create');
  assert.match(createFailure.error, /create exploded/);
  assert.ok(createFailure.hint.includes('pier runtime remove'));

  const missingFailure = failures.find((f) => f.module === missing);
  assert.ok(missingFailure);
  assert.equal(missingFailure.stage, 'import');
  assert.ok(missingFailure.error.length > 0);
  assert.ok(missingFailure.hint.length > 10);

  const exportFailure = failures.find((f) => f.module === badExport);
  assert.ok(exportFailure);
  assert.equal(exportFailure.stage, 'import');
  assert.equal(exportFailure.code, 'invalid_extension');

  const validateFailure = failures.find((f) => f.id === 'validate-bad');
  assert.ok(validateFailure);
  assert.equal(validateFailure.stage, 'validate');
  assert.equal(validateFailure.code, 'runtime_adapter_invalid');
  assert.match(validateFailure.error, /does not match its registration/);

  // Every failure maps to a wire-safe issue agent.
  const issues = runtimeFailuresToIssues(failures);
  assert.equal(issues.length, 4);
  for (const issue of issues) assert.match(issue.agent, agentIdPattern);
  assert.ok(issues.some((i) => i.agent === 'create-boom' && i.code === 'runtime_load_failed'));
});

test('duplicate identities become one isolated failure instead of aborting the load', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fault-dup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = new SendJournal(root);
  t.after(() => journal.close());
  const healthy = await writeFixture(root, 'healthy.mjs', healthyModule);
  const config = join(root, 'runtimes.json');
  await writeFile(config, JSON.stringify([{ module: healthy }, { module: healthy }]));

  const { bindings, failures } = await loadRuntimesResilient(
    root,
    { PIER_RUNTIME_CONFIG: config },
    (identity) => journal.sessionMcp(identity, () => ({})),
  );
  assert.equal(bindings.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].stage, 'identity');
  assert.equal(failures[0].code, 'runtime_duplicate');
  assert.match(failures[0].error, /Duplicate runtime extension: healthy-rt/);
});

test('invalid runtimes.json content still fails loudly while healthy runtime serves', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fault-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = new SendJournal(root);
  t.after(() => journal.close());
  const provider = (identity: string) => journal.sessionMcp(identity, () => ({}));

  const brokenJson = join(root, 'bad.json');
  await writeFile(brokenJson, '{not-json');
  await assert.rejects(loadRuntimesResilient(root, { PIER_RUNTIME_CONFIG: brokenJson }, provider));

  const relative = join(root, 'relative.json');
  await writeFile(relative, JSON.stringify([{ module: './relative.mjs' }]));
  await assert.rejects(
    loadRuntimesResilient(root, { PIER_RUNTIME_CONFIG: relative }, provider),
    /must be absolute/,
  );

  // The healthy binding still lists, reads and delivers through PierService.
  const healthy = await writeFixture(root, 'healthy.mjs', healthyModule);
  const config = join(root, 'runtimes.json');
  await writeFile(config, JSON.stringify([{ module: healthy, options: { profile: root } }]));
  const { bindings, failures } = await loadRuntimesResilient(
    root,
    { PIER_RUNTIME_CONFIG: config },
    provider,
  );
  assert.equal(failures.length, 0);
  const service = new PierService(bindings, () => true);
  const list = await service.localList();
  assert.equal(list.sessions.length, 1);
  const id = list.sessions[0].id;
  const detail = await service.read(id);
  assert.deepEqual(
    detail.messages.map((m) => m.text),
    ['hello'],
  );
  const receipt = await (await service.prepareSend(id, 'continue')).deliver();
  assert.equal(receipt.nativeId, 'ses_ok-1');
});

test('startup failures flow into catalog issues and the admin /api/doctor endpoint', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-fault-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = new SendJournal(root);
  t.after(() => journal.close());

  const healthy = await writeFixture(root, 'healthy.mjs', healthyModule);
  const createBoom = await writeFixture(root, 'create-boom.mjs', createThrowModule);
  const badExport = await writeFixture(root, 'bad-export.mjs', badExportModule);
  const config = join(root, 'runtimes.json');
  await writeFile(
    config,
    JSON.stringify([{ module: healthy }, { module: createBoom }, { module: badExport }]),
  );
  const { bindings, failures } = await loadRuntimesResilient(
    root,
    { PIER_RUNTIME_CONFIG: config },
    (identity) => journal.sessionMcp(identity, () => ({})),
  );

  const issues = runtimeFailuresToIssues(failures);
  const service = new PierService(bindings, () => true, { startupIssues: issues });
  const catalog = await service.localList();
  assert.equal(catalog.sessions.length, 1);
  assert.ok(
    catalog.issues.some((i) => i.agent === 'create-boom' && /create exploded/.test(i.message)),
  );
  assert.ok(catalog.issues.every((i) => agentIdPattern.test(i.agent)));

  const app = buildServer({ service, journal, runtimeFailures: failures });
  t.after(() => app.close());

  const unauthorized = await app.inject({ method: 'GET', url: '/api/doctor' });
  assert.equal(unauthorized.statusCode, 401);

  const response = await app.inject({
    method: 'GET',
    url: '/api/doctor',
    headers: { authorization: 'Bearer ' + journal.token },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json() as {
    runtimeFailures: Array<{ stage: string; error: string; hint: string }>;
  };
  assert.equal(body.runtimeFailures.length, 2);
  for (const item of body.runtimeFailures) {
    assert.ok(item.stage);
    assert.ok(item.error);
    assert.ok(item.hint.includes('pier runtime remove'));
  }
  assert.ok(body.runtimeFailures.some((f) => /create exploded/.test(f.error)));
});

test(
  'serve keeps a healthy runtime while pier status and pier doctor expose every failure',
  { timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-fault-cli-'));
    const stateDir = join(root, 'state');
    const modDir = join(root, 'mods');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await chmod(stateDir, 0o700);
    await mkdir(modDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true }));

    const healthy = await writeFixture(modDir, 'healthy.mjs', healthyModule);
    const createBoom = await writeFixture(modDir, 'create-boom.mjs', createThrowModule);
    const badExport = await writeFixture(modDir, 'bad-export.mjs', badExportModule);
    const missing = join(modDir, 'missing-module.mjs');
    await writeFile(
      join(stateDir, 'runtimes.json'),
      JSON.stringify([
        { module: healthy },
        { module: createBoom },
        { module: missing },
        { module: badExport },
      ]),
    );

    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: String(port),
      PIER_HOST: '127.0.0.1',
    };
    const serve = spawn(process.execPath, [cliPath, 'serve'], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let serveStderr = '';
    serve.stderr?.on('data', (chunk) => {
      serveStderr += String(chunk);
    });
    t.after(() => {
      if (serve.exitCode === null) serve.kill('SIGTERM');
    });

    await waitForPort(port);

    const runCli = async (args: string[]) => {
      try {
        const result = await execFileAsync(process.execPath, [cliPath, ...args], {
          env,
          cwd: repoRoot,
        });
        return { code: 0, stdout: result.stdout as string, stderr: result.stderr as string };
      } catch (error) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
      }
    };

    const doctor = await runCli(['doctor']);
    assert.equal(doctor.code, 1, 'doctor must fail with a non-zero code when runtimes failed');
    const doctorPayload = JSON.parse(doctor.stdout) as {
      runtimeFailures: Array<{ id?: string; stage: string; error: string; hint: string }>;
    };
    assert.ok(doctorPayload.runtimeFailures.length >= 3);
    for (const failure of doctorPayload.runtimeFailures) {
      assert.ok(failure.error.length > 0);
      assert.ok(failure.hint.includes('pier runtime remove'));
    }
    assert.ok(doctorPayload.runtimeFailures.some((f) => /create exploded/.test(f.error)));

    const status = await runCli(['status']);
    assert.equal(status.code, 0);
    const statusPayload = JSON.parse(status.stdout) as {
      running: boolean;
      runtimes: Array<{ id: string }>;
      runtimeFailures?: Array<{ hint: string }>;
    };
    assert.equal(statusPayload.running, true);
    assert.ok(statusPayload.runtimes.some((r) => r.id === 'healthy-rt'));
    assert.ok((statusPayload.runtimeFailures ?? []).length >= 3);
    assert.ok(statusPayload.runtimeFailures?.every((f) => f.hint.length > 0));

    assert.match(serveStderr, /运行时扩展加载失败/);
    assert.match(serveStderr, /修复指引/);

    serve.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (serve.exitCode === null) serve.kill('SIGKILL');
        resolve();
      }, 5000);
      serve.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  },
);

async function runDoctorScenario(
  t: TestContext,
  scenario: 'warning' | 'error',
): Promise<{ code: number; stdout: string }> {
  const root = await mkdtemp(join(tmpdir(), `pier-doctor-${scenario}-`));
  const stateDir = join(root, 'state');
  const modDir = join(root, 'mods');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(modDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const modulePath = await writeFixture(modDir, 'doctor-issue.mjs', doctorIssueModule);
  await writeFile(join(stateDir, 'runtimes.json'), JSON.stringify([{ module: modulePath }]));

  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
    PIER_HOST: '127.0.0.1',
    DOCTOR_SCENARIO: scenario,
  };
  delete env.PIER_LOG_FILE;
  const serve = spawn(process.execPath, [cliPath, 'serve'], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (serve.exitCode === null) serve.kill('SIGTERM');
  });
  await waitForPort(port);

  try {
    const result = await execFileAsync(process.execPath, [cliPath, 'doctor'], {
      env,
      cwd: repoRoot,
    });
    return { code: 0, stdout: result.stdout as string };
  } catch (error) {
    const err = error as { code?: number; stdout?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? '' };
  } finally {
    serve.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (serve.exitCode === null) serve.kill('SIGKILL');
        resolve();
      }, 5000);
      serve.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

test('pier doctor exits zero for warning-only catalog issues', { timeout: 60000 }, async (t) => {
  const result = await runDoctorScenario(t, 'warning');
  assert.equal(result.code, 0, result.stdout);
  const payload = JSON.parse(result.stdout) as {
    issues: Array<{ code: string; severity?: string }>;
  };
  assert.equal(payload.issues[0]?.code, 'cli_not_installed');
  assert.equal(payload.issues[0]?.severity, 'warning');
});

test('pier doctor exits one for normalized error catalog issues', { timeout: 60000 }, async (t) => {
  const result = await runDoctorScenario(t, 'error');
  assert.equal(result.code, 1, result.stdout);
  const payload = JSON.parse(result.stdout) as {
    issues: Array<{ code: string; severity?: string }>;
  };
  assert.equal(payload.issues[0]?.code, 'source_timeout');
  assert.equal(payload.issues[0]?.severity, 'error');
});
