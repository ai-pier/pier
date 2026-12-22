import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import type { Adapter, Detail } from '../packages/core/src/index.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  collectDoctorReport,
  writeDiagnosticBundleFile,
} from '../apps/daemon/src/cli-doctor-report.ts';
import {
  buildDiagnosticBundle,
  formatDiagnosticMarkdown,
  redactDiagnosticText,
  redactLogLine,
} from '../apps/daemon/src/diagnostic-bundle.ts';
import { saveUpgrade } from '../apps/daemon/src/upgrade-state.ts';
import { extractRequestIdFromError } from '../apps/web/src/diagnostic-request-id.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

test('redactDiagnosticText strips tokens, keys, cookies, passwords, emails, and user home paths', () => {
  const raw = [
    'Authorization: Bearer super-secret-bearer-token-99999',
    'x-api-key: ak-live-1234567890abcdef',
    'openai=sk-proj-abcdefghij1234567890',
    'Cookie: session_id=topsecret123; csrf=xyz987',
    'password=MySecretPass!42',
    'contact=alice.dev@example.com',
    'linux=/home/alice/work/repo',
    'datahome=/data00/home/bob/project/src',
    'mac=/Users/charlie/Library/Application Support',
    'win=C:\\Users\\Diana\\AppData\\Local\\pier',
  ].join(' | ');

  const sanitized = redactDiagnosticText(raw);
  for (const leak of [
    'super-secret-bearer-token-99999',
    'ak-live-1234567890abcdef',
    'sk-proj-abcdefghij1234567890',
    'topsecret123',
    'xyz987',
    'MySecretPass!42',
    'alice.dev@example.com',
    '/home/alice',
    '/data00/home/bob',
    '/Users/charlie',
    'C:\\Users\\Diana',
  ]) {
    assert.ok(!sanitized.includes(leak), `expected ${leak} to be redacted, got: ${sanitized}`);
  }
  assert.ok(sanitized.includes('<redacted-email>'));
  assert.ok(sanitized.includes('~/work/repo'));
  assert.ok(sanitized.includes('~/project/src'));
  assert.ok(sanitized.includes('~/Library/Application'));
  assert.ok(sanitized.includes('~\\AppData\\Local\\pier'));
});

test('redactLogLine omits conversation content fields and redacts credentials in JSON logs', () => {
  const line = JSON.stringify({
    level: 50,
    msg: 'pier.send.failure',
    reqId: 'req-abc-12345',
    authorization: 'Bearer secret-jwt-token-123456',
    cookie: 'sid=cookie-secret',
    text: 'PRIVATE USER MESSAGE BODY NEVER LEAK',
    prompt: 'PRIVATE PROMPT TEXT',
    diff: '+++ secret code diff',
    err: 'failed reading /home/alice/secret.env with sk-secret1234567890',
  });
  const redacted = redactLogLine(line);
  assert.ok(redacted.includes('pier.send.failure'));
  assert.ok(redacted.includes('req-abc-12345'));
  for (const forbidden of [
    'secret-jwt-token-123456',
    'cookie-secret',
    'PRIVATE USER MESSAGE BODY',
    'PRIVATE PROMPT TEXT',
    'secret code diff',
    '/home/alice',
    'sk-secret1234567890',
  ]) {
    assert.ok(!redacted.includes(forbidden), `unexpected leak "${forbidden}" in: ${redacted}`);
  }
});

