import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import { CaptainClient } from './client.ts';
import type { CaptainSelfHandoverInput } from './schemas-self-handover.ts';

function createCliClient(ctx: PierPluginCliContext): CaptainClient {
  const sdk = ctx.client() as Pick<PierClient, 'requestJson'>;
  return new CaptainClient({
    request<T>(path: string, init?: RequestInit): Promise<T> {
      return sdk.requestJson<T>(path, init);
    },
  });
}

export function registerCaptainSelfHandoverCli(cmd: Command, ctx: PierPluginCliContext): void {
  cmd
    .command('handover')
    .description('Losslessly hand over and slim a Captain instance to generation N+1')
    .option('--captain <id>', 'Captain ID (defaults to default captain)')
    .option('--summary <text>', 'Concise handover summary for the next generation')
    .option('--note <text>', 'Supplemental handover note')
    .option('--reason <text>', 'Reason for handover/slimming')
    .option('--agent <agent>', 'Target runtime agent (e.g. agy, codex, claude)')
    .option('--provider <id>', 'Target provider ID')
    .option('--model <id>', 'Target model ID')
    .option('--effort <level>', 'Target reasoning effort level')
    .option('--permission-mode <mode>', 'Target permission mode')
    .option('--cwd <path>', 'Target working directory')
    .option('--force', 'Bypass quiet-window guard and force handover')
    .option('--request-id <uuid>', 'Idempotent UUID request identifier')
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          captain?: string;
          summary?: string;
          note?: string;
          reason?: string;
          agent?: string;
          provider?: string;
          model?: string;
          effort?: string;
          permissionMode?: string;
          cwd?: string;
          force?: boolean;
          requestId?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const merged = command.optsWithGlobals<{ json?: boolean }>();
        const outputJson = Boolean(opts.json || merged.json);
        const client = createCliClient(ctx);
        const payload: CaptainSelfHandoverInput = {
          ...(opts.summary?.trim() && { summary: opts.summary.trim() }),
          ...(opts.note?.trim() && { note: opts.note.trim() }),
          ...(opts.reason?.trim() && { reason: opts.reason.trim() }),
          ...(opts.agent?.trim() && { agent: opts.agent.trim() }),
          ...(opts.provider?.trim() && { provider: opts.provider.trim() }),
          ...(opts.model?.trim() && { model: opts.model.trim() }),
          ...(opts.effort?.trim() && { effort: opts.effort.trim() }),
          ...(opts.permissionMode?.trim() && { permissionMode: opts.permissionMode.trim() }),
          ...(opts.cwd?.trim() && { cwd: opts.cwd.trim() }),
          ...(opts.force && { force: true }),
          ...(opts.requestId?.trim() && { requestId: opts.requestId.trim() }),
        };

        const result = await client.handoverCaptain(opts.captain?.trim() || undefined, payload);
        if (outputJson) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const replayTag = result.replayed ? ' [replayed]' : '';
        console.log(
          `Captain ${result.captainId} handed over: Gen ${result.fromGeneration} (${result.fromSessionId ?? '-'}) -> Gen ${result.toGeneration} (${result.toSessionId})${replayTag}`,
        );
      },
    );
}
