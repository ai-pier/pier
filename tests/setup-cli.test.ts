import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binPath = fileURLToPath(new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url));
const installerPath = fileURLToPath(new URL('../packages/setup/install.sh', import.meta.url));
const manifestPath = fileURLToPath(new URL('../packages/setup/package.json', import.meta.url));
const releaseWorkflowPath = fileURLToPath(
  new URL('../.github/workflows/release.yml', import.meta.url),
);

interface SetupModule {
  DEFAULT_FALLBACK_RUNTIMES: string[];
  DETECTABLE_RUNTIMES: string[];
  ACP_PRESET_RUNTIMES: string[];
  DEFAULT_PLUGINS: string[];
  parseSetupArgs: (argv: string[]) => Record<string, unknown>;
  buildInstallArgs: (parsed: Record<string, unknown>) => string[];
  checkPlatform: (platform: string) => { supported: boolean; message: string };
  formatHelp: (version?: string) => string;
  parseSupportedRuntimeShorthands: (helpText: string) => Set<string>;
  filterRuntimePlanForCli: (
    runtimePlan: { detected: string[]; selected: string[]; source: string },
    supportedShorthands: Set<string>,
  ) => {
    source: string;
    detected: string[];
    selected: string[];
    toRegister: string[];
    rejected: string[];
    warnings: string[];
  };
  detectLocalRuntimes: (options?: Record<string, unknown>) => {
    detected: string[];
    selected: string[];
    source: string;
  };
  detectSshContext: (options?: Record<string, unknown>) => {
    isSsh: boolean;
    user: string | null;
    host: string | null;
    serverIp: string | null;
    port: number;
    localUrl: string;
    sshForwardCommand: string | null;
    ideAutoForwardHint: string | null;
  };
  runSetupCli: (argv?: string[], env?: NodeJS.ProcessEnv, deps?: Record<string, unknown>) => number;
}

async function loadSetupModule(): Promise<SetupModule> {
  return (await import(
    new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url).href
  )) as SetupModule;
}

test('@ai-pier/setup argument parsing, help output, and platform checks', async () => {
  const mod = await loadSetupModule();

  const parsed = mod.parseSetupArgs([
    '--hub',
    'https://hub.example.com',
    '--pair=ABCD-1234',
    '--registry',
    'https://registry.example.org',
    '--name',
    'devbox-01',
    '--no-open',
  ]);
  assert.equal(parsed.hub, 'https://hub.example.com');
  assert.equal(parsed.pair, 'ABCD-1234');
  assert.equal(parsed.registry, 'https://registry.example.org');
  assert.equal(parsed.name, 'devbox-01');
  assert.equal(parsed.noOpen, true);
  assert.deepEqual(parsed.passthrough, ['--no-open']);
  assert.deepEqual(mod.buildInstallArgs(parsed), [
    '--hub',
    'https://hub.example.com',
    '--pair',
    'ABCD-1234',
    '--name',
    'devbox-01',
    '--registry',
    'https://registry.example.org',
    '--no-open',
  ]);

  const extended = mod.parseSetupArgs([
    '--runtimes',
    'codex, claude, codex',
    '--plugins=matters,terminal',
    '--json',
    '--dry-run',
  ]);
  assert.deepEqual(extended.runtimes, ['codex', 'claude']);
  assert.deepEqual(extended.plugins, ['matters', 'terminal']);
  assert.equal(extended.json, true);
  assert.equal(extended.dryRun, true);
  assert.equal(extended.installPlugins, true);

  const minimal = mod.parseSetupArgs(['--minimal', '--no-auto-runtimes', '--no-skill']);
  assert.equal(minimal.minimal, true);
  assert.equal(minimal.installPlugins, false);
  assert.equal(minimal.autoRuntimes, false);
  assert.equal(minimal.syncSkill, false);

  assert.throws(() => mod.parseSetupArgs(['--pair', 'ABCD-1234']), /--pair requires --hub/);
  assert.throws(() => mod.parseSetupArgs(['--token', 'tok-123']), /--token requires --hub/);
  assert.throws(() => mod.parseSetupArgs(['--hub']), /Missing value for --hub/);
  assert.throws(() => mod.parseSetupArgs(['--runtimes', ' , ']), /Empty value for --runtimes/);
  assert.throws(() => mod.parseSetupArgs(['--plugins=']), /Empty value for --plugins/);
  assert.throws(
    () => mod.parseSetupArgs(['--registry', '--no-open']),
    /Missing value for --registry/,
  );

  assert.equal(mod.checkPlatform('darwin').supported, true);
  assert.equal(mod.checkPlatform('linux').supported, true);
  const win = mod.checkPlatform('win32');
  assert.equal(win.supported, true);
  assert.equal(mod.checkPlatform('freebsd').supported, false);

  const helpText = mod.formatHelp('0.9.4');
  assert.match(helpText, /--hub <origin>/);
  assert.match(helpText, /--pair <code>/);
  assert.match(helpText, /--registry <url>/);
  assert.match(helpText, /--runtimes <csv>/);
  assert.match(helpText, /--plugins <csv>/);
  assert.match(helpText, /--minimal/);
  assert.match(helpText, /--json/);
  assert.match(helpText, /--dry-run/);
});