test('buildDiagnosticBundle captures session metadata with zero conversation content and bounded log slices', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-diag-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Write >140KB of early noise so the 128KB tail reader skips it.
  const earlyNoise = `${'x'.repeat(200)} EARLY_TRUNCATED_MARKER\n`.repeat(750);
  const daemonLines: string[] = [];
  for (let i = 0; i < 65; i++) {
    daemonLines.push(
      JSON.stringify({
        level: 40,
        msg: `warn_status_entry_${i}`,
        path: `/home/tester/app/${i}`,
      }),
    );
  }
  daemonLines.push(
    JSON.stringify({
      level: 50,
      reqId: 'req-target-9876',
      msg: 'pier.send.failure',
      error: 'Authorization: Bearer my-secret-token-abcdef',
      text: 'NEVER_LEAK_THIS_TEXT',
    }),
  );
  await writeFile(join(dir, 'daemon.log'), earlyNoise + daemonLines.join('\n') + '\n', 'utf8');
  await writeFile(
    join(dir, 'runtime-broker.log'),
    `[broker] warn session=diag.0123456789abcdef01234567.s1 email=dev@example.com\n`,
    'utf8',
  );

  const sessionId = 'diag.0123456789abcdef01234567.s1';
  const detail: Detail = {
    session: {
      id: sessionId,
      nativeId: 's1',
      agent: 'codex',
      agentLabel: 'Codex',
      provider: 'proxy-1',
      title: 'CONFIDENTIAL_SESSION_TITLE_DO_NOT_LEAK',
      cwd: '/home/tester/private-repo',
      updatedAt: '2026-12-22T07:00:00.000Z',
      activity: {
        state: 'waiting-approval',
        since: '2026-12-22T07:01:00.000Z',
        focus: { text: 'Waiting approval for /home/tester/cmd', since: '2026-12-22T07:01:05.000Z' },
        waiting: [
          { kind: 'subagent', label: 'SECRET_LABEL', count: 2, since: '2026-12-22T07:01:00.000Z' },
        ],
      },
    },
    access: {
      mode: 'read-only',
      reason: 'Session is locked by /Users/tester/app',
      reasonCode: 'session_in_use',
    },
    messages: [
      { id: 'm1', role: 'user', text: 'SUPER_SECRET_USER_PROMPT_12345' },
      { id: 'm2', role: 'assistant', text: 'SUPER_SECRET_ASSISTANT_REPLY_67890' },
    ],
    acceptsImages: false,
    canReview: true,
    canFork: true,
    interruptibleTurnId: 'turn-42',
    replySelection: { model: 'gpt-5', effort: 'high', permissionMode: 'ask' },
    approvals: [
      { key: 'a1', title: 'Run shell', description: 'echo ok', choices: ['accept', 'decline'] },
    ],
    staleApproval: { at: '2026-12-22T07:02:00.000Z' },
  };

  const bundle = await buildDiagnosticBundle({
    stateDir: dir,
    sessionId,
    requestId: 'req-target-9876',
    errorMessage: 'Upstream error for alice@example.com（请求 req-target-9876）',
    daemonInfo: {
      version: '0.1.0',
      role: 'hub',
      online: true,
      deviceCount: 2,
      onlineDeviceCount: 1,
    },
    sessions: [detail],
    runtimes: [
      {
        agent: 'codex',
        package: '@ai-pier/runtime-codex',
        version: '0.2.0',
        active: true,
        degraded: true,
        warning: 'CLI missing at /home/tester/bin',
      },
    ],
    plugins: [{ id: 'files', version: '0.1.0', active: true, failure: 'token=sk-leak1234567890' }],
    upgradeState: {
      kind: 'upgrade',
      phase: 'completed',
      fromVersion: '0.0.9',
      targetVersion: '0.1.0',
      expectedReturnSec: 30,
      startedAt: '2026-12-22T06:00:00.000Z',
      updatedAt: '2026-12-22T06:01:00.000Z',
      lastError: null,
      rollbackVersion: null,
      activePid: null,
    },
  });

  const serialized = JSON.stringify(bundle);
  const markdown = formatDiagnosticMarkdown(bundle);
  for (const secret of [
    'CONFIDENTIAL_SESSION_TITLE_DO_NOT_LEAK',
    'SUPER_SECRET_USER_PROMPT_12345',
    'SUPER_SECRET_ASSISTANT_REPLY_67890',
    'SECRET_LABEL',
    'NEVER_LEAK_THIS_TEXT',
    'my-secret-token-abcdef',
    'sk-leak1234567890',
    'alice@example.com',
    'dev@example.com',
    '/home/tester',
    '/Users/tester',
    'EARLY_TRUNCATED_MARKER',
  ]) {
    assert.ok(!serialized.includes(secret), `bundle leaked "${secret}"`);
    assert.ok(!markdown.includes(secret), `markdown leaked "${secret}"`);
  }

  assert.equal(bundle.redacted, true);
  assert.equal(bundle.session?.agent, 'codex');
  assert.equal(bundle.session?.provider, 'proxy-1');
  assert.equal(bundle.session?.activity?.state, 'waiting-approval');
  assert.equal(bundle.session?.access?.mode, 'read-only');
  assert.equal(bundle.session?.access?.reasonCode, 'session_in_use');
  assert.equal(bundle.session?.canReview, true);
  assert.equal(bundle.session?.canFork, true);
  assert.equal(bundle.session?.interruptibleTurnId, 'turn-42');
  assert.deepEqual(bundle.session?.replySelection, {
    model: 'gpt-5',
    effort: 'high',
    permissionMode: 'ask',
  });

  assert.ok(
    bundle.logs.some((entry) => entry.match === 'request' && entry.source === 'daemon.log'),
  );
  assert.ok(
    bundle.logs.some((entry) => entry.match === 'session' && entry.source === 'runtime-broker.log'),
  );
  const statusLogs = bundle.logs.filter((entry) => entry.match === 'status');
  assert.equal(statusLogs.length, 40);
  assert.ok(bundle.logs.length <= 100);
  assert.ok(markdown.includes('AI Pier 诊断线索'));
  assert.ok(markdown.includes('req-target-9876'));
});

