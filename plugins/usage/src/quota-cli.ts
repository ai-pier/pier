import type { Command } from 'commander';
import type { QuotaMetric, QuotaOwner, QuotaView, QuotaWindow } from '@ai-pier/core';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { QuotaClient } from './quota-client.ts';
import {
  quotaTargetKey,
  type QuotaOverviewResponse,
  type QuotaSessionResponse,
} from './quota-model.ts';

function formatMetric(metric: QuotaMetric): string {
  if (metric.kind === 'percent') return `${metric.remainingPercent.toFixed(1)}% left`;
  if (metric.kind === 'amount') {
    const unit = metric.unitLabel ?? metric.currency ?? metric.unit;
    if (metric.remaining !== undefined && metric.limit !== undefined) {
      return `${metric.remaining}/${metric.limit} ${unit}`;
    }
    if (metric.remaining !== undefined) return `${metric.remaining} ${unit} left`;
    if (metric.used !== undefined) return `${metric.used} ${unit} used`;
    return unit;
  }
  if (metric.kind === 'unlimited') return 'unlimited';
  return 'unknown';
}

function formatWindowLine(window: QuotaWindow): string {
  const parts = [`    - ${window.label} (${window.id}): ${formatMetric(window.metric)}`];
  if (window.state) parts.push(`[${window.state}]`);
  if (window.resetsAt) parts.push(`resets ${window.resetsAt}`);
  return parts.join(' ');
}

function formatOwner(view: QuotaView): string {
  return view.target.owner.kind === 'runtime'
    ? `runtime:${view.target.owner.agent}`
    : `provider:${view.target.owner.providerId}`;
}

function formatViewBlock(view: QuotaView): string[] {
  const header = `  ${formatOwner(view)} [${view.freshness}/${view.connectivity}]`;
  if (view.current.kind === 'available') {
    const snap = view.current.snapshot;
    const lines = [`${header} — ${snap.label} (observed ${snap.observedAt})`];
    for (const window of snap.windows) lines.push(formatWindowLine(window));
    return lines;
  }
  if (view.current.kind === 'unavailable') {
    return [`${header} — unavailable (${view.current.reason})`];
  }
  const retry = view.current.retryAt ? ` · retry ${view.current.retryAt}` : '';
  return [`${header} — failed (${view.current.code}${retry})`];
}

export function formatQuotaOverviewText(data: QuotaOverviewResponse): string {
  const lines: string[] = ['AI Pier Account Quota'];
  if (data.devices.length === 0) {
    lines.push('No authorized devices found.');
    return lines.join('\n') + '\n';
  }
  for (const device of data.devices) {
    lines.push('');
    lines.push(
      `Device: ${device.deviceName} (${device.deviceId}) · ${device.online ? 'online' : 'offline'} · status=${device.status}`,
    );
    if (device.status === 'hidden') {
      lines.push('  Quota hidden for current caller.');
      continue;
    }
    if (device.views.length === 0) {
      lines.push('  No quota views observed.');
      continue;
    }
    for (const view of device.views) lines.push(...formatViewBlock(view));
  }
  return lines.join('\n') + '\n';
}

export function formatQuotaSessionText(data: QuotaSessionResponse): string {
  const lines: string[] = [
    `Session Quota: ${data.attribution.sessionId} (${data.attribution.agent} · channel=${data.attribution.channel})`,
    `Visibility: ${data.quotaVisibility} · canRefresh=${data.canRefresh}`,
  ];
  if (data.view) lines.push(...formatViewBlock(data.view));
  return lines.join('\n') + '\n';
}

export function formatQuotaViewText(view: QuotaView): string {
  const lines: string[] = [
    `Refreshed Quota (${view.target.deviceId} · ${view.target.sourceBindingId})`,
    ...formatViewBlock(view),
  ];
  return lines.join('\n') + '\n';
}

interface QuotaCliOptions {
  device?: string;
  refresh?: boolean;
  source?: string;
  agent?: string;
  provider?: string;
  json?: boolean;
}

