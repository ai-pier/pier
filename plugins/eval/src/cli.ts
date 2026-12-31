import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { PierPluginCliError, type PierPluginCliContext } from '@ai-pier/core/plugin';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { EvalClient } from './client.ts';
import {
  evalPresets,
  pricingCatalogSchema,
  type EvalHarness,
  type EvalPresetId,
  type EvalRunMode,
  type EvalSubject,
} from './model.ts';

function mapCliError(err: unknown): never {
  if (err instanceof PierPluginCliError) throw err;
  if (err instanceof PierClientError) {
    throw new PierPluginCliError(err.code || 'eval_request_failed', err.message, {
      exitCode: err.status === 400 ? 2 : err.status === 403 ? 4 : 1,
      recoverable: err.status < 500,
      cause: err,
    });
  }
  throw err;
}

function makeClient(api: PierClient): EvalClient {
  return new EvalClient({
    request: <T>(path: string, init?: RequestInit) => api.requestJson<T>(path, init),
  });
}

export function parseSubjectArg(raw: string, index: number): EvalSubject {
  const parts = raw.split(':');
  if (parts.length < 3) {
    throw new PierPluginCliError(
      'invalid_subject',
      `Invalid --subject "${raw}". Expected "<providerId>:<harness>:<model>" (e.g. openai:codex:gpt-5).`,
      { exitCode: 2, recoverable: true },
    );
  }
  const providerId = parts[0]!.trim();
  const harness = parts[1]!.trim() as EvalHarness;
  const model = parts.slice(2).join(':').trim();
  if (!['codex', 'claude', 'generic'].includes(harness)) {
    throw new PierPluginCliError(
      'invalid_harness',
      `Unsupported harness "${harness}". Expected codex, claude, or generic.`,
      { exitCode: 2, recoverable: true },
    );
  }
  return {
    id: `${harness}-${model.replace(/[^a-zA-Z0-9._-]/g, '-')}-${index + 1}`,
    label: `${harness} / ${model}`,
    providerId,
    harness,
    model,
    effort: 'high',
    isBaseline: index === 0,
  };
}

