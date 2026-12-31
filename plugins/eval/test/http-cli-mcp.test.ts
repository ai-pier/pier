import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import Fastify from 'fastify';
import type {
  PierPluginServerHost,
  PluginAgentToolDefinition,
  PluginRequestAsInput,
  PluginSubject,
} from '@ai-pier/core/plugin';
import { createPierHub } from '../../../packages/hub/src/index.ts';
import { createMattersPlugin } from '../../matters/src/index.ts';
import { parseSubjectArg, registerCli } from '../src/cli.ts';
import { evalPlugin } from '../src/index.ts';
import { registerEvalServer } from '../src/server.ts';

test('HTTP API routes, MCP tools, CLI commands, and built web bundle satisfy plugin contract', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-eval-http-'));
  const app = Fastify();
  const registeredTools: PluginAgentToolDefinition[] = [];
  let sessionGroupingPluginId: string | undefined;

  const host = {
    stateDir,
    options: {},
    workspace: () => ({ id: 'local', role: 'hub', sessionGroupingPluginId }),
    captureSubject: () => undefined,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    registerAgentTool: (tool: PluginAgentToolDefinition) => {
      registeredTools.push(tool);
    },
    registerRoutes: (register: (api: unknown) => void) => {
      app.register(
        async (scoped) => {
          register(scoped);
        },
        { prefix: '/api' },
      );
    },
  } as unknown as PierPluginServerHost;

  const handle = await registerEvalServer(host);
  await app.ready();

  try {
    assert.equal(evalPlugin.id, 'eval');
    const toolNames = registeredTools.map((t) => t.name);
    for (const expected of [
      'eval_presets',
      'eval_runs_list',
      'eval_run_get',
      'eval_run_start',
      'eval_run_cancel',
      'eval_apply_profiles',
    ]) {
      assert.ok(toolNames.includes(expected), `missing MCP tool ${expected}`);
    }

    // Verify CLI registers expected subcommands
    const program = new Command();
    registerCli({
      program,
      client: () => ({
        async requestJson(url: string, init: RequestInit) {
          assert.equal(init.method, 'POST');
          const res = await app.inject({
            method: 'POST',
            url,
            payload: JSON.parse(String(init.body)),
          });
          assert.equal(res.statusCode, 200, res.body);
          return res.json();
        },
      }),
      options: {},
    } as unknown as Parameters<typeof registerCli>[0]);
    const evalCmd = program.commands.find((c) => c.name() === 'eval');
    assert.ok(evalCmd);
    const subNames = evalCmd.commands.map((c) => c.name());
    for (const expected of [
      'presets',
      'subjects',
      'run',
      'list',
      'show',
      'report',
      'cancel',
      'apply',
    ]) {
      assert.ok(subNames.includes(expected), `missing CLI subcommand ${expected}`);
    }
    const parsed = parseSubjectArg('openai:codex:gpt-5', 0);
    assert.equal(parsed.providerId, 'openai');
    assert.equal(parsed.harness, 'codex');
    assert.equal(parsed.model, 'gpt-5');

    const presetsRes = await app.inject({ method: 'GET', url: '/api/plugins/eval/presets' });
    assert.equal(presetsRes.statusCode, 200);
    const presetsBody = presetsRes.json() as {
      presets: Array<{ id: string; coordinatorScenarios: string[]; workerTracks: string[] }>;
      coordinatorScenarios: unknown[];
      workerTracks: unknown[];
    };
    assert.equal(presetsBody.presets.length, 3);
    assert.deepEqual(presetsBody.presets.find((p) => p.id === 'quick')?.coordinatorScenarios, [
      'N2',
      'N4',
      'C2',
    ]);
    assert.deepEqual(presetsBody.presets.find((p) => p.id === 'quick')?.workerTracks, ['W1']);
    assert.equal(presetsBody.coordinatorScenarios.length, 15);
    assert.equal(presetsBody.workerTracks.length, 4);

    // Create queued run with autoStart: false, then trigger via POST /runs/:id/start
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/eval/runs',
      payload: {
        preset: 'quick',
        mode: 'dry-run',
        autoStart: false,
        subjects: [
          {
            id: 'codex-demo',
            label: 'codex / demo',
            providerId: 'local',
            harness: 'codex',
            model: 'demo-1',
          },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const { run } = createRes.json() as { run: { id: string; status: string } };
    assert.equal(run.status, 'queued');

    const triggerRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/start`,
    });
    assert.equal(triggerRes.statusCode, 200);
    await handle.engine.waitForRun(run.id);

    const reportRes = await app.inject({
      method: 'GET',
      url: `/api/plugins/eval/runs/${run.id}/report`,
    });
    assert.equal(reportRes.statusCode, 200);
    const { report } = reportRes.json() as {
      report: { recommendations: { costEfficient: unknown; highPerformance: unknown } };
    };
    assert.ok(report.recommendations.costEfficient);
    assert.ok(report.recommendations.highPerformance);

    // Reject apply-profiles without explicit confirmation
    const unconfirmed = await app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/apply-profiles`,
      payload: { tier: 'cost_efficient', confirm: false },
    });
    assert.equal(unconfirmed.statusCode, 400);

    const output: string[] = [];
    const notices: string[] = [];
    t.mock.method(console, 'log', (line: string) => output.push(line));
    t.mock.method(console, 'error', (line: string) => notices.push(line));
    await program.parseAsync(['eval', 'apply', run.id, '--confirm'], { from: 'user' });
    const [applied] = handle.store.listAppliedProfiles();
    assert.ok(applied);
    assert.equal(applied.applyMode, 'exported_only');
    assert.deepEqual(applied.appliedProfiles, {});
    assert.equal(applied.exportedProfiles?.work?.model, 'demo-1');
    assert.equal('cliCommand' in applied, false);
    assert.deepEqual(JSON.parse(output.join('\n')), {
      profiles: applied.exportedProfiles,
      preserveExisting: true,
    });
    assert.match(notices.join('\n'), /No settings changed/);

    sessionGroupingPluginId = 'matters';
    const forbidden = await app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/apply-profiles`,
      payload: { tier: 'cost_efficient', confirm: true, preserveExisting: true },
    });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(handle.store.listAppliedProfiles().length, 1);

    // Verify web assets exist when built
    if (evalPlugin.web?.entryFile && existsSync(evalPlugin.web.entryFile)) {
      assert.ok(readFileSync(evalPlugin.web.entryFile, 'utf8').length > 100);
      assert.ok(evalPlugin.web.cssFile && existsSync(evalPlugin.web.cssFile));
    }
  } finally {
    await handle.close();
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Eval applies through the Matters preview and apply routes under the captured subject', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-eval-presets-'));
  let handle!: Awaited<ReturnType<typeof registerEvalServer>>;
  const calls: PluginRequestAsInput[] = [];
  let captured: PluginSubject | undefined;
  let beforeApply: (() => Promise<void>) | undefined;
  const unused = async (): Promise<never> => assert.fail('No session operations expected');
  const hub = await createPierHub({
    stateDir,
    env: {},
    bindings: [
      {
        source: stateDir,
        adapter: {
          agent: 'codex',
          list: async () => [],
          lookup: unused,
          read: unused,
          send: unused,
          create: unused,
          createModels: async () => ({
            models: [{ id: 'demo', name: 'Demo', efforts: [{ id: 'high', description: '' }] }],
          }),
        },
      },
    ],
    plugins: [
      { ...createMattersPlugin(), web: undefined },
      {
        ...evalPlugin,
        web: undefined,
        async server(host) {
          handle = await registerEvalServer({
            ...host,
            captureSubject(request) {
              captured = host.captureSubject(request);
              return captured;
            },
            async requestAs<T>(subject: PluginSubject, input: PluginRequestAsInput) {
              assert.equal(subject, captured);
              calls.push(input);
              if (input.url.endsWith('/apply')) await beforeApply?.();
              return host.requestAs<T>(subject, input);
            },
          });
          return handle;
        },
      },
    ],
  });
  t.after(async () => {
    await hub.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  await hub.app.ready();
  const headers = { authorization: 'Bearer ' + hub.masterToken };
  const settings = async (patch?: object) => {
    const res = await hub.app.inject({
      method: patch ? 'PATCH' : 'GET',
      url: '/api/matters/settings',
      headers,
      payload: patch,
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const run = handle.engine.startRun('admin', {
    preset: 'quick',
    mode: 'dry-run',
    coordinatorScenarios: ['N2'],
    workerTracks: [],
    subjects: [{ id: 'a', label: 'Demo', providerId: 'native', harness: 'codex', model: 'demo' }],
  });
  await handle.engine.waitForRun(run.id);
  const apply = (preserveExisting?: boolean) =>
    hub.app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/apply-profiles`,
      headers,
      payload: { tier: 'cost_efficient', confirm: true, preserveExisting },
    });

  const pinned = { plan: { model: 'manual' }, debug: { model: 'other' } };
  await settings({ autoWorktreeEnabled: true, dispatchProfiles: pinned });
  const res = await apply();
  assert.equal(res.statusCode, 200, res.body);
  const { applied } = res.json();
  assert.equal(applied.applyMode, 'applied_live');
  assert.deepEqual(applied.skippedRoles, ['plan']);
  const entry = { agent: 'codex', provider: 'native', model: 'demo', effort: 'high' };
  assert.deepEqual(applied.appliedProfiles, { work: entry, review: entry });
  const current = await settings();
  assert.equal(current.autoGroupEnabled, false);
  assert.equal(current.autoWorktreeEnabled, true);
  assert.deepEqual(current.dispatchProfiles, { ...pinned, work: entry, review: entry });
  const profiles = { work: entry, plan: entry, review: entry };
  const input = { profiles, preserveExisting: true };
  const token = (calls[1]?.payload as { token: string }).token;
  assert.ok(token);
  assert.deepEqual(calls.splice(0), [
    {
      method: 'POST',
      origin: 'human',
      url: '/api/matters/dispatch-presets/preview',
      payload: input,
    },
    {
      method: 'POST',
      origin: 'human',
      url: '/api/matters/dispatch-presets/apply',
      payload: { ...input, token, confirm: true },
    },
  ]);

  const skipped = (await apply()).json().applied;
  assert.equal(skipped.applyMode, 'unchanged');
  assert.deepEqual(skipped.skippedRoles.sort(), ['plan', 'review', 'work']);
  assert.equal(calls.splice(0).length, 1);

  // A real edit between the two calls must invalidate the token, with no automatic retry.
  beforeApply = async () => {
    await settings({ dispatchProfiles: { plan: { model: 'edited' } } });
  };
  const stale = await apply(false);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'preset_changed');
  assert.equal((await settings()).dispatchProfiles.plan.model, 'edited');
  assert.equal(calls.splice(0).length, 2);
  assert.deepEqual(handle.store.listAppliedProfiles(), [applied]);

  beforeApply = undefined;
  const overwrite = (await apply(false)).json().applied;
  assert.equal(overwrite.applyMode, 'applied_live');
  assert.equal((await settings()).dispatchProfiles.plan.model, 'demo');
  assert.equal(calls.splice(0).length, 2);
  await settings({ autoGroupEnabled: true });
  const identical = (await apply(false)).json().applied;
  assert.equal(identical.applyMode, 'unchanged');
  assert.equal(calls.length, 1);
  assert.equal((await settings()).autoGroupEnabled, true);
  assert.equal(handle.store.listAppliedProfiles().length, 2);
});
