import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { PierPluginCliError, type PierPlugin } from '../packages/core/src/plugin.ts';
import { PierClientError } from '../packages/sdk/src/index.ts';
import { cronPlugin } from '../plugins/cron/src/index.ts';
import { notifyPlugin } from '../plugins/notify/src/index.ts';
import { previewPlugin } from '../plugins/preview/src/index.ts';
import { syncPlugin } from '../plugins/sync/src/index.ts';
import { terminalPlugin } from '../plugins/terminal/src/index.ts';
import { usagePlugin } from '../plugins/usage/src/index.ts';

const commanderRequire = createRequire(new URL('../plugins/usage/package.json', import.meta.url));
type CommanderInstance = {
  exitOverride(): CommanderInstance;
  configureOutput(cfg: {
    writeOut?(s: string): void;
    writeErr?(s: string): void;
  }): CommanderInstance;
  parseAsync(argv: string[]): Promise<unknown>;
};
const { Command } = commanderRequire('commander') as {
  Command: new () => CommanderInstance;
};

interface RecordedRequest {
  path: string;
  method: string;
  body?: unknown;
}

function createCliHarness(
  plugin: PierPlugin,
  responder: (req: RecordedRequest) => unknown | Promise<unknown>,
) {
  const requests: RecordedRequest[] = [];
  const outputs: unknown[] = [];

  async function run(args: string[]): Promise<void> {
    const program = new Command().exitOverride().configureOutput({
      writeOut() {},
      writeErr() {},
    });
    plugin.cli!({
      program,
      client: () =>
        ({
          async requestJson(path: string, init?: RequestInit) {
            const method = (init?.method ?? 'GET').toUpperCase();
            const rawBody = typeof init?.body === 'string' ? init.body : undefined;
            const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
            const rec: RecordedRequest = { path, method, ...(body !== undefined && { body }) };
            requests.push(rec);
            return await responder(rec);
          },
        }) as never,
      output: (value) => outputs.push(value),
      config: { port: 4477, state: '/tmp', baseUrl: 'http://127.0.0.1:4477' },
      pluginDataDir: () => '/tmp',
      env: {},
      options: {},
    });
    await program.parseAsync(['node', 'pier', ...args]);
  }

  return { run, requests, outputs };
}

test('usage CLI: summary, breakdown, channels, timeseries, and quota --refresh dispatch exact HTTP requests', async () => {
  const sampleTarget = {
    deviceId: 'dev-1',
    sourceBindingId: 'codex.012345678901234567890123',
    owner: { kind: 'runtime' as const, agent: 'codex' },
    quotaScopeId: 'scope-1',
    accountGeneration: 'gen-1',
  };
  const sampleView = {
    target: sampleTarget,
    capabilities: { passive: true, active: 'supported' as const },
    current: { kind: 'unavailable' as const, reason: 'not-observed' as const },
    freshness: 'fresh' as const,
    connectivity: 'online' as const,
  };

  const harness = createCliHarness(usagePlugin, (req) => {
    if (req.path.startsWith('/api/plugins/usage/quota') && req.method === 'GET') {
      return {
        version: 1,
        devices: [
          {
            deviceId: 'dev-1',
            deviceName: 'Dev 1',
            online: true,
            status: 'ready',
            views: [sampleView],
          },
        ],
      };
    }
    if (req.path === '/api/plugins/usage/quota/refresh') {
      return sampleView;
    }
    if (req.path.endsWith('/quota/refresh')) {
      return {
        version: 1,
        attribution: {
          sessionId: 's-1',
          deviceId: 'dev-1',
          sourceBindingId: sampleTarget.sourceBindingId,
          agent: 'codex',
          observedAt: '2026-12-22T00:00:00.000Z',
          channel: 'native',
          nativeMode: 'subscription',
        },
        quotaVisibility: 'visible',
        view: sampleView,
        canRefresh: true,
      };
    }
    return { ok: true, path: req.path };
  });

  await harness.run(['usage', 'summary', '--days', '14', '--device', 'local', '--json']);
  await harness.run(['usage', 'breakdown', '--by', 'agent', '--days', '7', '--json']);
  await harness.run(['usage', 'breakdown', '--by', 'provider', '--json']);
  await harness.run(['usage', 'channels', '--device', 'dev-1', '--json']);
  await harness.run([
    'usage',
    'timeseries',
    '--days',
    '7',
    '--bucket',
    'hour',
    '--split-by',
    'model',
    '--no-heatmap',
    '--json',
  ]);
  await harness.run(['usage', 'quota', 's-1', '--refresh', '--json']);
  await harness.run([
    'usage',
    'quota',
    '--refresh',
    '--device',
    'dev-1',
    '--source',
    sampleTarget.sourceBindingId,
    '--agent',
    'codex',
    '--json',
  ]);
  await harness.run(['usage', 'quota', '--refresh', '--device', 'dev-1', '--json']);

  assert.deepEqual(harness.requests, [
    {
      path: '/api/plugins/usage/summary?since=14d&device=local&groupBy=channel',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/breakdown?range=7d&groupBy=runtime',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/breakdown?groupBy=channel',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/channels?device=dev-1',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/timeseries?range=7d&granularity=hour&splitBy=model&includeHeatmap=0',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/sessions/s-1/quota/refresh',
      method: 'POST',
      body: {},
    },
    {
      path: '/api/plugins/usage/quota/refresh',
      method: 'POST',
      body: {
        version: 1,
        deviceId: 'dev-1',
        sourceBindingId: sampleTarget.sourceBindingId,
        owner: { kind: 'runtime', agent: 'codex' },
      },
    },
    {
      path: '/api/plugins/usage/quota?deviceId=dev-1',
      method: 'GET',
    },
    {
      path: '/api/plugins/usage/quota/refresh',
      method: 'POST',
      body: {
        version: 1,
        deviceId: 'dev-1',
        sourceBindingId: sampleTarget.sourceBindingId,
        owner: { kind: 'runtime', agent: 'codex' },
      },
    },
  ]);
  assert.equal(harness.outputs.length, 8);
  assert.equal((harness.outputs[7] as { refreshedCount: number }).refreshedCount, 1);

  await assert.rejects(
    () => harness.run(['usage', 'summary', '--days', '7', '--since', '30d']),
    (err: unknown) => err instanceof PierPluginCliError && err.exitCode === 2,
  );
});

