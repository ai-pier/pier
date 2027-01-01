import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { CaptainClient } from './client.ts';
import { CAPTAIN_SESSION_TAIL_MAX_TURNS } from './schemas-context.ts';

function createContextCliClient(ctx: PierPluginCliContext): CaptainClient {
  const sdk = ctx.client() as Pick<PierClient, 'requestJson'>;
  return new CaptainClient({
    request<T>(path: string, init?: RequestInit): Promise<T> {
      return sdk.requestJson<T>(path, init);
    },
  });
}

function parsePositiveIntOption(raw: string, flagName: string, max: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(
      `Invalid ${flagName} value "${raw}": expected an integer between 1 and ${max}.`,
    );
  }
  return value;
}

function isJsonRequested(localFlag: boolean | undefined, command: Command): boolean {
  const merged = command.optsWithGlobals<{ json?: boolean }>();
  return Boolean(localFlag || merged.json);
}

export function registerCaptainContextCli(parent: Command, ctx: PierPluginCliContext): void {
  parent
    .command('memories <matterId>')
    .description('List shared memory catalog for a scoped Matter (metadata + short preview only)')
    .option('--include-inherited', 'Include inherited ancestor and global memories (default: true)')
    .option('--no-include-inherited', 'List only this Matter’s own shared memories')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        matterId: string,
        opts: { includeInherited?: boolean; captain?: string; json?: boolean },
        command: Command,
      ) => {
        const client = createContextCliClient(ctx);
        const includeInherited = opts.includeInherited !== false;
        const data = await client.listMatterMemories(matterId, {
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
          includeInherited,
        });
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Memories for ${data.matterTitle} (${data.matterId}): ${data.total} item(s) [includeInherited=${data.includeInherited}]`,
        );
        for (const item of data.items) {
          const titlePart = item.title ? ` "${item.title}"` : '';
          const sourcePart = item.inherited ? ` source=${item.sourceMatterId ?? 'global'}` : '';
          console.log(
            `  [${item.scope}] ${item.key}${titlePart} (${item.chars} chars, ${item.bytes}B)${sourcePart}: ${item.preview}`,
          );
        }
      },
    );

  parent
    .command('memory <matterId> <key>')
    .description('Read the complete, untruncated body of a shared memory entry in Captain scope')
    .option(
      '--include-inherited',
      'Allow resolving inherited ancestor/global memories (default: true)',
    )
    .option('--no-include-inherited', 'Only read memory owned directly by this Matter')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        matterId: string,
        key: string,
        opts: { includeInherited?: boolean; captain?: string; json?: boolean },
        command: Command,
      ) => {
        const client = createContextCliClient(ctx);
        const includeInherited = opts.includeInherited !== false;
        const data = await client.getMatterMemory(matterId, key, {
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
          includeInherited,
        });
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const headerTitle = data.title ? ` — ${data.title}` : '';
        console.log(
          `# ${data.key}${headerTitle} [${data.scope}, ${data.chars} chars, updatedAt=${data.updatedAt}]`,
        );
        console.log(data.content);
      },
    );

  parent
    .command('delegation <delegationId>')
    .description(
      'Read scoped delegation detail, doneWhen, worktree, and sanitized visible receipt/conclusion',
    )
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        delegationId: string,
        opts: { captain?: string; json?: boolean },
        command: Command,
      ) => {
        const client = createContextCliClient(ctx);
        const data = await client.getDelegation(delegationId, {
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
        });
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Delegation ${data.delegationId} [${data.status}] matter=${data.matterTitle} (${data.matterId}) rounds=${data.rounds.autoRounds}/${data.rounds.maxAutoRounds}`,
        );
        console.log(`  goal: ${data.goal}`);
        console.log(`  child=${data.childSessionId} supervisor=${data.supervisorSessionId}`);
        if (data.worktree) {
          console.log(
            `  worktree: managed=${data.worktree.managed} branch=${data.worktree.branch ?? '-'} path=${data.worktree.path ?? '-'}`,
          );
        }
        if (data.digest) {
          console.log(`  digest:\n${data.digest}`);
        }
      },
    );

  parent
    .command('session-tail <sessionId>')
    .description(
      `Read the last N visible user/assistant turns of a scoped session (default 3, max ${CAPTAIN_SESSION_TAIL_MAX_TURNS}, thinking & tool noise stripped)`,
    )
    .option('--turns <n>', `Number of recent turns (1..${CAPTAIN_SESSION_TAIL_MAX_TURNS})`)
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        sessionId: string,
        opts: { turns?: string; captain?: string; json?: boolean },
        command: Command,
      ) => {
        const client = createContextCliClient(ctx);
        const turns =
          opts.turns !== undefined
            ? parsePositiveIntOption(opts.turns, '--turns', CAPTAIN_SESSION_TAIL_MAX_TURNS)
            : undefined;
        const data = await client.getSessionTail(sessionId, {
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
          ...(turns !== undefined && { turns }),
        });
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        console.log(
          `Session ${data.sessionId} [${data.activityState}] (${data.returnedTurns} turn(s), stripped=${data.strippedMessageCount})`,
        );
        for (const turn of data.turns) {
          console.log(
            `--- turn ${turn.turnId} [${turn.status}] (${turn.startedAt ?? '-'} -> ${turn.completedAt ?? '-'}) ---`,
          );
          if (turn.userText) console.log(`User: ${turn.userText}`);
          if (turn.assistantText) console.log(`Assistant: ${turn.assistantText}`);
        }
      },
    );
}