export function registerCli(ctx: PierPluginCliContext): void {
  const root = (ctx.program as Command)
    .command('eval')
    .description(
      'Benchmark coordinator & worker models and generate two-tier dispatchProfiles recommendations',
    );

  root
    .command('presets')
    .description(
      'List built-in Quick/Standard/Full presets, 15 coordinator scenarios, and W1-W4 tracks',
    )
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const data = await client.getPresets();
        if (opts.json) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        for (const p of data.presets) {
          console.log(
            `${p.id.padEnd(10)} ${p.label} (~${p.estimatedMinutes}m) · Coord(${p.coordinatorScenarios.length}) + Worker(${p.workerTracks.length})`,
          );
        }
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('subjects')
    .alias('providers')
    .description('List auto-discovered local AI Pier providers and candidate models')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const { providers } = await client.listProviders();
        if (opts.json) {
          console.log(JSON.stringify(providers, null, 2));
          return;
        }
        if (providers.length === 0) {
          console.log('No configured providers discovered.');
          return;
        }
        for (const p of providers) {
          console.log(
            `${p.id} (${p.protocol}, harness=${p.defaultHarness}) · models: ${p.models.join(', ') || '(dynamic)'}`,
          );
        }
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('run')
    .description('Start a model evaluation run (defaults to safe offline dry-run unless --live)')
    .option('--preset <preset>', 'quick | standard | full', 'quick')
    .option('--live', 'Enable live provider requests (default is offline dry-run)', false)
    .option('--name <name>', 'Optional custom run label')
    .option('--subject <spec...>', 'Subject specs in <providerId>:<harness>:<model> format')
    .option('--pricing <file>', 'Optional custom pricing/multiplier JSON file')
    .option('--json', 'Output JSON')
    .action(
      async (opts: {
        preset: string;
        live?: boolean;
        name?: string;
        subject?: string[];
        pricing?: string;
        json?: boolean;
      }) => {
        try {
          if (!evalPresets.includes(opts.preset as EvalPresetId)) {
            throw new PierPluginCliError('invalid_preset', `Invalid preset: ${opts.preset}`, {
              exitCode: 2,
              recoverable: true,
            });
          }
          const mode: EvalRunMode = opts.live ? 'live' : 'dry-run';
          const subjects = (opts.subject ?? []).map((raw, i) => parseSubjectArg(raw, i));
          if (subjects.length === 0) {
            throw new PierPluginCliError(
              'missing_subjects',
              'Provide at least one --subject <providerId>:<harness>:<model>.',
              { exitCode: 2, recoverable: true },
            );
          }
          const pricingCatalog = opts.pricing
            ? pricingCatalogSchema.parse(JSON.parse(readFileSync(opts.pricing, 'utf8')))
            : undefined;
          const client = makeClient(ctx.client() as PierClient);
          const { run } = await client.startRun({
            name: opts.name,
            preset: opts.preset as EvalPresetId,
            mode,
            subjects,
            pricingCatalog,
          });
          if (opts.json) {
            console.log(JSON.stringify(run, null, 2));
            return;
          }
          console.log(
            `Started eval run ${run.id} [${run.preset}/${run.mode}] (${run.totalUnits} units)`,
          );
        } catch (err) {
          mapCliError(err);
        }
      },
    );

  root
    .command('list')
    .description('List recent persisted evaluation runs')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const { runs } = await client.listRuns();
        if (opts.json) {
          console.log(JSON.stringify(runs, null, 2));
          return;
        }
        for (const r of runs) {
          console.log(
            `${r.id} · ${r.status.padEnd(13)} · ${r.preset}/${r.mode} · ${r.completedUnits}/${r.totalUnits} · ${r.name}`,
          );
        }
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('show <runId>')
    .description('Inspect detailed unit status and telemetry for an evaluation run')
    .option('--json', 'Output JSON')
    .action(async (runId: string, opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const detail = await client.getRunDetail(runId);
        if (opts.json) {
          console.log(JSON.stringify(detail, null, 2));
          return;
        }
        const r = detail.run;
        console.log(
          `${r.id} · ${r.name} · status=${r.status} · ${r.completedUnits}/${r.totalUnits} (pass=${r.passedUnits}, fail=${r.failedUnits}, blocked=${r.blockedUnits})`,
        );
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('report <runId>')
    .description('Show Value Tier vs Performance Tier report for a run')
    .option('--json', 'Output JSON')
    .action(async (runId: string, opts: { json?: boolean }) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const { report } = await client.getReport(runId);
        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        console.log(`Eval Report: ${report.name} (${report.runId}) [${report.status}]`);
        for (const s of report.subjects) {
          console.log(
            `- ${s.subject.label}: Coord ${s.coordinatorPassed}/${s.coordinatorTotal} (${Math.round(s.coordinatorPassRate * 100)}%) · D7=${Math.round(s.dimensions.d7EnergySaving.compositeRate * 100)}% · Worker=${s.worker.avgScore} · Violations=${s.hardViolations}`,
          );
        }
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('cancel <runId>')
    .description('Safely cancel a running evaluation')
    .action(async (runId: string) => {
      try {
        const client = makeClient(ctx.client() as PierClient);
        const { run } = await client.cancelRun(runId);
        console.log(`Cancelled eval run ${run.id} (status=${run.status})`);
      } catch (err) {
        mapCliError(err);
      }
    });

  root
    .command('apply <runId>')
    .description('Preview and apply recommendations through Matters, or export JSON without it')
    .option('--tier <tier>', 'cost_efficient | high_performance', 'cost_efficient')
    .option(
      '--confirm',
      'Approve applying profiles, enabling experiments if needed and proceeding with unverified logins',
      false,
    )
    .option(
      '--overwrite',
      'Allow overwriting existing custom roles (default preserves existing)',
      false,
    )
    .action(async (runId: string, opts: { tier: string; confirm: boolean; overwrite: boolean }) => {
      try {
        if (opts.tier !== 'cost_efficient' && opts.tier !== 'high_performance') {
          throw new PierPluginCliError(
            'invalid_tier',
            'Expected --tier cost_efficient or high_performance',
            { exitCode: 2, recoverable: true },
          );
        }
        const client = makeClient(ctx.client() as PierClient);
        const { applied } = await client.applyProfile(runId, {
          tier: opts.tier,
          confirm: opts.confirm,
          preserveExisting: !opts.overwrite,
        });
        if (applied.applyMode === 'exported_only') {
          console.error('Matters is disabled or missing. Exported JSON only. No settings changed.');
          console.log(
            JSON.stringify(
              { profiles: applied.exportedProfiles, preserveExisting: applied.preserveExisting },
              null,
              2,
            ),
          );
          return;
        }
        const result =
          applied.applyMode === 'applied_live'
            ? `Applied ${applied.tier} profile (${applied.id}) · roles=${Object.keys(applied.appliedProfiles).join(', ')}`
            : 'No settings changed.';
        const skipped = applied.skippedRoles.join(', ');
        console.log(skipped ? `${result} · skipped=${skipped}` : result);
      } catch (err) {
        mapCliError(err);
      }
    });
}