test('cron CLI: show and update forward all PATCH fields and map HTTP 404 to exitCode 3', async () => {
  const sampleJob = {
    id: 'job-1',
    name: 'Nightly',
    enabled: false,
    kind: 'cron',
    cron: '0 3 * * *',
    runAt: null,
    timezone: 'Asia/Shanghai',
    targetMode: 'existing-session',
    sessionId: 's-1',
    agent: null,
    cwd: null,
    deviceId: null,
    prompt: 'Check status',
    permissionMode: null,
    maxRuns: 5,
    runCount: 0,
    misfirePolicy: 'run-once',
    nextRunAt: null,
    lastRunAt: null,
    lastStatus: null,
    lastError: null,
    ownerId: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
  };

  const harness = createCliHarness(cronPlugin, (req) => {
    if (req.path.endsWith('/missing')) {
      throw new PierClientError('job_not_found', 'Job not found', 404);
    }
    return { job: sampleJob };
  });

  await harness.run(['cron', 'show', 'job-1', '--json']);
  await harness.run([
    'cron',
    'update',
    'job-1',
    '--name',
    'Nightly',
    '--schedule',
    '0 3 * * *',
    '--timezone',
    'Asia/Shanghai',
    '--prompt',
    'Check status',
    '--enabled',
    'false',
    '--max-runs',
    '5',
    '--misfire',
    'run-once',
    '--json',
  ]);
  await harness.run(['cron', 'update', 'job-1', '--clear-device', '--clear-max-runs', '--json']);

  assert.deepEqual(harness.requests, [
    { path: '/api/plugins/cron/jobs/job-1', method: 'GET' },
    {
      path: '/api/plugins/cron/jobs/job-1',
      method: 'PATCH',
      body: {
        name: 'Nightly',
        enabled: false,
        kind: 'cron',
        cron: '0 3 * * *',
        runAt: null,
        timezone: 'Asia/Shanghai',
        prompt: 'Check status',
        maxRuns: 5,
        misfirePolicy: 'run-once',
      },
    },
    {
      path: '/api/plugins/cron/jobs/job-1',
      method: 'PATCH',
      body: { deviceId: null, maxRuns: null },
    },
  ]);

  await assert.rejects(
    () => harness.run(['cron', 'show', 'missing', '--json']),
    (err: unknown) => err instanceof PierPluginCliError && err.exitCode === 3,
  );
  await assert.rejects(
    () => harness.run(['cron', 'update', 'job-1']),
    (err: unknown) => err instanceof PierPluginCliError && err.exitCode === 2,
  );
});

