import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PierError, type DetailReadOptions } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import {
  connectRuntimeBroker,
  stopRuntimeBroker,
} from '../apps/daemon/src/runtime-broker-client.ts';
import {
  BrokerPeer,
  deserializePierError,
  serializePierError,
  type BrokerCallResult,
} from '../apps/daemon/src/runtime-broker-protocol.ts';
import { asEventStorage, asJournalStorage } from '../apps/daemon/src/storage/sqlite.ts';

test('broker error wire preserves an explicit warning even for a non-canonical code', () => {
  const error = new PierError('custom_optional_source', '自定义可选来源未就绪', 400, 'warning');

  const wire = serializePierError(error);
  assert.equal(wire.code, 'custom_optional_source');
  assert.equal(wire.severity, 'warning');

  const restored = deserializePierError(wire);
  assert.ok(restored instanceof PierError);
  assert.equal(restored.code, 'custom_optional_source');
  assert.equal(restored.status, 400);
  assert.equal(restored.severity, 'warning');

  const legacy = deserializePierError({
    code: 'custom_optional_source',
    message: '自定义可选来源未就绪',
    status: 400,
  });
  assert.equal(legacy.severity, undefined);
});

test('broker list result keeps a custom warning through the socket boundary', async (t) => {
  const server: Server = createServer();
  const serverSockets = new Set<Socket>();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of serverSockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');

  server.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
    new BrokerPeer(socket, async (message) => {
      if (message.method !== 'broker.call' || message.call.method !== 'list') {
        return {};
      }
      const error = new PierError('custom_optional_source', '自定义可选来源未就绪', 400, 'warning');
      return {
        value: [],
        issues: [serializePierError(error)],
      } satisfies BrokerCallResult;
    });
  });

  const socket = createConnection(address.port, '127.0.0.1');
  await once(socket, 'connect');
  const peer = new BrokerPeer(socket, async () => ({}));
  t.after(() => {
    peer.disconnect();
    socket.destroy();
  });

  const result = await peer.request<BrokerCallResult>({
    method: 'broker.call',
    call: {
      agent: 'custom-runtime',
      method: 'list',
      args: [],
      reportIssues: true,
    },
  });

  const issues = (result.issues ?? []).map(deserializePierError);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'custom_optional_source');
  assert.equal(issues[0]?.severity, 'warning');
});

test('B02 RuntimeBrokerClient isolates a failing notification so inbox never stays poisoned', async (t) => {
  const { RuntimeBrokerClient } = await import('../apps/daemon/src/runtime-broker-client.ts');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  let serverPeer: BrokerPeer | undefined;
  let ackCount = 0;
  server.on('connection', (socket) => {
    serverPeer = new BrokerPeer(socket, async (message) => {
      if (message.method === 'broker.ack') ackCount += 1;
      return {};
    });
  });

  const socket = createConnection(address.port, '127.0.0.1');
  await once(socket, 'connect');
  let bindingCalls = 0;
  const fakeJournal = {
    applyRuntimeBinding: async () => {
      bindingCalls += 1;
      if (bindingCalls === 1) throw new Error('simulated single notification failure');
    },
  };
  const client = new RuntimeBrokerClient(socket, {
    stateDir: '/tmp/pier-broker-test',
    journal: fakeJournal as unknown as ConstructorParameters<
      typeof RuntimeBrokerClient
    >[1]['journal'],
    events: {} as ConstructorParameters<typeof RuntimeBrokerClient>[1]['events'],
    providers: {} as ConstructorParameters<typeof RuntimeBrokerClient>[1]['providers'],
    servers: () => ({}),
  });
  // Transition client out of attaching state cleanly for direct notification delivery.
  (client as unknown as { attaching: undefined }).attaching = undefined;
  t.after(() => {
    serverPeer?.disconnect();
    socket.destroy();
  });

  const enqueue = (client as unknown as { enqueue(msg: unknown): Promise<void> }).enqueue.bind(
    client,
  );
  await enqueue({
    method: 'broker.binding',
    mutation: { seq: 1, kind: 'bind', sessionId: 's1', binding: {} },
  });
  await enqueue({
    method: 'broker.binding',
    mutation: { seq: 2, kind: 'bind', sessionId: 's2', binding: {} },
  });
  assert.equal(bindingCalls, 2);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ackCount, 1);
});

