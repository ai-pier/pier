import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import { createPierHub, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { editorRawValue } from './fixtures/editor.ts';
import {
  GitClient,
  createGitPlugin,
  formatGitReviewMarkdown,
  parseUnifiedDiff,
  type GitDiffResult,
  type GitLogResult,
  type GitStatusResult,
} from '../plugins/git/src/index.ts';

const run = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const gitPluginEntry = resolve('plugins/git/src/index.ts');

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout;
}

async function initTempGitRepo(repoDir: string, bareRemoteDir?: string): Promise<string> {
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, 'init');
  await git(repoDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(repoDir, 'config', 'user.name', 'Pier Test Author');
  await git(repoDir, 'config', 'user.email', 'test@ai-pier.local');

  await mkdir(join(repoDir, 'src'), { recursive: true });
  await writeFile(
    join(repoDir, 'src', 'app.ts'),
    [
      'export interface Config {',
      '  host: string;',
      '  port: number;',
      '}',
      '',
      'export function formatEndpoint(cfg: Config): string {',
      '  return `http://${cfg.host}:${cfg.port}`;',
      '}',
      '',
    ].join('\n'),
  );
  await writeFile(join(repoDir, 'README.md'), '# Sample Repo\n\nInitial version.\n');
  await git(repoDir, 'add', '.');
  await git(repoDir, 'commit', '-m', 'chore: initial commit');

  if (bareRemoteDir) {
    await mkdir(bareRemoteDir, { recursive: true });
    await git(bareRemoteDir, 'init', '--bare');
    await git(bareRemoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    await git(repoDir, 'remote', 'add', 'origin', bareRemoteDir);
    await git(repoDir, 'push', '-u', 'origin', 'main');
  }

  return await realpath(repoDir);
}

function createLocalFixtureAdapter(sessions: readonly NativeSession[]): Adapter {
  return {
    agent: 'codex',
    async list() {
      return [...sessions];
    },
    async lookup(id) {
      const found = sessions.find((item) => item.nativeId === id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return found;
    },
    async read(id) {
      const found = sessions.find((item) => item.nativeId === id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return {
        session: found,
        access: { mode: 'reply' },
        messages: [
          {
            id: 'm1',
            turnId: 't1',
            role: 'assistant',
            text: 'Workspace ready for Git Diff review.',
          },
        ],
      };
    },
    async send() {
      return { nativeId: sessions[0]?.nativeId ?? 'unknown' };
    },
  };
}

async function writeRuntimeExtensionFile(
  filePath: string,
  options: { sessionId: string; title: string; cwd: string; sendLogFile?: string },
) {
  await writeFile(
    filePath,
    `
import { readFileSync, writeFileSync } from 'node:fs';

export default {
  protocolVersion: 1,
  id: 'fixture-git-rt',
  label: 'Fixture Git Runtime',
  create() {
    const session = {
      nativeId: ${JSON.stringify(options.sessionId)},
      title: ${JSON.stringify(options.title)},
      cwd: ${JSON.stringify(options.cwd)},
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const sendLogFile = ${JSON.stringify(options.sendLogFile ?? '')};
    return {
      source: ${JSON.stringify(options.cwd)},
      adapter: {
        agent: 'fixture-git-rt',
        supportsImageInput: true,
        async list() {
          return [session];
        },
        async lookup(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return session;
        },
        async read(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'm-1',
                role: 'assistant',
                text: '已完成本次代码重构，请打开右侧 Git 面板逐行评审变更。',
                at: session.updatedAt,
              },
            ],
          };
        },
        async send(id) {
          if (sendLogFile) {
            const prev = Number(readFileSync(sendLogFile, 'utf8') || '0');
            writeFileSync(sendLogFile, String(prev + 1));
          }
          return { nativeId: id };
        },
      },
    };
  },
};
`,
  );
}

async function spawnPierServe(
  t: TestContext,
  options: {
    stateDir: string;
    port: number;
    env?: Record<string, string>;
  },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
    env: {
      ...process.env,
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
      PIER_HOST: '127.0.0.1',
      ...(options.env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopChild(child);
  });
  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-1500)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `pier serve ready on ${baseUrl}`,
    20_000,
  );
  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();
  return { child, baseUrl, token };
}

test('unified diff parser and Composer review markdown formatter preserve dual line numbers and file:// links', () => {
  const raw = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -5,4 +5,5 @@ export interface Config {',
    ' export function formatEndpoint(cfg: Config): string {',
    '-  return `http://${cfg.host}:${cfg.port}`;',
    '+  const proto = cfg.port === 443 ? "https" : "http";',
    '+  return `${proto}://${cfg.host}:${cfg.port}`;',
    ' }',
  ].join('\n');

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 1);
  assert.equal(files[0].newPath, 'src/app.ts');
  assert.equal(files[0].additions, 2);
  assert.equal(files[0].deletions, 1);
  assert.equal(files[0].hunks.length, 1);

  const lines = files[0].hunks[0].lines;
  assert.deepEqual(
    lines.map((l) => [l.kind, l.oldLine, l.newLine]),
    [
      ['context', 5, 5],
      ['del', 6, null],
      ['add', null, 6],
      ['add', null, 7],
      ['context', 7, 8],
    ],
  );

  const md = formatGitReviewMarkdown({
    relPath: 'src/app.ts',
    absPath: '/workspace/demo/src/app.ts',
    lineNumber: 6,
    comment: 'Use strict TLS check here.',
    hunkHeader: files[0].hunks[0].header,
    diffSnippet: lines.map((l) => l.raw).join('\n'),
    locale: 'en',
  });
  assert.match(md, /\[src\/app\.ts#L6\]\(file:\/\/\/workspace\/demo\/src\/app\.ts#L6\)/);
  assert.match(md, /> Use strict TLS check here\./);
  assert.match(md, /```diff/);
  assert.match(md, /@@ -5,4 \+5,5 @@/);
});

test(
  'dual-process Hub + DeviceNode cross-device Git status/diff/stage/unstage/commit/log, security guards, ACLs, truncation, and latency',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-git-xdev-'));
    const hubStateDir = join(workDir, 'hub-state');
    const nodeStateDir = join(workDir, 'node-state');
    const localRepoDir = join(workDir, 'local-repo');
    const remoteRepoDir = join(workDir, 'remote-repo');
    const remoteBareDir = join(workDir, 'remote-origin.git');
    const nonGitDir = join(workDir, 'plain-dir');
    const outsideSecret = join(workDir, 'outside-secret.txt');
    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nonGitDir, { recursive: true });
    await writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE_REPO\n');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const localRepoRoot = await initTempGitRepo(localRepoDir);
    const remoteRepoRoot = await initTempGitRepo(remoteRepoDir, remoteBareDir);

    // Prepare rich changes on the REMOTE repo:
    // 1) modified tracked file
    await writeFile(
      join(remoteRepoRoot, 'src', 'app.ts'),
      [
        'export interface Config {',
        '  host: string;',
        '  port: number;',
        '  secure?: boolean;',
        '}',
        '',
        'export function formatEndpoint(cfg: Config): string {',
        '  const scheme = cfg.secure ? "https" : "http";',
        '  return `${scheme}://${cfg.host}:${cfg.port}`;',
        '}',
        '',
      ].join('\n'),
    );
    // 2) untracked file
    await writeFile(join(remoteRepoRoot, 'notes.md'), 'line 1\nline 2\nline 3\n');
    // 3) argument-injection test file literally named `--option.txt`!
    await writeFile(join(remoteRepoRoot, '--option.txt'), 'safe literal dash file\n');
    // 4) symlink pointing OUTSIDE repo root (must be blocked by path guard)
    await symlink(outsideSecret, join(remoteRepoRoot, 'escape-dir-link'));
    await mkdir(join(workDir, 'outside-dir'), { recursive: true });
    await writeFile(join(workDir, 'outside-dir', 'leak.txt'), 'DO_NOT_READ\n');
    await symlink(join(workDir, 'outside-dir'), join(remoteRepoRoot, 'ext-dir'));
    // 5) oversized > 256 KiB file to verify truncation protection + on-demand full expansion
    const bigLines: string[] = [];
    for (let i = 0; i < 4500; i++) {
      bigLines.push(`export const line_${i} = "${'x'.repeat(64)}";`);
    }
    await writeFile(join(remoteRepoRoot, 'big-generated.ts'), bigLines.join('\n') + '\n');

    // Also modify a file in the LOCAL Hub repo
    await writeFile(join(localRepoRoot, 'README.md'), '# Sample Repo\n\nUpdated locally.\n');

    // Configure Hub with local repo session, plain non-git session, and multi-tenant policy:
    // - 'alice': full read + reply on remote repo & local repo
    // - 'viewer': read-only (read=true, reply=false) on all sessions
    // - 'stranger': denied everywhere (read=false, reply=false)
    const policy: HubAuthPolicy = {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (typeof user === 'string' && user.trim()) {
          return { id: user.trim(), role: 'user' as const };
        }
        return undefined;
      },
      authorizeSession(principal, action) {
        if (principal.id === 'alice') return true;
        if (principal.id === 'viewer') return action === 'read';
        return false;
      },
    };

    const localSessions: NativeSession[] = [
      {
        nativeId: 'local-git-1',
        cwd: localRepoRoot,
        title: 'Local Hub Git Session',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'local-plain-1',
        cwd: nonGitDir,
        title: 'Non-Git Session',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
    ];

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Git Test Hub',
      bindings: [{ source: localRepoRoot, adapter: createLocalFixtureAdapter(localSessions) }],
      plugins: [createGitPlugin()],
      policy,
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const gitClient = new GitClient(hubApi);

    // Spawn a REAL second OS process (`pier serve`) as remote DeviceNode with `@ai-pier/plugin-git`
    // and a fixture runtime serving `remote-git-1` pointing to `remoteRepoRoot`.
    const remoteRuntimeFile = join(workDir, 'remote-rt.mjs');
    const remoteRuntimeConfig = join(workDir, 'remote-runtimes.json');
    await writeRuntimeExtensionFile(remoteRuntimeFile, {
      sessionId: 'remote-git-1',
      title: 'Remote Device Git Session',
      cwd: remoteRepoRoot,
    });
    await writeFile(remoteRuntimeConfig, JSON.stringify([{ module: remoteRuntimeFile }]));
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([{ id: 'git', module: gitPluginEntry }]),
    );

    const nodePort = await freePort();
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
      env: { PIER_RUNTIME_CONFIG: remoteRuntimeConfig },
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pair = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pair.code,
      name: 'Remote Devbox',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 'remote DeviceNode online');

    // Discover public IDs for local & remote sessions
    let localSessionId = '';
    let plainSessionId = '';
    let remoteSessionId = '';
    await waitFor(async () => {
      const list = await hubApi.list();
      localSessionId = list.sessions.find((s) => s.title === 'Local Hub Git Session')?.id ?? '';
      plainSessionId = list.sessions.find((s) => s.title === 'Non-Git Session')?.id ?? '';
      remoteSessionId =
        list.sessions.find(
          (s) => s.title === 'Remote Device Git Session' && s.device?.id === remoteDeviceId,
        )?.id ?? '';
      return Boolean(localSessionId && plainSessionId && remoteSessionId);
    }, 'local and remote sessions discovered');

    // 1. Verify non-git directory reports isGitRepo: false cleanly
    const plainStatus = await gitClient.status(plainSessionId);
    assert.equal(plainStatus.isGitRepo, false);
    assert.deepEqual(plainStatus.staged, []);
    assert.deepEqual(plainStatus.unstaged, []);

    // 2. Verify LOCAL Hub session status & diff work through the exact same node() RPC path
    const localStatus = await gitClient.status(localSessionId);
    assert.equal(localStatus.isGitRepo, true);
    assert.equal(localStatus.deviceId, hub.hubId);
    assert.equal(localStatus.branch, 'main');
    assert.equal(localStatus.canWrite, true);
    assert.equal(localStatus.unstaged.length, 1);
    assert.equal(localStatus.unstaged[0].path, 'README.md');
    const localDiff = await gitClient.diff(localSessionId, { file: 'README.md' });
    assert.match(localDiff.diff, /\+Updated locally\./);

    // 3. Verify REMOTE DeviceNode status & cross-device diff latency (ms)
    const remoteStatus = await gitClient.status(remoteSessionId);
    assert.equal(remoteStatus.isGitRepo, true);
    assert.equal(remoteStatus.deviceId, remoteDeviceId);
    assert.equal(remoteStatus.repoRoot, remoteRepoRoot);
    assert.equal(remoteStatus.branch, 'main');
    assert.equal(remoteStatus.ahead, 0);
    assert.equal(remoteStatus.behind, 0);
    assert.ok(remoteStatus.unstaged.some((f) => f.path === 'src/app.ts' && f.status === 'M'));
    assert.ok(remoteStatus.unstaged.some((f) => f.path === 'notes.md' && f.status === '?'));
    assert.ok(remoteStatus.unstaged.some((f) => f.path === '--option.txt' && f.status === '?'));

    const diffSamplesMs: number[] = [];
    let remoteAppDiff!: GitDiffResult;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      remoteAppDiff = await gitClient.diff(remoteSessionId, { file: 'src/app.ts' });
      diffSamplesMs.push(performance.now() - t0);
    }
    const avgDiffMs = diffSamplesMs.reduce((a, b) => a + b, 0) / diffSamplesMs.length;
    assert.equal(remoteAppDiff.deviceId, remoteDeviceId);
    assert.equal(remoteAppDiff.truncated, false);
    assert.match(remoteAppDiff.diff, /\+  const scheme = cfg\.secure \? "https" : "http";/);
    t.diagnostic(
      `[perf] cross-device diff RPC (5 runs): samples=[${diffSamplesMs.map((n) => n.toFixed(1)).join(', ')}]ms avg=${avgDiffMs.toFixed(2)}ms`,
    );

    // 4. Verify untracked file synthetic unified diff
    const untrackedDiff = await gitClient.diff(remoteSessionId, { file: 'notes.md' });
    assert.equal(untrackedDiff.untracked, true);
    assert.equal(untrackedDiff.additions, 3);
    assert.match(untrackedDiff.diff, /^\+line 1$/m);

    // 5. Verify 256 KiB truncation protection + on-demand full expansion
    const bigTruncated = await gitClient.diff(remoteSessionId, { file: 'big-generated.ts' });
    assert.equal(bigTruncated.truncated, true);
    assert.equal(bigTruncated.canExpand, true);
    assert.ok(bigTruncated.totalBytes > 256 * 1024);
    assert.ok(Buffer.byteLength(bigTruncated.diff, 'utf8') <= 32 * 1024);

    const bigExpanded = await gitClient.diff(remoteSessionId, {
      file: 'big-generated.ts',
      full: true,
    });
    assert.equal(bigExpanded.truncated, false);
    assert.match(bigExpanded.diff, /line_4499/);

    // 6. Verify argument injection (`--option.txt`, `--upload-pack=evil`, `--help`) & path traversal (`../`, `/etc/passwd`, `.git/config`, symlink escape, NUL)
    const dashStage = await gitClient.stage({
      sessionId: remoteSessionId,
      paths: ['--option.txt'],
    });
    assert.ok(dashStage.status.staged.some((f) => f.path === '--option.txt' && f.status === 'A'));
    const dashStagedDiff = await gitClient.diff(remoteSessionId, {
      file: '--option.txt',
      staged: true,
    });
    assert.match(dashStagedDiff.diff, /\+safe literal dash file/);
    const dashUnstage = await gitClient.unstage({
      sessionId: remoteSessionId,
      paths: ['--option.txt'],
    });
    assert.equal(dashUnstage.status.staged.length, 0);

    // Bogus option-like path must NEVER execute git flags (returns empty diff safely)
    const flagDiff = await gitClient.diff(remoteSessionId, { file: '--help' });
    assert.equal(flagDiff.diff, '');
    const evilOptionDiff = await gitClient.diff(remoteSessionId, {
      file: '--output=/tmp/should-not-exist-pier-git',
    });
    assert.equal(evilOptionDiff.diff, '');
    assert.equal(existsSync('/tmp/should-not-exist-pier-git'), false);

    // Traversal & escape attempts MUST be rejected with 403/400
    for (const [badPath, expectedStatus] of [
      ['../outside-secret.txt', 403],
      ['src/../../outside-secret.txt', 403],
      ['/etc/passwd', 403],
      ['.git/config', 403],
      ['ext-dir/leak.txt', 403],
      ['notes.md\0evil', 400],
    ] as const) {
      await assert.rejects(
        () => gitClient.diff(remoteSessionId, { file: badPath }),
        { status: expectedStatus },
        `diff should reject ${JSON.stringify(badPath)} with ${expectedStatus}`,
      );
      await assert.rejects(
        () => gitClient.stage({ sessionId: remoteSessionId, paths: [badPath] }),
        { status: expectedStatus },
        `stage should reject ${JSON.stringify(badPath)} with ${expectedStatus}`,
      );
    }

    // 7. Verify cross-device stage -> unstage -> stage -> commit -> log (and NEVER auto-pushes!)
    const stagedApp = await gitClient.stage({
      sessionId: remoteSessionId,
      paths: ['src/app.ts'],
    });
    assert.equal(stagedApp.status.staged.length, 1);
    assert.equal(stagedApp.status.staged[0].path, 'src/app.ts');

    const unstagedApp = await gitClient.unstage({
      sessionId: remoteSessionId,
      paths: ['src/app.ts'],
    });
    assert.equal(unstagedApp.status.staged.length, 0);

    // Empty staging area commit must fail cleanly with 400
    await assert.rejects(
      () => gitClient.commit({ sessionId: remoteSessionId, message: 'empty should fail' }),
      { status: 400 },
    );

    const beforeBareHead = (await git(remoteBareDir, 'rev-parse', 'refs/heads/main')).trim();

    await gitClient.stage({ sessionId: remoteSessionId, paths: ['src/app.ts', 'notes.md'] });
    const committed = await gitClient.commit({
      sessionId: remoteSessionId,
      message: 'feat(app): support https scheme on remote devbox',
    });
    assert.equal(committed.deviceId, remoteDeviceId);
    assert.equal(committed.commit.subject, 'feat(app): support https scheme on remote devbox');
    assert.equal(committed.status.staged.length, 0);
    assert.equal(committed.status.ahead, 1);
    assert.equal(committed.status.behind, 0);

    // Confirm bare origin remote was NEVER pushed!
    const afterBareHead = (await git(remoteBareDir, 'rev-parse', 'refs/heads/main')).trim();
    assert.equal(afterBareHead, beforeBareHead, 'Commit MUST NEVER auto-push to remote');

    const logRes = await gitClient.log(remoteSessionId, { limit: 10 });
    assert.equal(logRes.commits.length, 2);
    assert.equal(logRes.commits[0].hash, committed.commit.hash);
    assert.equal(logRes.commits[1].subject, 'chore: initial commit');

    // Commit diff inspection
    const commitDiff = await gitClient.diff(remoteSessionId, { commit: committed.commit.hash });
    assert.match(commitDiff.diff, /src\/app\.ts/);
    assert.match(commitDiff.diff, /notes\.md/);

    // 8. Verify External Share Token is ALWAYS rejected with 403 on ALL Git endpoints
    const shareGrant = await hub.issueSessionGrant(remoteSessionId, { mode: 'reply' });
    for (const [method, url, body] of [
      ['GET', `/api/plugins/git/status?sessionId=${encodeURIComponent(remoteSessionId)}`],
      ['GET', `/api/plugins/git/diff?sessionId=${encodeURIComponent(remoteSessionId)}`],
      ['GET', `/api/plugins/git/log?sessionId=${encodeURIComponent(remoteSessionId)}`],
      ['POST', '/api/plugins/git/stage', { sessionId: remoteSessionId, paths: ['--option.txt'] }],
      ['POST', '/api/plugins/git/unstage', { sessionId: remoteSessionId, all: true }],
      ['POST', '/api/plugins/git/commit', { sessionId: remoteSessionId, message: 'nope' }],
    ] as const) {
      const res = await fetch(hubUrl + url, {
        method,
        headers: {
          authorization: 'Bearer ' + shareGrant.token,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 403, `Share Token MUST get 403 on ${method} ${url}`);
    }

    // 9. Verify Read-Only User ACL (`viewer`: read=200 with canWrite=false, write=403) and Stranger (`403` everywhere)
    const viewerStatusRes = await fetch(
      `${hubUrl}/api/plugins/git/status?sessionId=${encodeURIComponent(remoteSessionId)}`,
      { headers: { 'x-test-user': 'viewer' } },
    );
    assert.equal(viewerStatusRes.status, 200);
    const viewerStatus = (await viewerStatusRes.json()) as GitStatusResult;
    assert.equal(viewerStatus.canWrite, false);

    const viewerDiffRes = await fetch(
      `${hubUrl}/api/plugins/git/diff?sessionId=${encodeURIComponent(remoteSessionId)}&file=${encodeURIComponent('--option.txt')}`,
      { headers: { 'x-test-user': 'viewer' } },
    );
    assert.equal(viewerDiffRes.status, 200);

    const viewerLogRes = await fetch(
      `${hubUrl}/api/plugins/git/log?sessionId=${encodeURIComponent(remoteSessionId)}&limit=5`,
      { headers: { 'x-test-user': 'viewer' } },
    );
    assert.equal(viewerLogRes.status, 200);

    for (const [url, payload] of [
      ['/api/plugins/git/stage', { sessionId: remoteSessionId, paths: ['--option.txt'] }],
      ['/api/plugins/git/unstage', { sessionId: remoteSessionId, all: true }],
      ['/api/plugins/git/commit', { sessionId: remoteSessionId, message: 'read-only blocked' }],
    ] as const) {
      const res = await fetch(hubUrl + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-user': 'viewer' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 403, `Read-only user MUST get 403 on POST ${url}`);
    }

    // Stranger gets 403 even for a non-existent sessionId (no existence oracle)
    const strangerRes = await fetch(
      `${hubUrl}/api/plugins/git/status?sessionId=non-existent-session-id`,
      { headers: { 'x-test-user': 'stranger' } },
    );
    assert.equal(strangerRes.status, 403);
  },
);

test(
  'CLI (pier git status/diff/log JSON stdout), read-only MCP discovery, and standalone pier-git Skill lifecycle',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-git-cli-'));
    const stateDir = join(workDir, 'state');
    const homeDir = join(workDir, 'home');
    const repoDir = join(workDir, 'repo');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(join(homeDir, '.agents', 'skills'), { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const repoRoot = await initTempGitRepo(repoDir);
    await writeFile(join(repoRoot, 'README.md'), '# Sample Repo\n\nCLI diff test.\n');

    const session: NativeSession = {
      nativeId: 'cli-git-1',
      cwd: repoRoot,
      title: 'CLI Git Session',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };

    const hub = await createPierHub({
      stateDir,
      bindings: [{ source: repoRoot, adapter: createLocalFixtureAdapter([session]) }],
      plugins: [createGitPlugin()],
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();
    const api = new PierClient({ baseUrl, token: hub.masterToken });
    const sessionId = (await api.list()).sessions[0].id;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: new URL(baseUrl).port,
      PIER_PLUGINS: gitPluginEntry,
    };
    delete env.PIER_PLUGINS_CONFIG;

    // 1. Register plugin via `pier plugin add` and verify standalone `pier-git` Skill materialization
    const addEnv = { ...env };
    delete addEnv.PIER_PLUGINS;
    const addOut = (
      await run(process.execPath, [cliEntry, 'plugin', 'add', gitPluginEntry], { env: addEnv })
    ).stdout;
    const addJson = JSON.parse(addOut) as { added: Array<{ id: string; commands?: string[] }> };
    assert.equal(addJson.added[0].id, 'git');
    assert.deepEqual(addJson.added[0].commands, ['git']);

    const standaloneSkillPath = join(homeDir, '.agents', 'skills', 'pier-git', 'SKILL.md');
    assert.equal(
      existsSync(standaloneSkillPath),
      true,
      'Standalone pier-git/SKILL.md must be installed',
    );
    const skillBody = await readFile(standaloneSkillPath, 'utf8');
    assert.match(skillBody, /^---\nname: pier-git/m);
    assert.match(skillBody, /pier git status/);

    const printedSkill = (
      await run(process.execPath, [cliEntry, 'skill', 'print'], { env: addEnv })
    ).stdout;
    assert.match(printedSkill, /pier git status <sessionId>/);

    // 2. Measure and verify CLI `pier git status`, `pier git diff`, `pier git log --limit 10` pure JSON stdout
    const t0 = performance.now();
    const statusOut = (
      await run(process.execPath, [cliEntry, 'git', 'status', sessionId], { env: addEnv })
    ).stdout;
    const cliStatusMs = performance.now() - t0;
    const statusJson = JSON.parse(statusOut) as GitStatusResult;
    assert.equal(statusJson.isGitRepo, true);
    assert.equal(statusJson.branch, 'main');
    assert.equal(statusJson.unstaged[0].path, 'README.md');

    const diffOut = (
      await run(process.execPath, [cliEntry, 'git', 'diff', sessionId, 'README.md'], {
        env: addEnv,
      })
    ).stdout;
    const diffJson = JSON.parse(diffOut) as GitDiffResult;
    assert.match(diffJson.diff, /\+CLI diff test\./);

    const logOut = (
      await run(process.execPath, [cliEntry, 'git', 'log', sessionId, '--limit', '10'], {
        env: addEnv,
      })
    ).stdout;
    const logJson = JSON.parse(logOut) as GitLogResult;
    assert.equal(logJson.commits.length, 1);
    assert.equal(logJson.commits[0].subject, 'chore: initial commit');
    t.diagnostic(`[perf] pier git status cold CLI latency: ${cliStatusMs.toFixed(1)}ms`);

    // 3. Verify read-only MCP discovery (`git_status`, `git_diff`, `git_log` ONLY — no write tools)
    const mcp = new Client({ name: 'git-mcp-test', version: '1' });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cliEntry, 'mcp', '--access', 'read'],
        env: {
          HOME: homeDir,
          PIER_STATE_DIR: stateDir,
          PIER_PORT: new URL(baseUrl).port,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const { tools } = await mcp.listTools();
      assert.ok(tools.some((tool) => tool.name === 'pier_tools_search'));
      const searchRes = await mcp.callTool({
        name: 'pier_tools_search',
        arguments: { prefix: 'git_', limit: 20 },
      });
      const searchPayload = JSON.parse(
        (searchRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}',
      ) as { tools?: Array<{ name: string }> };
      const gitTools = (searchPayload.tools ?? []).map((tool) => tool.name).sort();
      assert.deepEqual(gitTools, ['git_diff', 'git_log', 'git_status']);

      const statusToolRes = await mcp.callTool({ name: 'git_status', arguments: { sessionId } });
      const statusPayload = JSON.parse(
        (statusToolRes.content as Array<{ type: string; text?: string }>)[0].text ?? '{}',
      ) as GitStatusResult;
      assert.equal(statusPayload.branch, 'main');

      const diffToolRes = await mcp.callTool({
        name: 'git_diff',
        arguments: { sessionId, file: 'README.md' },
      });
      const diffPayload = JSON.parse(
        (diffToolRes.content as Array<{ type: string; text?: string }>)[0].text ?? '{}',
      ) as GitDiffResult;
      assert.match(diffPayload.diff, /\+CLI diff test\./);
    } finally {
      await mcp.close();
    }
  },
);

test(
  'Playwright real pier serve E2E: Git side pane diff review, line comment -> Composer draft (send=0), stage & local commit, history, and 4-quadrant responsive checks',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-git-e2e-'));
    const stateDir = join(workDir, 'state');
    const repoDir = join(workDir, 'repo');
    const bareDir = join(workDir, 'origin.git');
    const sendLogFile = join(workDir, 'send-count.txt');
    const runtimeEntry = join(workDir, 'fixture-rt.mjs');
    const runtimeConfig = join(workDir, 'runtimes.json');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeFile(sendLogFile, '0');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const repoRoot = await initTempGitRepo(repoDir, bareDir);

    // Create staged + unstaged + untracked changes so the UI showcases all groups richly
    await writeFile(
      join(repoRoot, 'src', 'app.ts'),
      [
        'export interface Config {',
        '  host: string;',
        '  port: number;',
        '  tls?: boolean;',
        '}',
        '',
        'export function formatEndpoint(cfg: Config): string {',
        '  const scheme = cfg.tls ? "https" : "http";',
        '  return `${scheme}://${cfg.host}:${cfg.port}`;',
        '}',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(repoRoot, 'README.md'),
      '# Sample Repo\n\nUpdated documentation for Git review workbench.\n',
    );
    await git(repoRoot, 'add', 'README.md');
    await writeFile(
      join(repoRoot, 'src', 'health.ts'),
      'export function isHealthy(): boolean {\n  return true;\n}\n',
    );

    const beforeOriginHead = (await git(bareDir, 'rev-parse', 'refs/heads/main')).trim();

    await writeRuntimeExtensionFile(runtimeEntry, {
      sessionId: 'e2e-git-session',
      title: 'Git Diff 评审联调会话',
      cwd: repoRoot,
      sendLogFile,
    });
    await writeFile(runtimeConfig, JSON.stringify([{ module: runtimeEntry }]));

    const port = await freePort();
    const { baseUrl, token } = await spawnPierServe(t, {
      stateDir,
      port,
      env: {
        PIER_RUNTIME_CONFIG: runtimeConfig,
        PIER_PLUGINS: gitPluginEntry,
      },
    });

    const screenshotDir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(token));
    await page.locator('[data-testid="session-row"]').first().click();
    await page.waitForSelector('[data-testid="reply-input"]');
    await page.waitForSelector('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]');

    // 1. Open right-hand Git workbench side pane
    await page.click('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]');
    await page.waitForSelector('[data-testid="git-pane"]');
    await page.waitForSelector('[data-testid="git-file-row"][data-file-path="src/app.ts"]');
    assert.match((await page.textContent('[data-testid="git-branch-badge"]')) ?? '', /main/);

    // Select src/app.ts and wait for Unified Diff lines
    await page.click('[data-testid="git-file-row"][data-file-path="src/app.ts"]');
    await page.waitForSelector('[data-testid="git-diff-line"][data-line-kind="add"]');

    // 2. Click an added diff line -> write review comment -> submit into Composer draft (NEVER auto-send!)
    const addedLine = page.locator('[data-testid="git-diff-line"][data-line-kind="add"]').first();
    await addedLine.click();
    await page.waitForSelector('[data-testid="git-comment-box"]');
    await page.fill(
      '[data-testid="git-comment-input"]',
      '请补充端口 443 默认启用 tls 的单元测试。',
    );
    await page.click('[data-testid="git-comment-submit"]');

    const composer = page.locator('[data-testid="reply-input"]');
    await waitFor(
      async () =>
        (await editorRawValue(composer)).includes('请补充端口 443 默认启用 tls 的单元测试。'),
      'composer received line review comment',
    );
    const draftValue = await editorRawValue(composer);
    assert.match(draftValue, /\[src\/app\.ts#L\d+\]\(file:\/\/\/.*src\/app\.ts#L\d+\)/);
    assert.match(draftValue, /```diff/);
    assert.match(draftValue, /@@ /);
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0', 'Must NEVER auto-send draft');

    // Verify zero horizontal overflow on desktop
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(desktopOverflow, false, 'Desktop viewport must not horizontally overflow');

    // Capture Desktop 1440x900 Light (with Git Diff + Composer draft populated)
    if (screenshotDir) {
      await addedLine.click();
      await page.waitForSelector('[data-testid="git-comment-box"]');
      await page.screenshot({ path: join(screenshotDir, 'desktop-light-git.png') });
      await page.click('[data-testid="git-comment-cancel"]');
    }

    // 3. Toggle Dark theme and capture Desktop 1440x900 Dark
    const themeToDark = page.locator(
      'button.rail-btn[aria-label*="深色"], button.rail-btn[aria-label*="dark" i]',
    );
    await themeToDark.click();
    await delay(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-dark-git.png') });
    }

    // 4. Test Mobile 390x844 single-column toggle ("Changes list <-> Diff detail") in Dark & Light
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    // In mobile view, file list starts visible; clicking a file switches to Diff detail with back button
    await page.waitForSelector('[data-testid="git-file-list"]');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark-list.png') });
    }
    await page.click('[data-testid="git-file-row"][data-file-path="src/app.ts"]');
    await page.waitForSelector('[data-testid="git-mobile-back-btn"]');
    await page.waitForSelector('[data-testid="git-diff-line"]');
    const mobileOverflowDark = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    assert.equal(mobileOverflowDark, false, 'Mobile dark diff view must not horizontally overflow');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark-diff.png') });
    }

    // Switch back to list on mobile
    await page.click('[data-testid="git-mobile-back-btn"]');
    await page.waitForSelector('[data-testid="git-file-list"]');

    // Switch to Light theme on mobile and capture Light screenshots
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(150);
    const themeToLight = page.locator(
      'button.rail-btn[aria-label*="浅色"], button.rail-btn[aria-label*="light" i]',
    );
    await themeToLight.click();
    await delay(150);
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'mobile-light-list.png') });
      await page.click('[data-testid="git-file-row"][data-file-path="src/app.ts"]');
      await page.waitForSelector('[data-testid="git-mobile-back-btn"]');
      await page.screenshot({ path: join(screenshotDir, 'mobile-light-diff.png') });
      await page.click('[data-testid="git-mobile-back-btn"]');
      await page.waitForSelector('[data-testid="git-file-list"]');
    }

    // 5. Return to Desktop -> stage all changes -> local commit -> verify clean tree & History tab!
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(150);
    await page.click('[data-testid="git-stage-all-btn"]');
    await waitFor(
      async () =>
        (await page.locator('[data-testid="git-file-row"][data-staged="false"]').count()) === 0 &&
        (await page.locator('[data-testid="git-file-row"][data-staged="true"]').count()) === 3,
      'all 3 files staged',
    );

    await page.fill('[data-testid="git-commit-input"]', 'feat: add tls flag and health check');
    await page.click('[data-testid="git-commit-btn"]');
    await page.waitForSelector('[data-testid="git-clean-state"]');

    // Switch to History tab and verify the new commit appears and opens its diff
    await page.click('[data-testid="git-tab-history"]');
    await page.waitForSelector('[data-testid="git-commit-row"]');
    const firstCommitText = await page
      .locator('[data-testid="git-commit-row"]')
      .first()
      .textContent();
    assert.match(firstCommitText ?? '', /feat: add tls flag and health check/);

    await page.locator('[data-testid="git-commit-row"]').first().click();
    await page.waitForSelector('[data-testid="git-diff-line"]');

    // Verify zero auto-send, zero auto-push, zero page/console errors!
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0');
    const afterOriginHead = (await git(bareDir, 'rev-parse', 'refs/heads/main')).trim();
    assert.equal(afterOriginHead, beforeOriginHead, 'UI Commit must NEVER auto-push');
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  },
);

test(
  'Playwright E2E: Git side pane trigger hides on non-Git directory and appears on Git repo with TTL cache',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const work = await mkdtemp(join(tmpdir(), 'pier-git-visibility-'));
    t.after(() => rm(work, { recursive: true, force: true }));

    const stateDir = join(work, 'state');
    const repoDir = join(work, 'git-repo');
    const plainDir = join(work, 'plain-dir');
    const runtimeEntry = join(work, 'fixture-multi-runtime.mjs');
    const runtimeConfig = join(work, 'runtimes.json');

    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(plainDir, { recursive: true });
    const repoRoot = await initTempGitRepo(repoDir);
    const plainRoot = await realpath(plainDir);

    await writeFile(
      runtimeEntry,
      `
export default {
  protocolVersion: 1,
  id: 'fixture-git-vis',
  label: 'Fixture Visibility Runtime',
  create() {
    const now = Date.now();
    const sessions = [
      {
        nativeId: 'non-git-session',
        title: '普通非 Git 目录会话',
        cwd: ${JSON.stringify(plainRoot)},
        updatedAt: new Date(now).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'real-git-session',
        title: '真实 Git 仓库会话',
        cwd: ${JSON.stringify(repoRoot)},
        updatedAt: new Date(now - 10_000).toISOString(),
        activity: { state: 'idle' },
      },
    ];
    return {
      source: ${JSON.stringify(work)},
      adapter: {
        agent: 'fixture-git-vis',
        async list() {
          return sessions;
        },
        async lookup(id) {
          const hit = sessions.find((s) => s.nativeId === id);
          if (!hit) throw new Error('missing session');
          return hit;
        },
        async read(id) {
          const hit = sessions.find((s) => s.nativeId === id);
          if (!hit) throw new Error('missing session');
          return {
            session: hit,
            access: { mode: 'reply' },
            messages: [
              { id: id + '-m1', turnId: id + '-t1', role: 'assistant', text: 'Ready in ' + hit.cwd },
            ],
          };
        },
        async send(id) {
          return { nativeId: id };
        },
      },
    };
  },
};
`,
    );
    await writeFile(runtimeConfig, JSON.stringify([{ module: runtimeEntry }]));

    const port = await freePort();
    const { baseUrl, token } = await spawnPierServe(t, {
      stateDir,
      port,
      env: {
        PIER_RUNTIME_CONFIG: runtimeConfig,
        PIER_PLUGINS: gitPluginEntry,
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const statusRequests: Array<{ sessionId: string; status: number }> = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      try {
        const url = new URL(res.url());
        if (url.pathname === '/api/plugins/git/status') {
          statusRequests.push({
            sessionId: url.searchParams.get('sessionId') ?? '',
            status: res.status(),
          });
        }
      } catch {
        /* ignore */
      }
    });

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(token));
    await page.locator('[data-testid="session-row"]', { hasText: '普通非 Git 目录会话' }).click();
    await page.waitForSelector('[data-testid="reply-input"]');

    // 1. Selected non-Git directory session -> probe settles to 200 { isGitRepo: false } and Git trigger stays hidden!
    await page.getByTestId('thread-title').getByText('普通非 Git 目录会话').waitFor();
    await waitFor(() => statusRequests.length >= 1, 'initial non-git status probe completed');
    await delay(200);
    assert.equal(statusRequests[0]?.status, 200);
    assert.equal(
      await page.locator('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]').count(),
      0,
      'Git button must remain hidden on a non-Git directory',
    );

    // 2. Switch to the real Git repo session -> Git trigger smoothly appears!
    await page.locator('.session-row', { hasText: '真实 Git 仓库会话' }).click();
    await page.getByTestId('thread-title').getByText('真实 Git 仓库会话').waitFor();
    await page.waitForSelector('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]', {
      timeout: 10_000,
    });
    const probeCountAfterRepo = statusRequests.length;
    assert.ok(probeCountAfterRepo >= 2, 'expected probe for Git repo session');

    // 3. Switch back to non-Git session -> Git button disappears immediately with zero extra probe requests (TTL cache hit)!
    await page.locator('.session-row', { hasText: '普通非 Git 目录会话' }).click();
    await page.getByTestId('thread-title').getByText('普通非 Git 目录会话').waitFor();
    await delay(200);
    assert.equal(
      await page.locator('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]').count(),
      0,
      'Git button must hide again on non-Git session',
    );
    assert.equal(
      statusRequests.length,
      probeCountAfterRepo,
      'Cached non-Git directory should not re-trigger /api/plugins/git/status within TTL',
    );

    // 4. Switch back to Git repo session -> Git button reappears immediately from TTL cache without extra probe!
    await page.locator('.session-row', { hasText: '真实 Git 仓库会话' }).click();
    await page.getByTestId('thread-title').getByText('真实 Git 仓库会话').waitFor();
    await page.waitForSelector('[data-testid="plugin-sidepane-trigger"][data-plugin="git"]', {
      timeout: 5_000,
    });
    await delay(150);
    assert.equal(
      statusRequests.length,
      probeCountAfterRepo,
      'Cached Git repo directory should not re-trigger /api/plugins/git/status within TTL',
    );

    assert.deepEqual(pageErrors, []);
    assert.deepEqual(consoleErrors, []);
  },
);
