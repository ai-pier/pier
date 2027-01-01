import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import type { CaptainInboxItemFullDetail } from './inbox-detail-loader.ts';
import type {
  CaptainInboxBatchResult,
  CaptainInboxHandoffResult,
} from './schemas-inbox-governance.ts';
import type { CaptainInboxItem } from './model.ts';

function getSdkClient(ctx: PierPluginCliContext): Pick<PierClient, 'requestJson'> {
  return ctx.client() as Pick<PierClient, 'requestJson'>;
}

function isJsonRequested(localFlag: boolean | undefined, command: Command): boolean {
  const merged = command.optsWithGlobals<{ json?: boolean }>();
  return Boolean(localFlag || merged.json);
}

function parsePositiveInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected an integer >= 1.`);
  }
  return value;
}

export function attachInboxGovernanceCommands(inboxCmd: Command, ctx: PierPluginCliContext): void {
  inboxCmd
    .command('get <itemId>')
    .description('Read untruncated inbox item detail including full body, evidence, and lineage')
    .option('--json', 'Output JSON')
    .action(async (itemId: string, opts: { json?: boolean }, command: Command) => {
      const res = await getSdkClient(ctx).requestJson<{ item: CaptainInboxItemFullDetail }>(
        `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}`,
      );
      if (isJsonRequested(opts.json, command)) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const { item } = res;
      console.log(
        `[${item.state}] ${item.itemId} (${item.matterTitle}) v${item.version} reason=${item.triageReason ?? '-'}`,
      );
      if (item.parentMatterId) {
        console.log(
          `Parent: ${item.parentMatterTitle ?? item.parentMatterId} (${item.parentMatterId})`,
        );
      }
      if (item.question) console.log(`Question: ${item.question}`);
      console.log(item.fullBody || item.summary);
    });

  inboxCmd
    .command('batch')
    .description('Silently dismiss or archive multiple inbox items without messaging Matter leads')
    .requiredOption('--action <action>', 'Batch action (dismiss|archive_progress)')
    .option('--ids <csv>', 'Comma-separated inbox item IDs (max 50)')
    .option('--matter <matterId>', 'Target all open/delegated/snoozed items in a Matter')
    .option('--states <csv>', 'Optional comma-separated states when targeting by --matter')
    .option('--captain <id>', 'Optional Captain ID when targeting by --matter')
    .option('--reason <text>', 'Reason recorded in closeReason')
    .option('--learn-scope <scope>', 'Policy scope for archive_progress (none|matter|category)')
    .option('--note <text>', 'Optional note for archive_progress')
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          action: string;
          ids?: string;
          matter?: string;
          states?: string;
          captain?: string;
          reason?: string;
          learnScope?: string;
          note?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const action = opts.action.trim();
        if (action !== 'dismiss' && action !== 'archive_progress') {
          throw new Error('Invalid --action: expected "dismiss" or "archive_progress".');
        }
        const itemIds = opts.ids
          ? opts.ids
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const matterId = opts.matter?.trim() || undefined;
        if (!itemIds?.length && !matterId) {
          throw new Error('Provide either --ids <id1,id2,...> or --matter <matterId>.');
        }
        const states = opts.states
          ? opts.states
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const body: Record<string, unknown> = {
          action,
          ...(itemIds?.length && { itemIds }),
          ...(matterId && { matterId }),
          ...(states?.length && { states }),
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
          ...(opts.reason?.trim() && { reason: opts.reason.trim() }),
          ...(action === 'archive_progress' &&
            opts.learnScope?.trim() && { learnScope: opts.learnScope.trim() }),
          ...(action === 'archive_progress' && opts.note?.trim() && { note: opts.note.trim() }),
        };
        const res = await getSdkClient(ctx).requestJson<CaptainInboxBatchResult>(
          '/api/plugins/captain/inbox/batch',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Batch ${res.action}: processed=${res.processed.length}, skipped=${res.skipped.length}, failed=${res.failed.length}`,
        );
      },
    );

  inboxCmd
    .command('handoff <itemId>')
    .description(
      'Atomically hand off an inbox item to parent or target Matter and silently close it',
    )
    .option('--to-parent', 'Hand off to the active parent Matter coordinator')
    .option('--to-matter <matterId>', 'Hand off to a specific Matter ID in scope')
    .option('--note <text>', 'Optional handoff context note')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(
      async (
        itemId: string,
        opts: {
          toParent?: boolean;
          toMatter?: string;
          note?: string;
          version?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const targetMatterId = opts.toMatter?.trim();
        if (!opts.toParent && !targetMatterId) {
          throw new Error('Specify either --to-parent or --to-matter <matterId>.');
        }
        if (opts.toParent && targetMatterId) {
          throw new Error('Specify only one of --to-parent or --to-matter <matterId>.');
        }
        const body: Record<string, unknown> = {
          target: opts.toParent ? 'parent' : 'matter',
          ...(targetMatterId && { targetMatterId }),
          ...(opts.note?.trim() && { note: opts.note.trim() }),
          ...(opts.version !== undefined && {
            expectedVersion: parsePositiveInt(opts.version, '--version'),
          }),
        };
        const res = await getSdkClient(ctx).requestJson<CaptainInboxHandoffResult>(
          `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/handoff`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Handed off ${res.item.id} -> matter=${res.targetMatterId} session=${res.targetSessionId}`,
        );
      },
    );

  inboxCmd
    .command('reopen <itemId>')
    .description('Return a delegated or snoozed inbox item back to open for user review')
    .option('--note <text>', 'Verification note')
    .option('--question <text>', 'Optional clarified question')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(
      async (
        itemId: string,
        opts: { note?: string; question?: string; version?: string; json?: boolean },
        command: Command,
      ) => {
        const body: Record<string, unknown> = {
          ...(opts.note?.trim() && { note: opts.note.trim() }),
          ...(opts.question?.trim() && { question: opts.question.trim() }),
          ...(opts.version !== undefined && {
            expectedVersion: parsePositiveInt(opts.version, '--version'),
          }),
        };
        const res = await getSdkClient(ctx).requestJson<{ item: CaptainInboxItem }>(
          `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/reopen`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(`Reopened inbox item ${res.item.id} (${res.item.matterTitle})`);
      },
    );
}
