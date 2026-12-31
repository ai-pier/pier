import type { Command } from 'commander';
import type { Agent } from '@ai-pier/core';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { CaptainClient } from './client.ts';
import type { CaptainInboxState } from './model.ts';

function createCliClient(ctx: PierPluginCliContext): CaptainClient {
  const sdk = ctx.client() as Pick<PierClient, 'requestJson'>;
  return new CaptainClient({
    request<T>(path: string, init?: RequestInit): Promise<T> {
      return sdk.requestJson<T>(path, init);
    },
  });
}

export function registerCaptainCli(ctx: PierPluginCliContext): void {
  const program = ctx.program as Command;
  const cmd = program
    .command('captain')
    .description('Operate Captain Mode (status, start, send, inbox, reply, routes, projection)');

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

  cmd
    .command('inbox')
    .description('List upstream decision inbox items')
    .option('--captain <id>', 'Filter by Captain ID')
    .option(
      '--state <state>',
      'Filter by state (open|replied|snoozed|dismissed|resolved_externally|superseded)',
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

  cmd
    .command('reply <itemId> <text>')
    .description('Reply inline directly to the originating Matter lead session')
    .option('--version <n>', 'Expected item version')
    .option('--json', 'Output JSON')
    .action(async (itemId: string, text: string, opts: { version?: string; json?: boolean }) => {
      const client = createCliClient(ctx);
      let expectedVersion = opts.version ? Number.parseInt(opts.version, 10) : NaN;
      if (!Number.isFinite(expectedVersion)) {
        const list = await client.listInbox();
        const found = list.items.find((i) => i.id === itemId);
        if (!found) throw new Error(`Inbox item not found: ${itemId}`);
        expectedVersion = found.version;
      }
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
        limit: opts.limit ? Number.parseInt(opts.limit, 10) : undefined,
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
        limit: opts.limit ? Number.parseInt(opts.limit, 10) : undefined,
      });
      console.log(JSON.stringify(data, null, 2));
    });
}
