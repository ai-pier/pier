import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { SuccessionClient } from './client.ts';
import {
  successionGroupPresets,
  type SuccessionGroupPreset,
  type SuccessionPolicyPatch,
} from './model.ts';

function mapClientError(err: unknown): never {
  if (err instanceof PierPluginCliError) throw err;
  if (err instanceof PierClientError) {
    const exitCode =
      err.status === 400
        ? 2
        : err.status === 404
          ? 3
          : err.status === 403
            ? 4
            : err.status === 409
              ? 5
              : 1;
    throw new PierPluginCliError(err.code || 'succession_request_failed', err.message, {
      exitCode,
      recoverable: err.status < 500,
      details: { status: err.status, requestId: err.requestId },
      cause: err,
    });
  }
  throw err;
}

function makeClient(client: PierClient): SuccessionClient {
  return new SuccessionClient(client);
}

export function registerCli(ctx: PierPluginCliContext): void {
  const root = (ctx.program as Command)
    .command('succession')
    .description('Manage coordinator auto-retirement policy, proposals, and cutovers');

  root
    .command('status')
    .description('Show current succession policy and active proposals')
    .option('--session <sessionId>', 'Filter proposals by session ID')
    .option('--json', 'Print raw JSON')
    .action(async (opts: { session?: string; json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const [policyRes, proposalsRes] = await Promise.all([
          client.getPolicy(),
          client.listProposals({ ...(opts.session && { sessionId: opts.session }) }),
        ]);
        if (opts.json) {
          console.log(JSON.stringify({ ...policyRes, ...proposalsRes }, null, 2));
          return;
        }
        const p = policyRes.policy;
        const overrideEntries = Object.entries(p.groupOverrides ?? {});
        console.log(
          `Auto-succession: ${p.autoEnabled ? 'enabled' : 'disabled'} | grace=${p.graceMinutes}m | quiet=${p.quietWindowMinutes}m | distill=${p.distillBeforeCutover ? 'on' : 'off'} | profiles=${p.profiles.length} | groupOverrides=${overrideEntries.length}`,
        );
        for (const prof of p.profiles) {
          console.log(
            `  profile ${prof.id}: agent=${prof.agent ?? '*'} model=${prof.modelPattern ?? '*'} mode=${prof.mode} (${prof.calibrationStatus})`,
          );
        }
        for (const [groupId, ov] of overrideEntries) {
          const extra =
            ov.preset === 'lightweight_daily'
              ? ` rolloverHour=${ov.dailyRolloverHour ?? 4} idle=${ov.dailyIdleMinutes ?? 30}m`
              : '';
          console.log(`  groupOverride ${groupId}: preset=${ov.preset}${extra}`);
        }
        if (proposalsRes.proposals.length === 0) {
          console.log('No active proposals.');
          return;
        }
        for (const item of proposalsRes.proposals) {
          console.log(
            `- [${item.status}/${item.profileMode ?? 'remind_only'}] ${item.id} | ${item.groupTitle} (${item.sessionId}) | autoAt=${item.autoExecuteAt ?? 'manual-only'} | ${item.triggeredReasons.join('; ')}`,
          );
        }
      } catch (err) {
        mapClientError(err);
      }
    });

  root
    .command('policy')
    .description('Inspect or update global succession policy')
    .option('--enable', 'Enable automatic retirement succession')
    .option('--disable', 'Disable automatic retirement succession')
    .option('--grace-minutes <n>', 'Grace period before auto-execution (minutes)')
    .option('--quiet-minutes <n>', 'KV-cache quiet window before auto-execution (minutes)')
    .option(
      '--distill-timeout-ms <n>',
      'Timeout for retirement review in milliseconds (5000–300000)',
    )
    .option('--group <groupId>', 'Target group/matter ID for per-group preset override')
    .option('--preset <preset>', `Preset for --group (${successionGroupPresets.join('|')})`)
    .option(
      '--clear-group <groupId>',
      'Remove per-group override for the specified group/matter ID',
    )
    .option('--json', 'Print raw JSON')
    .action(
      async (opts: {
        enable?: boolean;
        disable?: boolean;
        graceMinutes?: string;
        quietMinutes?: string;
        distillTimeoutMs?: string;
        group?: string;
        preset?: string;
        clearGroup?: string;
        json?: boolean;
      }) => {
        try {
          const client = makeClient(ctx.client() as PierClient);
          const patch: SuccessionPolicyPatch = {};
          if (opts.enable) patch.autoEnabled = true;
          if (opts.disable) patch.autoEnabled = false;
          if (opts.graceMinutes !== undefined) patch.graceMinutes = Number(opts.graceMinutes);
          if (opts.quietMinutes !== undefined) patch.quietWindowMinutes = Number(opts.quietMinutes);
          if (opts.distillTimeoutMs !== undefined)
            patch.distillTimeoutMs = Number(opts.distillTimeoutMs);
          if (opts.group || opts.preset || opts.clearGroup) {
            if (opts.preset && !opts.group) {
              throw new PierPluginCliError(
                'invalid_request',
                '--preset requires --group <groupId>.',
                { exitCode: 2, recoverable: true },
              );
            }
            if (opts.group && !opts.preset) {
              throw new PierPluginCliError(
                'invalid_request',
                '--group requires --preset <coding|lightweight_daily|remind_only|disabled>.',
                { exitCode: 2, recoverable: true },
              );
            }
            if (
              opts.preset &&
              !successionGroupPresets.includes(opts.preset as SuccessionGroupPreset)
            ) {
              throw new PierPluginCliError(
                'invalid_request',
                `Invalid --preset "${opts.preset}". Expected one of: ${successionGroupPresets.join(', ')}.`,
                { exitCode: 2, recoverable: true },
              );
            }
            const current = await client.getPolicy();
            const nextOverrides = { ...(current.policy.groupOverrides ?? {}) };
            if (opts.group && opts.preset) {
              nextOverrides[opts.group.trim()] = {
                ...(nextOverrides[opts.group.trim()] ?? {}),
                preset: opts.preset as SuccessionGroupPreset,
              };
            }
            if (opts.clearGroup) {
              delete nextOverrides[opts.clearGroup.trim()];
            }
            patch.groupOverrides = nextOverrides;
          }
          const result =
            Object.keys(patch).length > 0
              ? await client.updatePolicy(patch)
              : await client.getPolicy();
          console.log(JSON.stringify(result.policy, null, 2));
        } catch (err) {
          mapClientError(err);
        }
      },
    );

  root
    .command('run <sessionId>')
    .description('Trigger immediate retirement & succession for an active coordinator session')
    .option('--note <text>', 'Optional handover note')
    .option('--no-distill', 'Skip pre-retirement memory distillation')
    .option('--json', 'Print raw JSON')
    .action(
      async (sessionId: string, opts: { note?: string; distill?: boolean; json?: boolean }) => {
        try {
          const client = makeClient(ctx.client() as PierClient);
          const res = await client.triggerSession(sessionId, {
            ...(opts.note && { note: opts.note }),
            ...(opts.distill === false && { distillBeforeCutover: false }),
          });
          if (opts.json) {
            console.log(JSON.stringify(res.proposal, null, 2));
            return;
          }
          const p = res.proposal;
          const distillInfo = p.distillStatus
            ? ` | distill=${p.distillStatus}${p.degradedReason ? `(${p.degradedReason})` : ''}`
            : '';
          console.log(
            `Succession ${p.status}: ${p.sessionId} -> ${p.toSessionId ?? '(none)'} | verified=${p.verificationReceipt?.ok ?? 'n/a'}${distillInfo}`,
          );
        } catch (err) {
          mapClientError(err);
        }
      },
    );

  root
    .command('snooze <proposalId>')
    .description('Postpone a reminded succession proposal')
    .option('--minutes <n>', 'Minutes to snooze', '240')
    .option('--json', 'Print raw JSON')
    .action(async (proposalId: string, opts: { minutes?: string; json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const minutes = opts.minutes ? Number(opts.minutes) : 240;
        const res = await client.snoozeProposal(proposalId, minutes);
        if (opts.json) {
          console.log(JSON.stringify(res.proposal, null, 2));
          return;
        }
        console.log(`Proposal ${res.proposal.id} snoozed until ${res.proposal.snoozedUntil}`);
      } catch (err) {
        mapClientError(err);
      }
    });

  root
    .command('history')
    .description('List completed, failed, or skipped succession history')
    .option('--limit <n>', 'Maximum records', '20')
    .option('--json', 'Print raw JSON')
    .action(async (opts: { limit?: string; json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const res = await client.listHistory(Number(opts.limit ?? 20));
        if (opts.json) {
          console.log(JSON.stringify(res.history, null, 2));
          return;
        }
        if (res.history.length === 0) {
          console.log('No succession history yet.');
          return;
        }
        for (const item of res.history) {
          const verified = item.verificationReceipt
            ? item.verificationReceipt.ok
              ? 'verified:OK'
              : 'verified:FAIL'
            : 'verified:n/a';
          const distillTag = item.distillStatus
            ? ` | distill:${item.distillStatus}${item.degradedReason ? `(${item.degradedReason})` : ''}`
            : '';
          console.log(
            `- [${item.status}] ${item.groupTitle} | ${item.sessionId} -> ${item.toSessionId ?? '-'} | ${verified}${distillTag} | ${item.completedAt ?? item.updatedAt}`,
          );
        }
      } catch (err) {
        mapClientError(err);
      }
    });
}
