import type { HubAuthPolicy } from '../../apps/daemon/src/hub-policy.ts';
import { accessTokenKey } from '../../packages/core/src/local.ts';
import { DeviceHub } from '../../apps/daemon/src/device-hub.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PierClient, PierClientError } from '../../packages/sdk/src/index.ts';
import { PierService } from '../../packages/core/src/service.ts';
import type { PierPlugin } from '../../packages/core/src/plugin.ts';
import { buildServer } from '../../apps/daemon/src/server.ts';
import { QuotaExhaustionStore } from '../../apps/daemon/src/quota-exhaustion.ts';
import { stopRuntimeBroker } from '../../apps/daemon/src/runtime-broker-process.ts';
import { createPostgresHubStorage } from '../../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../../apps/daemon/src/storage/sqlite.ts';
import { MattersClient } from '../../plugins/matters/src/index.ts';
import { StandbyClient } from '../../plugins/standby/src/index.ts';
import { spawnIsolatedPierServe } from '../../scripts/release-confidence/process-harness.ts';
import { runtime } from './v5-runtime.ts';

export const drivers = ['sqlite', 'postgres'] as const;
export const cliEntry = resolve('apps/daemon/src/cli.ts');
export const rejects = (p: Promise<unknown>, status: number, code: string) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof PierClientError);
    assert.equal(e.status, status, e.message);
    assert.equal(e.code, code, e.message);
    return true;
  });
