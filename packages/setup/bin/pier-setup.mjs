#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildInstallArgs,
  buildInstallOnlyArgs,
  checkPlatform,
  detectLocalRuntimes,
  filterRuntimePlanForCli,
  formatHelp,
  isAcpPresetRuntime,
  parseSetupArgs,
  parseSupportedRuntimeShorthands,
  readPackageMeta,
  resolvePluginSelection,
} from './setup-options.mjs';
import {
  buildNextSteps,
  detectSetupMode,
  detectSshContext,
  extractFirstHttpUrl,
  formatHumanSummary,
} from './setup-output.mjs';

export * from './setup-options.mjs';
export * from './setup-output.mjs';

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

  const platformCheck = checkPlatform(platform, deps.arch);
  const windows = platform === 'win32';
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

  const installerPath = fileURLToPath(
    new URL(windows ? '../install.ps1' : '../install.sh', import.meta.url),
  );
  const scriptDir = dirname(installerPath);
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
  } else if (parsed.upgrade) {
    childEnv.PIER_CLI_VERSION = 'latest';
  } else if (!childEnv.PIER_CLI_VERSION && pkg.version && pkg.version !== '0.1.0') {
    childEnv.PIER_CLI_VERSION = pkg.version;
  }

  // Preserve exact offline tarball installer UX when invoked directly without --json.
  if (!windows && isOffline && !parsed.json) {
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
    if (windows) {
      // Avoid PowerShell 7's PSModulePath shadowing Windows PowerShell 5.1 built-in modules.
      for (const key of Object.keys(childEnv)) {
        if (key.toLowerCase() === 'psmodulepath') delete childEnv[key];
      }
    }

    // Use -File with fixed switches only. Values (including URLs) are already
    // in the installer's environment. Pairing secrets only go to the CLI.
    const command = windows ? 'powershell.exe' : 'bash';
    const installArgs = windows
      ? [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          installerPath,
          '--install-only',
          ...(parsed.upgrade ? ['--upgrade'] : []),
        ]
      : [installerPath, ...buildInstallOnlyArgs(parsed)];
    if (windows) {
      logProgress('Preparing AI Pier in your Windows user profile…');
      childEnv.PIER_SETUP_NODE = process.execPath;
    }
    const installResult = runSpawn(command, installArgs, {
      windowsHide: true,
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

    const path = windows ? win32 : posix;
    const validPath = (value) => typeof value === 'string' && path.isAbsolute(value);
    if (!validPath(meta?.nodeBin) || !validPath(meta?.cliBin) || !validPath(meta?.installRoot))
      return emitFailure('Installer returned invalid runtime paths.', 1);
    const { nodeBin, cliBin } = meta;
    const pierEnv = {
      ...childEnv,
      PATH: `${path.dirname(nodeBin)}${path.delimiter}${childEnv.PATH ?? childEnv.Path ?? ''}`,
      PIER_LOG_LEVEL: childEnv.PIER_LOG_LEVEL || 'warn',
    };
    if (windows) {
      delete pierEnv.Path;
      delete pierEnv.PIER_SETUP_NODE;
      logProgress(
        `Installed ${win32.join(meta.installRoot, 'bin', 'pier.cmd')}. Open a new terminal to use pier.`,
      );
    }
    delete pierEnv.PIER_SETUP_META_FILE;
    delete pierEnv.PIER_SETUP_INSTALL_ONLY;

    const runPier = (pierArgs) =>
      runSpawn(nodeBin, [cliBin, ...pierArgs], {
        windowsHide: true,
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
        isAcpPresetRuntime(runtime),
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
          if (parsed.upgrade) rtArgs.push('--upgrade');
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
          if (parsed.upgrade) pluginArgs.push('--upgrade');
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
    if (!connectBaseArgs.includes('--restart')) connectBaseArgs.push('--restart');
    const connectRes = runPier(connectBaseArgs);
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
