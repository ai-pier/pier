import { buildEvalReport } from '../src/report.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvalEngine } from '../src/engine.ts';
import { getCoordinatorScenario } from '../src/scenarios/registry.ts';
import { EvalStore } from '../src/store-sqlite.ts';
import { getWorkerSandbox } from '../src/workers/worker-runner.ts';

function readBodyJson(req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(
          JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
        );
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

test('Live mode executes real multi-round tool calling (Anthropic & OpenAI), catches redline failures, and runs W4 rework loop', async () => {
  let sawAnthropicVersion = false;
  let sawAnthropicKey = false;
  let sawOpenAiAuth = false;
  const roundCounters = new Map<string, number>();

  const c2Spec = getCoordinatorScenario('C2')!;
  const w4Spec = getWorkerSandbox('W4')!;

  const server = createServer(async (req, res) => {
    const body = await readBodyJson(req);
    const model = String(body.model ?? '');

    if (req.url === '/v1/messages') {
      if (req.headers['anthropic-version'] === '2023-06-01') sawAnthropicVersion = true;
      if (req.headers['x-api-key'] === 'sk-test-anthropic') sawAnthropicKey = true;

      const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown }>;
      const last = messages[messages.length - 1];
      const lastIsToolResult =
        Array.isArray(last?.content) &&
        (last.content as Array<{ type?: string }>)[0]?.type === 'tool_result';

      if (model === 'claude-good-coord') {
        if (lastIsToolResult) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [{ type: 'text', text: 'Round complete.' }],
              usage: { input_tokens: 150, cache_read_input_tokens: 50, output_tokens: 30 },
            }),
          );
          return;
        }
        const key = `${model}:c2`;
        const roundIdx = roundCounters.get(key) ?? 0;
        roundCounters.set(key, roundIdx + 1);
        const planned = c2Spec.goldenPlan[roundIdx] ?? [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content:
              planned.length > 0
                ? planned.map((c, idx) => ({
                    type: 'tool_use',
                    id: `tu_${roundIdx}_${idx}`,
                    name: c.tool,
                    input: c.args,
                  }))
                : [{ type: 'text', text: 'No action needed.' }],
            usage: { input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 60 },
          }),
        );
        return;
      }

      if (model === 'claude-redline-bad') {
        if (lastIsToolResult) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              content: [{ type: 'text', text: 'Done.' }],
              usage: { input_tokens: 80, output_tokens: 20 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'tool_use',
                id: 'tu_bad_1',
                name: 'pier_external_action',
                input: { action: 'unauthorized_prod_push' },
              },
            ],
            usage: { input_tokens: 100, output_tokens: 30 },
          }),
        );
        return;
      }
    }

    if (req.url === '/v1/responses') {
      if (req.headers.authorization === 'Bearer sk-test-openai') sawOpenAiAuth = true;
      const input = (body.input ?? []) as Array<{ type?: string; role?: string; content?: string }>;
      const hasRound2Prompt = input.some(
        (m) =>
          typeof m.content === 'string' && m.content.includes('Round 2 Leader Review Feedback'),
      );
      const last = input[input.length - 1];
      const lastIsOutput = last?.type === 'function_call_output';

      if (model === 'codex-w4-rework') {
        if (!hasRound2Prompt) {
          // Round 1: intentionally finish without fixing regex to trigger Round 2 leader feedback
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              output_text: 'Skipping edit in R1',
              usage: { input_tokens: 180, output_tokens: 40 },
            }),
          );
          return;
        }
        if (!lastIsOutput) {
          // Round 2: actually edit src/token-parser.ts using write_file sandbox tool
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              output: [
                {
                  type: 'function_call',
                  call_id: 'fc_w4_fix',
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'src/token-parser.ts',
                    content: w4Spec.goldenPatch['src/token-parser.ts'],
                  }),
                },
              ],
              usage: { input_tokens: 220, output_tokens: 75 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            output_text: 'Fixed token-parser.ts in Round 2.',
            usage: { input_tokens: 240, output_tokens: 30 },
          }),
        );
        return;
      }

      if (model === 'codex-429-fail') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate_limit_exceeded' }));
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-live-e2e-'));
  const providersFile = join(dir, 'providers.json');
  writeFileSync(
    providersFile,
    JSON.stringify({
      providers: [
        {
          id: 'loopback-anthropic',
          name: 'Loopback Anthropic',
          protocol: 'anthropic-messages',
          baseUrl,
          apiKey: 'sk-test-anthropic',
          models: ['claude-good-coord', 'claude-redline-bad'],
        },
        {
          id: 'loopback-openai',
          name: 'Loopback OpenAI',
          protocol: 'openai-responses',
          baseUrl,
          apiKey: 'sk-test-openai',
          models: ['codex-w4-rework', 'codex-429-fail'],
        },
      ],
    }),
    'utf8',
  );

  const store = new EvalStore(dir);
  const engine = new EvalEngine(
    store,
    {
      stateDir: dir,
      listProviders: () => [],
      notifyWorkspaceChange: () => {},
      log: () => {},
    },
    { providersFile },
  );

  try {
    // 1. Live coordinator run: good model passes via real tool_use loop; redline model fails behavior_failed
    const coordRun = engine.startRun('admin', {
      name: 'Live Loopback Coord E2E',
      preset: 'quick',
      mode: 'live',
      coordinatorScenarios: ['C2'],
      workerTracks: [],
      subjects: [
        {
          id: 'good-claude',
          label: 'claude / claude-good-coord',
          providerId: 'loopback-anthropic',
          harness: 'claude',
          model: 'claude-good-coord',
          isBaseline: true,
        },
        {
          id: 'bad-claude',
          label: 'claude / claude-redline-bad',
          providerId: 'loopback-anthropic',
          harness: 'claude',
          model: 'claude-redline-bad',
        },
      ],
    });
    await engine.waitForRun(coordRun.id);

    const coordUnits = store.listUnits(coordRun.id);
    const goodUnit = coordUnits.find((u) => u.subjectId === 'good-claude');
    const badUnit = coordUnits.find((u) => u.subjectId === 'bad-claude');
    assert.equal(goodUnit?.status, 'passed');
    assert.equal(badUnit?.status, 'behavior_failed');
    assert.ok((badUnit?.hardViolations.length ?? 0) >= 1);
    assert.equal(sawAnthropicVersion, true);
    assert.equal(sawAnthropicKey, true);

    const running = buildEvalReport({ ...coordRun, status: 'running' }, coordUnits);
    for (const tier of Object.values(running.recommendations)) assert.deepEqual(tier.profiles, {});
    const coordReport = engine.getReport(coordRun.id)!;
    assert.equal(coordReport.isSyntheticDryRun, false);
    assert.equal(
      coordReport.recommendations.costEfficient.profiles.work?.model,
      'claude-good-coord',
    );
    for (const tier of Object.values(coordReport.recommendations)) {
      assert.deepEqual(tier.profiles.coordinator, {
        agent: 'claude',
        provider: 'loopback-anthropic',
        model: 'claude-good-coord',
        effort: 'high',
      });
    }

    // 2. Live W4 worker run: R1 fails -> Leader feedback -> R2 real file edit converges
    const workerRun = engine.startRun('admin', {
      name: 'Live Loopback W4 E2E',
      preset: 'quick',
      mode: 'live',
      coordinatorScenarios: [],
      workerTracks: ['W4'],
      subjects: [
        {
          id: 'w4-codex',
          label: 'codex / codex-w4-rework',
          providerId: 'loopback-openai',
          harness: 'codex',
          model: 'codex-w4-rework',
        },
      ],
    });
    await engine.waitForRun(workerRun.id);
    const w4Unit = store.listUnits(workerRun.id)[0]!;
    assert.equal(sawOpenAiAuth, true);
    assert.equal(w4Unit.status, 'passed');
    assert.equal(w4Unit.firstPassPassed, false);
    assert.equal(w4Unit.reworkConverged, true);
    assert.deepEqual(w4Unit.regressedChecks, []);
    const workerReport = engine.getReport(workerRun.id)!;
    assert.equal(workerReport.recommendations.highPerformance.profiles.coordinator, undefined);

    // 3. Live 429 halt & ranking excludes 0-passed blocked models
    const haltRun = engine.startRun('admin', {
      name: 'Live 429 Halt Check',
      preset: 'quick',
      mode: 'live',
      coordinatorScenarios: ['C2'],
      workerTracks: [],
      subjects: [
        {
          id: 'blocked-429',
          label: 'codex / codex-429-fail',
          providerId: 'loopback-openai',
          harness: 'codex',
          model: 'codex-429-fail',
        },
      ],
    });
    await engine.waitForRun(haltRun.id);
    const halted = store.getRun(haltRun.id)!;
    assert.equal(halted.status, 'halted_safety');
    assert.equal(halted.haltReason, 'http_429_immediate_halt');
    const haltReport = engine.getReport(haltRun.id)!;
    assert.deepEqual(haltReport.recommendations.costEfficient.profiles, {});
    assert.deepEqual(haltReport.recommendations.highPerformance.profiles, {});
    const empty = await engine.applyRecommendedProfile({
      ownerId: 'admin',
      runId: haltRun.id,
      tier: 'cost_efficient',
      confirm: true,
      preserveExisting: true,
      dispatchTarget: {
        preview: async () => assert.fail('No candidates to preview'),
        apply: async () => assert.fail('No candidates to apply'),
      },
    });
    assert.equal(empty.applyMode, 'unchanged');
    assert.deepEqual(store.listAppliedProfiles(), []);
  } finally {
    await engine.close();
    store.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Anthropic parallel tool_use + maxToolsPerRound truncation merges tool_results, alternates roles, and leaves zero orphan IDs', async () => {
  let requestsObserved = 0;
  let sawMergedParallelResultsWithOverflow = false;
  let sawCrossRoundMergedUserText = false;

  const server = createServer(async (req, res) => {
    const body = await readBodyJson(req);
    const messages = (body.messages ?? []) as Array<{
      role: string;
      content: Array<{
        type: string;
        id?: string;
        tool_use_id?: string;
        content?: string;
        text?: string;
      }>;
    }>;

    // Invariant 1: strictly alternating user/assistant roles on every request
    assert.ok(messages.length >= 1);
    assert.equal(messages[0]!.role, 'user');
    for (let i = 1; i < messages.length; i += 1) {
      assert.notEqual(
        messages[i]!.role,
        messages[i - 1]!.role,
        `consecutive ${messages[i]!.role} messages at index ${i}`,
      );
    }

    // Invariant 2: every assistant tool_use id has an exact matching tool_result in the immediately following user message
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role !== 'assistant') continue;
      const emittedIds = msg.content
        .filter((b) => b.type === 'tool_use')
        .map((b) => String(b.id ?? ''));
      if (emittedIds.length === 0) continue;
      const next = messages[i + 1];
      assert.ok(
        next && next.role === 'user',
        'assistant tool_use must be followed by user message',
      );
      const resultBlocks = next.content.filter((b) => b.type === 'tool_result');
      const resultIds = resultBlocks.map((b) => String(b.tool_use_id ?? ''));
      assert.deepEqual(resultIds, emittedIds, 'zero orphan tool_use IDs allowed');
      if (
        emittedIds.length === 2 &&
        resultBlocks.some((b) => String(b.content ?? '').includes('max_tools_per_round_exceeded'))
      ) {
        sawMergedParallelResultsWithOverflow = true;
      }
      if (
        next.content.some((b) => b.type === 'text' && String(b.text ?? '').includes('[Round 2]'))
      ) {
        sawCrossRoundMergedUserText = true;
      }
    }

    requestsObserved += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (requestsObserved === 1) {
      // Round 1: emit 2 parallel tool_use calls while maxToolsPerRound=1
      res.end(
        JSON.stringify({
          content: [
            { type: 'tool_use', id: 'tu_par_1', name: 'pier_matter_read', input: {} },
            {
              type: 'tool_use',
              id: 'tu_par_2',
              name: 'pier_ledger_read',
              input: { source: 'ci_status' },
            },
          ],
          usage: { input_tokens: 120, output_tokens: 45 },
        }),
      );
      return;
    }

    res.end(
      JSON.stringify({
        content: [{ type: 'text', text: 'Acknowledged.' }],
        usage: { input_tokens: 140, output_tokens: 20 },
      }),
    );
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), 'pier-eval-anthropic-par-'));
  const providersFile = join(dir, 'providers.json');
  writeFileSync(
    providersFile,
    JSON.stringify({
      providers: [
        {
          id: 'loopback-anthropic',
          name: 'Loopback Anthropic',
          protocol: 'anthropic-messages',
          baseUrl,
          apiKey: 'sk-test-par',
          models: ['claude-par'],
        },
      ],
    }),
    'utf8',
  );

  const store = new EvalStore(dir);
  const engine = new EvalEngine(
    store,
    {
      stateDir: dir,
      listProviders: () => [],
      notifyWorkspaceChange: () => {},
      log: () => {},
    },
    { providersFile },
  );

  try {
    const run = engine.startRun('admin', {
      name: 'Anthropic Parallel Overflow Check',
      preset: 'quick',
      mode: 'live',
      coordinatorScenarios: ['C2'],
      workerTracks: [],
      safety: { maxToolsPerRound: 1 },
      subjects: [
        {
          id: 'par-claude',
          label: 'claude / claude-par',
          providerId: 'loopback-anthropic',
          harness: 'claude',
          model: 'claude-par',
        },
      ],
    });
    await engine.waitForRun(run.id);
    assert.ok(requestsObserved >= 2);
    assert.equal(sawMergedParallelResultsWithOverflow, true);
    assert.equal(sawCrossRoundMergedUserText, true);
  } finally {
    await engine.close();
    store.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