test('POST /api/system/diagnostics/bundle enforces Zod strict validation and multi-tenant isolation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-diag-http-'));
  const stateDir = join(root, 'state');
  const journal = new SendJournal(stateDir);
  await writeFile(
    join(stateDir, 'daemon.log'),
    JSON.stringify({ level: 50, msg: 'GLOBAL_DAEMON_ADMIN_LOG_MARKER', reqId: 'req-http-777' }) +
      '\n',
    'utf8',
  );
  saveUpgrade(stateDir, {
    kind: 'restart',
    phase: 'completed',
    fromVersion: '0.1.0',
    targetVersion: '0.1.0',
    expectedReturnSec: 15,
    startedAt: '2026-12-22T06:00:00.000Z',
    updatedAt: '2026-12-22T06:00:10.000Z',
    lastError: null,
    rollbackVersion: null,
    activePid: null,
  });

  const adapter: Adapter = {
    agent: 'diag-agent',
    supportsImageInput: false,
    supportsPierMcp: false,
    async list() {
      return [
        {
          nativeId: 'sess-a',
          title: 'Secret Title A',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
        },
        {
          nativeId: 'sess-b',
          title: 'Secret Title B',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: `Secret ${id}`,
        cwd: root,
        updatedAt: '2026-12-22T07:00:00.000Z',
      };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: `Secret Title ${id}`,
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
          activity: { state: 'waiting-approval' },
        },
        access: { mode: 'read-only', reason: 'Awaiting approval', reasonCode: 'session_in_use' },
        messages: [{ id: 'm1', role: 'user', text: `PRIVATE_BODY_${id}` }],
        canReview: true,
        canFork: true,
      };
    },
    async fork() {
      return { nativeId: 'sess-forked' };
    },
    async send() {
      return { nativeId: 'sess-a' };
    },
  };

  const service = new PierService(
    [{ adapter, source: 'diag-src', identityNamespace: 'diag-ns' }],
    ({ cwd }) => cwd === root,
  );
  const catalog = await service.list();
  const sessA = catalog.sessions.find((s) => s.nativeId === 'sess-a')!;
  const sessB = catalog.sessions.find((s) => s.nativeId === 'sess-b')!;

  const app = buildServer({
    service,
    journal,
    version: '0.1.0-test',
    policy: {
      async resolvePrincipal(req) {
        const userHeader = req.headers['x-test-user'];
        if (userHeader === 'user-a') return { id: 'user-a', role: 'user' };
        return undefined;
      },
      async authorizeSession(principal, _action, target) {
        return principal.id === 'user-a' && target.sessionId === sessA.id;
      },
    },
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Zod strict rejects unknown fields
  const badRes = await fetch(`${baseUrl}/api/system/diagnostics/bundle`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ unexpected: true }),
  });
  assert.equal(badRes.status, 400);

  // 2. Admin gets full diagnostics including logs & upgrade state, zero message body
  const adminRes = await fetch(`${baseUrl}/api/system/diagnostics/bundle`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${journal.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sessionId: sessA.id, requestId: 'req-http-777' }),
  });
  assert.equal(adminRes.status, 200);
  const adminJson = (await adminRes.json()) as {
    redacted: boolean;
    markdown: string;
    bundle: {
      scope: string;
      logs: Array<{ line: string }>;
      session?: { sessionId: string; canFork?: boolean };
      upgradeState?: { phase: string };
    };
  };
  assert.equal(adminJson.redacted, true);
  assert.equal(adminJson.bundle.scope, 'admin');
  assert.equal(adminJson.bundle.session?.sessionId, sessA.id);
  assert.equal(adminJson.bundle.session?.canFork, true);
  assert.equal(adminJson.bundle.upgradeState?.phase, 'completed');
  assert.ok(adminJson.bundle.logs.some((l) => l.line.includes('GLOBAL_DAEMON_ADMIN_LOG_MARKER')));
  assert.ok(!JSON.stringify(adminJson).includes('PRIVATE_BODY_sess-a'));

  // 3. Non-admin with authorized session gets session metadata + version ONLY, zero global logs/upgrade/plugins
  const userOkRes = await fetch(`${baseUrl}/api/system/diagnostics/bundle`, {
    method: 'POST',
    headers: {
      'x-test-user': 'user-a',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sessionId: sessA.id, requestId: 'req-http-777' }),
  });
  assert.equal(userOkRes.status, 200);
  const userJson = (await userOkRes.json()) as {
    bundle: {
      scope: string;
      environment: { version: string };
      logs: unknown[];
      logsOmittedReason?: string;
      plugins?: unknown;
      runtimes?: unknown;
      upgradeState?: unknown;
      session?: { sessionId: string; agent?: string };
    };
  };
  assert.equal(userJson.bundle.scope, 'user');
  assert.equal(userJson.bundle.environment.version, '0.1.0-test');
  assert.equal(userJson.bundle.session?.sessionId, sessA.id);
  assert.deepEqual(userJson.bundle.logs, []);
  assert.equal(userJson.bundle.logsOmittedReason, 'non-admin');
  assert.equal(userJson.bundle.plugins, undefined);
  assert.equal(userJson.bundle.runtimes, undefined);
  assert.equal(userJson.bundle.upgradeState, undefined);
  assert.ok(!JSON.stringify(userJson).includes('GLOBAL_DAEMON_ADMIN_LOG_MARKER'));

  // 4. Non-admin requesting unauthorized session B is rejected with 403
  const userDeniedRes = await fetch(`${baseUrl}/api/system/diagnostics/bundle`, {
    method: 'POST',
    headers: {
      'x-test-user': 'user-a',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sessionId: sessB.id }),
  });
  assert.equal(userDeniedRes.status, 403);
});