test('sync CLI: asset show/update/delete, conflicts resolve, snapshots, device update, and plan list/show', async () => {
  const harness = createCliHarness(syncPlugin, (req) => ({ ok: true, path: req.path }));

  await harness.run(['sync', 'asset', 'show', 'rule', 'coding', '--json']);
  await harness.run([
    'sync',
    'asset',
    'update',
    'rule',
    'coding',
    '--title',
    'Coding Rule',
    '--content',
    'Keep diffs small.',
    '--os',
    'linux,darwin',
    '--tags',
    'work',
    '--expected-revision',
    '2',
    '--json',
  ]);
  await harness.run(['sync', 'asset', 'delete', 'rule', 'coding', '--json']);
  await harness.run(['sync', 'conflicts', 'resolve', 'conf-1', '--strategy', 'keep_hub', '--json']);
  await harness.run(['sync', 'snapshots', '--device', 'dev-1', '--limit', '10', '--json']);
  await harness.run([
    'sync',
    'device',
    'update',
    'dev-1',
    '--disable',
    '--tags',
    'work,mac',
    '--json',
  ]);
  await harness.run(['sync', 'device', 'dev-1', '--json']);
  await harness.run(['sync', 'plan', 'list', '--json']);
  await harness.run(['sync', 'plan', 'show', 'plan-42', '--json']);
  await harness.run(['sync', 'plan', '--device', 'dev-1', '--json']);

  assert.deepEqual(harness.requests, [
    { path: '/api/sync/assets/rule/coding', method: 'GET' },
    {
      path: '/api/sync/assets/rule/coding',
      method: 'PUT',
      body: {
        title: 'Coding Rule',
        payload: { title: 'Coding Rule', content: 'Keep diffs small.' },
        scope: { os: ['linux', 'darwin'], deviceTags: ['work'] },
        expectedRevision: 2,
      },
    },
    { path: '/api/sync/assets/rule/coding', method: 'DELETE' },
    {
      path: '/api/sync/conflicts/conf-1/resolve',
      method: 'POST',
      body: { resolution: 'keep_hub' },
    },
    { path: '/api/sync/snapshots?deviceId=dev-1&limit=10', method: 'GET' },
    {
      path: '/api/sync/devices/dev-1',
      method: 'PATCH',
      body: { enabled: false, deviceTags: ['mac', 'work'] },
    },
    { path: '/api/sync/devices/dev-1', method: 'GET' },
    { path: '/api/sync/plans', method: 'GET' },
    { path: '/api/sync/plans/plan-42', method: 'GET' },
    { path: '/api/sync/plans', method: 'POST', body: { deviceIds: ['dev-1'] } },
  ]);
});

test('terminal CLI: open, show, send --newline, and resize dispatch exact HTTP requests', async () => {
  const harness = createCliHarness(terminalPlugin, (req) => {
    if (req.method === 'GET' && req.path.includes('/sessions/term-1')) {
      return { terminal: { id: 'term-1', status: 'running' } };
    }
    return { ok: true, path: req.path };
  });

  await harness.run([
    'terminal',
    'open',
    '--cwd',
    '/workspace/repo',
    '--device',
    'dev-1',
    '--shell',
    '/bin/bash',
    '--session',
    's-1',
    '--cols',
    '120',
    '--rows',
    '36',
    '--json',
  ]);
  await harness.run(['terminal', 'show', 'term-1', '--json']);
  await harness.run(['terminal', 'send', 'term-1', 'git status', '--newline', '--json']);
  await harness.run(['terminal', 'resize', 'term-1', '--cols', '132', '--rows', '42', '--json']);

  assert.deepEqual(harness.requests, [
    {
      path: '/api/plugins/terminal/sessions',
      method: 'POST',
      body: {
        cwd: '/workspace/repo',
        deviceId: 'dev-1',
        shell: '/bin/bash',
        sessionId: 's-1',
        cols: 120,
        rows: 36,
      },
    },
    { path: '/api/plugins/terminal/sessions/term-1', method: 'GET' },
    {
      path: '/api/plugins/terminal/sessions/term-1/input',
      method: 'POST',
      body: { data: 'git status\n' },
    },
    {
      path: '/api/plugins/terminal/sessions/term-1/resize',
      method: 'POST',
      body: { cols: 132, rows: 42 },
    },
  ]);

  await assert.rejects(
    () => harness.run(['terminal', 'resize', 'term-1', '--cols', '5', '--rows', '20']),
    (err: unknown) => err instanceof PierPluginCliError && err.exitCode === 2,
  );
});