export async function lab(t: TestContext, driver: (typeof drivers)[number] = 'sqlite', mcp = true) {
  const root = await mkdtemp(join(tmpdir(), 'p5-'));
  const homeDir = join(root, 'home'),
    stateDir = join(root, 'state'),
    projectDir = join(root, 'project');
  for (const dir of [
    stateDir,
    projectDir,
    join(root, 'records'),
    ...['.codex', '.claude', '.gemini'].map((d) => join(homeDir, d)),
  ])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  const requests: string[] = [];
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  function hold(marker = 'HOLD-' + randomUUID()) {
    const gate = Promise.withResolvers<void>();
    gates.set(marker, gate);
    return {
      marker,
      release: () => {
        gates.delete(marker);
        gate.resolve();
      },
    };
  }
  const failures = new Map<string, 429 | 503 | 'disconnect'>();
  function fail(status: 429 | 503 | 'disconnect') {
    const key = 'FAIL-' + randomUUID();
    failures.set(key, status);
    return key;
  }
  let answer = '已完成';
  const endpoint = createServer(async (req, res) => {
    if (!req.url?.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body).input as { role: string; content: { text: string }[] }[];
    const prompt = input.findLast((m) => m.role === 'user')!.content.at(-1)!.text;
    requests.push(prompt);
    const status = [...failures].find(([key]) => prompt.includes(key))?.[1];
    if (status === 'disconnect') {
      res.destroy();
      return;
    }
    if (status) {
      res.writeHead(status, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          error: { message: 'Service temporarily unavailable', type: 'server_error' },
        }),
      );
      return;
    }
    for (const [key, gate] of gates) if (prompt.includes(key)) await gate.promise;
    const id = 'resp_' + randomUUID();
    const item = {
      type: 'message',
      id: 'msg_' + randomUUID(),
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: answer }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: {
          id,
          status: 'completed',
          output: [item],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      },
    ])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const addr = endpoint.address();
  assert.ok(addr && typeof addr === 'object');
  const modelUrl = 'http://127.0.0.1:' + addr.port + '/v1';
  await writeFile(
    join(homeDir, '.codex', 'config.toml'),
    [
      'check_for_update_on_startup=false',
      'analytics.enabled=false',
      'feedback.enabled=false',
      'model_provider="localqa"',
      'model="gpt-5.4"',
      'approval_policy="never"',
      'sandbox_mode="read-only"',
      '[model_providers.localqa]',
      'name="Local QA"',
      'base_url="' + modelUrl + '"',
      'wire_api="responses"',
      'requires_openai_auth=false',
      'supports_websockets=false',
      'request_max_retries=0',
      'stream_max_retries=0',
    ].join('\n'),
  );
  const options = { root, mcp };
  const runtimeConfig = join(root, 'runtimes.json');
  await writeFile(
    runtimeConfig,
    JSON.stringify([{ module: resolve('tests/helpers/v5-runtime.ts'), options }]),
  );
  const adapter = runtime(options);
  const db = driver === 'postgres' ? new PGlite() : undefined;
  const socket = db
    ? new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 2 })
    : undefined;
  await db?.waitReady;
  await socket?.start();
  const connectionString = socket
    ? 'postgres://postgres@' + socket.getServerConn() + '/postgres'
    : undefined;
  let close: (() => Promise<void>) | undefined;
  async function stop() {
    if (close) {
      const dispose = close;
      close = undefined;
      await dispose();
    }
  }
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await stop();
    await adapter.drain();
    endpoint.closeAllConnections();
    endpoint.close();
    await socket?.stop();
    await db?.close();
    await rm(root, { recursive: true, force: true });
  });
  function connect(baseUrl: string, token: string) {
    const client = new PierClient({ baseUrl, token });
    const env = {
      HOME: homeDir,
      CODEX_HOME: join(homeDir, '.codex'),
      PIER_STATE_DIR: stateDir,
      PIER_PORT: new URL(baseUrl).port,
      PIER_HOST: '127.0.0.1',
      ...(connectionString
        ? { PIER_DATABASE_URL: connectionString, PIER_DATABASE_SCHEMA: 'qa5' }
        : {}),
    };
    return {
      client,
      baseUrl,
      token,
      url: baseUrl + '/#token=' + encodeURIComponent(token),
      matters: new MattersClient(client),
      standby: new StandbyClient(client),
      cli: (...args: string[]) =>
        promisify(execFile)(process.execPath, [cliEntry, ...args], {
          env: { ...env, PATH: process.env.PATH },
          timeout: 20000,
        }),
      async tools(sessionId?: string) {
        const sdk = new Client({ name: 'v5-qa', version: '1' });
        await sdk.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [cliEntry, 'mcp', '--access', 'read-write'],
            env: { ...env, ...(sessionId ? { PIER_SESSION_ID: sessionId } : {}) },
          }),
        );
        return sdk;
      },
      async ids() {
        const sessions = (await client.list()).sessions;
        return (id: string) => {
          const s = sessions.find((x) => x.nativeId === id);
          assert.ok(s, 'missing ' + id);
          return s.id;
        };
      },
      async lead(title: string, id: string, parentId?: string) {
        const matters = new MattersClient(client);
        const matter = await matters.createMatter({ title, parentId });
        await matters.assignSessionMatter(matter.id, {
          sessionId: id,
          role: 'coordinator',
          contextMode: 'collaborate',
        });
        return matter.id;
      },
    };
  }
  async function boot(plugins: readonly PierPlugin[], clock = Date.now, policy?: HubAuthPolicy) {
    await stop();
    const storage = db
      ? createPostgresHubStorage({
          stateDir,
          schema: 'qa5',
          executor: {
            async query<Row extends Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ) {
              const res = await db.query<Row>(sql, params ? [...params] : undefined);
              return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
            },
          },
        })
      : createSqliteHubStorage({ stateDir });
    await storage.init();
    const quota = new QuotaExhaustionStore(stateDir, { clock });
    const service = new PierService(
      [{ adapter, source: join(homeDir, '.codex'), label: 'Codex', trustDomain: 'internal' }],
      ({ cwd }) => cwd === projectDir,
    );
    const app = buildServer({
      policy,
      service,
      storage,
      hub: new DeviceHub(storage.devices),
      journal: storage.journal,
      events: storage.events,
      eventBus: storage.eventBus,
      plugins,
      quotaExhaustions: quota,
      webRoot: resolve('apps/web/dist'),
    });
    close = async () => {
      await app.close();
      quota.close();
      await storage.close();
    };
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    return { ...connect(base, storage.journal.token), quota, storage };
  }
  async function spawnDaemon(plugins?: string[]) {
    await stop();
    if (plugins)
      await writeFile(
        join(stateDir, 'plugins.json'),
        JSON.stringify(
          plugins.map((id) => ({ id, module: resolve('plugins', id, 'src/index.ts') })),
        ),
      );
    const daemon = await spawnIsolatedPierServe({
      repoRoot: resolve('.'),
      homeDir,
      projectDir,
      stateDir,
      runtimeConfig,
      postgres:
        db && connectionString
          ? {
              entryScript: resolve('tests/helpers/v5-pglite-serve.ts'),
              databaseUrl: connectionString,
              schema: 'qa5',
              async readToken() {
                const { rows } = await db.query<{ value: string }>(
                  'SELECT value FROM qa5.pier_journal_settings WHERE key=$1',
                  [accessTokenKey],
                );
                assert.ok(rows[0]?.value);
                return rows[0].value;
              },
            }
          : undefined,
    });
    close = async () => {
      await daemon.stopGracefully();
      await stopRuntimeBroker(stateDir);
    };
    return { ...connect(daemon.baseUrl, daemon.token), daemon };
  }
  return {
    root,
    homeDir,
    stateDir,
    projectDir,
    modelUrl,
    db,
    adapter,
    requests,
    fail,
    hold,
    boot,
    spawnDaemon,
    stop,
    reply: (text: string) => {
      answer = text;
    },
    async seed(title: string, provider?: string, model?: string) {
      return (await adapter.create!(projectDir, title, undefined, { provider, model })).nativeId;
    },
  };
}
export type Lab = Awaited<ReturnType<typeof lab>>;
export type Hub = Awaited<ReturnType<Lab['boot']>>;

export async function until(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 12000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + label);
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
}
export async function inputs(l: Lab, nativeId: string) {
  return (await l.adapter.read(nativeId)).messages
    .filter((m) => m.role === 'user')
    .map((m) => m.text);
}
export async function worker(
  h: Pick<Hub, 'matters'>,
  matterId: string,
  supervisorSessionId: string,
  text: string,
) {
  const result = await h.matters.dispatchMatterSession({
    matterId,
    supervisorSessionId,
    mode: 'work',
    goal: '核对交付',
    text,
    delegate: true,
    worktree: 'none',
    agent: 'codex',
  });
  const child = result.receipt.sessionId;
  assert.ok(child);
  return child;
}