test('CLI `pier doctor report` and `pier doctor --report` write 0600 JSON bundle and support offline daemon', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-diag-cli-'));
  const stateDir = join(root, 'state');
  const outFile = join(root, 'export', 'report.json');
  t.after(() => rm(root, { recursive: true, force: true }));

  const journal = new SendJournal(stateDir);
  await writeFile(
    join(stateDir, 'daemon.log'),
    JSON.stringify({
      level: 50,
      reqId: 'req-cli-4321',
      msg: 'pier.send.failure',
      error: 'Bearer super-secret-cli-token-999',
    }) + '\n',
    'utf8',
  );

  // Live daemon case
  const adapter: Adapter = {
    agent: 'cli-diag',
    supportsImageInput: false,
    supportsPierMcp: false,
    async list() {
      return [];
    },
    async lookup(id) {
      return { nativeId: id, title: 'Hidden', cwd: root, updatedAt: '2026-12-22T07:00:00.000Z' };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Hidden',
          cwd: root,
          updatedAt: '2026-12-22T07:00:00.000Z',
        },
        access: { mode: 'reply' },
        messages: [],
      };
    },
    async send() {
      return { nativeId: 's1' };
    },
  };
  const service = new PierService(
    [{ adapter, source: 'cli-diag-src', identityNamespace: 'cli-diag' }],
    ({ cwd }) => cwd === root,
  );
  const app = buildServer({ service, journal, version: '0.1.0-cli' });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = new URL(address).port;

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliEntry, 'doctor', 'report', '--request-id', 'req-cli-4321', '--out', outFile, '--json'],
      {
        env: { ...process.env, PIER_STATE_DIR: stateDir, PIER_PORT: port },
      },
    );
    const meta = JSON.parse(stdout) as { out: string; redacted: boolean };
    assert.equal(meta.out, outFile);
    assert.equal(meta.redacted, true);

    const fileStat = await stat(outFile);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(outFile, 'utf8')) as {
      redacted: boolean;
      markdown: string;
      bundle: { logs: Array<{ line: string }> };
    };
    assert.equal(saved.redacted, true);
    assert.ok(saved.bundle.logs.some((entry) => entry.line.includes('req-cli-4321')));
    assert.ok(!JSON.stringify(saved).includes('super-secret-cli-token-999'));
  } finally {
    await app.close();
  }

  // Offline daemon case via `pier doctor --report`
  const { stdout: offlineMd } = await execFileAsync(
    process.execPath,
    [cliEntry, 'doctor', '--report', '--request-id', 'req-cli-4321'],
    {
      env: { ...process.env, PIER_STATE_DIR: stateDir, PIER_PORT: '1' },
    },
  );
  assert.ok(offlineMd.includes('Daemon=offline'));
  assert.ok(offlineMd.includes('req-cli-4321'));
  assert.ok(!offlineMd.includes('super-secret-cli-token-999'));
});