test('preview CLI: show, inspect (0..1 coords), and interact payloads match HTTP schemas', async () => {
  const harness = createCliHarness(previewPlugin, (req) => ({ ok: true, path: req.path }));

  await harness.run(['preview', 'show', 'prev-1', '--json']);
  await harness.run(['preview', 'inspect', 'prev-1', '--x', '0.5', '--y', '0.25', '--json']);
  await harness.run([
    'preview',
    'interact',
    'prev-1',
    '--type',
    'click',
    '--x',
    '120',
    '--y',
    '80',
    '--button',
    'left',
    '--click-count',
    '2',
    '--json',
  ]);
  await harness.run([
    'preview',
    'interact',
    'prev-1',
    '--type',
    'type',
    '--text',
    'hello',
    '--json',
  ]);
  await harness.run([
    'preview',
    'interact',
    'prev-1',
    '--type',
    'navigate',
    '--url',
    'http://127.0.0.1:5173/app',
    '--json',
  ]);
  await harness.run([
    'preview',
    'interact',
    'prev-1',
    '--type',
    'viewport',
    '--viewport',
    'mobile',
    '--json',
  ]);

  assert.deepEqual(harness.requests, [
    { path: '/api/plugins/preview/sessions/prev-1', method: 'GET' },
    {
      path: '/api/plugins/preview/sessions/prev-1/inspect',
      method: 'POST',
      body: { x: 0.5, y: 0.25 },
    },
    {
      path: '/api/plugins/preview/sessions/prev-1/interact',
      method: 'POST',
      body: { type: 'click', x: 120, y: 80, button: 'left', clickCount: 2 },
    },
    {
      path: '/api/plugins/preview/sessions/prev-1/interact',
      method: 'POST',
      body: { type: 'type', text: 'hello' },
    },
    {
      path: '/api/plugins/preview/sessions/prev-1/interact',
      method: 'POST',
      body: { type: 'navigate', url: 'http://127.0.0.1:5173/app' },
    },
    {
      path: '/api/plugins/preview/sessions/prev-1/interact',
      method: 'POST',
      body: { type: 'viewport', viewport: 'mobile' },
    },
  ]);

  await assert.rejects(
    () => harness.run(['preview', 'inspect', 'prev-1', '--x', '1.5', '--y', '0.5']),
    (err: unknown) => err instanceof PierPluginCliError && err.exitCode === 2,
  );
});

test('notify CLI: binding get and binding set validate inputs, enforce bound pre-check, and propagate errors', async () => {
  let bound = false;
  const harness = createCliHarness(notifyPlugin, (req) => {
    if (req.path === '/api/notify/feishu/binding' && req.method === 'GET') {
      return {
        app: {
          configured: true,
          domain: 'feishu',
          hasSecret: true,
          secretSource: 'file',
          connected: true,
        },
        binding: { bound },
      };
    }
    if (req.path === '/api/notify/feishu/binding' && req.method === 'PATCH') {
      if ((req.body as { appId?: string }).appId === 'cli_forbidden') {
        throw new PierClientError('forbidden', 'Admin required', 403);
      }
      return {
        app: {
          configured: true,
          domain: 'feishu',
          hasSecret: true,
          secretSource: 'file',
          connected: true,
        },
        binding: { bound },
      };
    }
    return { ok: true };
  });

  await harness.run(['notify', 'binding', 'get', '--json']);
  await harness.run([
    'notify',
    'binding',
    'set',
    '--app-id',
    'cli_123',
    '--domain',
    'feishu',
    '--clear-default-target',
    '--json',
  ]);

  // Setting defaultTarget while unbound must fail cleanly before PATCH
  await assert.rejects(
    () =>
      harness.run([
        'notify',
        'binding',
        'set',
        '--default-target',
        '{"mode":"session","deviceId":"local","agent":"claude","cwd":"/repo"}',
      ]),
    (err: unknown) => err instanceof PierPluginCliError && err.code === 'feishu_not_bound',
  );

  // Once bound, defaultTarget succeeds via PATCH
  bound = true;
  await harness.run([
    'notify',
    'binding',
    'set',
    '--default-target',
    '{"mode":"session","deviceId":"local","agent":"claude","cwd":"/repo"}',
    '--json',
  ]);

  // HTTP 403 error propagates without silent swallowing
  await assert.rejects(
    () => harness.run(['notify', 'binding', 'set', '--app-id', 'cli_forbidden']),
    (err: unknown) => err instanceof PierClientError && err.status === 403,
  );

  assert.deepEqual(harness.requests, [
    { path: '/api/notify/feishu/binding', method: 'GET' },
    {
      path: '/api/notify/feishu/binding',
      method: 'PATCH',
      body: { appId: 'cli_123', domain: 'feishu', defaultTarget: null },
    },
    { path: '/api/notify/feishu/binding', method: 'GET' },
    { path: '/api/notify/feishu/binding', method: 'GET' },
    {
      path: '/api/notify/feishu/binding',
      method: 'PATCH',
      body: {
        defaultTarget: { mode: 'session', deviceId: 'local', agent: 'claude', cwd: '/repo' },
      },
    },
    {
      path: '/api/notify/feishu/binding',
      method: 'PATCH',
      body: { appId: 'cli_forbidden' },
    },
  ]);
});
