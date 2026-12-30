import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PierError, type Detail, type Message } from '@ai-pier/core';
import { estimateMessageBytes, guardUnboundedDetailResponse } from '../src/server/detail-guard.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { RuntimeBrokerClient } from '../src/runtime-broker-client.ts';
import { eventBuffer } from '../src/runtime-broker-event-buffer.ts';
import { BrokerPeer } from '../src/runtime-broker-peer.ts';
import type {
  BrokerAttachment,
  BrokerEventEnvelope,
  BrokerReplayPageResult,
} from '../src/runtime-broker-protocol.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import { CatalogCadenceController, LiveHintThrottler } from '../src/observer-catalog-cadence.ts';
import { SseConnectionWriter, type SseDisconnectReason } from '../src/event-stream-writer.ts';

function makeDetail(messageCount: number, textSize: number): Detail {
  const chunk = 'x'.repeat(textSize);
  const messages: Message[] = Array.from({ length: messageCount }, (_, i) => ({
    id: `m-${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg-${i}:${chunk}`,
    turnId: `t-${Math.floor(i / 2)}`,
  }));
  return {
    session: {
      id: 'codex:large-1',
      nativeId: 'large-1',
      agent: 'codex',
      cwd: '/tmp/work',
      title: 'Large Session',
      updatedAt: '2026-12-30T10:00:00.000Z',
      activity: { state: 'idle' },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages,
  };
}

test('guardUnboundedDetailResponse caps oversized responses with explicit truncation metadata while preserving recent messages', () => {
  const small = makeDetail(10, 128);
  const smallResult = guardUnboundedDetailResponse(small, 64 * 1024);
  assert.equal(smallResult.truncated, false);
  assert.equal(smallResult.detail.truncated, undefined);
  assert.equal(smallResult.detail.messages.length, 10);

  const huge = makeDetail(200, 10_000); // ~2 MB
  const guarded = guardUnboundedDetailResponse(huge, 128 * 1024);
  assert.equal(guarded.truncated, true);
  assert.ok(guarded.detail.truncated);
  assert.equal(guarded.detail.truncated.reason, 'payload_limit_exceeded');
  assert.equal(guarded.detail.truncated.totalMessages, 200);
  assert.ok(guarded.detail.truncated.returnedMessages < 200);
  assert.ok(guarded.detail.truncated.returnedMessages > 0);
  // Must preserve the most recent message at the tail
  assert.equal(guarded.detail.messages[guarded.detail.messages.length - 1]!.id, 'm-199');
});

test('BrokerPeer rejects oversized frames and protects heap against slow-consumer backpressure', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;

  let serverPeer: BrokerPeer | undefined;
  const serverAccepted = new Promise<BrokerPeer>((resolve) => {
    server.once('connection', (sock) => {
      serverPeer = new BrokerPeer(sock, async (msg) => ({ echo: msg.method }), {
        maxFrameBytes: 4096,
        maxQueuedBytes: 8192,
      });
      resolve(serverPeer);
    });
  });

  const clientSock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSock.once('connect', resolve));
  const clientPeer = new BrokerPeer(clientSock, async () => ({}), {
    maxFrameBytes: 4096,
    maxQueuedBytes: 8192,
  });
  const srv = await serverAccepted;

  try {
    // Oversized outbound request is rejected cleanly before writing to socket
    await assert.rejects(
      clientPeer.request({
        method: 'catalog.scan',
        params: { mode: 'indexed', pad: 'a'.repeat(5000) } as never,
      } as never),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        (err as { code?: string }).code === 'ipc_frame_too_large',
    );
    assert.equal(clientPeer.getBackpressureStats().rejectedOversizedFrames, 1);

    // Simulate a stalled peer by overriding socket.write to return false (backpressure)
    const origWrite = clientSock.write.bind(clientSock);
    let writeCalls = 0;
    clientSock.write = (() => {
      writeCalls += 1;
      return false;
    }) as typeof clientSock.write;

    // First write enters waitingDrain; subsequent writes queue until maxQueuedBytes (8192) is exceeded.
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 6; i += 1) {
      pending.push(
        clientPeer
          .request({ method: 'ping', params: { pad: 'b'.repeat(2400) } } as never, {
            timeoutMs: 2000,
          })
          .catch((e) => e),
      );
    }
    const lastErr = (await pending[5]) as { code?: string };
    assert.equal(lastErr?.code, 'ipc_backpressure');
    assert.ok(writeCalls >= 1);
    assert.ok(clientPeer.getBackpressureStats().backpressureEvents >= 1);
    assert.ok(clientPeer.getBackpressureStats().rejectedBackpressureFrames >= 1);
    clientSock.write = origWrite;
  } finally {
    clientPeer.disconnect();
    srv.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CatalogCadenceController backs off idle scans from 4s to 30s and resets immediately on activity', () => {
  const cadence = new CatalogCadenceController({
    baseIntervalMs: 4000,
    idleIntervalMs: 30_000,
    reconcileIntervalMs: 120_000,
  });

  const d1 = cadence.nextIntervalMs({
    hasActiveHints: false,
    hasRemainingBackfill: false,
    hadCatalogChanges: false,
    observerRegistered: true,
  });
  const d2 = cadence.nextIntervalMs({
    hasActiveHints: false,
    hasRemainingBackfill: false,
    hadCatalogChanges: false,
    observerRegistered: true,
  });
  const d3 = cadence.nextIntervalMs({
    hasActiveHints: false,
    hasRemainingBackfill: false,
    hadCatalogChanges: false,
    observerRegistered: true,
  });
  assert.equal(d1, 8000);
  assert.equal(d2, 16_000);
  assert.equal(d3, 30_000);

  // Native file-watch change resets cadence back to responsive base interval
  cadence.markActive();
  const activeDelay = cadence.nextIntervalMs({
    hasActiveHints: true,
    hasRemainingBackfill: false,
    hadCatalogChanges: false,
    observerRegistered: true,
  });
  assert.equal(activeDelay, 4000);
});

