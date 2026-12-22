import type { Command } from 'commander';
import type { QuotaMetric, QuotaView, QuotaWindow } from '@ai-pier/core';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { QuotaClient } from './quota-client.ts';
import type { QuotaOverviewResponse, QuotaSessionResponse } from './quota-model.ts';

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
  const lines: string[] = ['AI Pier Account Quota (read-only cached/passive view)'];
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

export function registerQuotaCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const { output } = ctx;
  const quotaClient = () => new QuotaClient(ctx.client() as PierClient);

  program
    .command('quota [sessionId]')
    .description('只读查看已授权的账号配额窗口或单会话配额归属（不触发上游主动刷新）')
    .option('--device <id>', '按设备 ID 筛选（查看账号配额总览时生效）')
    .option('--json', '输出结构化 JSON')
    .action(async (sessionId: string | undefined, opts: { device?: string; json?: boolean }) => {
      if (sessionId) {
        if (opts.device) {
          throw new Error('Cannot combine [sessionId] with --device');
        }
        const res = await quotaClient().session(sessionId);
        if (opts.json) output(res);
        else process.stdout.write(formatQuotaSessionText(res));
        return;
      }
      const res = await quotaClient().list({ ...(opts.device && { deviceId: opts.device }) });
      if (opts.json) output(res);
      else process.stdout.write(formatQuotaOverviewText(res));
    });
}
