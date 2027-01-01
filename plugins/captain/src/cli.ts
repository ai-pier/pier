import type { Command } from 'commander';
import type { Agent } from '@ai-pier/core';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { CaptainClient } from './client.ts';
import { registerCaptainContextCli } from './cli-context.ts';
import { attachInboxGovernanceCommands } from './cli-inbox-governance.ts';
import { registerCaptainOpsCli } from './cli-ops.ts';
import { registerCaptainOverviewCli } from './cli-overview.ts';
import { registerCaptainSelfHandoverCli } from './cli-self-handover.ts';
import type { CaptainInboxItem, CaptainInboxState } from './model.ts';

function getSdkClient(ctx: PierPluginCliContext): Pick<PierClient, 'requestJson'> {
  return ctx.client() as Pick<PierClient, 'requestJson'>;
}

function createCliClient(ctx: PierPluginCliContext): CaptainClient {
  const sdk = getSdkClient(ctx);
  return new CaptainClient({
    request<T>(path: string, init?: RequestInit): Promise<T> {
      return sdk.requestJson<T>(path, init);
    },
  });
}

function parsePositiveIntOption(raw: string, flagName: string, max?: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new Error(
      `Invalid ${flagName} value "${raw}": expected an integer between 1 and ${max ?? 'MAX_SAFE_INTEGER'}.`,
    );
  }
  return value;
}

async function resolveExpectedVersion(
  client: CaptainClient,
  itemId: string,
  rawVersion?: string,
): Promise<number> {
  if (rawVersion !== undefined) {
    return parsePositiveIntOption(rawVersion, '--version');
  }
  const list = await client.listInbox({ limit: 200 });
  const found = list.items.find((item) => item.id === itemId);
  if (!found) {
    throw new Error(`Inbox item not found: ${itemId}`);
  }
  return found.version;
}