test('LiveHintThrottler coalesces high-frequency messages hints while passing session hints immediately', () => {
  const throttler = new LiveHintThrottler(500);
  const t0 = 10_000;
  const first = throttler.partition(new Map([['agy:s1', 'messages']]), t0);
  assert.equal(first.ready.size, 1);
  assert.equal(first.deferred.size, 0);

  // Within 500ms cooldown: messages hint is deferred, session hint passes immediately
  const burst = throttler.partition(
    new Map([
      ['agy:s1', 'messages'],
      ['agy:s2', 'session'],
    ]),
    t0 + 100,
  );
  assert.equal(burst.ready.get('agy:s2'), 'session');
  assert.equal(burst.ready.has('agy:s1'), false);
  assert.equal(burst.deferred.get('agy:s1'), 'messages');
  assert.equal(burst.nextDelayMs, 400);

  // After 500ms cooldown expires, deferred trailing hint flushes cleanly
  const afterCooldown = throttler.partition(burst.deferred, t0 + 500);
  assert.equal(afterCooldown.ready.get('agy:s1'), 'messages');
  assert.equal(afterCooldown.deferred.size, 0);
});

test('SseConnectionWriter disconnects slow consumers with explicit reason codes and protects heartbeat', async () => {
  const reasons: SseDisconnectReason[] = [];
  const ac = new AbortController();
  let destroyed = false;
  const fakeReply = {
    sse: {
      isConnected: true,
      send: () => new Promise<void>(() => {}), // never resolves -> simulates stalled TCP consumer
    },
    raw: {
      writableLength: 0,
      destroy: () => {
        destroyed = true;
      },
    },
  };
  const fakeLog = { warn: () => {} };

  const writer = new SseConnectionWriter({
    reply: fakeReply as never,
    signal: ac.signal,
    log: fakeLog as never,
    heartbeatMs: 15_000,
    slowConsumerTimeoutMs: 120,
    maxWritableBytes: 64 * 1024,
    onDisconnect: (reason) => {
      reasons.push(reason);
      ac.abort();
    },
  });

  const ok = await writer.send({ event: 'heartbeat', data: {} }, true);
  assert.equal(ok, false);
  assert.equal(destroyed, true);
  assert.deepEqual(reasons, ['heartbeat_write_timeout']);

  // Backpressure threshold check
  const reasons2: SseDisconnectReason[] = [];
  const ac2 = new AbortController();
  const writer2 = new SseConnectionWriter({
    reply: {
      sse: { isConnected: true, send: async () => {} },
      raw: { writableLength: 128 * 1024, destroy: () => {} },
    } as never,
    signal: ac2.signal,
    log: fakeLog as never,
    heartbeatMs: 15_000,
    maxWritableBytes: 64 * 1024,
    onDisconnect: (reason) => {
      reasons2.push(reason);
      ac2.abort();
    },
  });
  const ok2 = await writer2.send({ event: 'pier', data: { cursor: 1 } });
  assert.equal(ok2, false);
  assert.deepEqual(reasons2, ['slow_consumer_backpressure']);

  // P2 empty catch check: raw.destroy() error must be logged via debug instead of silently swallowed
  const debugLogs: Array<{ fields: unknown; msg: string }> = [];
  const ac3 = new AbortController();
  const writer3 = new SseConnectionWriter({
    reply: {
      sse: { isConnected: true, send: async () => {} },
      raw: {
        writableLength: 128 * 1024,
        destroy: () => {
          throw new Error('socket_already_destroyed');
        },
      },
    } as never,
    signal: ac3.signal,
    log: {
      warn: () => {},
      debug: (fields: unknown, msg: string) => debugLogs.push({ fields, msg }),
    } as never,
    heartbeatMs: 15_000,
    maxWritableBytes: 64 * 1024,
    onDisconnect: () => ac3.abort(),
  });
  assert.equal(await writer3.send({ event: 'pier', data: { cursor: 2 } }), false);
  assert.equal(debugLogs.length, 1);
  assert.equal(debugLogs[0]!.msg, 'pier.sse.destroy_ignored');
});

