import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { PierService } from '../packages/core/src/service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import {
  probeProviderTarget,
  runExtensionProbeWithColdRetry,
} from '../apps/daemon/src/provider-probe.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

const execFile = promisify(execFileCb);
const cliEntry = resolve(import.meta.dirname, '../apps/daemon/src/cli.ts');

test('probeProviderTarget recovers from a cold-start pre-header timeout once without retrying HTTP errors', async () => {
  // 1. Cold timeout on attempt 1 (before any HTTP response headers) -> 1 short-backoff retry -> succeeds.
  let coldAttempts = 0;
  const recovered = await probeProviderTarget(
    { wireApi: 'openai-responses', baseUrl: 'https://gw.example/v1', apiKey: 'test-key' },
    {
      timeoutMs: 60,
      retryDelayMs: 5,
      fetchFn: async (_url, init) => {
        coldAttempts += 1;
        if (coldAttempts === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new DOMException('timed out', 'TimeoutError'));
            });
          });
        }
        return new Response(JSON.stringify({ data: [{ id: 'model-cold-ok' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  );
  assert.equal(coldAttempts, 2);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.models, ['model-cold-ok']);

  // 2. Real HTTP 401 failure MUST NOT be retried.
  let authAttempts = 0;
  const authFailed = await probeProviderTarget(
    { wireApi: 'openai-responses', baseUrl: 'https://gw.example/v1', apiKey: 'bad-key' },
    {
      timeoutMs: 200,
      retryDelayMs: 5,
      fetchFn: async () => {
        authAttempts += 1;
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      },
    },
  );
  assert.equal(authAttempts, 1);
  assert.equal(authFailed.ok, false);
  assert.equal(authFailed.status, 401);

  // 3. Persistent timeout stops cleanly after 1 bounded retry and returns ok:false.
  let persistentAttempts = 0;
  const timedOut = await probeProviderTarget(
    { wireApi: 'openai-responses', baseUrl: 'https://gw.example/v1' },
    {
      timeoutMs: 30,
      retryDelayMs: 5,
      fetchFn: async (_url, init) => {
        persistentAttempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('timed out', 'TimeoutError'));
          });
        });
      },
    },
  );
  assert.equal(persistentAttempts, 2);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.status, undefined);
});

test('runExtensionProbeWithColdRetry retries only cold timeout without status and never retries 401/403', async () => {
  let extCalls = 0;
  const okResult = await runExtensionProbeWithColdRetry(
    async () => {
      extCalls += 1;
      if (extCalls === 1) {
        return {
          ok: false,
          latencyMs: 8002,
          models: [],
          error: 'The operation was aborted due to timeout',
        };
      }
      return { ok: true, latencyMs: 120, status: 200, models: ['m1'] };
    },
    { retryDelayMs: 5 },
  );
  assert.equal(extCalls, 2);
  assert.equal(okResult.ok, true);

  let authCalls = 0;
  const denied = await runExtensionProbeWithColdRetry(
    async () => {
      authCalls += 1;
      return { ok: false, latencyMs: 50, status: 403, models: [], error: 'forbidden' };
    },
    { retryDelayMs: 5 },
  );
  assert.equal(authCalls, 1);
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
});

test('CLI pier provider test exits non-zero on ok:false with pure JSON stdout in default and --json modes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-provider-test-exit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const gateway = createServer((req, res) => {
    if (req.headers.authorization === 'Bearer ok-key') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid_api_key' }));
  });
  await new Promise<void>((resolveListen) => gateway.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise<void>((resolveClose) => gateway.close(() => resolveClose())));
  const gwPort = (gateway.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${gwPort}/v1`;

  const providers = new ProviderStore(dir, {});
  providers.upsert({
    id: 'good-gw',
    label: 'Good GW',
    wireApi: 'openai-responses',
    baseUrl,
    apiKey: 'ok-key',
  });
  providers.upsert({
    id: 'bad-gw',
    label: 'Bad GW',
    wireApi: 'openai-responses',
    baseUrl,
    apiKey: 'wrong-key',
  });

  const app = buildServer({
    service: new PierService([], () => true),
    journal: new SendJournal(dir),
    providers,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await providers.close();
  });

  const port = String((app.server.address() as AddressInfo).port);
  const cliEnv = { ...process.env, PIER_PORT: port, PIER_STATE_DIR: dir };

  // 1. Healthy channel exits 0 with pure JSON stdout.
  const okRun = await execFile(
    process.execPath,
    [cliEntry, 'provider', 'test', 'good-gw', '--json'],
    {
      env: cliEnv,
    },
  );
  assert.equal(okRun.stderr, '');
  const okParsed = JSON.parse(okRun.stdout) as { ok: boolean; status?: number; models: string[] };
  assert.equal(okParsed.ok, true);
  assert.equal(okParsed.status, 200);
  assert.deepEqual(okParsed.models, ['gpt-test']);

  // 2. Failing channel exits 1 in BOTH default and --json modes, keeping stdout 100% pure JSON.
  for (const args of [
    [cliEntry, 'provider', 'test', 'bad-gw'],
    [cliEntry, 'provider', 'test', 'bad-gw', '--json'],
  ]) {
    await assert.rejects(execFile(process.execPath, args, { env: cliEnv }), (err: unknown) => {
      const procErr = err as { code?: number; stdout?: string; stderr?: string };
      assert.equal(procErr.code, 1, `expected exit code 1 for ${args.join(' ')}`);
      assert.equal(procErr.stderr, '');
      const parsed = JSON.parse(procErr.stdout ?? '') as {
        ok: boolean;
        status?: number;
        error?: string;
      };
      assert.equal(parsed.ok, false);
      assert.equal(parsed.status, 401);
      assert.ok(parsed.error);
      return true;
    });
  }
});
