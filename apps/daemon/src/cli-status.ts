import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import type { PierClient } from '@ai-pier/sdk';
import type { PluginLoadFailure } from './plugins.ts';
import { isLocalDaemonReachable, readLiveDaemonPid } from './daemon-probe.ts';

export interface StatusCliContext {
  program: Command;
  config: { state: string; port: number };
  client(): PierClient;
  output(value: unknown): void;
  cliVersion: string;
}

async function readLocalMaintenanceNotice(stateDir: string) {
  if (!existsSync(join(stateDir, 'upgrade-state.json'))) return undefined;
  const { localNotice } = await import('./upgrade-state.ts');
  return localNotice(stateDir);
}

function isLocalDaemonUnavailableError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'PierClientError' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'local_daemon_unavailable'
  );
}

function isClientHttpError(error: unknown): error is Error & { status?: number; code?: string } {
  return error instanceof Error && error.name === 'PierClientError';
}

export function registerStatusCommand(cli: StatusCliContext): void {
  const { program, config, client, output, cliVersion } = cli;
  program
    .command('status')
    .description('查看本机 Pier 守护进程、设备连接、运行时与会话状态')
    .option(
      '--fast',
      '极速模式：仅调用轻量级 GET /api/daemon/status，跳过 tailscale 与全量目录拉取',
    )
    .option('--json', '以 JSON 格式输出')
    .action(async (opts: { fast?: boolean }) => {
      const pid = readLiveDaemonPid(config.state);
      const outputOffline = async () => {
        output({
          running: false,
          maintenance: await readLocalMaintenanceNotice(config.state),
          version: cliVersion,
          ...(pid && { pid }),
          port: config.port,
          stateDir: config.state,
        });
      };

      if (opts.fast) {
        try {
          const status = await client().daemonStatus();
          output({
            ...status,
            ...(status.pid === undefined && pid ? { pid } : {}),
            port: config.port,
            stateDir: config.state,
          });
          return;
        } catch (error) {
          // Rolling-upgrade compatibility: an older daemon that predates GET /api/daemon/status
          // returns 404. Fall back solely to GET /api/devices (zero tailscale, zero local.list(),
          // zero /api/doctor) while keeping non-404 errors strictly fail-fast.
          if (isClientHttpError(error) && error.status === 404) {
            const workspace = await client().devices();
            let onlineDeviceCount = 0;
            for (const device of workspace.devices) {
              if (device.online) onlineDeviceCount += 1;
            }
            output({
              running: true,
              version: cliVersion,
              ...(pid && { pid }),
              deviceId: workspace.id,
              deviceName: workspace.name,
              role: workspace.role,
              paired: workspace.role === 'node',
              ...(workspace.hub && { hub: workspace.hub }),
              hubOnline:
                workspace.role === 'node' ? workspace.hub?.connection === 'connected' : true,
              deviceCount: workspace.devices.length,
              onlineDeviceCount,
              catalogCached: false,
              issues: [],
              ...(workspace.maintenance !== undefined && { maintenance: workspace.maintenance }),
              port: config.port,
              stateDir: config.state,
            });
            return;
          }
          if (isClientHttpError(error) && !isLocalDaemonUnavailableError(error)) {
            throw error;
          }
          if (!(await isLocalDaemonReachable(config.port))) {
            await outputOffline();
            return;
          }
          throw error;
        }
      }

      const reachable = await isLocalDaemonReachable(config.port);
      if (!reachable) {
        await outputOffline();
        return;
      }
      const local = client();
      const [workspace, runtimes, daemonStatus, pluginDiagnostics, runtimeDiagnostics] =
        await Promise.all([
          local.devices(),
          local.runtimes(),
          local.daemonStatus().catch(() => undefined),
          local
            .requestJson<{
              loaded: string[];
              failures: PluginLoadFailure[];
            }>('/api/plugins/diagnostics')
            .catch(() => undefined),
          local
            .requestJson<{
              runtimeFailures: Array<{
                module: string;
                id?: string;
                label?: string;
                stage: string;
                code?: string;
                error: string;
                hint: string;
              }>;
            }>('/api/doctor')
            .catch(() => undefined),
        ]);
      const needsListFallback =
        !daemonStatus || !daemonStatus.catalogCached || daemonStatus.sessionCount === undefined;
      const [list, tailscaleOrigin] = await Promise.all([
        needsListFallback ? local.list() : Promise.resolve(undefined),
        // Only a Hub exposes a local Tailscale Serve HTTPS endpoint; paired Nodes connect
        // outbound to a remote Hub and never need local Tailscale Serve probing.
        workspace.role === 'hub'
          ? import('./tailscale.ts')
              .then(({ detectTailscaleServeOrigin }) =>
                detectTailscaleServeOrigin(config.port, { timeoutMs: 1200 }),
              )
              .catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const sessionCount = list ? list.sessions.length : daemonStatus!.sessionCount!;
      const issues = list ? list.issues : daemonStatus!.issues;
      const pluginIssues = pluginDiagnostics?.failures ?? [];
      const runtimeFailures = runtimeDiagnostics?.runtimeFailures ?? [];
      output({
        running: true,
        version: cliVersion,
        ...(pid && { pid }),
        port: config.port,
        stateDir: config.state,
        role: workspace.role,
        deviceId: workspace.id,
        deviceName: workspace.name,
        ...(workspace.suggestedOrigin && { suggestedOrigin: workspace.suggestedOrigin }),
        ...(workspace.suggestedOriginSource && {
          suggestedOriginSource: workspace.suggestedOriginSource,
        }),
        ...(workspace.lanExposure && { lanExposure: workspace.lanExposure }),
        ...(tailscaleOrigin && { tailscaleOrigin }),
        ...(workspace.hub && { hub: workspace.hub }),
        ...(workspace.uplinks !== undefined && { uplinks: workspace.uplinks }),
        maintenance: workspace.maintenance,
        devices: workspace.devices,
        runtimes: runtimes.map((r) => ({ id: r.id, label: r.label })),
        sessionCount,
        issues,
        ...(pluginIssues.length > 0 && { pluginIssues }),
        ...(runtimeFailures.length > 0 && { runtimeFailures }),
      });
    });
}