test('@ai-pier/setup local runtime detection and SSH context resolution', async () => {
  const mod = await loadSetupModule();

  const detectedByFiles = mod.detectLocalRuntimes({
    env: { CODEX_HOME: '/virtual/codex' },
    homeDir: '/virtual/home',
    platform: 'linux',
    commandExists: (cmd: string) => cmd === 'agy',
    pathExists: (p: string) => p === '/virtual/codex' || p === '/virtual/home/.gemini/antigravity',
  });
  assert.deepEqual(detectedByFiles.detected, ['codex', 'agy-app', 'agy']);
  assert.deepEqual(detectedByFiles.selected, ['codex', 'agy-app', 'agy']);
  assert.equal(detectedByFiles.source, 'auto');

  assert.deepEqual(mod.DETECTABLE_RUNTIMES, [
    'codex',
    'claude',
    'agy-app',
    'agy',
    'gemini',
    'opencode',
  ]);

  const detectedAcpClis = mod.detectLocalRuntimes({
    env: {},
    homeDir: '/virtual/home',
    platform: 'linux',
    commandExists: (cmd: string) => cmd === 'gemini' || cmd === 'opencode',
    pathExists: () => false,
  });
  assert.deepEqual(detectedAcpClis.detected, ['gemini', 'opencode']);
  assert.deepEqual(detectedAcpClis.selected, ['gemini', 'opencode']);
  assert.equal(detectedAcpClis.source, 'auto');

  // Shared ~/.gemini directory alone must not trigger Gemini CLI false positives
  const sharedGeminiDirOnly = mod.detectLocalRuntimes({
    env: {},
    homeDir: '/virtual/home',
    platform: 'linux',
    commandExists: () => false,
    pathExists: (p: string) =>
      p === '/virtual/home/.gemini' || p === '/virtual/home/.gemini/antigravity',
  });
  assert.deepEqual(sharedGeminiDirOnly.detected, ['agy-app']);
  assert.deepEqual(sharedGeminiDirOnly.selected, ['agy-app']);

  const fallback = mod.detectLocalRuntimes({
    env: {},
    homeDir: '/empty/home',
    platform: 'linux',
    commandExists: () => false,
    pathExists: () => false,
  });
  assert.deepEqual(fallback.detected, []);
  assert.deepEqual(fallback.selected, ['codex', 'claude', 'agy-app']);
  assert.equal(fallback.source, 'fallback');

  const overridden = mod.detectLocalRuntimes({
    env: {},
    homeDir: '/empty/home',
    commandExists: () => false,
    pathExists: () => false,
    overrideRuntimes: ['claude'],
  });
  assert.deepEqual(overridden.selected, ['claude']);
  assert.equal(overridden.source, 'flag');

  const disabled = mod.detectLocalRuntimes({
    env: {},
    homeDir: '/empty/home',
    commandExists: () => true,
    pathExists: () => true,
    autoRuntimes: false,
  });
  assert.deepEqual(disabled.selected, []);
  assert.equal(disabled.source, 'disabled');

  const localCtx = mod.detectSshContext({
    env: {},
    getHostname: () => 'macbook-pro',
    getUserInfo: () => ({ username: 'alice' }),
  });
  assert.equal(localCtx.isSsh, false);
  assert.equal(localCtx.localUrl, 'http://127.0.0.1:4477');
  assert.equal(localCtx.sshForwardCommand, null);
  assert.equal(localCtx.ideAutoForwardHint, null);

  const sshNamedHost = mod.detectSshContext({
    env: {
      SSH_CONNECTION: '198.51.100.2 54321 192.0.2.42 22',
      USER: 'alice',
    },
    getHostname: () => 'gpu-dev-01',
    getUserInfo: () => ({ username: 'alice' }),
  });
  assert.equal(sshNamedHost.isSsh, true);
  assert.equal(sshNamedHost.sshForwardCommand, 'ssh -N -L 4477:127.0.0.1:4477 alice@gpu-dev-01');
  assert.equal(sshNamedHost.serverIp, '192.0.2.42');
  assert.match(sshNamedHost.ideAutoForwardHint ?? '', /Remote-SSH/);
  assert.match(sshNamedHost.ideAutoForwardHint ?? '', /192\.0\.2\.42/);

  const sshGenericHost = mod.detectSshContext({
    env: {
      SSH_CONNECTION: '198.51.100.2 54321 192.0.2.88 22',
      PIER_PORT: '5588',
    },
    getHostname: () => 'ubuntu',
    getUserInfo: () => ({ username: 'bob' }),
  });
  assert.equal(sshGenericHost.isSsh, true);
  assert.equal(sshGenericHost.localUrl, 'http://127.0.0.1:5588');
  assert.equal(sshGenericHost.sshForwardCommand, 'ssh -N -L 5588:127.0.0.1:5588 bob@192.0.2.88');
  assert.doesNotMatch(sshGenericHost.sshForwardCommand ?? '', /<user>|<host>/);
});

