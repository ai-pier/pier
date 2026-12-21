import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Client } from 'pg';
import { runEventStorageContract } from './fixtures/event-storage-contract.ts';
import {
  createMemoryHubEventBus,
  createPostgresHubEventBus,
  createPostgresHubStorage,
  createSqliteHubStorage,
  type HubEventBusMessage,
} from '../packages/hub/src/index.ts';

interface PgFixture {
  db: PGlite;
  server: PGLiteSocketServer;
  host: string;
  port: number;
  connectionString: string;
  close(): Promise<void>;
}

async function startEmbeddedPostgres(): Promise<PgFixture> {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  const port = Number(portRaw);
  return {
    db,
    server,
    host,
    port,
    connectionString: `postgres://postgres@${host}:${port}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

function encodePgNotification(channel: string, payload: string, pid = 4242): Buffer {
  const body = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from(`${channel}\0`, 'utf8'),
    Buffer.from(`${payload}\0`, 'utf8'),
  ]);
  body.writeInt32BE(pid, 0);
  const frame = Buffer.alloc(1 + 4 + body.length);
  frame[0] = 0x41; // 'A' NotificationResponse
  frame.writeInt32BE(4 + body.length, 1);
  body.copy(frame, 5);
  return frame;
}

/**
 * Real PG v3 TCP relay in front of PGLiteSocketServer that forwards PGlite's `db.listen`
 * notifications as standard PG wire-protocol `NotificationResponse` ('A') frames to listening
 * `pg.Client` sockets, and lets tests drop active TCP connections to verify auto-reconnect.
 */
async function startListenNotifyRelayProxy(pg: PgFixture): Promise<{
  connectionString: string;
  dropListeningClients(): number;
  close(): Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const channelSubs = new Map<string, Set<Socket>>();
  const pgUnsubs = new Map<string, () => Promise<void>>();

  const ensureChannelHook = async (channel: string) => {
    if (pgUnsubs.has(channel)) return;
    const unsub = await pg.db.listen(channel, (payload: string) => {
      const frame = encodePgNotification(channel, payload);
      for (const sock of channelSubs.get(channel) ?? []) {
        if (!sock.destroyed && sock.writable) sock.write(frame);
      }
    });
    pgUnsubs.set(channel, unsub);
  };

  const server = createServer((client) => {
    sockets.add(client);
    const upstream = createConnection({ host: pg.host, port: pg.port });
    let started = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      sockets.delete(client);
      for (const set of channelSubs.values()) set.delete(client);
      upstream.destroy();
    };
    client.on('close', cleanup);
    client.on('error', cleanup);
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    upstream.on('data', (chunk) => {
      if (!client.destroyed) client.write(chunk);
    });

    const scanClientMessages = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (!started) {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          if (len === 8 && buf.readInt32BE(4) === 80877103) {
            client.write(Buffer.from('N'));
            buf = buf.subarray(len);
            continue;
          }
          started = true;
          upstream.write(buf.subarray(0, len));
          buf = buf.subarray(len);
          continue;
        }
        if (buf.length < 5) return;
        const msgType = buf[0];
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) return;
        const frame = buf.subarray(0, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);
        if (msgType === 0x51) {
          const sql = frame.subarray(5, frame.length - 1).toString('utf8');
          const listenMatch = /^\s*LISTEN\s+"?([a-z_][a-z0-9_]*)"?/i.exec(sql);
          if (listenMatch) {
            const ch = listenMatch[1].toLowerCase();
            let set = channelSubs.get(ch);
            if (!set) {
              set = new Set();
              channelSubs.set(ch, set);
            }
            set.add(client);
            void ensureChannelHook(ch).then(() => {
              if (!upstream.destroyed) upstream.write(frame);
            });
            continue;
          }
        }
        upstream.write(frame);
      }
    };

    client.on('data', scanClientMessages);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  return {
    connectionString: `postgres://postgres@127.0.0.1:${addr.port}/postgres`,
    dropListeningClients() {
      let dropped = 0;
      for (const set of channelSubs.values()) {
        for (const sock of [...set]) {
          sock.destroy();
          dropped++;
        }
      }
      return dropped;
    },
    async close() {
      for (const unsub of pgUnsubs.values()) await unsub();
      pgUnsubs.clear();
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  '1. Symmetric EventStorage contract passes identically on SQLite, PostgreSQL (TCP pg.Pool), and PostgreSQL (SqlExecutor)',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-phase2-events-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    // (a) SQLite
    const sqliteDir = join(root, 'sqlite');
    await mkdir(sqliteDir, { mode: 0o700 });
    await runEventStorageContract(async () => ({
      storage: createSqliteHubStorage({ stateDir: sqliteDir, name: 'ev-hub' }),
      reopen: async () => createSqliteHubStorage({ stateDir: sqliteDir, name: 'ev-hub' }),
    }));

    // (b) PostgreSQL over real TCP pg.Pool with custom schema and fresh stateDir on reopen
    const pgDir1 = join(root, 'pg-tcp-1');
    const pgDir2 = join(root, 'pg-tcp-2');
    await Promise.all([mkdir(pgDir1, { mode: 0o700 }), mkdir(pgDir2, { mode: 0o700 })]);
    await runEventStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: pgDir1,
        name: 'ev-hub',
        connectionString: pg.connectionString,
        schema: 'pier_ev_tcp',
        max: 1,
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: pgDir2,
          name: 'ev-hub',
          connectionString: pg.connectionString,
          schema: 'pier_ev_tcp',
          max: 1,
        }),
    }));

    // (c) PostgreSQL via direct SqlExecutor (PGlite)
    const execDir1 = join(root, 'pg-exec-1');
    const execDir2 = join(root, 'pg-exec-2');
    await Promise.all([mkdir(execDir1, { mode: 0o700 }), mkdir(execDir2, { mode: 0o700 })]);
    await runEventStorageContract(async () => ({
      storage: createPostgresHubStorage({
        stateDir: execDir1,
        name: 'ev-hub',
        executor: pg.db,
        schema: 'pier_ev_exec',
      }),
      reopen: async () =>
        createPostgresHubStorage({
          stateDir: execDir2,
          name: 'ev-hub',
          executor: pg.db,
          schema: 'pier_ev_exec',
        }),
    }));
  },
);