test(
  'runtime-broker forwards bypassCache and proseOnly across process boundary for readBoundedLocal while PierService.read strips them',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pier-rb-read-opts-')));
    const state = join(root, 'state');
    await mkdir(state, { mode: 0o700 });
    const logFile = join(root, 'read-options.jsonl');
    const modPath = join(root, 'read-opts-broker-runtime.mjs');

    await writeFile(
      modPath,
      `import { appendFileSync } from 'node:fs';
const root = ${JSON.stringify(root)};
const logFile = ${JSON.stringify(logFile)};
const session = {
  nativeId: 'broker-read-1',
  cwd: root,
  title: 'Broker Read Options Fixture',
  updatedAt: '2026-12-26T12:00:00.000Z',
  activity: { state: 'idle' },
};
export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'read-opts-broker',
  label: 'Read Options Broker Fixture',
  create() {
    return {
      source: root,
      adapter: {
        agent: 'read-opts-broker',
        async list() { return [session]; },
        async lookup() { return session; },
        async read(nativeId, options) {
          appendFileSync(
            logFile,
            JSON.stringify({
              nativeId,
              options: options ?? null,
              hasBypassCache: options ? Object.hasOwn(options, 'bypassCache') : false,
              hasProseOnly: options ? Object.hasOwn(options, 'proseOnly') : false,
            }) + '\\n',
          );
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              { id: 'u1', role: 'user', text: 'Plan it' },
              {
                id: 'p1',
                role: 'assistant',
                text: '',
                presentation: {
                  kind: 'plan',
                  steps: [{ text: 'Check broker options', status: 'pending' }],
                },
              },
            ],
          };
        },
        async send(nativeId) { return { nativeId }; },
      },
    };
  },
};`,
    );
    await writeFile(join(state, 'runtimes.json'), JSON.stringify([{ module: modPath }]));

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: root,
      PIER_STATE_DIR: state,
    };
    const journal = new SendJournal(state);
    const events = asEventStorage(new EventStore(state));
    const providers = new ProviderStore(state, env);
    let broker: Awaited<ReturnType<typeof connectRuntimeBroker>> | undefined;

    t.after(async () => {
      try {
        await broker?.detachForShutdown();
      } catch {
        /* ignore detach error during cleanup */
      }
      try {
        await stopRuntimeBroker(state, { force: true });
      } catch {
        /* ignore if already stopped */
      }
      await events.close();
      journal.close();
      await rm(root, { recursive: true, force: true });
    });

    broker = await connectRuntimeBroker(cliEntry, {
      stateDir: state,
      env,
      journal: asJournalStorage(journal),
      events,
      providers,
      servers: () => ({}),
    });

    const service = new PierService(broker.bindings, () => true);
    const { sessions } = await service.list();
    const target = sessions.find((s) => s.agent === 'read-opts-broker');
    assert.ok(target, 'broker fixture session must be listed');

    const bounded = await service.readBoundedLocal(target.id, {
      recentTurns: 200,
      toolBodies: 'on-demand',
      bypassCache: true,
      proseOnly: true,
    });
    assert.equal(bounded.latestPlan, undefined);

    const publicDetail = await service.read(target.id, {
      recentTurns: 4,
      toolBodies: 'on-demand',
      bypassCache: true,
      proseOnly: true,
    } as DetailReadOptions);
    assert.ok(publicDetail.latestPlan);

    assert.equal(existsSync(logFile), true);
    const calls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            nativeId: string;
            options: Record<string, unknown> | null;
            hasBypassCache: boolean;
            hasProseOnly: boolean;
          },
      );

    assert.deepEqual(calls, [
      {
        nativeId: 'broker-read-1',
        options: {
          recentTurns: 200,
          toolBodies: 'on-demand',
          bypassCache: true,
          proseOnly: true,
        },
        hasBypassCache: true,
        hasProseOnly: true,
      },
      {
        nativeId: 'broker-read-1',
        options: {
          recentTurns: 4,
          toolBodies: 'on-demand',
        },
        hasBypassCache: false,
        hasProseOnly: false,
      },
    ]);
  },
);