test('@ai-pier/setup online orchestration handles SSH, plugin failure degradation, and JSON output', async () => {
  const mod = await loadSetupModule();
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let stdoutBuf = '';
  let stderrBuf = '';

  const exitCode = mod.runSetupCli(
    ['--json'],
    {
      USER: 'devuser',
      SSH_CONNECTION: '198.51.100.9 51234 192.0.2.77 22',
      PATH: '/usr/bin:/bin',
    },
    {
      platform: 'linux',
      homeDir: '/virtual/home',
      getHostname: () => 'dev-node-07',
      getUserInfo: () => ({ username: 'devuser' }),
      commandExists: (cmd: string) => cmd === 'codex' || cmd === 'claude',
      pathExists: () => false,
      stdout: {
        write(chunk: string) {
          stdoutBuf += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          stderrBuf += chunk;
        },
      },
      spawnSync(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) {
        calls.push({ cmd, args });
        if (cmd === 'bash') {
          const metaFile = opts?.env?.PIER_SETUP_META_FILE;
          assert.ok(metaFile, 'expected PIER_SETUP_META_FILE during install-only');
          writeFileSync(
            metaFile,
            JSON.stringify({
              nodeBin: '/opt/node24/bin/node',
              cliBin: '/opt/pier/cli.js',
              releaseDir: '/opt/pier',
              installRoot: '/opt/pier-root',
            }),
          );
          return { status: 0, stdout: 'installed\n', stderr: '' };
        }
        const pierArgs = args.slice(1);
        if (pierArgs[0] === 'plugin' && pierArgs[2] === 'preview') {
          return { status: 1, stdout: '', stderr: '404 Not Found: @ai-pier/plugin-preview' };
        }
        if (pierArgs[0] === 'open' && pierArgs[1] === '--print') {
          return {
            status: 0,
            stdout: 'http://127.0.0.1:4477/?open=1#invite=one-time-token\n',
            stderr: 'ssh hint on stderr\n',
          };
        }
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      },
    },
  );

  assert.equal(exitCode, 0, stderrBuf);
  assert.equal(stderrBuf, '');
  const payload = JSON.parse(stdoutBuf);
  assert.equal(payload.ok, true);
  assert.equal(payload.dryRun, false);
  assert.equal(payload.isSsh, true);
  assert.equal(payload.headless, true);
  assert.equal(payload.mode, 'standalone');
  assert.deepEqual(payload.runtimes.registered, ['codex', 'claude']);
  assert.deepEqual(payload.plugins.installed, ['matters', 'terminal']);
  assert.deepEqual(payload.plugins.failed, ['preview']);
  assert.equal(payload.skill.synced, true);
  assert.equal(payload.access.localUrl, 'http://127.0.0.1:4477');
  assert.equal(payload.access.loginUrl, 'http://127.0.0.1:4477/?open=1#invite=one-time-token');
  assert.equal(
    payload.access.sshForwardCommand,
    'ssh -N -L 4477:127.0.0.1:4477 devuser@dev-node-07',
  );
  assert.match(payload.access.ideAutoForwardHint, /Remote-SSH/);
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /Plugin "preview"/);
  assert.ok(Array.isArray(payload.nextSteps) && payload.nextSteps.length >= 2);
  // Ensure headless SSH never called interactive `pier open` without `--print`.
  assert.ok(
    !calls.some((c) => c.cmd === '/opt/node24/bin/node' && c.args[1] === 'open' && !c.args[2]),
  );
});

