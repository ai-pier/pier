#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
    '  npx @ai-pier/setup [options]',
    '  pier-setup [options]',
    '',
    'Options:',
    '  --hub <origin>          Hub origin URL (e.g. https://hub.example.com or https://hub.example.com/pier-hub)',
    '  --pair <code>           One-time pairing code issued by the Hub (requires --hub)',
    '  --invitation <link>     Full pier://pair invitation link',
    '  --token <token>         Host auth Bearer token for direct enrollment (requires --hub)',
    '  --name <name>           Custom display name for this device',
    '  --pin <sha256>          Optional HTTPS certificate SHA-256 fingerprint',
    '  --registry <url>        Custom npm registry URL (default: https://registry.npmjs.org)',
    '  --node-mirror <url>     Custom Node.js binary mirror (default: https://nodejs.org/dist)',
    '  --cli-version <ver>     @ai-pier/cli version or dist-tag to install',
    '  --no-open               Do not open a browser when starting standalone',
    '  -v, --version           Print @ai-pier/setup version',
    '  -h, --help              Show this help message',
    '',
    'Examples:',
    '  npx @ai-pier/setup --hub https://hub.example.com --pair ABCD-1234',
    '  npx @ai-pier/setup --hub https://hub.example.com/pier-hub --pair ABCD-1234',
    '  npx @ai-pier/setup --registry https://registry.npmmirror.com --no-open',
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

export function runSetupCli(argv = process.argv.slice(2), env = process.env) {
  const pkg = readPackageMeta();
  let parsed;
  try {
    parsed = parseSetupArgs(argv);
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write('Run with --help for usage.\n');
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${formatHelp(pkg.version)}\n`);
    return 0;
  }
  if (parsed.version) {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const platformCheck = checkPlatform(process.platform);
  if (!platformCheck.supported) {
    process.stderr.write(`${platformCheck.message}\n`);
    return 1;
  }

  const installerPath = fileURLToPath(new URL('../install.sh', import.meta.url));
  const installArgs = buildInstallArgs(parsed);
  const childEnv = { ...env };
  if (parsed.registry) childEnv.PIER_NPM_REGISTRY = parsed.registry;
  if (parsed.nodeMirror) childEnv.PIER_NODE_MIRROR = parsed.nodeMirror;
  if (parsed.cliVersion) {
    childEnv.PIER_CLI_VERSION = parsed.cliVersion;
  } else if (!childEnv.PIER_CLI_VERSION && pkg.version && pkg.version !== '0.1.0') {
    childEnv.PIER_CLI_VERSION = pkg.version;
  }

  const result = spawnSync('bash', [installerPath, ...installArgs], {
    env: childEnv,
    stdio: 'inherit',
  });
  if (result.error) {
    process.stderr.write(`Failed to launch installer: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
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
