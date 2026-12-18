import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { posix, win32 } from 'node:path';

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

export function readPackageMeta() {
  const manifestUrl = new URL('../package.json', import.meta.url);
  return JSON.parse(readFileSync(manifestUrl, 'utf8'));
}

export function formatHelp(version = '0.1.0') {
  return [
    `@ai-pier/setup v${version} — One-command AI Pier device setup & Hub pairing (macOS / Linux / Windows)`,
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
    '  --upgrade               Refresh the CLI, selected runtimes and plugins',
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

export function checkPlatform(platform = process.platform, arch = process.arch) {
  if (['darwin', 'linux', 'win32'].includes(platform) && ['x64', 'arm64'].includes(arch))
    return { supported: true, message: '' };
  return {
    supported: false,
    message: `Unsupported platform: ${platform}/${arch}. Use macOS, Linux or Windows (x64 / arm64).`,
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
    upgrade: false,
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
    if (arg === '--upgrade') {
      options.upgrade = true;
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

export function buildInstallOnlyArgs(parsed) {
  const args = ['--install-only'];
  if (parsed.registry) args.push('--registry', parsed.registry);
  if (parsed.nodeMirror) args.push('--node-mirror', parsed.nodeMirror);
  if (parsed.cliVersion) args.push('--cli-version', parsed.cliVersion);
  return args;
}

function defaultCommandExists(command, pathEnv, path) {
  if (!command || !pathEnv) return false;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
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
  const platform = options.platform ?? process.platform;
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const { join } = path;
  const homeDir = options.homeDir ?? (windows ? env.USERPROFILE : env.HOME) ?? osHomedir();
  const pathEnv = options.pathEnv ?? env.PATH ?? env.Path ?? '';
  const suffixes = windows ? ['.exe', '.cmd', '.bat'] : [''];
  const commandExists =
    options.commandExists ??
    ((cmd) => suffixes.some((suffix) => defaultCommandExists(cmd + suffix, pathEnv, path)));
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

export function runtimeShorthandBase(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.startsWith('@') || trimmed.includes('/') || trimmed.includes('\\')) {
    return '';
  }
  const at = trimmed.indexOf('@');
  return (at > 0 ? trimmed.slice(0, at) : trimmed).toLowerCase();
}

export function isAcpPresetRuntime(raw) {
  return ACP_PRESET_RUNTIME_SET.has(runtimeShorthandBase(raw));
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
