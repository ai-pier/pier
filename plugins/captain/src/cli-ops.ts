import type { Command } from 'commander';
import type { PierPluginCliContext } from '@ai-pier/core/plugin';
import type { PierClient } from '@ai-pier/sdk';
import type { CaptainTriagePolicy } from './model.ts';
import type { CaptainSessionDiagnoseReport } from './schemas-ops.ts';

function getSdkClient(ctx: PierPluginCliContext): Pick<PierClient, 'requestJson'> {
  return ctx.client() as Pick<PierClient, 'requestJson'>;
}

function parseIntRangeOption(raw: string, flagName: string, min: number, max: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}": expected an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(
      `Invalid ${flagName} value "${raw}": expected an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function parsePositiveIntOption(raw: string, flagName: string, max: number): number {
  return parseIntRangeOption(raw, flagName, 1, max);
}

function parsePreDistillMode(raw: string): 'skip' | 'auto' | 'request' {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'skip' || normalized === 'auto' || normalized === 'request') {
    return normalized;
  }
  throw new Error(`Invalid --pre-distill value "${raw}": expected one of skip, auto, or request.`);
}

function resolveMatterId(positional: string | undefined, option: string | undefined): string {
  const resolved = (option ?? positional ?? '').trim();
  if (!resolved) {
    throw new Error('Missing required matterId (pass as positional argument or --matter <id>).');
  }
  return resolved;
}

function isJsonRequested(localFlag: boolean | undefined, command: Command): boolean {
  const merged = command.optsWithGlobals<{ json?: boolean }>();
  return Boolean(localFlag || merged.json);
}

export function registerCaptainOpsCli(parent: Command, ctx: PierPluginCliContext): void {
  parent
    .command('diagnose <sessionId>')
    .description('Read-only session diagnostics (failures, bloat, sanitized visible summary)')
    .option('--captain <id>', 'Captain ID')
    .option('--turns <n>', 'Recent turns to inspect (1..20)')
    .option('--json', 'Output JSON')
    .action(
      async (
        sessionId: string,
        opts: { captain?: string; turns?: string; json?: boolean },
        command: Command,
      ) => {
        const search = new URLSearchParams();
        if (opts.captain?.trim()) search.set('captainId', opts.captain.trim());
        if (opts.turns !== undefined) {
          search.set('turns', String(parsePositiveIntOption(opts.turns, '--turns', 20)));
        }
        const qs = search.toString();
        const report = await getSdkClient(ctx).requestJson<CaptainSessionDiagnoseReport>(
          `/api/plugins/captain/ops/diagnose/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`,
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        console.log(
          `${report.sessionId} [${report.activityState}] agent=${report.agent} matter=${report.matterId ?? '-'}`,
        );
        console.log(
          `turns=${report.recentTurnCount} consecutiveFailures=${report.consecutiveFailureCount} messages=${report.messageCount} bloat=${report.bloatHint.level}`,
        );
        if (report.lastFailure) {
          console.log(`lastFailure: [${report.lastFailure.kind}] ${report.lastFailure.detail}`);
        }
        if (report.lastVisibleAssistantSummary) {
          console.log(`summary: ${report.lastVisibleAssistantSummary}`);
        }
      },
    );

  const opsCmd = parent
    .command('ops')
    .description(
      'Execute controlled Matter recovery operations (pause_retries, notify_parent, handover_lead)',
    );

  opsCmd
    .command('pause_retries [matterId]')
    .description('Snooze failing l0_turn_failed cards and record audit without messaging the lead')
    .option('--matter <id>', 'Target Matter ID')
    .option('--session <id>', 'Optional failing session ID filter')
    .option('--minutes <n>', 'Snooze duration in minutes (1..10080)')
    .option('--until <iso>', 'Explicit ISO-8601 snooze deadline')
    .option('--reason <text>', 'Reason recorded in audit log')
    .option('--mute', 'Also mute the Matter in excludeGroupIds')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        matterIdArg: string | undefined,
        opts: {
          matter?: string;
          session?: string;
          minutes?: string;
          until?: string;
          reason?: string;
          mute?: boolean;
          captain?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const matterId = resolveMatterId(matterIdArg, opts.matter);
        const durationMinutes =
          opts.minutes !== undefined
            ? parsePositiveIntOption(opts.minutes, '--minutes', 10_080)
            : undefined;
        const res = await getSdkClient(ctx).requestJson<Record<string, unknown>>(
          '/api/plugins/captain/ops/matter',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'pause_retries',
              matterId,
              ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
              ...(opts.session?.trim() && { sessionId: opts.session.trim() }),
              ...(durationMinutes !== undefined && { durationMinutes }),
              ...(opts.until?.trim() && { until: opts.until.trim() }),
              ...(opts.reason?.trim() && { reason: opts.reason.trim() }),
              ...(opts.mute && { muteMatter: true }),
            }),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Paused retries for matter ${matterId}: snoozed=${String(res.snoozedCount ?? 0)} until=${String(res.snoozeUntil ?? '-')}`,
        );
      },
    );

  opsCmd
    .command('notify_parent [matterId]')
    .description('Send an idempotent one-way takeover alert to the active parent Matter lead')
    .option('--matter <id>', 'Child Matter ID')
    .option('--child-session <id>', 'Optional failing child session ID')
    .option('--summary <text>', 'Sanitized failure summary')
    .option('--request-id <uuid>', 'Idempotent request ID')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        matterIdArg: string | undefined,
        opts: {
          matter?: string;
          childSession?: string;
          summary?: string;
          requestId?: string;
          captain?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const matterId = resolveMatterId(matterIdArg, opts.matter);
        const res = await getSdkClient(ctx).requestJson<Record<string, unknown>>(
          '/api/plugins/captain/ops/matter',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'notify_parent',
              matterId,
              ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
              ...(opts.childSession?.trim() && { childSessionId: opts.childSession.trim() }),
              ...(opts.summary?.trim() && { summary: opts.summary.trim() }),
              ...(opts.requestId?.trim() && { requestId: opts.requestId.trim() }),
            }),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Notified parent matter ${String(res.parentMatterId ?? '-')} lead ${String(res.parentLeadSessionId ?? '-')} (requestId=${String(res.requestId ?? '-')})`,
        );
      },
    );

  opsCmd
    .command('handover_lead [matterId]')
    .description(
      'Atomically hand over a Matter coordinator with quiet-window guard, optional pre-distill, and mandatory authorization basis',
    )
    .option('--matter <id>', 'Target Matter ID')
    .requiredOption('--auth-basis <text>', 'Explicit authorization basis or circuit-breaker note')
    .option('--to-session <id>', 'Existing healthy target session ID')
    .option('--from-session <id>', 'Optional current coordinator session ID to demote')
    .option('--create-replacement', 'Create a fresh replacement session before handover')
    .option('--agent <agent>', 'Replacement session agent')
    .option('--cwd <path>', 'Replacement session working directory')
    .option('--device <id>', 'Replacement session device ID (or "local" for hub device)')
    .option('--provider <id>', 'Replacement session provider ID')
    .option('--model <id>', 'Replacement session model ID')
    .option('--title <text>', 'Replacement session title')
    .option('--prompt <text>', 'Replacement session initial prompt')
    .option('--summary <text>', 'Optional handover summary merged with note')
    .option('--note <text>', 'Optional handover note')
    .option('--no-notify', 'Skip handover notifications')
    .option('--ask-brief', 'Ask old coordinator to summarize into shared memory')
    .option('--pre-distill <mode>', 'Pre-handover distillation mode (skip|auto|request)')
    .option('--distill-timeout-ms <ms>', 'Pre-distill wait timeout in ms (100..180000)')
    .option('--no-wait-for-distill', 'Return immediately after triggering pre-distill')
    .option('--force', 'Emergency override: bypass quiet-window guard or incomplete pre-distill')
    .option('--request-id <uuid>', 'Idempotent request ID')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        matterIdArg: string | undefined,
        opts: {
          matter?: string;
          authBasis: string;
          toSession?: string;
          fromSession?: string;
          createReplacement?: boolean;
          agent?: string;
          cwd?: string;
          device?: string;
          provider?: string;
          model?: string;
          title?: string;
          prompt?: string;
          summary?: string;
          note?: string;
          notify?: boolean;
          askBrief?: boolean;
          preDistill?: string;
          distillTimeoutMs?: string;
          waitForDistill?: boolean;
          force?: boolean;
          requestId?: string;
          captain?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const matterId = resolveMatterId(matterIdArg, opts.matter);
        const preDistill =
          opts.preDistill !== undefined ? parsePreDistillMode(opts.preDistill) : undefined;
        const distillTimeoutMs =
          opts.distillTimeoutMs !== undefined
            ? parseIntRangeOption(opts.distillTimeoutMs, '--distill-timeout-ms', 100, 180_000)
            : undefined;
        const createReplacement = opts.createReplacement
          ? {
              ...(opts.agent?.trim() && { agent: opts.agent.trim() }),
              ...(opts.cwd?.trim() && { cwd: opts.cwd.trim() }),
              ...(opts.device?.trim() && { deviceId: opts.device.trim() }),
              ...(opts.provider?.trim() && { provider: opts.provider.trim() }),
              ...(opts.model?.trim() && { model: opts.model.trim() }),
              ...(opts.title?.trim() && { title: opts.title.trim() }),
              ...(opts.prompt?.trim() && { prompt: opts.prompt.trim() }),
            }
          : undefined;
        const res = await getSdkClient(ctx).requestJson<Record<string, unknown>>(
          '/api/plugins/captain/ops/matter',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              action: 'handover_lead',
              matterId,
              authorizationBasis: opts.authBasis.trim(),
              ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
              ...(opts.toSession?.trim() && { toSessionId: opts.toSession.trim() }),
              ...(opts.fromSession?.trim() && { fromSessionId: opts.fromSession.trim() }),
              ...(createReplacement && { createReplacement }),
              ...(opts.summary?.trim() && { summary: opts.summary.trim() }),
              ...(opts.note?.trim() && { note: opts.note.trim() }),
              ...(opts.notify === false && { notify: false }),
              ...(opts.askBrief && { askBrief: true }),
              ...(preDistill && { preDistill }),
              ...(distillTimeoutMs !== undefined && { distillTimeoutMs }),
              ...(opts.waitForDistill === false && { waitForDistill: false }),
              ...(opts.force && { force: true }),
              ...(opts.requestId?.trim() && { requestId: opts.requestId.trim() }),
            }),
          },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        if (res.status === 'distill_requested') {
          console.log(
            `Requested pre-handover distillation for matter ${matterId} (sessions=${Array.isArray(res.distillSessionIds) ? res.distillSessionIds.join(',') : '-'})`,
          );
          return;
        }
        console.log(`Handed over matter ${matterId} lead -> ${String(res.toSessionId ?? '-')}`);
      },
    );

  const policyCmd = parent
    .command('policy')
    .description('Manage Captain triage policies (list, add, remove)');

  policyCmd
    .command('list')
    .description('List triage policies visible to the current Captain')
    .option('--captain <id>', 'Captain ID')
    .option('--matter <id>', 'Filter by Matter ID')
    .option('--no-global', 'Exclude global policies')
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: { captain?: string; matter?: string; global?: boolean; json?: boolean },
        command: Command,
      ) => {
        const search = new URLSearchParams();
        if (opts.captain?.trim()) search.set('captainId', opts.captain.trim());
        if (opts.matter?.trim()) search.set('matterId', opts.matter.trim());
        if (opts.global === false) search.set('includeGlobal', 'false');
        const qs = search.toString();
        const res = await getSdkClient(ctx).requestJson<{
          policies: CaptainTriagePolicy[];
          mutedMatterIds: string[];
        }>(`/api/plugins/captain/ops/policies${qs ? `?${qs}` : ''}`);
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        for (const p of res.policies) {
          console.log(
            `${p.id} [${p.action}] ${p.patternKind}=${p.patternValue} matter=${p.matterId ?? '*'}`,
          );
        }
      },
    );

  policyCmd
    .command('add')
    .description('Add a triage policy (digest|ignore|decision)')
    .requiredOption('--kind <kind>', 'Pattern kind (matter|category|keyword|source_kind)')
    .requiredOption('--value <value>', 'Pattern value')
    .requiredOption('--action <action>', 'Policy action (digest|ignore|decision)')
    .option('--matter <id>', 'Optional Matter ID scope')
    .option('--scope <scope>', 'Scope (captain|global)', 'captain')
    .option('--note <text>', 'Optional note')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (
        opts: {
          kind: string;
          value: string;
          action: string;
          matter?: string;
          scope?: string;
          note?: string;
          captain?: string;
          json?: boolean;
        },
        command: Command,
      ) => {
        const res = await getSdkClient(ctx).requestJson<{
          policy: CaptainTriagePolicy;
          created: boolean;
        }>('/api/plugins/captain/ops/policies', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            patternKind: opts.kind.trim(),
            patternValue: opts.value.trim(),
            action: opts.action.trim(),
            ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
            ...(opts.matter?.trim() && { matterId: opts.matter.trim() }),
            ...(opts.scope?.trim() && { scope: opts.scope.trim() }),
            ...(opts.note?.trim() && { note: opts.note.trim() }),
          }),
        });
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(
          `Saved policy ${res.policy.id} [${res.policy.action}] ${res.policy.patternKind}=${res.policy.patternValue}`,
        );
      },
    );

  policyCmd
    .command('remove <policyId>')
    .description('Remove a triage policy owned by this Captain/owner')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(
      async (policyId: string, opts: { captain?: string; json?: boolean }, command: Command) => {
        const qs = opts.captain?.trim()
          ? `?captainId=${encodeURIComponent(opts.captain.trim())}`
          : '';
        const res = await getSdkClient(ctx).requestJson<{ deleted: boolean; policyId: string }>(
          `/api/plugins/captain/ops/policies/${encodeURIComponent(policyId)}${qs}`,
          { method: 'DELETE' },
        );
        if (isJsonRequested(opts.json, command)) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(`Removed policy ${res.policyId}`);
      },
    );

  const registerMuteCommand = (mode: 'mute' | 'unmute') => {
    parent
      .command(`${mode} <matterId>`)
      .description(
        mode === 'mute'
          ? 'Temporarily mute a Matter in Captain scope.excludeGroupIds (never alters isolatedGroupIds)'
          : 'Restore a muted Matter in Captain scope.excludeGroupIds (never alters isolatedGroupIds)',
      )
      .option('--captain <id>', 'Captain ID')
      .option('--json', 'Output JSON')
      .action(
        async (matterId: string, opts: { captain?: string; json?: boolean }, command: Command) => {
          const res = await getSdkClient(ctx).requestJson<{
            captainId: string;
            matterId: string;
            muted: boolean;
          }>('/api/plugins/captain/ops/mute', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              matterId,
              mode,
              ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
            }),
          });
          if (isJsonRequested(opts.json, command)) {
            console.log(JSON.stringify(res, null, 2));
            return;
          }
          console.log(
            `${res.muted ? 'Muted' : 'Unmuted'} matter ${res.matterId} on captain ${res.captainId}`,
          );
        },
      );
  };

  registerMuteCommand('mute');
  registerMuteCommand('unmute');

  parent
    .command('standalone-watch <state>')
    .description('Toggle Captain standalone first-level session watching (on|off)')
    .option('--captain <id>', 'Captain ID')
    .option('--json', 'Output JSON')
    .action(async (state: string, opts: { captain?: string; json?: boolean }, command: Command) => {
      const normalized = state.trim().toLowerCase();
      if (normalized !== 'on' && normalized !== 'off') {
        throw new Error('Expected state "on" or "off".');
      }
      const res = await getSdkClient(ctx).requestJson<{
        captainId: string;
        watchStandaloneSessions: boolean;
      }>('/api/plugins/captain/ops/standalone-watch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: normalized === 'on',
          ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
        }),
      });
      if (isJsonRequested(opts.json, command)) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(
        `Standalone session watching ${res.watchStandaloneSessions ? 'enabled' : 'disabled'} on captain ${res.captainId}`,
      );
    });

  const registerSessionMuteCommand = (mode: 'mute' | 'unmute') => {
    parent
      .command(`${mode}-session <sessionId>`)
      .description(
        mode === 'mute'
          ? 'Mute an individual standalone session in Captain scope.excludeSessionIds'
          : 'Unmute a standalone session in Captain scope.excludeSessionIds',
      )
      .option('--captain <id>', 'Captain ID')
      .option('--json', 'Output JSON')
      .action(
        async (sessionId: string, opts: { captain?: string; json?: boolean }, command: Command) => {
          const res = await getSdkClient(ctx).requestJson<{
            captainId: string;
            sessionId: string;
            muted: boolean;
          }>('/api/plugins/captain/ops/mute-session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              mode,
              ...(opts.captain?.trim() && { captainId: opts.captain.trim() }),
            }),
          });
          if (isJsonRequested(opts.json, command)) {
            console.log(JSON.stringify(res, null, 2));
            return;
          }
          console.log(
            `${res.muted ? 'Muted' : 'Unmuted'} session ${res.sessionId} on captain ${res.captainId}`,
          );
        },
      );
  };

  registerSessionMuteCommand('mute');
  registerSessionMuteCommand('unmute');
}