test(
  '2. HubEventBus: memory bus, PG LISTEN/NOTIFY cross-instance broadcast, self-echo suppression, reconnect, and Fail-Fast',
  { timeout: 60_000 },
  async (t) => {
    // 2a. Memory bus + listener isolation
    const memBus = createMemoryHubEventBus({ instanceId: 'mem-hub' });
    await memBus.init();
    const memReceived: HubEventBusMessage[] = [];
    memBus.subscribe(() => {
      throw new Error('listener boom');
    });
    const unsubMem = memBus.subscribe((msg, env) => {
      assert.equal(env.originId, 'mem-hub');
      memReceived.push(msg);
    });
    await memBus.publish({ type: 'catalog.changed', revision: 3 });
    await memBus.publish({ type: 'attention.changed', scope: 'test' });
    unsubMem();
    await memBus.publish({ type: 'device.status', deviceId: 'd1', online: true });
    assert.deepEqual(memReceived, [
      { type: 'catalog.changed', revision: 3 },
      { type: 'attention.changed', scope: 'test' },
    ]);
    await memBus.close();

    // 2b. PGlite direct db.listen cross-instance broadcast + echo suppression
    const pg = await startEmbeddedPostgres();
    const relay = await startListenNotifyRelayProxy(pg);
    t.after(async () => {
      await relay.close();
      await pg.close();
    });

    const directA = createPostgresHubEventBus({
      instanceId: 'direct-a',
      schema: 'pier_bus_direct',
      publisher: pg.db,
      directListener: pg.db,
    });
    const directB = createPostgresHubEventBus({
      instanceId: 'direct-b',
      schema: 'pier_bus_direct',
      publisher: pg.db,
      directListener: pg.db,
    });
    await directA.init();
    await directB.init();
    t.after(async () => {
      await directA.close();
      await directB.close();
    });

    const directASeen: Array<{ originId: string; type: string }> = [];
    const directBSeen: Array<{ originId: string; message: HubEventBusMessage }> = [];
    directA.subscribe((msg, env) => directASeen.push({ originId: env.originId, type: msg.type }));
    directB.subscribe((msg, env) => directBSeen.push({ originId: env.originId, message: msg }));

    await directA.publish({ type: 'catalog.changed', revision: 9 });
    await directA.publish({
      type: 'event.appended',
      cursor: 42,
      sessionId: 'codex.s1',
      source: 'native',
    });
    await delay(100);
    assert.equal(
      directASeen.length,
      2,
      'Origin receives each local event once, NOT duplicated via NOTIFY echo',
    );
    assert.equal(directBSeen.length, 2, 'Peer instance receives both PG NOTIFY messages');
    assert.equal(directBSeen[0].originId, 'direct-a');
    assert.deepEqual(directBSeen[0].message, { type: 'catalog.changed', revision: 9 });

    // Payload > 7900 bytes rejects explicitly
    await assert.rejects(
      () =>
        directA.publish({
          type: 'attention.changed',
          scope: 'x'.repeat(8000),
        }),
      /limit/,
    );

    // 2c. Real TCP pg.Client LISTEN/NOTIFY cross-instance broadcast + forced disconnect auto-reconnect
    const connectRelayClient = async () => {
      const client = new Client({ connectionString: relay.connectionString });
      await client.connect();
      return client;
    };
    const tcpA = createPostgresHubEventBus({
      instanceId: 'replica-a',
      schema: 'pier_bus_tcp',
      publisher: pg.db,
      connectListener: connectRelayClient,
      reconnectBaseMs: 40,
      reconnectMaxMs: 120,
    });
    const tcpB = createPostgresHubEventBus({
      instanceId: 'replica-b',
      schema: 'pier_bus_tcp',
      publisher: pg.db,
      connectListener: connectRelayClient,
      reconnectBaseMs: 40,
      reconnectMaxMs: 120,
    });
    await tcpA.init();
    await tcpB.init();
    t.after(async () => {
      await tcpA.close();
      await tcpB.close();
    });

    const tcpASeen: HubEventBusMessage[] = [];
    const tcpBSeen: Array<{ originId: string; message: HubEventBusMessage }> = [];
    tcpA.subscribe((msg) => tcpASeen.push(msg));
    tcpB.subscribe((msg, env) => tcpBSeen.push({ originId: env.originId, message: msg }));

    await tcpA.publish({ type: 'catalog.changed', revision: 11 });
    await tcpA.publish({ type: 'device.status', deviceId: 'dev-99', online: true });

    const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await delay(25);
      }
      assert.fail('Timed out waiting for cross-instance PG LISTEN/NOTIFY delivery');
    };

    await waitFor(() => tcpBSeen.length >= 2);
    assert.equal(tcpASeen.length, 2, 'TCP origin suppresses self-echo');
    assert.deepEqual(tcpBSeen[0], {
      originId: 'replica-a',
      message: { type: 'catalog.changed', revision: 11 },
    });
    assert.deepEqual(tcpBSeen[1], {
      originId: 'replica-a',
      message: { type: 'device.status', deviceId: 'dev-99', online: true },
    });

    // Drop all listening TCP sockets and verify automatic exponential-backoff reconnect restores LISTEN
    const dropped = relay.dropListeningClients();
    assert.ok(dropped >= 2);
    await delay(250);

    await tcpA.publish({ type: 'attention.changed', scope: 'post-reconnect-signal' });
    await waitFor(() =>
      tcpBSeen.some(
        (e) =>
          e.message.type === 'attention.changed' && e.message.scope === 'post-reconnect-signal',
      ),
    );

    // 2d. Fail-Fast when initial LISTEN connection fails
    const badBus = createPostgresHubEventBus({
      instanceId: 'bad-replica',
      schema: 'pier_bus_bad',
      publisher: pg.db,
      connectListener: async () => {
        const client = new Client({
          connectionString: 'postgres://postgres@127.0.0.1:1/postgres',
          connectionTimeoutMillis: 1500,
        });
        await client.connect();
        return client;
      },
    });
    await assert.rejects(() => badBus.init());
  },
);
