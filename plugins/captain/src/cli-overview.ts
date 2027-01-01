import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import {
  CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT,
  CAPTAIN_OVERVIEW_MAX_OFFSET,
  CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT,
  CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT,
  type CaptainMattersOverviewResponse,
  type CaptainRoutesOverviewResponse,
  type CaptainRuntimeOverviewResponse,
} from './schemas-overview.ts';

function getSdkClient(ctx: PierPluginCliContext): Pick<PierClient, 'requestJson'> {
  return ctx.client() as Pick<PierClient, 'requestJson'>;
}

function parseIntOption(raw: string, flagName: string, min: number, max: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected an integer in [${min}, ${max}].`);
  }
  return value;
}

function isJsonOutput(opts: { json?: boolean }, command: Command): boolean {
  const merged = command.optsWithGlobals<{ json?: boolean }>();
  return Boolean(opts.json || merged.json);
}

export function registerCaptainOverviewCli(parent: Command, ctx: PierPluginCliContext): void {
  parent
    .command('matters')
    .description('List scoped Matters hierarchy with lead activity, inbox and delegation counts')
    .option('--captain <id>', 'Filter by Captain ID')
    .option('--parent <matterId>', 'Filter direct children of Matter ID (or "root")')
    .option('--status <status>', 'Filter status (active|archived|all)', 'active')
    .option('--query <text>', 'Keyword filter on Matter title or ID')
    .option('--include-muted', 'Include muted Matters')
    .option('--limit <n>', `Page size (1..${CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT})`)
    .option('--offset <n>', `Pagination offset (0..${CAPTAIN_OVERVIEW_MAX_OFFSET})`)
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          captain?: string;
          parent?: string;
          status?: string;
          query?: string;
          includeMuted?: boolean;
          limit?: string;
          offset?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const qs = new URLSearchParams();
        if (opts.captain?.trim()) qs.set('captainId', opts.captain.trim());
        if (opts.parent?.trim()) qs.set('parentMatterId', opts.parent.trim());
        if (opts.status?.trim()) qs.set('status', opts.status.trim());
        if (opts.query?.trim()) qs.set('query', opts.query.trim());
        if (opts.includeMuted) qs.set('includeMuted', '1');
        if (opts.limit !== undefined) {
          qs.set(
            'limit',
            String(parseIntOption(opts.limit, '--limit', 1, CAPTAIN_OVERVIEW_MATTERS_MAX_LIMIT)),
          );
        }
        if (opts.offset !== undefined) {
          qs.set(
            'offset',
            String(parseIntOption(opts.offset, '--offset', 0, CAPTAIN_OVERVIEW_MAX_OFFSET)),
          );
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const data = await getSdkClient(ctx).requestJson<CaptainMattersOverviewResponse>(
          `/api/plugins/captain/overview/matters${suffix}`,
        );
        if (isJsonOutput(opts, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Matters: ${data.items.length}/${data.total} (offset=${data.offset}, hasMore=${data.hasMore})`,
        );
        for (const item of data.items) {
          const indent = '  '.repeat(item.ancestorMatterIds.length);
          const mutedTag = item.muted ? ' [muted]' : '';
          console.log(
            `${indent}- ${item.matterId}  ${item.title}${mutedTag}  status=${item.status}  lead=${item.leadActivity}  children=${item.childCount}  inbox=${item.openInboxCount}  delegations=${item.activeDelegationCount}`,
          );
        }
      },
    );

  parent
    .command('overview')
    .description('Show cross-device runtime situational overview for scoped sessions & delegations')
    .option('--captain <id>', 'Filter by Captain ID')
    .option(
      '--states <csv>',
      'Comma-separated states (running,failed,waiting-approval,waiting-input,idle)',
    )
    .option('--device <deviceId>', 'Filter by device ID (or "local")')
    .option('--matter <matterId>', 'Filter by Matter ID')
    .option('--limit <n>', `Max sessions/delegations (1..${CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT})`)
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          captain?: string;
          states?: string;
          device?: string;
          matter?: string;
          limit?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const qs = new URLSearchParams();
        if (opts.captain?.trim()) qs.set('captainId', opts.captain.trim());
        if (opts.states?.trim()) qs.set('states', opts.states.trim());
        if (opts.device?.trim()) qs.set('deviceId', opts.device.trim());
        if (opts.matter?.trim()) qs.set('matterId', opts.matter.trim());
        if (opts.limit !== undefined) {
          qs.set(
            'limit',
            String(parseIntOption(opts.limit, '--limit', 1, CAPTAIN_OVERVIEW_RUNTIME_MAX_LIMIT)),
          );
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const data = await getSdkClient(ctx).requestJson<CaptainRuntimeOverviewResponse>(
          `/api/plugins/captain/overview/runtime${suffix}`,
        );
        if (isJsonOutput(opts, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const { summary } = data;
        console.log(
          `Runtime: scoped=${summary.totalScopedSessions} running=${summary.byState.running} failed=${summary.byState.failed} waiting=${summary.byState['waiting-approval'] + summary.byState['waiting-input']} idle=${summary.byState.idle} delegations=${summary.activeDelegationsCount} openInbox=${summary.openInboxCount}`,
        );
        for (const dev of summary.byDevice) {
          console.log(
            `  device=${dev.deviceId} (${dev.online ? 'online' : 'offline'}) total=${dev.total} running=${dev.running} failed=${dev.failed} waiting=${dev.waiting}`,
          );
        }
        for (const s of data.sessions) {
          const toolPart = s.activeTool ? ` tool=${s.activeTool}` : '';
          const failPart = s.lastFailureDetail ? ` err="${s.lastFailureDetail}"` : '';
          console.log(
            `  [${s.activityState}] ${s.sessionId} (${s.agent}@${s.deviceId}) role=${s.role} matter=${s.matterTitle ?? '-'}${toolPart}${failPart}`,
          );
        }
      },
    );

  parent
    .command('overview-routes')
    .description('List Captain route history enriched with live Matter status and lead activity')
    .option('--captain <id>', 'Filter by Captain ID')
    .option('--state <state>', 'Filter by route state')
    .option('--matter <matterId>', 'Filter by target Matter ID')
    .option('--limit <n>', `Page size (1..${CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT})`)
    .option('--offset <n>', `Pagination offset (0..${CAPTAIN_OVERVIEW_MAX_OFFSET})`)
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          captain?: string;
          state?: string;
          matter?: string;
          limit?: string;
          offset?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const qs = new URLSearchParams();
        if (opts.captain?.trim()) qs.set('captainId', opts.captain.trim());
        if (opts.state?.trim()) qs.set('state', opts.state.trim());
        if (opts.matter?.trim()) qs.set('matterId', opts.matter.trim());
        if (opts.limit !== undefined) {
          qs.set(
            'limit',
            String(parseIntOption(opts.limit, '--limit', 1, CAPTAIN_OVERVIEW_ROUTES_MAX_LIMIT)),
          );
        }
        if (opts.offset !== undefined) {
          qs.set(
            'offset',
            String(parseIntOption(opts.offset, '--offset', 0, CAPTAIN_OVERVIEW_MAX_OFFSET)),
          );
        }
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const data = await getSdkClient(ctx).requestJson<CaptainRoutesOverviewResponse>(
          `/api/plugins/captain/overview/routes${suffix}`,
        );
        if (isJsonOutput(opts, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Routes: ${data.items.length}/${data.total} (offset=${data.offset}, hasMore=${data.hasMore})`,
        );
        for (const r of data.items) {
          console.log(
            `  ${r.routeId} [${r.state}] ${r.action} matter=${r.targetMatterId ?? '-'} (${r.targetMatterStatus ?? '-'}) lead=${r.targetLeadActivity ?? '-'}`,
          );
        }
      },
    );
}
