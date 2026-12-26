import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import Fastify from 'fastify';
import type { PierPluginServerHost, PluginAgentToolDefinition } from '@ai-pier/core/plugin';
import { parseSubjectArg, registerCli } from '../src/cli.ts';
import { evalPlugin } from '../src/index.ts';
import { registerEvalServer } from '../src/server.ts';

test('HTTP API routes, MCP tools, CLI commands, and built web bundle satisfy plugin contract', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-eval-http-'));
  const app = Fastify();
  const registeredTools: PluginAgentToolDefinition[] = [];

  const host = {
    stateDir,
    options: {},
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
      client: () => {
        throw new Error('not invoked');
      },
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

    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/apply-profiles`,
      payload: { tier: 'cost_efficient', confirm: true, preserveExisting: true },
    });
    assert.equal(confirmed.statusCode, 200);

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

test('apply-profiles forwards browser Cookie auth to loopback /api/matters/settings for real applied_live', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-eval-cookie-'));
  let observedGetCookie: string | undefined;
  let observedPatchCookie: string | undefined;
  let patchedBody: Record<string, unknown> | null = null;

  const mattersMock = createServer((req, res) => {
    if (req.url === '/api/matters/settings' && req.method === 'GET') {
      observedGetCookie = req.headers.cookie;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          enabled: true,
          dispatchProfiles: {
            plan: { agent: 'codex', provider: 'pinned', model: 'pinned-plan', effort: 'high' },
          },
        }),
      );
      return;
    }
    if (req.url === '/api/matters/settings' && req.method === 'PATCH') {
      observedPatchCookie = req.headers.cookie;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        patchedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(patchedBody));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mattersMock.listen(0, '127.0.0.1');
  await once(mattersMock, 'listening');
  const { port } = mattersMock.address() as AddressInfo;
  const mockOrigin = `http://127.0.0.1:${port}`;

  const app = Fastify();
  const host = {
    stateDir,
    options: {},
    daemonOrigin: () => mockOrigin,
    listProviders: () => [],
    notifyWorkspaceChange: () => {},
    log: () => {},
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    registerAgentTool: () => {},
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
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/plugins/eval/runs',
      payload: {
        preset: 'quick',
        mode: 'dry-run',
        subjects: [
          {
            id: 'codex-cookie',
            label: 'codex / cookie-model',
            providerId: 'local',
            harness: 'codex',
            model: 'cookie-model',
          },
        ],
      },
    });
    const { run } = startRes.json() as { run: { id: string } };
    await handle.engine.waitForRun(run.id);

    const applyRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/eval/runs/${run.id}/apply-profiles`,
      headers: { cookie: 'pier_session=browser-cookie-token' },
      payload: { tier: 'cost_efficient', confirm: true, preserveExisting: true },
    });
    assert.equal(applyRes.statusCode, 200);
    const { applied } = applyRes.json() as {
      applied: { applyMode: string; skippedRoles: string[]; appliedProfiles: { work?: unknown } };
    };
    assert.equal(applied.applyMode, 'applied_live');
    assert.deepEqual(applied.skippedRoles, ['plan']);
    assert.ok(applied.appliedProfiles.work);
    assert.equal(observedGetCookie, 'pier_session=browser-cookie-token');
    assert.equal(observedPatchCookie, 'pier_session=browser-cookie-token');
    assert.ok(patchedBody);
  } finally {
    await handle.close();
    await app.close();
    mattersMock.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