test('@ai-pier/setup guards gemini/opencode shorthands against older @ai-pier/cli versions', async (t) => {
  const mod = await loadSetupModule();

  // Verify real local CLI help output is parsed cleanly by parseSupportedRuntimeShorthands
  // Use an isolated state dir and strip developer extension env vars so local machine config never flakes the test.
  const helpStateDir = await mkdtemp(join(tmpdir(), 'pier-setup-help-'));
  t.after(() => rm(helpStateDir, { recursive: true, force: true }));
  const helpEnv: NodeJS.ProcessEnv = { ...process.env, PIER_STATE_DIR: helpStateDir };
  delete helpEnv.PIER_CLI_EXTENSIONS;
  delete helpEnv.PIER_PLUGINS_CONFIG;
  delete helpEnv.PIER_PLUGINS;
  const cliPath = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
  const realHelp = spawnSync(process.execPath, [cliPath, 'runtime', 'add', '--help'], {
    encoding: 'utf8',
    env: helpEnv,
  });
  assert.equal(realHelp.status, 0, realHelp.stderr);
  const currentSupported = mod.parseSupportedRuntimeShorthands(
    `${realHelp.stdout}\n${realHelp.stderr}`,
  );
  assert.equal(currentSupported.has('gemini'), true);
  assert.equal(currentSupported.has('opencode'), true);
  assert.equal(currentSupported.has('acp'), true);

  const oldHelpText =
    'Usage: pier runtime add [options] <targets...>\n\n安装并注册一个或多个运行时（支持简称 codex / claude / agy / agy-app、npm 包名、.tgz 或本地模块路径）\n';
  const oldSupported = mod.parseSupportedRuntimeShorthands(oldHelpText);
  assert.equal(oldSupported.has('codex'), true);
  assert.equal(oldSupported.has('gemini'), false);
  assert.equal(oldSupported.has('opencode'), false);

  // Case 1: Only gemini detected locally + older CLI -> skips gemini, falls back safely, never runs `runtime add gemini`
  const oldCliCalls: string[][] = [];
  let oldStdout = '';
  const oldExit = mod.runSetupCli(
    ['--cli-version', '0.11.0', '--minimal', '--no-skill', '--json'],
    { PATH: '/usr/bin:/bin' },
    {
      platform: 'linux',
      homeDir: '/virtual/home',
      commandExists: (cmd: string) => cmd === 'gemini',
      pathExists: () => false,
      stdout: {
        write(chunk: string) {
          oldStdout += chunk;
        },
      },
      stderr: { write() {} },
      spawnSync(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) {
        if (cmd === 'bash') {
          writeFileSync(
            opts.env!.PIER_SETUP_META_FILE!,
            JSON.stringify({
              nodeBin: '/opt/node24/bin/node',
              cliBin: '/opt/pier/cli.js',
              releaseDir: '/opt/pier',
              installRoot: '/opt/pier-root',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        }
        const pierArgs = args.slice(1);
        oldCliCalls.push(pierArgs);
        if (pierArgs[0] === 'runtime' && pierArgs[1] === 'add' && pierArgs[2] === '--help') {
          return { status: 0, stdout: oldHelpText, stderr: '' };
        }
        if (pierArgs[0] === 'open' && pierArgs[1] === '--print') {
          return { status: 0, stdout: 'http://127.0.0.1:4477/\n', stderr: '' };
        }
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      },
    },
  );
  assert.equal(oldExit, 0);
  const oldPayload = JSON.parse(oldStdout);
  assert.equal(oldPayload.runtimes.source, 'fallback');
  assert.deepEqual(oldPayload.runtimes.detected, ['gemini']);
  assert.deepEqual(oldPayload.runtimes.selected, ['codex', 'claude', 'agy-app']);
  assert.deepEqual(oldPayload.runtimes.registered, ['codex', 'claude', 'agy-app']);
  assert.ok(
    !oldCliCalls.some((a) => a[0] === 'runtime' && a[1] === 'add' && a[2] === 'gemini'),
    'older CLI must never receive `pier runtime add gemini`',
  );
  assert.ok(
    oldPayload.warnings.some((w: string) => /gemini/i.test(w) && /Upgrade @ai-pier\/cli/i.test(w)),
  );

  // Case 2: Explicit `--runtimes codex,opencode` + older CLI -> registers codex, rejects opencode without invoking npm install
  const flagCalls: string[][] = [];
  let flagStdout = '';
  const flagExit = mod.runSetupCli(
    [
      '--cli-version',
      '0.11.0',
      '--runtimes',
      'codex,opencode',
      '--minimal',
      '--no-skill',
      '--json',
    ],
    { PATH: '/usr/bin:/bin' },
    {
      platform: 'linux',
      homeDir: '/virtual/home',
      commandExists: () => false,
      pathExists: () => false,
      stdout: {
        write(chunk: string) {
          flagStdout += chunk;
        },
      },
      stderr: { write() {} },
      spawnSync(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) {
        if (cmd === 'bash') {
          writeFileSync(
            opts.env!.PIER_SETUP_META_FILE!,
            JSON.stringify({
              nodeBin: '/opt/node24/bin/node',
              cliBin: '/opt/pier/cli.js',
              releaseDir: '/opt/pier',
              installRoot: '/opt/pier-root',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        }
        const pierArgs = args.slice(1);
        flagCalls.push(pierArgs);
        if (pierArgs[0] === 'runtime' && pierArgs[1] === 'add' && pierArgs[2] === '--help') {
          return { status: 0, stdout: oldHelpText, stderr: '' };
        }
        if (pierArgs[0] === 'open' && pierArgs[1] === '--print') {
          return { status: 0, stdout: 'http://127.0.0.1:4477/\n', stderr: '' };
        }
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      },
    },
  );
  assert.equal(flagExit, 0);
  const flagPayload = JSON.parse(flagStdout);
  assert.equal(flagPayload.runtimes.source, 'flag');
  assert.deepEqual(flagPayload.runtimes.selected, ['codex', 'opencode']);
  assert.deepEqual(flagPayload.runtimes.registered, ['codex']);
  assert.deepEqual(flagPayload.runtimes.failed, ['opencode']);
  assert.ok(
    !flagCalls.some((a) => a[0] === 'runtime' && a[1] === 'add' && a[2] === 'opencode'),
    'older CLI must never receive `pier runtime add opencode`',
  );

  // Case 3: Matching new CLI registers detected gemini & opencode cleanly
  const newCliCalls: string[][] = [];
  let newStdout = '';
  const newExit = mod.runSetupCli(
    ['--minimal', '--no-skill', '--json'],
    { PATH: '/usr/bin:/bin' },
    {
      platform: 'linux',
      homeDir: '/virtual/home',
      commandExists: (cmd: string) => cmd === 'gemini' || cmd === 'opencode',
      pathExists: () => false,
      stdout: {
        write(chunk: string) {
          newStdout += chunk;
        },
      },
      stderr: { write() {} },
      spawnSync(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) {
        if (cmd === 'bash') {
          writeFileSync(
            opts.env!.PIER_SETUP_META_FILE!,
            JSON.stringify({
              nodeBin: '/opt/node24/bin/node',
              cliBin: '/opt/pier/cli.js',
              releaseDir: '/opt/pier',
              installRoot: '/opt/pier-root',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        }
        const pierArgs = args.slice(1);
        newCliCalls.push(pierArgs);
        if (pierArgs[0] === 'runtime' && pierArgs[1] === 'add' && pierArgs[2] === '--help') {
          return { status: 0, stdout: realHelp.stdout, stderr: '' };
        }
        if (pierArgs[0] === 'open' && pierArgs[1] === '--print') {
          return { status: 0, stdout: 'http://127.0.0.1:4477/\n', stderr: '' };
        }
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      },
    },
  );
  assert.equal(newExit, 0);
  const newPayload = JSON.parse(newStdout);
  assert.equal(newPayload.runtimes.source, 'auto');
  assert.deepEqual(newPayload.runtimes.registered, ['gemini', 'opencode']);
  assert.deepEqual(newPayload.runtimes.failed, []);
  assert.ok(newCliCalls.some((a) => a[0] === 'runtime' && a[1] === 'add' && a[2] === 'gemini'));
  assert.ok(newCliCalls.some((a) => a[0] === 'runtime' && a[1] === 'add' && a[2] === 'opencode'));
});

test('@ai-pier/setup pair mode strips --no-open from pier connect and skips pier open', async () => {
  const mod = await loadSetupModule();
  const pierCalls: string[][] = [];
  let stdoutBuf = '';

  const exitCode = mod.runSetupCli(
    ['--hub', 'https://hub.example.com', '--pair', 'ABCD-1234', '--no-open', '--minimal', '--json'],
    { PATH: '/usr/bin:/bin' },
    {
      platform: 'linux',
      homeDir: '/virtual/home',
      commandExists: () => false,
      pathExists: () => false,
      stdout: {
        write(chunk: string) {
          stdoutBuf += chunk;
        },
      },
      stderr: { write() {} },
      spawnSync(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) {
        if (cmd === 'bash') {
          writeFileSync(
            opts.env!.PIER_SETUP_META_FILE!,
            JSON.stringify({
              nodeBin: '/opt/node24/bin/node',
              cliBin: '/opt/pier/cli.js',
              releaseDir: '/opt/pier',
              installRoot: '/opt/pier-root',
            }),
          );
          return { status: 0, stdout: '', stderr: '' };
        }
        const pierArgs = args.slice(1);
        pierCalls.push(pierArgs);
        return { status: 0, stdout: '{"ok":true}\n', stderr: '' };
      },
    },
  );

  assert.equal(exitCode, 0);
  const payload = JSON.parse(stdoutBuf);
  assert.equal(payload.ok, true);
  assert.equal(payload.mode, 'pair');
  assert.deepEqual(payload.plugins.selected, []);
  assert.equal(payload.access.loginUrl, null);
  assert.equal(payload.access.hubOrigin, 'https://hub.example.com');
  assert.deepEqual(payload.warnings, []);

  const connectCalls = pierCalls.filter((args) => args[0] === 'connect');
  assert.equal(connectCalls.length, 1);
  assert.ok(connectCalls[0].includes('--restart'));
  assert.ok(!connectCalls[0].includes('--no-open'));
  assert.ok(connectCalls[0].includes('--hub') && connectCalls[0].includes('ABCD-1234'));
  assert.ok(!pierCalls.some((args) => args[0] === 'open'));
});

test('@ai-pier/setup CLI --help, --version, --dry-run --json, and invalid flags', async (t) => {
  const help = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /npx -y @ai-pier\/setup/);
  assert.match(help.stdout, /--hub <origin>/);
  assert.match(help.stdout, /--pair <code>/);
  assert.match(help.stdout, /--registry <url>/);
  assert.match(help.stdout, /--dry-run/);

  const ver = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  const bad = spawnSync(process.execPath, [binPath, '--pair', 'ONLY-CODE'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--pair requires --hub/);

  const badJson = spawnSync(process.execPath, [binPath, '--pair', 'ONLY-CODE', '--json'], {
    encoding: 'utf8',
  });
  assert.equal(badJson.status, 2);
  const badPayload = JSON.parse(badJson.stdout);
  assert.equal(badPayload.ok, false);
  assert.match(badPayload.error, /--pair requires --hub/);

  const tempHome = await mkdtemp(join(tmpdir(), 'pier-setup-dry-run-'));
  t.after(() => rm(tempHome, { recursive: true, force: true }));
  await mkdir(join(tempHome, '.codex'), { recursive: true });

  const localEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: tempHome,
    USERPROFILE: tempHome,
    USER: 'localtester',
  };
  const dryLocal = spawnSync(process.execPath, [binPath, '--dry-run', '--json'], {
    encoding: 'utf8',
    env: localEnv,
  });
  assert.equal(dryLocal.status, 0, dryLocal.stderr);
  const localReport = JSON.parse(dryLocal.stdout);
  assert.equal(localReport.ok, true);
  assert.equal(localReport.dryRun, true);
  assert.equal(localReport.isSsh, false);
  assert.equal(localReport.mode, 'standalone');
  assert.deepEqual(localReport.runtimes.detected, ['codex']);
  assert.deepEqual(localReport.plugins.selected, ['matters', 'terminal', 'preview']);
  assert.equal(localReport.access.localUrl, 'http://127.0.0.1:4477');
  assert.equal(localReport.access.sshForwardCommand, null);
  assert.equal(localReport.access.ideAutoForwardHint, null);

  const sshEnv: NodeJS.ProcessEnv = {
    ...localEnv,
    USER: 'remoteuser',
    SSH_CONNECTION: '198.51.100.10 50000 192.0.2.55 22',
  };
  const drySsh = spawnSync(process.execPath, [binPath, '--dry-run', '--json'], {
    encoding: 'utf8',
    env: sshEnv,
  });
  assert.equal(drySsh.status, 0, drySsh.stderr);
  const sshReport = JSON.parse(drySsh.stdout);
  assert.equal(sshReport.ok, true);
  assert.equal(sshReport.isSsh, true);
  assert.equal(sshReport.headless, true);
  assert.match(
    sshReport.access.sshForwardCommand,
    /^ssh -N -L 4477:127\.0\.0\.1:4477 remoteuser@\S+$/,
  );
  assert.doesNotMatch(sshReport.access.sshForwardCommand, /<user>|<host>/);
  assert.match(sshReport.access.ideAutoForwardHint, /Remote-SSH/);
});

test('POSIX setup shell syntax and options', { skip: process.platform === 'win32' }, async () => {
  const bashCheck = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' });
  assert.equal(bashCheck.status, 0, bashCheck.stderr);

  const shHelp = spawnSync('bash', [installerPath, '--help'], { encoding: 'utf8' });
  assert.equal(shHelp.status, 0, shHelp.stderr);
  assert.match(shHelp.stdout, /--hub <origin>/);
  assert.match(shHelp.stdout, /--pair <code>/);
  assert.match(shHelp.stdout, /--install-only/);

  // Piping install.sh into bash (`curl ... | bash -s -- --help`) leaves BASH_SOURCE unset.
  const shStdin = spawnSync('bash', ['-s', '--', '--help'], {
    input: await readFile(installerPath, 'utf8'),
    encoding: 'utf8',
  });
  assert.equal(shStdin.status, 0, shStdin.stderr);
  assert.match(shStdin.stdout, /--install-only/);

  const shSource = await readFile(installerPath, 'utf8');
  assert.match(shSource, /package-lock\.json/);
  assert.match(shSource, /# ai-pier-managed-shim/);

  const ps1Path = fileURLToPath(new URL('../packages/setup/install.ps1', import.meta.url));
  const ps1Source = await readFile(ps1Path, 'utf8');
  assert.match(ps1Source, /rem ai-pier-managed-shim/);
  assert.match(ps1Source, /set "PATH=%~dp0\.\.\\node;%PATH%"/);

  const shBad = spawnSync('bash', [installerPath, '--pair', 'ONLY-CODE'], { encoding: 'utf8' });
  assert.notEqual(shBad.status, 0);
  assert.match(shBad.stderr, /--pair.*--hub/);
});

test('@ai-pier/setup manifest provenance metadata and release publish order', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.name, '@ai-pier/setup');
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(manifest.bin, { 'pier-setup': './bin/pier-setup.mjs' });
  assert.deepEqual(manifest.repository, {
    type: 'git',
    url: 'https://github.com/ai-pier/pier.git',
    directory: 'packages/setup',
  });
  assert.equal(manifest.homepage, 'https://github.com/ai-pier/pier#readme');
  assert.deepEqual(manifest.bugs, { url: 'https://github.com/ai-pier/pier/issues' });
  assert.deepEqual(manifest.engines, { node: '>=18' });
  assert.ok(manifest.files.includes('bin/pier-setup.mjs'));
  assert.ok(manifest.files.includes('install.sh'));
  for (const file of ['install.ps1', 'bin/setup-options.mjs', 'bin/setup-output.mjs'])
    assert.ok(manifest.files.includes(file));

  const workflow = await readFile(releaseWorkflowPath, 'utf8');
  const pkgLine = workflow.match(/PACKAGES=\(([^)]+)\)/);
  assert.ok(pkgLine, 'expected PACKAGES array in release.yml');
  const order = pkgLine[1].trim().split(/\s+/);
  assert.ok(order.includes('setup'), 'expected setup in release PACKAGES');
  assert.ok(
    order.indexOf('cli') >= 0 && order.indexOf('setup') > order.indexOf('cli'),
    'expected @ai-pier/setup to be published after @ai-pier/cli',
  );
});
