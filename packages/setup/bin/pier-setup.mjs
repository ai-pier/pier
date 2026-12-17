#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { hostname as osHostname, homedir as osHomedir, tmpdir, userInfo } from 'node:os';
import { delimiter as pathDelimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_FALLBACK_RUNTIMES = ['codex', 'claude', 'agy-app'];
export const DETECTABLE_RUNTIMES = ['codex', 'claude', 'agy-app', 'agy', 'gemini', 'opencode'];
export const ACP_PRESET_RUNTIMES = ['gemini', 'opencode'];
export const DEFAULT_PLUGINS = ['matters', 'terminal', 'preview'];
const ACP_PRESET_RUNTIME_SET = new Set(ACP_PRESET_RUNTIMES);

const VALUE_FLAGS = new Set([
  '--hub',
  '--pair',
  '--invitation',
  '--token',
  '--name',
  '--pin',
  '--registry',
  '--node-mirror',
  '--cli-version',
  '--runtimes',
  '--plugins',
]);

const GENERIC_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '::1',
  'devbox',
  'ubuntu',
  'debian',
  'linux',
  'container',
  'workspace',
  'root',
  'default',
  'node',
  'pod',
  'docker',
]);

export function readPackageMeta() {
  const manifestUrl = new URL('../package.json', import.meta.url);
  return JSON.parse(readFileSync(manifestUrl, 'utf8'));
}

export function formatHelp(version = '0.1.0') {
  return [
    `@ai-pier/setup v${version} — One-command AI Pier device setup & Hub pairing (macOS / Linux)`,
    '',
    'Usage:',
    '  npx -y @ai-pier/setup [options]',
    '  pier-setup [options]',
    '',
    'Options:',
    '  --hub <origin>          Hub origin URL (e.g. https://hub.example.com or https://hub.example.com/pier-hub)',
    '  --pair <code>           One-time pairing code issued by the Hub (requires --hub)',
    '  --invitation <link>     Full pier://pair invitation link',
    '  --token <token>         Host auth Bearer token for direct enrollment (requires --hub)',
    '  --name <name>           Custom display name for this device',
    '  --pin <sha256>          Optional HTTPS certificate SHA-256 fingerprint',
    '  --runtimes <csv>        Override auto-detected runtimes (e.g. codex,claude,agy-app,gemini,opencode)',
    '  --no-auto-runtimes      Skip automatic local runtime detection & registration',
    '  --plugins <csv>         Override default plugins (default: matters,terminal,preview)',
    '  --no-plugins            Skip installing recommended official plugins',
    '  --minimal               Minimal core setup (equivalent to --no-plugins)',
    '  --no-skill              Skip syncing the bundled ai-pier Agent Skill',
    '  --registry <url>        Custom npm registry URL (default: https://registry.npmjs.org)',
    '  --node-mirror <url>     Custom Node.js binary mirror (default: https://nodejs.org/dist)',
    '  --cli-version <ver>     @ai-pier/cli version or dist-tag to install',
    '  --no-open               Do not open a browser when starting standalone (auto over SSH)',
    '  --json                  Output a single machine-readable JSON summary to stdout',
    '  --dry-run               Preview detected environment, runtimes, plugins, and access info',
    '  -v, --version           Print @ai-pier/setup version',
    '  -h, --help              Show this help message',
    '',
    'Examples:',
    '  npx -y @ai-pier/setup',
    '  npx -y @ai-pier/setup --json',
    '  npx -y @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234',
    '  npx -y @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234',
    '  npx -y @ai-pier/setup --minimal --runtimes codex,claude',
    '  npx -y @ai-pier/setup --dry-run --json',
  ].join('\n');
}

export function checkPlatform(platform = process.platform) {
  if (platform === 'darwin' || platform === 'linux') {
    return { supported: true, message: '' };
  }
  if (platform === 'win32') {
    return {
      supported: false,
      message:
        '@ai-pier/setup currently supports macOS and Linux (x64 / arm64). On Windows, please run it inside WSL2 or install Node.js >= 24.12 and run `npm install -g @ai-pier/cli` directly.',
    };
  }
  return {
    supported: false,
    message: `@ai-pier/setup currently supports macOS and Linux (x64 / arm64); unsupported platform: ${platform}.`,
  };
}

function parseCsvList(raw, flag) {
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!items.length) {
    throw new Error(`Empty value for ${flag}`);
  }
  return [...new Set(items)];
}