async function runInboxDismiss(
  ctx: PierPluginCliContext,
  itemId: string,
  opts: { version?: string; reason?: string; json?: boolean },
): Promise<void> {
  const client = createCliClient(ctx);
  const expectedVersion = await resolveExpectedVersion(client, itemId, opts.version);
  const trimmedReason = opts.reason?.trim();
  const res = trimmedReason
    ? await getSdkClient(ctx).requestJson<{ item: CaptainInboxItem }>(
        `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/dismiss`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedVersion, reason: trimmedReason }),
        },
      )
    : await client.dismissInbox(itemId, expectedVersion);

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Dismissed inbox item ${res.item.id} (${res.item.matterTitle})`);
}

async function runInboxSnooze(
  ctx: PierPluginCliContext,
  itemId: string,
  opts: { minutes?: string; until?: string; version?: string; json?: boolean },
): Promise<void> {
  const client = createCliClient(ctx);
  const expectedVersion = await resolveExpectedVersion(client, itemId, opts.version);
  const durationMinutes =
    opts.minutes !== undefined
      ? parsePositiveIntOption(opts.minutes, '--minutes', 10_080)
      : undefined;
  const res = await client.snoozeInbox(itemId, {
    ...(durationMinutes !== undefined && { durationMinutes }),
    ...(opts.until?.trim() && { until: opts.until.trim() }),
    expectedVersion,
  });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`Snoozed inbox item ${res.item.id} until ${res.item.snoozeUntil ?? '-'}`);
}

async function runInboxLearnProgress(
  ctx: PierPluginCliContext,
  itemId: string,
  opts: { scope?: string; note?: string; reason?: string; version?: string; json?: boolean },
): Promise<void> {
  const client = createCliClient(ctx);
  const scopeRaw = opts.scope?.trim() || 'matter';
  if (scopeRaw !== 'matter' && scopeRaw !== 'global') {
    throw new Error(`Invalid --scope value "${scopeRaw}": expected "matter" or "global".`);
  }
  const expectedVersion =
    opts.version !== undefined ? parsePositiveIntOption(opts.version, '--version') : undefined;
  const note = opts.note?.trim() || opts.reason?.trim() || undefined;
  const res = await client.learnProgress(itemId, {
    scope: scopeRaw,
    ...(note && { note }),
    ...(expectedVersion !== undefined && { expectedVersion }),
  });

  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(
    `Archived item ${itemId} and saved triage policy ${res.policy.id} (${res.policy.patternKind}=${res.policy.patternValue})`,
  );
}

function attachInboxActionCommands(parent: Command, ctx: PierPluginCliContext): void {
  parent
    .command('dismiss <itemId>')
    .description('Silently dismiss an inbox item without messaging the Matter lead')
    .option('--reason <text>', 'Optional reason recorded in closeReason')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(
      async (
        itemId: string,
        opts: { reason?: string; version?: string; json?: boolean },
        command: Command,
      ) => {
        const merged = command.optsWithGlobals<{ json?: boolean }>();
        await runInboxDismiss(ctx, itemId, { ...opts, json: Boolean(opts.json || merged.json) });
      },
    );

  parent
    .command('snooze <itemId>')
    .description('Snooze an inbox item for later review')
    .option('--minutes <n>', 'Snooze duration in minutes (1..10080)')
    .option('--until <iso>', 'Snooze until an explicit ISO-8601 timestamp')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(
      async (
        itemId: string,
        opts: { minutes?: string; until?: string; version?: string; json?: boolean },
        command: Command,
      ) => {
        const merged = command.optsWithGlobals<{ json?: boolean }>();
        await runInboxSnooze(ctx, itemId, { ...opts, json: Boolean(opts.json || merged.json) });
      },
    );

  parent
    .command('learn-progress <itemId>')
    .description('Archive an inbox item to Daily Log and save a triage policy to suppress noise')
    .option('--scope <scope>', 'Policy scope (matter|global)', 'matter')
    .option('--note <text>', 'Optional policy note')
    .option('--reason <text>', 'Alias for --note')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(
      async (
        itemId: string,
        opts: { scope?: string; note?: string; reason?: string; version?: string; json?: boolean },
        command: Command,
      ) => {
        const merged = command.optsWithGlobals<{ json?: boolean }>();
        await runInboxLearnProgress(ctx, itemId, {
          ...opts,
          json: Boolean(opts.json || merged.json),
        });
      },
    );
}

export function registerCaptainCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const cmd = program
    .command('captain')
    .description(
      'Operate Captain Mode (status, start, send, inbox, reply, dismiss, snooze, learn-progress, routes, projection)',
    );

  cmd
    .command('status')
    .description('Show Captain Mode status and Matters dependency health')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      const client = createCliClient(ctx);
      const data = await client.status();
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(
        `Captain: ${data.captainsCount} instance(s), pending=${data.pendingCount}, matters=${data.mattersDependency}`,
      );
      if (data.mattersMessage) console.log(data.mattersMessage);
    });

  cmd
    .command('list')
    .description('List Captain instances')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      const client = createCliClient(ctx);
      const data = await client.listCaptains();
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      for (const c of data.captains) {
        const mark = c.id === data.defaultCaptainId ? '*' : ' ';
        console.log(`${mark} ${c.id}  ${c.name}  agent=${c.agent}  session=${c.sessionId ?? '-'}`);
      }
    });

  cmd
    .command('start')
    .description('Start a Captain instance')
    .option('--id <id>', 'Captain ID')
    .option('--name <name>', 'Display name')
    .option('--agent <agent>', 'Runtime agent')
    .option('--provider <provider>', 'Provider ID')
    .option('--model <model>', 'Model ID')
    .option('--prompt <text>', 'Initial instruction')
    .option('--json', 'Output JSON')
    .action(
      async (opts: {
        id?: string;
        name?: string;
        agent?: string;
        provider?: string;
        model?: string;
        prompt?: string;
        json?: boolean;
      }) => {
        const client = createCliClient(ctx);
        const result = await client.startCaptain({
          id: opts.id,
          name: opts.name,
          agent: opts.agent as Agent | undefined,
          provider: opts.provider,
          model: opts.model,
          prompt: opts.prompt,
        });
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(
          `Started captain ${result.captain.id} (session=${result.sessionId}, gen=${result.generation})`,
        );
      },
    );

  cmd
    .command('send <text>')
    .description('Send an instruction to a Captain')
    .option('--captain <id>', 'Captain ID (defaults to default captain)')
    .option('--json', 'Output JSON')
    .action(async (text: string, opts: { captain?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      let captainId = opts.captain;
      if (!captainId) {
        const list = await client.listCaptains();
        captainId = list.defaultCaptainId ?? list.captains[0]?.id;
      }
      if (!captainId) {
        throw new Error('No Captain instance found. Run `pier captain start` first.');
      }
      const res = await client.sendMessage(captainId, { text });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(
        res.receipt.queued
          ? `Queued for captain ${captainId} (request=${res.requestId})`
          : `Sent to captain ${captainId} (turn=${res.turnId})`,
      );
    });

  const inboxCmd = cmd
    .command('inbox')
    .description('List or manage upstream decision inbox items')
    .option('--captain <id>', 'Filter by Captain ID')
    .option(
      '--state <state>',
      'Filter by state (open|delegated|replied|snoozed|dismissed|archived|resolved_externally|superseded)',
    )
    .option('--json', 'Output JSON')
    .action(async (opts: { captain?: string; state?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      const res = await client.listInbox({
        captainId: opts.captain,
        state: opts.state as CaptainInboxState | undefined,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      for (const item of res.items) {
        console.log(
          `[${item.state}] ${item.id} (${item.matterTitle}) v${item.version}: ${item.summary.slice(0, 100)}`,
        );
      }
    });

  attachInboxActionCommands(inboxCmd, ctx);
  attachInboxGovernanceCommands(inboxCmd, ctx);
  attachInboxActionCommands(cmd, ctx);
  registerCaptainOverviewCli(cmd, ctx);
  registerCaptainOpsCli(cmd, ctx);
  registerCaptainContextCli(cmd, ctx);
  registerCaptainSelfHandoverCli(cmd, ctx);

  cmd
    .command('reply <itemId> <text>')
    .description('Reply inline directly to the originating Matter lead session')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(async (itemId: string, text: string, opts: { version?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      const expectedVersion = await resolveExpectedVersion(client, itemId, opts.version);
      const res = await client.replyInbox(itemId, { text, expectedVersion });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Replied directly to ${res.item.sessionId} for item ${res.item.id}`);
    });

  cmd
    .command('routes')
    .description('List recent Captain routes')
    .option('--captain <id>', 'Filter by Captain ID')
    .option('--limit <n>', 'Max rows')
    .option('--json', 'Output JSON')
    .action(async (opts: { captain?: string; limit?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      const res = await client.listRoutes({
        captainId: opts.captain,
        limit: opts.limit ? parsePositiveIntOption(opts.limit, '--limit', 200) : undefined,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      for (const r of res.routes) {
        console.log(
          `${r.id} [${r.state}] ${r.action} -> matter=${r.targetMatterId ?? '-'} session=${r.targetSessionId ?? '-'}`,
        );
      }
    });

  cmd
    .command('projection')
    .description('Read sanitized Captain projection snapshot')
    .option('--captain <id>', 'Filter by Captain ID')
    .option('--limit <n>', 'Max items')
    .option('--json', 'Output JSON')
    .action(async (opts: { captain?: string; limit?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      const data = await client.projection({
        captainId: opts.captain,
        limit: opts.limit ? parsePositiveIntOption(opts.limit, '--limit', 50) : undefined,
      });
      console.log(JSON.stringify(data, null, 2));
    });
}
