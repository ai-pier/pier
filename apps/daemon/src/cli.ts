import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { localPierConfig } from '@ai-pier/core/local';
import type { PierPlugin } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { restartCommand } from './daemon-restart-command.ts';
import { attachIdempotentJsonOption } from './cli-options.ts';
import { CORE_SKIP_PLUGIN_INIT_COMMANDS } from './cli-skip-plugins.ts';
import type { PluginLoadFailure, PluginManagement } from './plugins.ts';
import type { CliContext } from './cli-program.ts';
export type { CliContext };

const runtimeBrokerCommand = '__runtime-broker';

function readCliVersion(): string {
  for (const rel of ['../../../package.json', '../package.json']) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return '0.0.0-dev';
}

const cliVersion = readCliVersion();
const program = new Command()
  .name('pier')
  .version(cliVersion, '-v, --version', '输出 Pier CLI 版本号')
  .description('浏览、协同与组织跨设备原生 Agent 会话')
  .addHelpText(
    'after',
    [
      '',
      'Agent Guide (runtime-agnostic):',
      '  Run `pier skill print` for the CLI and installed plugin playbooks.',
      '  Run `pier skill status` to check installed Skill freshness, `pier skill path` for the bundled SKILL.md path, or `pier skill install [--target agents|claude|codex|all]` to install locally.',
    ].join('\n'),
  );
let openLocalPierFn: (() => PierClient) | undefined;
const client = (): PierClient => {
  if (!openLocalPierFn) {
    throw new Error('Local Pier client was not initialized.');
  }
  return openLocalPierFn();
};
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));

let plugins: PierPlugin[] = [];
let pluginLoadFailures: PluginLoadFailure[] = [];
let pluginManagement: PluginManagement | undefined;

function formatPluginCliErrorPayload(err: {
  code: string;
  message?: string;
  exitCode?: number;
  recoverable?: boolean;
  hint?: string;
  details?: unknown;
}) {
  const exitCode =
    typeof err.exitCode === 'number' &&
    Number.isInteger(err.exitCode) &&
    err.exitCode >= 0 &&
    err.exitCode <= 255
      ? err.exitCode
      : 1;
  const basePayload: Record<string, unknown> = {
    code: err.code,
    message: typeof err.message === 'string' ? err.message : err.code,
    exitCode,
    ...(err.recoverable !== undefined && { recoverable: err.recoverable }),
    ...(err.hint !== undefined && { hint: err.hint }),
  };
  if (err.details !== undefined) {
    try {
      const json = JSON.stringify({ ...basePayload, details: err.details });
      return { exitCode, json };
    } catch {
      return { exitCode, json: JSON.stringify(basePayload) };
    }
  }
  return { exitCode, json: JSON.stringify(basePayload) };
}

