import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { StandbyClient } from './client.ts';
import {
  standbyReturnModes,
  standbyScopes,
  type StandbyPolicyPutInput,
  type StandbyReturnMode,
  type StandbyScope,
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
    throw new PierPluginCliError(err.code || 'standby_request_failed', err.message, {
      exitCode,
      recoverable: err.status < 500,
      details: { status: err.status, requestId: err.requestId },
      cause: err,
    });
  }
  throw err;
}

function makeClient(ctx: PierPluginCliContext): StandbyClient {
  return new StandbyClient(ctx.client() as PierClient);
}

export function registerCli(ctx: PierPluginCliContext): void {
  const root = (ctx.program as Command)
    .command('standby')
    .description('Manage automatic standby failover policy, backup channels, and active duties');

  root
    .command('status')
    .description('Show current standby policy, active duties, and recent events')
    .option('--session <sessionId>', 'Filter duties by session ID')
    .option('--matter <matterId>', 'Filter duties by matter ID')
    .option('--limit <n>', 'Maximum records', '20')
    .option('--json', 'Print raw JSON')
    .action(async (opts: { session?: string; matter?: string; limit?: string; json?: boolean }) => {
      try {
        const client = makeClient(ctx);
        const res = await client.getStatus({
          ...(opts.session && { sessionId: opts.session }),
          ...(opts.matter && { matterId: opts.matter }),
          ...(opts.limit && { limit: Number(opts.limit) }),
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        const p = res.policy;
        console.log(
          `Auto Standby: ${p.enabled ? 'enabled' : 'disabled'} | scope=${p.scope} | pool=${p.priorityPool.length} | hysteresis=${p.hysteresisMinutes}m | return=${p.returnMode} | strictTrustDomain=${p.strictTrustDomain ? 'on' : 'off'} | rev=${p.revision}`,
        );
        if (res.activeDuties.length === 0) {
          console.log('No active standby duties.');
        } else {
          for (const d of res.activeDuties) {
            console.log(
              `- [${d.status}] ${d.id} | ${d.originLabel} -> ${d.standbyLabel} | session=${d.standbySessionId}`,
            );
          }
        }
      } catch (err) {
        mapClientError(err);
      }
    });

  root
    .command('policy')
    .description('Inspect or update automatic standby policy')
    .option('--enable', 'Enable automatic standby failover')
    .option('--disable', 'Disable automatic standby failover')
    .option('--scope <scope>', `Effective scope (${standbyScopes.join('|')})`)
    .option('--hysteresis-minutes <n>', 'Cooldown minutes before recovery prompt (0-1440)')
    .option('--recovery-min-remain-pct <n>', 'Minimum remaining quota percent for recovery (0-100)')
    .option('--return-mode <mode>', `Return mode (${standbyReturnModes.join('|')})`)
    .option('--strict-trust-domain', 'Enforce strict same-trust-domain isolation')
    .option('--no-strict-trust-domain', 'Disable strict trust-domain isolation')
    .option('--expected-revision <n>', 'Optimistic lock expected policy revision')
    .option('--json', 'Print raw JSON')
    .action(
      async (opts: {
        enable?: boolean;
        disable?: boolean;
        scope?: string;
        hysteresisMinutes?: string;
        recoveryMinRemainPct?: string;
        returnMode?: string;
        strictTrustDomain?: boolean;
        expectedRevision?: string;
        json?: boolean;
      }) => {
        try {
          const client = makeClient(ctx);
          const patch: StandbyPolicyPutInput = {};
          if (opts.enable) patch.enabled = true;
          if (opts.disable) patch.enabled = false;
          if (opts.scope) {
            if (!standbyScopes.includes(opts.scope as StandbyScope)) {
              throw new PierPluginCliError(
                'invalid_request',
                `Invalid --scope "${opts.scope}". Expected: ${standbyScopes.join(', ')}.`,
                { exitCode: 2, recoverable: true },
              );
            }
            patch.scope = opts.scope as StandbyScope;
          }
          if (opts.hysteresisMinutes !== undefined) {
            patch.hysteresisMinutes = Number(opts.hysteresisMinutes);
          }
          if (opts.recoveryMinRemainPct !== undefined) {
            patch.recoveryMinRemainPct = Number(opts.recoveryMinRemainPct);
          }
          if (opts.returnMode) {
            if (!standbyReturnModes.includes(opts.returnMode as StandbyReturnMode)) {
              throw new PierPluginCliError(
                'invalid_request',
                `Invalid --return-mode "${opts.returnMode}". Expected: ${standbyReturnModes.join(', ')}.`,
                { exitCode: 2, recoverable: true },
              );
            }
            patch.returnMode = opts.returnMode as StandbyReturnMode;
          }
          if (opts.strictTrustDomain !== undefined) {
            patch.strictTrustDomain = opts.strictTrustDomain;
          }
          if (opts.expectedRevision !== undefined) {
            patch.expectedRevision = Number(opts.expectedRevision);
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
    .command('candidates')
    .description('List available standby channels with live availability and cooldown status')
    .option('--json', 'Print raw JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx);
        const res = await client.listCandidates();
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        if (res.candidates.length === 0) {
          console.log('No standby candidates available.');
          return;
        }
        for (const c of res.candidates) {
          const poolTag = c.inPool ? `#${(c.poolIndex ?? 0) + 1}` : '-';
          const domainTag = c.trustDomain ? ` domain=${c.trustDomain}` : '';
          console.log(
            `${poolTag.padEnd(4)} [${c.status}] ${c.id} | ${c.label}${domainTag}${c.exhaustedUntil ? ` until=${c.exhaustedUntil}` : ''}`,
          );
        }
      } catch (err) {
        mapClientError(err);
      }
    });

  root
    .command('switch')
    .description('Manually switch a session or matter coordinator to a backup channel')
    .option('--session <sessionId>', 'Target session ID')
    .option('--matter <matterId>', 'Target matter ID')
    .option('--candidate <candidateId>', 'Backup candidate ID')
    .option('--agent <agent>', 'Explicit target agent')
    .option('--provider <provider>', 'Explicit target provider ID')
    .option('--model <model>', 'Optional target model ID')
    .option('--effort <effort>', 'Optional target reasoning effort')
    .option('--reason <text>', 'Optional switch reason')
    .option('--json', 'Print raw JSON')
    .action(
      async (opts: {
        session?: string;
        matter?: string;
        candidate?: string;
        agent?: string;
        provider?: string;
        model?: string;
        effort?: string;
        reason?: string;
        json?: boolean;
      }) => {
        try {
          if (!opts.session && !opts.matter) {
            throw new PierPluginCliError(
              'invalid_request',
              'Must provide --session <sessionId> or --matter <matterId>.',
              { exitCode: 2, recoverable: true },
            );
          }
          const client = makeClient(ctx);
          const res = await client.switchChannel({
            ...(opts.session && { sessionId: opts.session }),
            ...(opts.matter && { matterId: opts.matter }),
            ...(opts.candidate && { candidateId: opts.candidate }),
            ...(opts.agent && { agent: opts.agent }),
            ...(opts.provider && { provider: opts.provider }),
            ...(opts.model && { model: opts.model }),
            ...(opts.effort && { effort: opts.effort }),
            ...(opts.reason && { reason: opts.reason }),
          });
          if (opts.json) {
            console.log(JSON.stringify(res, null, 2));
            return;
          }
          console.log(
            `Switched (${res.duty.status}): ${res.duty.originLabel} -> ${res.duty.standbyLabel} | session=${res.newSessionId}`,
          );
        } catch (err) {
          mapClientError(err);
        }
      },
    );

  root
    .command('return')
    .description('Return an active standby duty back to its original channel')
    .option('--duty <dutyId>', 'Active standby duty ID')
    .option('--session <sessionId>', 'Active standby or origin session ID')
    .option('--json', 'Print raw JSON')
    .action(async (opts: { duty?: string; session?: string; json?: boolean }) => {
      try {
        if (!opts.duty && !opts.session) {
          throw new PierPluginCliError(
            'invalid_request',
            'Must provide --duty <dutyId> or --session <sessionId>.',
            { exitCode: 2, recoverable: true },
          );
        }
        const client = makeClient(ctx);
        const res = await client.returnToOrigin({
          ...(opts.duty && { dutyId: opts.duty }),
          ...(opts.session && { sessionId: opts.session }),
        });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Returned duty ${res.duty.id} to ${res.duty.originLabel} | session=${res.newSessionId}`,
        );
      } catch (err) {
        mapClientError(err);
      }
    });
}