test('extractRequestIdFromError parses Chinese and English request ID patterns', () => {
  assert.equal(
    extractRequestIdFromError('权限切换失败（请求 123e4567-e89b-12d3-a456-426614174000）'),
    '123e4567-e89b-12d3-a456-426614174000',
  );
  assert.equal(
    extractRequestIdFromError('Request failed (request req_abc_98765).'),
    'req_abc_98765',
  );
  assert.equal(extractRequestIdFromError('requestId=trace-001122'), 'trace-001122');
  assert.equal(extractRequestIdFromError('普通报错无请求号'), undefined);
});

test('collectDoctorReport preserves HTTP 5xx and parse errors without misreporting Daemon=offline, and rejects symlink --out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-diag-p101-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const baseCli = {
    cliVersion: '0.1.0-test',
    config: { state: dir, port: 1 } as unknown as Parameters<
      typeof collectDoctorReport
    >[0]['config'],
  };

  // HTTP 500 from reachable daemon -> must NOT say Daemon=offline
  const res500 = await collectDoctorReport(
    {
      ...baseCli,
      client: () =>
        ({
          async requestJson() {
            throw new PierClientError('internal_error', 'Database busy', 500, 'req-500-xyz');
          },
        }) as unknown as ReturnType<Parameters<typeof collectDoctorReport>[0]['client']>,
    },
    { requestId: 'req-500-xyz' },
  );
  assert.equal(res500.bundle.environment.daemonReachable, true);
  assert.equal(res500.bundle.environment.online, true);
  assert.ok(res500.bundle.environment.daemonHttpError?.includes('HTTP 500'));
  assert.ok(!res500.markdown.includes('Daemon=offline'));
  assert.ok(res500.markdown.includes('Daemon 接口异常'));

  // Malformed JSON response -> must NOT say Daemon=offline
  const resParse = await collectDoctorReport(
    {
      ...baseCli,
      client: () =>
        ({
          async requestJson() {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        }) as unknown as ReturnType<Parameters<typeof collectDoctorReport>[0]['client']>,
    },
    {},
  );
  assert.equal(resParse.bundle.environment.daemonReachable, true);
  assert.ok(resParse.bundle.environment.daemonHttpError?.includes('Response parse error'));
  assert.ok(!resParse.markdown.includes('Daemon=offline'));

  // Symlink protection on writeDiagnosticBundleFile
  const realTarget = join(dir, 'real.txt');
  const linkPath = join(dir, 'symlink.json');
  await writeFile(realTarget, 'DO_NOT_OVERWRITE', 'utf8');
  await symlink(realTarget, linkPath);
  assert.throws(() => writeDiagnosticBundleFile(linkPath, res500), /symlink/i);
  assert.equal(await readFile(realTarget, 'utf8'), 'DO_NOT_OVERWRITE');
});

test('buildDiagnosticBundle distinguishes missing, empty, and read_error log sources', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-diag-p203-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // daemon.log is empty; runtime-broker.log is a directory (triggers NOT_A_FILE / EISDIR read_error)
  await writeFile(join(dir, 'daemon.log'), '', 'utf8');
  await mkdir(join(dir, 'runtime-broker.log'));

  const bundle = await buildDiagnosticBundle({
    stateDir: dir,
    daemonInfo: { version: '0.1.0', role: 'hub', online: true },
  });
  const daemonSource = bundle.logSources?.find((s) => s.source === 'daemon.log');
  const brokerSource = bundle.logSources?.find((s) => s.source === 'runtime-broker.log');
  assert.equal(daemonSource?.status, 'empty');
  assert.equal(brokerSource?.status, 'read_error');
  assert.ok(brokerSource?.errorCode);

  const markdown = formatDiagnosticMarkdown(bundle);
  assert.ok(markdown.includes('日志读取异常'));
  assert.ok(markdown.includes('runtime-broker.log'));

  // Fresh directory with no logs at all -> missing
  const emptyDir = await mkdtemp(join(tmpdir(), 'pier-diag-missing-'));
  t.after(() => rm(emptyDir, { recursive: true, force: true }));
  const missingBundle = await buildDiagnosticBundle({
    stateDir: emptyDir,
    daemonInfo: { version: '0.1.0', role: 'hub', online: true },
  });
  assert.equal(
    missingBundle.logSources?.every((s) => s.status === 'missing'),
    true,
  );
  assert.ok(formatDiagnosticMarkdown(missingBundle).includes('daemon.log=missing'));
});