try {
  const firstArg = process.argv.slice(2).find((arg) => arg !== '--json');
  const isVersionOnly = firstArg === '-v' || firstArg === '--version';

  if (isVersionOnly) {
    // Version query requires zero config, storage, SDK, or plugin initialization.
  } else if (firstArg === 'status') {
    const localConfig = localPierConfig(process.env);
    const [{ openLocalPier }, { registerStatusCommand }] = await Promise.all([
      import('@ai-pier/sdk/local'),
      import('./cli-status.ts'),
    ]);
    openLocalPierFn = () => openLocalPier();
    registerStatusCommand({
      program,
      config: localConfig,
      client,
      output,
      cliVersion,
    });
  } else if (firstArg === 'mcp') {
    const localConfig = localPierConfig(process.env);
    const base = 'http://127.0.0.1:' + localConfig.port;
    const [{ openLocalPier }, { registerMcpCommand }] = await Promise.all([
      import('@ai-pier/sdk/local'),
      import('./cli-mcp.ts'),
    ]);
    openLocalPierFn = () => openLocalPier();
    registerMcpCommand({
      program,
      base,
      client,
    });
  } else {
    const { configuration } = await import('./config.ts');
    const config = configuration();
    const daemonOptions = { stateDir: config.state, port: config.port, host: config.host };
    const base = 'http://127.0.0.1:' + config.port;
    const cli: CliContext = {
      program,
      config,
      base,
      client,
      output,
      daemonOptions,
      cliVersion,
      get plugins() {
        return plugins;
      },
    };
    if (firstArg === restartCommand) {
      program
        .command(restartCommand, { hidden: true })
        .option('--execute')
        .option('--read-plan')
        .action(async (opts: { execute?: boolean }) => {
          const { runRestartHandoff } = await import('./daemon-restart.ts');
          return runRestartHandoff(process.argv[1], daemonOptions, !!opts.execute, cliVersion);
        });
    } else if (firstArg === runtimeBrokerCommand) {
      program
        .command(runtimeBrokerCommand, { hidden: true })
        .option('--execute')
        .action(async (opts: { execute?: boolean }) => {
          const { runRuntimeBrokerHandoff } = await import('./runtime-broker-server.ts');
          return runRuntimeBrokerHandoff(
            process.argv[1],
            { stateDir: config.state },
            !!opts.execute,
          );
        });
    } else {
      program
        .command('serve')
        .description('启动本地 HTTP 与 Web 服务')
        .action(async () => {
          const { runServeCommand } = await import('./cli-serve.ts');
          await runServeCommand({
            config,
            daemonOptions,
            cliVersion,
            entryScript: process.argv[1],
            webRoot: fileURLToPath(new URL('../../web/dist/', import.meta.url)),
            plugins,
            pluginLoadFailures,
            pluginManagement,
          });
        });
      const [{ openLocalPier }, { registerCoreCliCommands }] = await Promise.all([
        import('@ai-pier/sdk/local'),
        import('./cli-program.ts'),
      ]);
      openLocalPierFn = () => openLocalPier();
      registerCoreCliCommands(cli, process.argv[1]);
    }

    const skipPluginInit =
      firstArg === restartCommand ||
      firstArg === runtimeBrokerCommand ||
      (firstArg !== undefined && CORE_SKIP_PLUGIN_INIT_COMMANDS.has(firstArg));

    if (!skipPluginInit) {
      const [{ ensurePluginDataDir, loadPluginHost, loadPluginsIsolated }, { warnPluginFailures }] =
        await Promise.all([import('./plugins.ts'), import('./cli-options.ts')]);
      const context = {
        program,
        client,
        config: Object.freeze({
          port: config.port,
          state: config.state,
          baseUrl: base,
          ...(config.roots && { roots: Object.freeze([...config.roots]) }),
        }),
        output,
        pluginDataDir: (pluginId: string) => ensurePluginDataDir(config.state, pluginId),
      };

      if (firstArg === 'serve') {
        const host = await loadPluginHost(config.state, process.env);
        plugins = host.plugins;
        pluginLoadFailures = host.pluginFailures;
        pluginManagement = host.pluginManagement;
        warnPluginFailures(pluginLoadFailures);
      } else if (firstArg === 'skill') {
        const loaded = await loadPluginsIsolated(config.state, process.env);
        plugins = loaded.plugins;
        warnPluginFailures(loaded.failures);
      } else {
        const isHelpCommand =
          !firstArg || firstArg === '--help' || firstArg === '-h' || firstArg === 'help';
        const loaded = await loadPluginsIsolated(
          config.state,
          process.env,
          isHelpCommand ? {} : { command: firstArg },
        );
        plugins = loaded.plugins;
        const allFailures: PluginLoadFailure[] = [...loaded.failures];
        warnPluginFailures(loaded.failures);

        for (const plugin of plugins) {
          if (!plugin.cli) continue;
          const beforeCommands = new Set(program.commands);
          try {
            await plugin.cli({ ...context, env: process.env, options: {} });
          } catch (error) {
            const mutableCommands = program.commands as Command[];
            for (let idx = mutableCommands.length - 1; idx >= 0; idx--) {
              if (!beforeCommands.has(mutableCommands[idx])) {
                mutableCommands.splice(idx, 1);
              }
            }
            const message =
              `Plugin "${plugin.id}" CLI initialization failed: ` +
              (error instanceof Error ? error.message : String(error));
            const failure: PluginLoadFailure = {
              id: plugin.id,
              module: '',
              commands: loaded.pluginCommands.get(plugin.id),
              error: message,
            };
            allFailures.push(failure);
            console.error(`[pier] Warning: skipping plugin "${plugin.id}": ${message}`);
          }
        }
        const { loadCliExtensions } = await import('./cli-extensions.ts');
        await loadCliExtensions(config.state, process.env, context);

        if (firstArg && !isHelpCommand && allFailures.length > 0) {
          const hasRegistered = program.commands.some(
            (cmd) => cmd.name() === firstArg || cmd.aliases().includes(firstArg),
          );
          if (!hasRegistered) {
            const matchedFailure = allFailures.find(
              (item) => item.commands?.includes(firstArg) || item.id === firstArg,
            );
            if (matchedFailure) {
              throw new Error(matchedFailure.error);
            }
          }
        }
      }
    }
  }
  if (
    process.env.PIER_DATABASE_URL?.trim() &&
    firstArg !== 'serve' &&
    firstArg !== runtimeBrokerCommand &&
    !(firstArg === 'mcp' && process.env.PIER_MCP_SESSION_CREDENTIAL)
  ) {
    program.hook('preAction', async () => {
      const { openPostgresPier } = await import('./storage/postgres-local.ts');
      const pgClient = await openPostgresPier(process.env);
      openLocalPierFn = () => pgClient;
    });
  }
  // Ensure root and every registered Core/plugin subcommand accept `--json` idempotently.
  attachIdempotentJsonOption(program);
  // Always parse with Node argv layout (`[execPath, scriptPath, ...args]`) so running
  // under an embedded Electron desktop host with ELECTRON_RUN_AS_NODE=1 does not slice(1).
  await program.parseAsync(process.argv, { from: 'node' });
} catch (err) {
  if (err instanceof Error && err.name === 'PierClientError' && 'code' in err && 'status' in err) {
    const clientErr = err as Error & {
      code: string;
      status: number;
      requestId?: string;
      details?: unknown;
    };
    console.error(
      JSON.stringify({
        code: clientErr.code,
        message: clientErr.message,
        status: clientErr.status,
        httpRequestId: clientErr.requestId,
        ...(clientErr.details !== undefined && { details: clientErr.details }),
      }),
    );
    process.exitCode = 1;
  } else {
    const { isPierPluginCliError, PierPluginCliError } = await import('@ai-pier/core/plugin');
    if (err instanceof PierPluginCliError || isPierPluginCliError(err)) {
      const { exitCode, json } = formatPluginCliErrorPayload(err);
      console.error(json);
      process.exitCode = exitCode;
    } else {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}