export function attachQuotaCommand(parent: Command, ctx: PierPluginCliContext): void {
  const { output } = ctx;
  const quotaClient = () => new QuotaClient(ctx.client() as PierClient);

  parent
    .command('quota [sessionId]')
    .description(
      '查看或刷新已授权的账号配额窗口或单会话配额归属（默认只读，传 --refresh 主动刷新）',
    )
    .option('--device <id>', '按设备 ID 筛选或指定主动刷新目标设备')
    .option(
      '--refresh',
      '触发上游主动配额刷新（POST /plugins/usage/quota/refresh 或会话级 refresh）',
    )
    .option('--source <sourceBindingId>', '配合 --refresh 指定精确 sourceBindingId')
    .option('--agent <agent>', '配合 --refresh 指定 runtime 归属引擎（与 --provider 互斥）')
    .option('--provider <providerId>', '配合 --refresh 指定 provider 归属 ID（与 --agent 互斥）')
    .option('--json', '输出结构化 JSON')
    .action(async (sessionId: string | undefined, opts: QuotaCliOptions, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as {
        device?: string;
        refresh?: boolean;
        json?: boolean;
      };
      const device = opts.device ?? globals.device;
      const refresh = Boolean(opts.refresh || globals.refresh);
      const asJson = Boolean(opts.json || globals.json);
      const client = quotaClient();

      if (sessionId) {
        if (device || opts.source || opts.agent || opts.provider) {
          throw new PierPluginCliError(
            'invalid_argument',
            'Cannot combine [sessionId] with --device, --source, --agent, or --provider',
            { exitCode: 2, recoverable: true },
          );
        }
        const res = refresh
          ? await client.refreshSession(sessionId)
          : await client.session(sessionId);
        if (asJson) output(res);
        else process.stdout.write(formatQuotaSessionText(res));
        return;
      }

      if (opts.agent && opts.provider) {
        throw new PierPluginCliError(
          'invalid_argument',
          'Options --agent and --provider are mutually exclusive.',
          { exitCode: 2, recoverable: true },
        );
      }

      const hasExplicitTargetFlag = Boolean(opts.source || opts.agent || opts.provider);
      if (hasExplicitTargetFlag && !refresh) {
        throw new PierPluginCliError(
          'invalid_argument',
          'Options --source, --agent, and --provider require --refresh.',
          { exitCode: 2, recoverable: true },
        );
      }

      if (refresh && hasExplicitTargetFlag) {
        if (!device || !opts.source || (!opts.agent && !opts.provider)) {
          throw new PierPluginCliError(
            'invalid_argument',
            'Explicit target refresh requires --device <id>, --source <sourceBindingId>, and either --agent <agent> or --provider <providerId>.',
            { exitCode: 2, recoverable: true },
          );
        }
        const owner: QuotaOwner = opts.agent
          ? { kind: 'runtime', agent: opts.agent }
          : { kind: 'provider', providerId: opts.provider! };
        const refreshed = await client.refresh({
          version: 1,
          deviceId: device,
          sourceBindingId: opts.source,
          owner,
        });
        if (asJson) output(refreshed);
        else process.stdout.write(formatQuotaViewText(refreshed));
        return;
      }

      const overview = await client.list({ ...(device && { deviceId: device }) });
      if (!refresh) {
        if (asJson) output(overview);
        else process.stdout.write(formatQuotaOverviewText(overview));
        return;
      }

      let refreshedCount = 0;
      const refreshErrors: Array<{ deviceId: string; sourceBindingId: string; error: string }> = [];
      const updatedDevices = await Promise.all(
        overview.devices.map(async (device) => {
          const refreshableSet = device.refreshableTargets
            ? new Set(device.refreshableTargets)
            : undefined;
          const nextViews: QuotaView[] = [];
          for (const view of device.views) {
            const key = quotaTargetKey(view.target);
            const shouldRefresh = refreshableSet
              ? refreshableSet.has(key)
              : device.online && view.capabilities?.active !== 'unsupported';
            if (!shouldRefresh) {
              nextViews.push(view);
              continue;
            }
            try {
              const refreshed = await client.refresh({
                version: 1,
                deviceId: view.target.deviceId,
                sourceBindingId: view.target.sourceBindingId,
                owner: view.target.owner,
              });
              refreshedCount += 1;
              nextViews.push(refreshed);
            } catch (err) {
              refreshErrors.push({
                deviceId: view.target.deviceId,
                sourceBindingId: view.target.sourceBindingId,
                error: err instanceof Error ? err.message : String(err),
              });
              nextViews.push(view);
            }
          }
          return { ...device, views: nextViews };
        }),
      );

      const refreshedOverview: QuotaOverviewResponse & {
        refreshedCount: number;
        refreshErrors?: Array<{ deviceId: string; sourceBindingId: string; error: string }>;
      } = {
        ...overview,
        devices: updatedDevices,
        refreshedCount,
        ...(refreshErrors.length > 0 && { refreshErrors }),
      };

      if (asJson) {
        output(refreshedOverview);
      } else {
        process.stdout.write(formatQuotaOverviewText(refreshedOverview));
        if (refreshErrors.length > 0) {
          for (const item of refreshErrors) {
            process.stderr.write(
              `Quota refresh failed for ${item.deviceId}/${item.sourceBindingId}: ${item.error}\n`,
            );
          }
        }
      }
      if (refreshErrors.length > 0 && refreshedCount === 0) {
        throw new PierPluginCliError(
          'quota_refresh_failed',
          `Failed to refresh ${refreshErrors.length} quota target(s): ${refreshErrors[0]!.error}`,
          { exitCode: 1, recoverable: true, details: { refreshErrors } },
        );
      }
    });
}

export function registerQuotaCli(ctx: PierPluginCliContext): void {
  attachQuotaCommand(ctx.program as Command, ctx);
}
