import { Command } from 'commander';
import type { PierPlugin } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import type { configuration } from './config.ts';
import { registerWorkspaceCommands } from './cli-workspace.ts';
import { registerSessionsCommands } from './cli-sessions.ts';
import { registerSessionGroupsCommands } from './cli-session-groups.ts';
import { registerQueueCommands } from './cli-queue.ts';
import { registerSessionOpsCommands } from './cli-session-ops.ts';
import { registerModelsCommands } from './cli-models.ts';
import { registerProvidersCommands } from './cli-providers.ts';
import { registerSharingCommands } from './cli-sharing.ts';
import { registerPluginsCommands } from './cli-plugins.ts';
import { registerRouteCommands } from './cli-route.ts';
import { registerDoctorCommand } from './cli-doctor-report.ts';
import { registerAutoUpdateCommands } from './cli-auto-update.ts';
import { registerAutostartCommands } from './cli-autostart.ts';
import { attachIdempotentJsonOption } from './cli-options.ts';
export { CORE_SKIP_PLUGIN_INIT_COMMANDS } from './cli-skip-plugins.ts';

export type DaemonCliConfig = ReturnType<typeof configuration>;

export interface CliContext {
  program: Command;
  config: DaemonCliConfig;
  base: string;
  client(): PierClient;
  output(value: unknown): void;
  daemonOptions: { stateDir: string; port: number; host: string };
  cliVersion: string;
  readonly plugins: PierPlugin[];
}

export function registerCoreCliCommands(cli: CliContext, entryScript?: string): void {
  registerWorkspaceCommands(cli);
  registerAutostartCommands(cli, entryScript);
  registerSessionsCommands(cli);
  registerSessionGroupsCommands(cli);
  registerQueueCommands(cli);
  registerSessionOpsCommands(cli);
  registerModelsCommands(cli);
  registerProvidersCommands(cli);
  registerSharingCommands(cli);
  registerPluginsCommands(cli);
  registerRouteCommands(cli);
  registerAutoUpdateCommands({
    program: cli.program,
    config: cli.config,
    cliVersion: cli.cliVersion,
    entryScript,
    client: cli.client,
    output: cli.output,
  });
  registerDoctorCommand(cli);
}

export interface CreateCoreCliProgramOptions {
  config: DaemonCliConfig;
  base?: string;
  client(): PierClient;
  output(value: unknown): void;
  cliVersion?: string;
  entryScript?: string;
  plugins?: PierPlugin[];
  exitOverride?: boolean;
}

export function createCoreCliProgram(options: CreateCoreCliProgramOptions): Command {
  const program = new Command().name('pier');
  if (options.exitOverride) program.exitOverride();
  const base = options.base ?? 'http://127.0.0.1:' + options.config.port;
  const plugins = options.plugins ?? [];
  const cli: CliContext = {
    program,
    config: options.config,
    base,
    client: options.client,
    output: options.output,
    daemonOptions: {
      stateDir: options.config.state,
      port: options.config.port,
      host: options.config.host,
    },
    cliVersion: options.cliVersion ?? '0.0.0-test',
    get plugins() {
      return plugins;
    },
  };
  registerCoreCliCommands(cli, options.entryScript);
  attachIdempotentJsonOption(program);
  return program;
}