export function parseSetupArgs(argv) {
  const options = {
    help: false,
    version: false,
    hub: undefined,
    pair: undefined,
    invitation: undefined,
    token: undefined,
    name: undefined,
    pin: undefined,
    registry: undefined,
    nodeMirror: undefined,
    cliVersion: undefined,
    runtimes: undefined,
    autoRuntimes: true,
    plugins: undefined,
    installPlugins: true,
    minimal: false,
    syncSkill: true,
    noOpen: false,
    json: false,
    dryRun: false,
    passthrough: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      options.passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      options.version = true;
      continue;
    }
    if (arg === '--no-auto-runtimes') {
      options.autoRuntimes = false;
      options.runtimes = undefined;
      continue;
    }
    if (arg === '--no-plugins') {
      options.installPlugins = false;
      options.plugins = undefined;
      continue;
    }
    if (arg === '--minimal') {
      options.minimal = true;
      options.installPlugins = false;
      options.plugins = undefined;
      continue;
    }
    if (arg === '--no-skill') {
      options.syncSkill = false;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--no-open') {
      options.noOpen = true;
      options.passthrough.push(arg);
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex > 0 ? arg.slice(0, eqIndex) : arg;
    if (VALUE_FLAGS.has(flag)) {
      let value;
      if (eqIndex > 0) {
        value = arg.slice(eqIndex + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Missing value for ${flag}`);
        }
        value = next;
        i += 1;
      }
      if (!value.trim()) {
        throw new Error(`Empty value for ${flag}`);
      }
      switch (flag) {
        case '--hub':
          options.hub = value.trim();
          break;
        case '--pair':
          options.pair = value.trim();
          break;
        case '--invitation':
          options.invitation = value.trim();
          break;
        case '--token':
          options.token = value.trim();
          break;
        case '--name':
          options.name = value.trim();
          break;
        case '--pin':
          options.pin = value.trim();
          break;
        case '--registry':
          options.registry = value.trim();
          break;
        case '--node-mirror':
          options.nodeMirror = value.trim();
          break;
        case '--cli-version':
          options.cliVersion = value.trim();
          break;
        case '--runtimes':
          options.runtimes = parseCsvList(value, '--runtimes');
          options.autoRuntimes = true;
          break;
        case '--plugins':
          options.plugins = parseCsvList(value, '--plugins');
          options.installPlugins = true;
          options.minimal = false;
          break;
      }
      continue;
    }

    options.passthrough.push(arg);
  }

  if (options.pair && !options.hub) {
    throw new Error('--pair requires --hub <origin>');
  }
  if (options.token && !options.hub) {
    throw new Error('--token requires --hub <origin>');
  }

  return options;
}

export function buildInstallArgs(parsed) {
  const args = [];
  if (parsed.hub) args.push('--hub', parsed.hub);
  if (parsed.pair) args.push('--pair', parsed.pair);
  if (parsed.invitation) args.push('--invitation', parsed.invitation);
  if (parsed.token) args.push('--token', parsed.token);
  if (parsed.name) args.push('--name', parsed.name);
  if (parsed.pin) args.push('--pin', parsed.pin);
  if (parsed.registry) args.push('--registry', parsed.registry);
  if (parsed.nodeMirror) args.push('--node-mirror', parsed.nodeMirror);
  if (parsed.cliVersion) args.push('--cli-version', parsed.cliVersion);
  if (parsed.passthrough.length) args.push(...parsed.passthrough);
  return args;
}

function buildInstallOnlyArgs(parsed) {
  const args = ['--install-only'];
  if (parsed.registry) args.push('--registry', parsed.registry);
  if (parsed.nodeMirror) args.push('--node-mirror', parsed.nodeMirror);
  if (parsed.cliVersion) args.push('--cli-version', parsed.cliVersion);
  return args;
}

function defaultCommandExists(command, pathEnv = '') {
  if (!command || !pathEnv) return false;
  for (const dir of pathEnv.split(pathDelimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return true;
    } catch {
      // Not executable here; continue searching PATH.
    }
  }
  return false;
}

function defaultPathExists(targetPath) {
  if (!targetPath) return false;
  try {
    return existsSync(targetPath);
  } catch {
    return false;
  }
}

export function detectLocalRuntimes(options = {}) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? osHomedir();
  const pathEnv = options.pathEnv ?? env.PATH ?? '';
  const platform = options.platform ?? process.platform;
  const commandExists = options.commandExists ?? ((cmd) => defaultCommandExists(cmd, pathEnv));
  const pathExists = options.pathExists ?? defaultPathExists;

  const detected = [];
  const codexHome = env.CODEX_HOME?.trim() || join(homeDir, '.codex');
  if (commandExists('codex') || pathExists(codexHome)) {
    detected.push('codex');
  }

  const claudeHome =
    env.PIER_CLAUDE_HOME?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, '.claude');
  if (commandExists('claude') || pathExists(claudeHome)) {
    detected.push('claude');
  }

  const agyAppHome = join(homeDir, '.gemini', 'antigravity');
  if (
    pathExists(agyAppHome) ||
    (platform === 'darwin' && pathExists('/Applications/Antigravity.app'))
  ) {
    detected.push('agy-app');
  }

  if (commandExists('agy')) {
    detected.push('agy');
  }

  // Only detect Gemini CLI and OpenCode by executable presence (avoid ~/.gemini collision with Antigravity).
  if (commandExists('gemini')) {
    detected.push('gemini');
  }

  if (commandExists('opencode')) {
    detected.push('opencode');
  }

  if (options.autoRuntimes === false) {
    return { detected, selected: [], source: 'disabled' };
  }
  if (Array.isArray(options.overrideRuntimes) && options.overrideRuntimes.length > 0) {
    return {
      detected,
      selected: [...new Set(options.overrideRuntimes)],
      source: 'flag',
    };
  }
  if (detected.length > 0) {
    return { detected, selected: detected, source: 'auto' };
  }
  return {
    detected: [],
    selected: [...DEFAULT_FALLBACK_RUNTIMES],
    source: 'fallback',
  };
}

function runtimeShorthandBase(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.startsWith('@') || trimmed.includes('/') || trimmed.includes('\\')) {
    return '';
  }
  const at = trimmed.indexOf('@');
  return (at > 0 ? trimmed.slice(0, at) : trimmed).toLowerCase();
}

export function parseSupportedRuntimeShorthands(helpText) {
  const supported = new Set();
  if (typeof helpText !== 'string' || !helpText) return supported;
  // Normalize wrapped lines from CLI help output before extracting the shorthand list.
  const collapsed = helpText.replace(/\s+/g, ' ');
  const match =
    collapsed.match(/支持简称\s+([^、）)]+)/) ?? collapsed.match(/shorthands?:?\s+([^,)]+)/i);
  if (!match) return supported;
  for (const token of match[1].split(/[\/,\s]+/)) {
    const normalized = token.trim().toLowerCase();
    if (normalized) supported.add(normalized);
  }
  return supported;
}

export function filterRuntimePlanForCli(runtimePlan, supportedShorthands) {
  const warnings = [];
  const rejected = [];
  const kept = [];

  for (const runtime of runtimePlan.selected) {
    const base = runtimeShorthandBase(runtime);
    if (ACP_PRESET_RUNTIME_SET.has(base) && !supportedShorthands.has(base)) {
      if (runtimePlan.source === 'auto') {
        warnings.push(
          `Runtime "${runtime}" was detected locally, but the installed @ai-pier/cli does not support the "${base}" shorthand yet; skipped to avoid installing an unrelated npm package. Upgrade @ai-pier/cli to enable it.`,
        );
      } else {
        rejected.push(runtime);
        warnings.push(
          `Runtime "${runtime}" cannot be registered because the installed @ai-pier/cli does not support the "${base}" shorthand; upgrade @ai-pier/cli to enable it.`,
        );
      }
      continue;
    }
    kept.push(runtime);
  }

  if (runtimePlan.source === 'auto' && kept.length === 0 && runtimePlan.selected.length > 0) {
    const fallback = [...DEFAULT_FALLBACK_RUNTIMES];
    return {
      source: 'fallback',
      detected: runtimePlan.detected,
      selected: fallback,
      toRegister: fallback,
      rejected,
      warnings,
    };
  }

  return {
    source: runtimePlan.source,
    detected: runtimePlan.detected,
    selected: runtimePlan.source === 'flag' ? [...runtimePlan.selected] : kept,
    toRegister: kept,
    rejected,
    warnings,
  };
}

export function resolvePluginSelection(parsed) {
  if (!parsed.installPlugins) {
    return { selected: [], source: parsed.minimal ? 'minimal' : 'disabled' };
  }
  if (Array.isArray(parsed.plugins) && parsed.plugins.length > 0) {
    return { selected: [...parsed.plugins], source: 'flag' };
  }
  return { selected: [...DEFAULT_PLUGINS], source: 'default' };
}

function parsePort(rawPort) {
  if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
    const num = Number(rawPort.trim());
    if (num >= 1 && num <= 65535) return num;
  }
  return 4477;
}

function parseSshServerIp(sshConnection) {
  if (typeof sshConnection !== 'string' || !sshConnection.trim()) return null;
  const parts = sshConnection.trim().split(/\s+/);
  const candidate = parts[2]?.trim();
  if (!candidate) return null;
  if (candidate === '127.0.0.1' || candidate === '::1') return null;
  return candidate;
}

function isGenericHostname(name) {
  if (!name) return true;
  const normalized = name.trim().toLowerCase();
  if (!normalized || /\s/.test(normalized)) return true;
  return GENERIC_HOSTNAMES.has(normalized);
}

function resolveUsername(env, getUserInfo) {
  const envUser = env.USER?.trim();
  if (envUser && !/\s/.test(envUser)) return envUser;
  try {
    const info = getUserInfo();
    if (info?.username?.trim() && !/\s/.test(info.username)) {
      return info.username.trim();
    }
  } catch {
    // Container environments without /etc/passwd entry may throw here.
  }
  const logname = env.LOGNAME?.trim();
  if (logname && !/\s/.test(logname)) return logname;
  return 'user';
}

export function detectSshContext(options = {}) {
  const env = options.env ?? process.env;
  const getHostname = options.getHostname ?? osHostname;
  const getUserInfo = options.getUserInfo ?? userInfo;

  const isSsh = Boolean(
    env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim(),
  );
  const port = parsePort(env.PIER_PORT);
  const localUrl = `http://127.0.0.1:${port}`;

  if (!isSsh) {
    return {
      isSsh: false,
      user: null,
      host: null,
      serverIp: null,
      port,
      localUrl,
      sshForwardCommand: null,
      ideAutoForwardHint: null,
    };
  }

  const user = resolveUsername(env, getUserInfo);
  const rawHost = (() => {
    try {
      return (getHostname() ?? '').trim();
    } catch {
      return '';
    }
  })();
  const serverIp = parseSshServerIp(env.SSH_CONNECTION);
  const host = !isGenericHostname(rawHost) ? rawHost : serverIp || rawHost || '127.0.0.1';
  const sshForwardCommand = `ssh -N -L ${port}:127.0.0.1:${port} ${user}@${host}`;
  const serverIpHint =
    serverIp && serverIp !== host
      ? ` (if "${host}" does not resolve locally, replace it with ${serverIp})`
      : '';
  const ideAutoForwardHint = `If you are using VS Code, Cursor, or Antigravity Remote-SSH, port ${port} is usually forwarded automatically — open the one-time login URL directly.${serverIpHint}`;

  return {
    isSsh: true,
    user,
    host,
    serverIp,
    port,
    localUrl,
    sshForwardCommand,
    ideAutoForwardHint,
  };
}

export function detectSetupMode(parsed, env = process.env) {
  if (parsed.invitation || (parsed.hub && parsed.pair)) {
    return 'pair';
  }
  if (
    parsed.hub &&
    (parsed.token || env.PIER_ENROLL_TOKEN?.trim() || parsed.passthrough.includes('--auth-command'))
  ) {
    return 'enroll';
  }
  return 'standalone';
}

export function extractFirstHttpUrl(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      return trimmed;
    }
  }
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : null;
}

function hasOfflineCliTarball(env, scriptDir) {
  if (env.PIER_CLI_PACKAGE?.trim()) return true;
  try {
    return readdirSync(scriptDir).some(
      (name) => name.startsWith('ai-pier-cli-') && name.endsWith('.tgz'),
    );
  } catch {
    return false;
  }
}

function buildNextSteps({ mode, ssh, hubOrigin, loginUrl, dryRun }) {
  const steps = [];
  if (mode === 'standalone') {
    if (ssh.isSsh) {
      steps.push(ssh.ideAutoForwardHint);
      steps.push(`Or run on your local machine: ${ssh.sshForwardCommand}`);
      if (loginUrl) {
        steps.push(`Then open the 10-minute one-time login URL in your local browser: ${loginUrl}`);
      } else if (dryRun) {
        steps.push(
          'After setup completes, open the printed 10-minute one-time login URL in your local browser.',
        );
      } else {
        steps.push(
          `Run \`pier open --print\` anytime for a fresh 10-minute login URL (${ssh.localUrl}).`,
        );
      }
      steps.push('Want phone/browser access without port forwarding? Run `pier expose tailscale`.');
    } else {
      if (loginUrl) {
        steps.push(`Open the 10-minute one-time login URL: ${loginUrl}`);
      } else if (dryRun) {
        steps.push(
          `Setup will start the background daemon at ${ssh.localUrl} and print a 10-minute login URL.`,
        );
      } else {
        steps.push(`Open ${ssh.localUrl} or run \`pier open --print\` for a one-time login URL.`);
      }
      steps.push('Pair another machine or phone with zero server: run `pier expose tailscale`.');
    }
  } else {
    if (hubOrigin) {
      steps.push(`Device paired with Hub ${hubOrigin}. Open your Hub console to view this device.`);
    } else {
      steps.push('Device paired with the Hub. Open your Hub console to view this device.');
    }
    steps.push('Check live connection status anytime with `pier status` or `pier doctor`.');
  }
  return steps;
}

export function formatHumanSummary(report) {
  const lines = [];
  const prefix = report.dryRun ? '[dry-run] ' : '';
  lines.push('');
  lines.push(`${prefix}AI Pier setup ${report.dryRun ? 'plan' : 'complete'} (v${report.version})`);
  lines.push(`  Mode:      ${report.mode}${report.isSsh ? ' (SSH headless detected)' : ''}`);
  lines.push(
    `  Runtimes:  ${
      report.dryRun
        ? report.runtimes.selected.length
          ? `${report.runtimes.selected.join(', ')} (${report.runtimes.source})`
          : 'skipped'
        : report.runtimes.registered.length
          ? report.runtimes.registered.join(', ')
          : report.runtimes.selected.length
            ? 'none registered (see warnings)'
            : 'skipped'
    }`,
  );
  lines.push(
    `  Plugins:   ${
      report.dryRun
        ? report.plugins.selected.length
          ? `${report.plugins.selected.join(', ')} (${report.plugins.source})`
          : `skipped (${report.plugins.source})`
        : report.plugins.installed.length
          ? report.plugins.installed.join(', ')
          : report.plugins.selected.length
            ? 'none installed (see warnings)'
            : `skipped (${report.plugins.source})`
    }`,
  );
  if (report.access.loginUrl) {
    lines.push(`  Login URL: ${report.access.loginUrl}`);
  } else {
    lines.push(`  Local URL: ${report.access.localUrl}`);
  }
  if (report.isSsh && report.access.sshForwardCommand) {
    lines.push('');
    lines.push('SSH remote devbox detected:');
    lines.push(`  • ${report.access.ideAutoForwardHint}`);
    lines.push(`  • Local terminal port forward: ${report.access.sshForwardCommand}`);
  }
  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of report.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }
  if (report.nextSteps.length > 0) {
    lines.push('');
    lines.push('Next steps:');
    for (const step of report.nextSteps) {
      lines.push(`  - ${step}`);
    }
  }
  return lines.join('\n');
}

function summarizeStderr(result) {
  const raw = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
  if (!raw) return `exit code ${result.status ?? 'unknown'}`;
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine || `exit code ${result.status ?? 'unknown'}`;
}

export function runSetupCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const pkg = deps.readPackageMeta ? deps.readPackageMeta() : readPackageMeta();
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const runSpawn = deps.spawnSync ?? spawnSync;
  const platform = deps.platform ?? process.platform;
  const wantsJsonEarly = argv.includes('--json');

  const emitFailure = (message, code, extra = {}) => {
    if (wantsJsonEarly) {
      stdout.write(
        `${JSON.stringify(
          {
            ok: false,
            version: pkg.version,
            error: message,
            ...extra,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stderr.write(`Error: ${message}\n`);
      if (code === 2) {
        stderr.write('Run with --help for usage.\n');
      }
    }
    return code;
  };

  let parsed;
  try {
    parsed = parseSetupArgs(argv);
  } catch (error) {
    return emitFailure(error instanceof Error ? error.message : String(error), 2);
  }

  if (parsed.help) {
    stdout.write(`${formatHelp(pkg.version)}\n`);
    return 0;
  }
  if (parsed.version) {
    stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const platformCheck = checkPlatform(platform);
  if (!platformCheck.supported) {
    return emitFailure(platformCheck.message, 1);
  }

  const ssh = detectSshContext({
    env,
    getHostname: deps.getHostname,
    getUserInfo: deps.getUserInfo,
  });
  const headless = ssh.isSsh || parsed.noOpen || parsed.json;
  const mode = detectSetupMode(parsed, env);
  const runtimePlan = detectLocalRuntimes({
    env,
    homeDir: deps.homeDir,
    pathEnv: deps.pathEnv,
    platform,
    commandExists: deps.commandExists,
    pathExists: deps.pathExists,
    autoRuntimes: parsed.autoRuntimes,
    overrideRuntimes: parsed.runtimes,
  });
  const pluginPlan = resolvePluginSelection(parsed);

  const scriptDir = dirname(fileURLToPath(new URL('../install.sh', import.meta.url)));
  const installerPath = fileURLToPath(new URL('../install.sh', import.meta.url));
  const isOffline = hasOfflineCliTarball(env, scriptDir);

  if (parsed.dryRun) {
    const warnings = [];
    if (isOffline) {
      warnings.push(
        'Offline tarball detected; runtime & plugin auto-install steps are skipped in offline tarball mode.',
      );
    }
    const nextSteps = buildNextSteps({
      mode,
      ssh,
      hubOrigin: parsed.hub,
      loginUrl: null,
      dryRun: true,
    });
    const report = {
      ok: true,
      dryRun: true,
      version: pkg.version,
      isSsh: ssh.isSsh,
      headless,
      mode,
      runtimes: {
        source: isOffline ? 'offline' : runtimePlan.source,
        detected: runtimePlan.detected,
        selected: isOffline ? [] : runtimePlan.selected,
        registered: [],
        failed: [],
      },
      plugins: {
        source: isOffline ? 'offline' : pluginPlan.source,
        selected: isOffline ? [] : pluginPlan.selected,
        installed: [],
        failed: [],
      },
      skill: {
        planned: !isOffline && parsed.syncSkill,
        synced: false,
        target: 'all',
      },
      access: {
        localUrl: ssh.localUrl,
        loginUrl: null,
        sshForwardCommand: ssh.sshForwardCommand,
        ...(ssh.serverIp ? { sshServerIp: ssh.serverIp } : {}),
        ideAutoForwardHint: ssh.ideAutoForwardHint,
        ...(parsed.hub ? { hubOrigin: parsed.hub } : {}),
      },
      warnings,
      nextSteps,
    };
    if (parsed.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`${formatHumanSummary(report)}\n`);
    }
    return 0;
  }

  const childEnv = { ...env };
  if (parsed.registry) childEnv.PIER_NPM_REGISTRY = parsed.registry;
  if (parsed.nodeMirror) childEnv.PIER_NODE_MIRROR = parsed.nodeMirror;
  if (parsed.cliVersion) {
    childEnv.PIER_CLI_VERSION = parsed.cliVersion;
  } else if (!childEnv.PIER_CLI_VERSION && pkg.version && pkg.version !== '0.1.0') {
    childEnv.PIER_CLI_VERSION = pkg.version;
  }

  // Preserve exact offline tarball installer UX when invoked directly without --json.
  if (isOffline && !parsed.json) {
    const installArgs = buildInstallArgs(parsed);
    if (ssh.isSsh && !installArgs.includes('--no-open') && mode === 'standalone') {
      installArgs.push('--no-open');
    }
    const result = runSpawn('bash', [installerPath, ...installArgs], {
      env: childEnv,
      stdio: 'inherit',
    });
    if (result.error) {
      stderr.write(`Failed to launch installer: ${result.error.message}\n`);
      return 1;
    }
    return result.status ?? 1;
  }

  const logProgress = (message) => {
    if (!parsed.json) {
      stderr.write(`${message}\n`);
    }
  };

  const tempDir = mkdtempSync(join(tmpdir(), 'pier-setup-meta-'));
  const metaFile = join(tempDir, 'meta.json');
  try {
    childEnv.PIER_SETUP_META_FILE = metaFile;
    childEnv.PIER_SETUP_INSTALL_ONLY = '1';

    const installOnlyArgs = buildInstallOnlyArgs(parsed);
    const installResult = runSpawn('bash', [installerPath, ...installOnlyArgs], {
      env: childEnv,
      encoding: 'utf8',
      stdio: parsed.json ? ['ignore', 'pipe', 'pipe'] : ['inherit', 'inherit', 'inherit'],
    });
    if (installResult.error) {
      return emitFailure(`Failed to launch installer: ${installResult.error.message}`, 1, {
        isSsh: ssh.isSsh,
        mode,
      });
    }
    if (installResult.status !== 0) {
      return emitFailure(
        `Pier CLI installation failed: ${summarizeStderr(installResult)}`,
        installResult.status ?? 1,
        { isSsh: ssh.isSsh, mode },
      );
    }

    let meta;
    try {
      meta = JSON.parse(readFileSync(metaFile, 'utf8'));
    } catch {
      return emitFailure('Installer did not emit runtime metadata.', 1, {
        isSsh: ssh.isSsh,
        mode,
      });
    }

    const nodeBin = meta.nodeBin;
    const cliBin = meta.cliBin;
    const pierEnv = {
      ...childEnv,
      PATH: `${dirname(nodeBin)}${pathDelimiter}${childEnv.PATH ?? ''}`,
      PIER_LOG_LEVEL: childEnv.PIER_LOG_LEVEL || 'warn',
    };
    delete pierEnv.PIER_SETUP_META_FILE;
    delete pierEnv.PIER_SETUP_INSTALL_ONLY;

    const runPier = (pierArgs) =>
      runSpawn(nodeBin, [cliBin, ...pierArgs], {
        env: pierEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    const warnings = [];
    const registeredRuntimes = [];
    const failedRuntimes = [];
    const installedPlugins = [];
    const failedPlugins = [];
    let skillSynced = false;

    let effectiveRuntimePlan = {
      ...runtimePlan,
      toRegister: [...runtimePlan.selected],
    };

    if (!isOffline) {
      const needsAcpShorthandCheck = runtimePlan.selected.some((runtime) =>
        ACP_PRESET_RUNTIME_SET.has(runtimeShorthandBase(runtime)),
      );
      if (needsAcpShorthandCheck) {
        const helpRes = runPier(['runtime', 'add', '--help']);
        const supportedShorthands =
          !helpRes.error && helpRes.status === 0
            ? parseSupportedRuntimeShorthands(`${helpRes.stdout ?? ''}\n${helpRes.stderr ?? ''}`)
            : new Set();
        const filtered = filterRuntimePlanForCli(runtimePlan, supportedShorthands);
        effectiveRuntimePlan = filtered;
        warnings.push(...filtered.warnings);
        failedRuntimes.push(...filtered.rejected);
      }

      if (effectiveRuntimePlan.toRegister.length > 0) {
        logProgress(
          `Registering native Agent runtimes (${effectiveRuntimePlan.toRegister.join(', ')})…`,
        );
        for (const runtime of effectiveRuntimePlan.toRegister) {
          const rtArgs = ['runtime', 'add', runtime];
          if (parsed.registry) rtArgs.push('--registry', parsed.registry);
          const res = runPier(rtArgs);
          if (!res.error && res.status === 0) {
            registeredRuntimes.push(runtime);
          } else {
            failedRuntimes.push(runtime);
            warnings.push(
              `Runtime "${runtime}" could not be registered: ${res.error ? res.error.message : summarizeStderr(res)}`,
            );
          }
        }
      }

      if (pluginPlan.selected.length > 0) {
        logProgress(`Installing official plugins (${pluginPlan.selected.join(', ')})…`);
        for (const plugin of pluginPlan.selected) {
          const pluginArgs = ['plugin', 'add', plugin];
          if (parsed.registry) pluginArgs.push('--registry', parsed.registry);
          const res = runPier(pluginArgs);
          if (!res.error && res.status === 0) {
            installedPlugins.push(plugin);
          } else {
            failedPlugins.push(plugin);
            warnings.push(
              `Plugin "${plugin}" could not be installed: ${res.error ? res.error.message : summarizeStderr(res)}`,
            );
          }
        }
      }

      if (parsed.syncSkill) {
        logProgress('Syncing ai-pier Agent Skill…');
        const skillRes = runPier(['skill', 'install', '--target', 'all']);
        if (!skillRes.error && skillRes.status === 0) {
          skillSynced = true;
        } else {
          warnings.push(
            `Agent Skill sync skipped: ${skillRes.error ? skillRes.error.message : summarizeStderr(skillRes)}`,
          );
        }
      }
    }

    const connectBaseArgs = ['connect'];
    if (parsed.hub) connectBaseArgs.push('--hub', parsed.hub);
    if (parsed.pair) connectBaseArgs.push('--pair', parsed.pair);
    if (parsed.invitation) connectBaseArgs.push('--invitation', parsed.invitation);
    if (parsed.token) connectBaseArgs.push('--token', parsed.token);
    if (parsed.name) connectBaseArgs.push('--name', parsed.name);
    if (parsed.pin) connectBaseArgs.push('--pin', parsed.pin);
    for (const extra of parsed.passthrough) {
      if (extra === '--no-open') continue;
      connectBaseArgs.push(extra);
    }

    logProgress(
      mode === 'standalone'
        ? 'Starting background AI Pier daemon…'
        : 'Starting background AI Pier daemon & pairing with Hub…',
    );
    const shouldRestart =
      registeredRuntimes.length > 0 ||
      installedPlugins.length > 0 ||
      !connectBaseArgs.includes('--restart');
    let connectRes = runPier(
      shouldRestart && !connectBaseArgs.includes('--restart')
        ? [...connectBaseArgs, '--restart']
        : connectBaseArgs,
    );
    if (
      (connectRes.error || connectRes.status !== 0) &&
      shouldRestart &&
      !connectBaseArgs.includes('--restart')
    ) {
      const firstErr = connectRes.error ? connectRes.error.message : summarizeStderr(connectRes);
      const fallbackRes = runPier(connectBaseArgs);
      if (!fallbackRes.error && fallbackRes.status === 0) {
        warnings.push(
          `Daemon could not be restarted automatically (${firstErr}); connected to existing process. Restart your foreground Pier server to load newly added extensions.`,
        );
        connectRes = fallbackRes;
      }
    }
    if (connectRes.error || connectRes.status !== 0) {
      return emitFailure(
        `Failed to start or connect AI Pier daemon: ${connectRes.error ? connectRes.error.message : summarizeStderr(connectRes)}`,
        connectRes.status ?? 1,
        {
          isSsh: ssh.isSsh,
          mode,
          warnings,
        },
      );
    }

    let loginUrl = null;
    if (mode === 'standalone') {
      const openPrintRes = runPier(['open', '--print']);
      if (!openPrintRes.error && openPrintRes.status === 0) {
        loginUrl = extractFirstHttpUrl(openPrintRes.stdout);
      } else {
        warnings.push(
          `Could not generate one-time login URL: ${openPrintRes.error ? openPrintRes.error.message : summarizeStderr(openPrintRes)}`,
        );
      }

      if (!headless && !parsed.noOpen && !ssh.isSsh) {
        const openBrowserRes = runPier(['open']);
        if (openBrowserRes.error || openBrowserRes.status !== 0) {
          warnings.push(
            'Could not open browser automatically; open the printed login URL manually.',
          );
        }
      }
    }

    const nextSteps = buildNextSteps({
      mode,
      ssh,
      hubOrigin: parsed.hub,
      loginUrl,
      dryRun: false,
    });

    const report = {
      ok: true,
      dryRun: false,
      version: pkg.version,
      isSsh: ssh.isSsh,
      headless,
      mode,
      runtimes: {
        source: isOffline ? 'offline' : effectiveRuntimePlan.source,
        detected: effectiveRuntimePlan.detected,
        selected: isOffline ? [] : effectiveRuntimePlan.selected,
        registered: registeredRuntimes,
        failed: failedRuntimes,
      },
      plugins: {
        source: isOffline ? 'offline' : pluginPlan.source,
        selected: isOffline ? [] : pluginPlan.selected,
        installed: installedPlugins,
        failed: failedPlugins,
      },
      skill: {
        synced: skillSynced,
        target: 'all',
      },
      access: {
        localUrl: ssh.localUrl,
        loginUrl,
        sshForwardCommand: ssh.sshForwardCommand,
        ...(ssh.serverIp ? { sshServerIp: ssh.serverIp } : {}),
        ideAutoForwardHint: ssh.ideAutoForwardHint,
        ...(parsed.hub ? { hubOrigin: parsed.hub } : {}),
      },
      warnings,
      nextSteps,
    };

    if (parsed.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`${formatHumanSummary(report)}\n`);
    }
    return 0;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  process.exitCode = runSetupCli();
}
