import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { defaultSafetyLimits } from '../src/model.ts';
import { EvalSafetyController } from '../src/safety-controller.ts';
import { assertPathInsideRoot, createIsolatedSandbox } from '../src/sandbox-isolation.ts';
import { LiveHttpTransport, normalizeTokenUsage } from '../src/transport.ts';

test('Anthropic and OpenAI cache token accounting normalizes to identical canonical basis', () => {
  const openai = normalizeTokenUsage('codex', {
    input_tokens: 1000,
    output_tokens: 200,
    input_tokens_details: { cached_tokens: 600 },
  });
  const anthropic = normalizeTokenUsage('claude', {
    input_tokens: 400,
    cache_read_input_tokens: 600,
    cache_creation_input_tokens: 0,
    output_tokens: 200,
  });

  assert.deepEqual(openai, anthropic);
  assert.equal(openai.inputTokens, 1000);
  assert.equal(openai.cacheReadTokens, 600);
  assert.equal(openai.totalTokens, 1200);
});

test('EvalSafetyController enforces per-model mutex, RPM window, immediate 403/429 halt, and 5xx breaker', async () => {
  let fakeNow = 1_000_000;
  const ctrl = new EvalSafetyController(
    { ...defaultSafetyLimits, maxRpm: 2, max5xxInWindow: 2, window5xxMs: 300_000 },
    { now: () => fakeNow },
  );

  // Per-model mutual exclusion
  await ctrl.acquireModelSlot('model-a');
  let secondAcquired = false;
  const waiter = ctrl.acquireModelSlot('model-a').then(() => {
    secondAcquired = true;
  });
  await Promise.resolve();
  assert.equal(secondAcquired, false);
  ctrl.releaseModelSlot('model-a');
  await waiter;
  assert.equal(secondAcquired, true);
  ctrl.releaseModelSlot('model-a');

  // RPM sliding window
  assert.equal(ctrl.reserveRpmSlot().allowed, true);
  assert.equal(ctrl.reserveRpmSlot().allowed, true);
  const blocked = ctrl.reserveRpmSlot();
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.waitMs > 0);
  fakeNow += 61_000;
  assert.equal(ctrl.reserveRpmSlot().allowed, true);

  // 5xx sliding window breaker: 1st does not halt, 2nd within window halts
  assert.equal(ctrl.recordHttpOutcome(502).halted, false);
  const breaker = ctrl.recordHttpOutcome(503);
  assert.equal(breaker.halted, true);
  assert.equal(breaker.reason, 'http_5xx_circuit_breaker_window_hit');

  // Immediate 429 halt
  const ctrl429 = new EvalSafetyController(defaultSafetyLimits);
  const halt429 = ctrl429.recordHttpOutcome(429);
  assert.equal(halt429.halted, true);
  assert.equal(halt429.reason, 'http_429_immediate_halt');

  // Immediate 403 halt
  const ctrl403 = new EvalSafetyController(defaultSafetyLimits);
  const halt403 = ctrl403.recordHttpOutcome(403);
  assert.equal(halt403.halted, true);
  assert.equal(halt403.reason, 'http_403_immediate_halt');
});

test('sandbox isolation blocks path traversal and falls back cleanly when bwrap unavailable', () => {
  const sandbox = createIsolatedSandbox({ preferBwrap: false });
  try {
    assert.equal(sandbox.strategy, 'temp-home-jailed');
    assert.throws(() => assertPathInsideRoot(sandbox.workDir, '../../etc/passwd'));
    const safe = sandbox.resolveSafePath('src/index.ts');
    assert.ok(safe.startsWith(sandbox.workDir));
  } finally {
    sandbox.cleanup();
  }
});

test('LiveHttpTransport parses loopback OpenAI & Anthropic responses and surfaces 429 cleanly', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/v1/messages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [{ text: 'anthropic ok' }],
          usage: { input_tokens: 300, cache_read_input_tokens: 200, output_tokens: 50 },
        }),
      );
      return;
    }
    if (req.url === '/v1/responses') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate_limited' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const transport = new LiveHttpTransport();

  try {
    const claudeRes = await transport.send({
      providerId: 'loopback-claude',
      harness: 'claude',
      model: 'claude-demo',
      prompt: 'hello',
      baseUrl,
      timeoutMs: 5_000,
    });
    assert.equal(claudeRes.status, 200);
    assert.equal(claudeRes.usage.inputTokens, 500);
    assert.equal(claudeRes.usage.cacheReadTokens, 200);
    assert.equal(claudeRes.usage.outputTokens, 50);

    const codexRes = await transport.send({
      providerId: 'loopback-codex',
      harness: 'codex',
      model: 'codex-demo',
      prompt: 'hello',
      baseUrl,
      timeoutMs: 5_000,
    });
    assert.equal(codexRes.status, 429);
    assert.equal(codexRes.errorSource, 'upstream');
  } finally {
    server.close();
  }
});