test('[P1-8] eventBuffer.replayPage paginates disk-spilled + in-memory events and RuntimeBrokerClient reattaches without 413 loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-p1-8-broker-replay-'));
  const spoolDir = join(dir, 'spool');
  const buf = eventBuffer({
    spoolDir,
    maxMemoryFrames: 8,
    maxMemoryBytes: 2048,
    spillBatchFrames: 4,
  });
  const epoch = 'epoch-paginated-replay';
  const totalEvents = 24;
  for (let seq = 1; seq <= totalEvents; seq += 1) {
    const evt: BrokerEventEnvelope = {
      type: 'stream_update',
      epoch,
      seq,
      durableSeq: seq,
      session: { id: 'codex.0123456789abcdef01234567.s1', agent: 'codex', cwd: '/tmp/work' },
      request: `req-${seq}`,
      update: { type: 'start', messageId: `m-${seq}`, text: `payload-${seq}:${'z'.repeat(420)}` },
    };
    buf.push(evt);
  }
  // Confirm total serialized replay far exceeds a 4 KiB IPC frame cap AND spilled to disk.
  const fullBytes = Buffer.byteLength(JSON.stringify(buf.replay()), 'utf8');
  assert.ok(fullBytes > 12_000, `expected >12KB backlog, got ${fullBytes}B`);
  assert.ok(buf.spilledFrames() > 0, 'oldest chunks must spill to disk');

  // Verify direct replayPage pagination stays strictly within maxBytes and preserves order.
  const collectedSeqs: number[] = [];
  let cursorSeq = 0;
  let pageCount = 0;
  for (;;) {
    const page = buf.replayPage({ afterSeq: cursorSeq, maxBytes: 2048 });
    pageCount += 1;
    assert.ok(Buffer.byteLength(JSON.stringify(page.events), 'utf8') <= 2600);
    for (const evt of page.events) collectedSeqs.push(evt.seq);
    if (!page.hasMore) break;
    assert.ok(page.nextAfterSeq !== undefined && page.nextAfterSeq > cursorSeq);
    cursorSeq = page.nextAfterSeq;
  }
  assert.ok(pageCount >= 4);
  assert.deepEqual(
    collectedSeqs,
    Array.from({ length: totalEvents }, (_, i) => i + 1),
  );

  // End-to-end test: real RuntimeBrokerClient attaching to a BrokerPeer with maxFrameBytes=4096.
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  const replayRpcCalls: number[] = [];
  const ackedSeqs: number[] = [];
  let serverPeer: BrokerPeer | undefined;

  server.on('connection', (sock) => {
    serverPeer = new BrokerPeer(
      sock,
      async (msg) => {
        if (msg.method === 'broker.attach') {
          const first = buf.replayPage({ afterSeq: 0, maxBytes: 2048 });
          return {
            epoch,
            brokerVersion: 'test-v1',
            capabilities: { cancelCall: true, paginatedReplay: true },
            bindings: [],
            bindingMutations: [],
            activeOperations: [],
            settledOperations: [],
            replayEvents: first.events,
            ...(first.hasMore
              ? { replayHasMore: true, replayNextAfterSeq: first.nextAfterSeq }
              : {}),
            reloadRecommended: false,
            pendingUpgrade: false,
          } satisfies BrokerAttachment;
        }
        if (msg.method === 'broker.replay') {
          replayRpcCalls.push(msg.afterSeq);
          const page = buf.replayPage({ afterSeq: msg.afterSeq, maxBytes: 2048 });
          return {
            epoch,
            events: page.events,
            hasMore: page.hasMore,
            ...(page.nextAfterSeq !== undefined ? { nextAfterSeq: page.nextAfterSeq } : {}),
          } satisfies BrokerReplayPageResult;
        }
        if (msg.method === 'broker.ack') {
          if (msg.seq) {
            ackedSeqs.push(msg.seq);
            buf.acknowledge(msg.seq);
          }
          return {};
        }
        return {};
      },
      { maxFrameBytes: 4096 },
    );
  });

  const eventsStore = new EventStore(dir);
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  const clientSock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSock.once('connect', resolve));
  const client = new RuntimeBrokerClient(clientSock, {
    stateDir: dir,
    hostVersion: 'test-v1',
    journal: asJournalStorage(journal),
    events: asEventStorage(eventsStore),
    providers,
    servers: () => ({}),
  });

  try {
    const attached = await client.attach(false);
    assert.equal(attached, true);
    assert.ok(replayRpcCalls.length >= 3, 'client must pull follow-up broker.replay pages');
    assert.ok(ackedSeqs.length >= 4, 'client must ACK incrementally after each batch');
    assert.equal(ackedSeqs.at(-1), totalEvents);
    assert.equal(eventsStore.brokerCursor(epoch), totalEvents);
    assert.equal(
      buf.durableCount(),
      0,
      'all replayed durable frames must be acknowledged & reclaimed',
    );
    assert.equal(buf.spilledFrames(), 0, 'all disk-spilled segments must be reclaimed after ACK');
    assert.equal(serverPeer!.getBackpressureStats().rejectedOversizedFrames, 0);
  } finally {
    await client.detachForShutdown();
    serverPeer?.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    buf.close();
    eventsStore.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[P1-9] BrokerPeer never hangs requests on oversized error frames or saturated write queues', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;

  let serverPeer: BrokerPeer | undefined;
  let serverSock: net.Socket | undefined;
  const accepted = new Promise<void>((resolve) => {
    server.once('connection', (sock) => {
      serverSock = sock;
      serverPeer = new BrokerPeer(
        sock,
        async (msg) => {
          if (msg.method === 'broker.status') {
            // Throw a PierError whose wire frame exceeds maxFrameBytes (2048)
            throw new PierError('huge_error', 'E'.repeat(4000), 500, undefined, {
              blob: 'D'.repeat(4000),
            });
          }
          if (msg.method === 'broker.detach') {
            return { payload: 'R'.repeat(4000) };
          }
          return {};
        },
        { maxFrameBytes: 2048, maxQueuedBytes: 4096 },
      );
      resolve();
    });
  });

  const clientSock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSock.once('connect', resolve));
  const clientPeer = new BrokerPeer(clientSock, async () => ({}), {
    maxFrameBytes: 2048,
    maxQueuedBytes: 4096,
  });
  await accepted;

  try {
    // 1. Oversized error frame must be replaced by a bounded 413 ipc_frame_too_large (never dropped/hung).
    await assert.rejects(
      clientPeer.request({ method: 'broker.status' }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'ipc_frame_too_large' && err.status === 413,
    );

    // 2. When the server write queue is saturated so even the bounded 413 error frame cannot be queued,
    //    the server MUST disconnect immediately so an untimed client request settles instead of hanging.
    const activeServerSock = serverSock!;
    const origWrite = activeServerSock.write.bind(activeServerSock);
    activeServerSock.write = (() => false) as typeof activeServerSock.write;
    // First send enters waitingDrain; next 3 sends fill queuedBytes (~3990 B of 4096 B) leaving <110 B,
    // which is smaller than the bounded ~130 B 413 error frame.
    for (let i = 0; i < 4; i += 1) {
      serverPeer!.send({
        method: 'broker.operation_released',
        requestId: `pad-${i}-${'p'.repeat(1280)}`,
      });
    }
    assert.equal(
      serverPeer!.isClosed,
      false,
      'write queue should be near-full but peer still open',
    );
    // Fire a request (NO timeoutMs!) whose response exceeds maxFrameBytes and whose 413 cannot enqueue.
    const settled = await Promise.race([
      clientPeer.request({ method: 'broker.detach' }).then(
        () => 'resolved',
        (err: unknown) => ({ rejected: err }),
      ),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1500)),
    ]);
    activeServerSock.write = origWrite;
    assert.notEqual(settled, 'hung', 'untimed broker.call must reject instead of hanging forever');
    assert.equal(typeof settled, 'object');
    assert.equal(serverPeer!.isClosed, true);
    assert.ok(serverPeer!.getBackpressureStats().rejectedBackpressureFrames >= 1);
  } finally {
    clientPeer.disconnect();
    serverPeer?.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('[P1-10] guardUnboundedDetailResponse strictly caps actual JSON bytes for oversized single messages and FileChange.before/after', () => {
  const maxBytes = 16 * 1024;

  // 1. Single tail message whose text alone exceeds maxBytes (previously bypassed unconditionally)
  const singleHugeText = makeDetail(1, 120_000);
  const res1 = guardUnboundedDetailResponse(singleHugeText, maxBytes);
  assert.equal(res1.truncated, true);
  const actualBytes1 = Buffer.byteLength(JSON.stringify(res1.detail), 'utf8');
  assert.ok(
    actualBytes1 <= maxBytes,
    `single huge message must be capped <= ${maxBytes} B, got ${actualBytes1} B`,
  );
  assert.equal(res1.detail.messages.length, 1);
  assert.equal(res1.detail.messages[0]!.id, 'm-0');

  // 2. Tool message with huge FileChange.before & FileChange.after (previously uncounted!) + bodyRef
  const toolDetail: Detail = {
    ...makeDetail(0, 0),
    messages: [
      {
        id: 'm-tool-1',
        role: 'assistant',
        text: 'Applied edit',
        turnId: 't-1',
        presentation: {
          kind: 'tool',
          name: 'apply_patch',
          status: 'completed',
          callId: 'call-1',
          bodyRef: { turnId: 't-1', itemId: 'item-1', revision: 'a'.repeat(64) },
          changes: [
            {
              path: 'src/huge.ts',
              kind: 'update',
              before: 'const before = "' + 'A'.repeat(100_000) + '";',
              after: 'const after = "' + 'B'.repeat(100_000) + '";',
              diff: '@@ -1 +1 @@\n' + '+'.repeat(50_000),
            },
          ],
          output: 'out:' + 'O'.repeat(80_000),
        },
      },
    ],
  };
  const estimatedToolBytes = estimateMessageBytes(toolDetail.messages[0]!);
  assert.ok(
    estimatedToolBytes > 300_000,
    `estimateMessageBytes must account for FileChange.before/after, got ${estimatedToolBytes}`,
  );
  const res2 = guardUnboundedDetailResponse(toolDetail, maxBytes);
  assert.equal(res2.truncated, true);
  const actualBytes2 = Buffer.byteLength(JSON.stringify(res2.detail), 'utf8');
  assert.ok(
    actualBytes2 <= maxBytes,
    `tool detail with FileChange.before/after must be capped <= ${maxBytes} B, got ${actualBytes2} B`,
  );
  const keptTool = res2.detail.messages[0]!;
  assert.equal(keptTool.presentation?.kind, 'tool');
  if (keptTool.presentation?.kind === 'tool') {
    assert.deepEqual(keptTool.presentation.bodyRef, {
      turnId: 't-1',
      itemId: 'item-1',
      revision: 'a'.repeat(64),
    });
    assert.equal(keptTool.presentation.changes?.[0]?.path, 'src/huge.ts');
    assert.equal(keptTool.presentation.changes?.[0]?.before, undefined);
    assert.equal(keptTool.presentation.changes?.[0]?.after, undefined);
  }

  // 3. Adversarial deep nesting (> depth 4) + array index > 64 + heavy JSON-escaped characters
  const deepArray: unknown[] = Array.from({ length: 70 }, (_, idx) =>
    idx < 68 ? 'tiny' : { a: { b: { c: { d: { e: '"\n\\'.repeat(20_000) } } } } },
  );
  const deepDetail: Detail = {
    ...makeDetail(0, 0),
    messages: [
      {
        id: 'm-deep-1',
        role: 'assistant',
        text: '"\n\\'.repeat(10_000),
        presentation: {
          kind: 'card',
          card: {
            type: 'diagnostic',
            version: 1,
            summary: 'Deep payload',
            data: deepArray as import('@ai-pier/core').JsonValue,
          },
        },
      },
    ],
  };
  const res3 = guardUnboundedDetailResponse(deepDetail, maxBytes);
  assert.equal(res3.truncated, true);
  const actualBytes3 = Buffer.byteLength(JSON.stringify(res3.detail), 'utf8');
  assert.ok(
    actualBytes3 <= maxBytes,
    `deeply nested escaped detail must be capped <= ${maxBytes} B, got ${actualBytes3} B`,
  );
});
