import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  validateQuestionResponse,
  type Detail,
  type Message,
  type PendingQuestion,
} from '@ai-pier/core';
import { estimateMessageBytes, guardUnboundedDetailResponse } from '../src/server/detail-guard.ts';
import { EventStore } from '../src/event-store.ts';
import { SendJournal } from '../src/journal.ts';
import { ProviderStore } from '../src/provider-store.ts';
import { RuntimeBrokerClient } from '../src/runtime-broker-client.ts';
import { BrokerChunkAssembler, eventBuffer } from '../src/runtime-broker-event-buffer.ts';
import { BrokerPeer, measureBrokerResponseFrameBytes } from '../src/runtime-broker-peer.ts';
import {
  buildBoundedBrokerAttach,
  buildBoundedBrokerReplayPage,
  sendBrokerLiveEvent,
  type PendingAttachState,
} from '../src/runtime-broker-replay.ts';
import type {
  BrokerAttachment,
  BrokerBinding,
  BrokerEventEnvelope,
  BrokerOperationRecord,
  BrokerReplayPageResult,
} from '../src/runtime-broker-protocol.ts';
import { asEventStorage, asJournalStorage } from '../src/storage/sqlite.ts';
import { MAX_LIVE_MESSAGE_BYTES } from '../src/storage/event-logic.ts';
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

test('[R2-P1-8a] Broker chunks 17 MiB durable event and overflow bindings/operations with zero 413 frames and persists/ACKs cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-r2-p1-8a-17mib-'));
  const maxFrameBytes = 16 * 1024 * 1024;
  const replayBatchBytes = 4 * 1024 * 1024;
  const buf = eventBuffer({ spoolDir: join(dir, 'spool') });
  const epoch = 'epoch-17mib-chunked';
  const sessionId = 'codex.0123456789abcdef01234567.big1';
  const hugePayload = 'M'.repeat(17 * 1024 * 1024);

  // seq 1: single 17 MiB durable start.text event (> 16 MiB IPC frame limit)
  buf.push({
    type: 'stream_update',
    epoch,
    seq: 1,
    durableSeq: 1,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-big-1',
    update: { type: 'start', messageId: 'm-big-1', text: hugePayload },
  });
  // seq 2: normal durable follow-up event
  buf.push({
    type: 'stream_update',
    epoch,
    seq: 2,
    durableSeq: 2,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-big-2',
    update: { type: 'start', messageId: 'm-big-2', text: 'after-huge' },
  });

  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;

  let serverPeer: BrokerPeer | undefined;
  let pendingState: PendingAttachState | undefined;
  let replayInProgress = false;
  let clientSupportsChunked = false;
  const chunkIndexesSeen: number[] = [];
  const ackedSeqs: number[] = [];

  server.on('connection', (sock) => {
    serverPeer = new BrokerPeer(
      sock,
      async (msg) => {
        if (msg.method === 'broker.attach') {
          const outcome = buildBoundedBrokerAttach({
            epoch,
            brokerVersion: 'test-v2',
            bindings: [],
            runtimeFailures: [],
            bindingMutations: [],
            activeOperations: [],
            settledOperations: [],
            releasedOperations: [],
            events: buf,
            supportsPaginatedReplay: msg.supportsPaginatedReplay === true,
            supportsChunkedReplay: msg.supportsChunkedReplay === true,
            maxFrameBytes,
            replayBatchBytes,
            pendingUpgrade: false,
            reloadRecommended: false,
          });
          if (!outcome.ok) throw outcome.error;
          clientSupportsChunked = msg.supportsChunkedReplay === true;
          pendingState = outcome.pendingState;
          replayInProgress = outcome.replayInProgress;
          if (outcome.attachment.replayChunk) {
            chunkIndexesSeen.push(outcome.attachment.replayChunk.chunkIndex);
          }
          return outcome.attachment;
        }
        if (msg.method === 'broker.replay') {
          const pageOutcome = buildBoundedBrokerReplayPage({
            epoch,
            afterSeq: msg.afterSeq,
            chunkIndex: msg.chunkIndex,
            chunkSeq: msg.chunkSeq,
            stateCursor: msg.stateCursor,
            requestedMaxBytes: msg.maxBytes,
            pendingState,
            events: buf,
            supportsChunkedReplay: clientSupportsChunked,
            maxFrameBytes,
            replayBatchBytes,
          });
          pendingState = pageOutcome.pendingState;
          if (!pageOutcome.result.hasMore && !pageOutcome.result.nextStateCursor) {
            replayInProgress = false;
          }
          if (pageOutcome.result.replayChunk) {
            chunkIndexesSeen.push(pageOutcome.result.replayChunk.chunkIndex);
          }
          return pageOutcome.result;
        }
        if (msg.method === 'broker.ack') {
          if (msg.seq) {
            ackedSeqs.push(msg.seq);
            buf.acknowledge(msg.seq);
            if (replayInProgress && !pendingState && !buf.hasEventsAfter(msg.seq)) {
              replayInProgress = false;
            }
          }
          return {};
        }
        return {};
      },
      { maxFrameBytes },
    );
  });

  const eventsStore = new EventStore(dir);
  const baseEventsStorage = asEventStorage(eventsStore);
  const deliveredStreamLengths = new Map<string, number>();
  const spyEventsStorage: typeof baseEventsStorage = {
    ...baseEventsStorage,
    async applyBrokerStream(ep, s, session, request, update) {
      if (update.type === 'start') deliveredStreamLengths.set(request, update.text?.length ?? 0);
      return baseEventsStorage.applyBrokerStream(ep, s, session, request, update);
    },
  };
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  const clientSock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSock.once('connect', resolve));
  const client = new RuntimeBrokerClient(clientSock, {
    stateDir: dir,
    hostVersion: 'test-v2',
    journal: asJournalStorage(journal),
    events: spyEventsStorage,
    providers,
    servers: () => ({}),
  });

  try {
    const attached = await client.attach(false);
    assert.equal(attached, true);
    assert.equal(
      replayInProgress,
      false,
      'replayInProgress must clear once all chunks & events drain',
    );
    assert.equal(
      serverPeer!.getBackpressureStats().rejectedOversizedFrames,
      0,
      'must incur ZERO 413 oversized frame rejections',
    );
    assert.ok(
      serverPeer!.getBackpressureStats().maxFrameBytesObserved <= maxFrameBytes,
      'every wire frame must stay strictly <= 16 MiB',
    );
    assert.ok(chunkIndexesSeen.length >= 4, '17 MiB event must stream across multiple chunks');
    assert.equal(ackedSeqs[0], 1, 'ACK for seq=1 must only advance after full chunk reassembly');
    assert.equal(ackedSeqs.at(-1), 2);
    assert.equal(eventsStore.brokerCursor(epoch), 2);
    assert.equal(buf.durableCount(), 0);
    assert.equal(buf.spilledFrames(), 0);
    assert.equal(
      deliveredStreamLengths.get('req-big-1'),
      hugePayload.length,
      'reassembled 17 MiB start.text must reach applyBrokerStream completely lossless',
    );

    const live = eventsStore.readLive(sessionId);
    const bigMsg = live.messages.find((m) => m.id === 'live:req-big-1:m-big-1');
    assert.ok(bigMsg, '17 MiB event must be durably persisted in EventStore');
    assert.equal(bigMsg.text.length, Math.min(hugePayload.length, MAX_LIVE_MESSAGE_BYTES));
    assert.equal(bigMsg.text.slice(0, 16), 'MMMMMMMMMMMMMMMM');

    // Also verify live oversized durable event delivery via broker.event_chunk after attach.
    const liveBig: BrokerEventEnvelope = {
      type: 'stream_update',
      epoch,
      seq: 3,
      durableSeq: 3,
      session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
      request: 'req-big-3',
      update: { type: 'start', messageId: 'm-big-3', text: 'L'.repeat(17 * 1024 * 1024) },
    };
    buf.push(liveBig);
    sendBrokerLiveEvent({
      client: serverPeer!,
      event: liveBig,
      durable: true,
      supportsChunked: true,
      maxFrameBytes,
      chunkMaxBytes: replayBatchBytes,
    });
    const waitDeadline = Date.now() + 5_000;
    while (eventsStore.brokerCursor(epoch) < 3 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(eventsStore.brokerCursor(epoch), 3);
    assert.equal(serverPeer!.getBackpressureStats().rejectedOversizedFrames, 0);
    assert.equal(deliveredStreamLengths.get('req-big-3'), 17 * 1024 * 1024);
    const liveAfterBig3 = eventsStore.readLive(sessionId);
    const liveBigMsg = liveAfterBig3.messages.find((m) => m.id === 'live:req-big-3:m-big-3');
    assert.ok(liveBigMsg, 'live 17 MiB event_chunk must be durably persisted in EventStore');
    assert.equal(liveBigMsg.text.length, Math.min(17 * 1024 * 1024, MAX_LIVE_MESSAGE_BYTES));
  } finally {
    await client.detachForShutdown();
    serverPeer?.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    buf.close();
    eventsStore.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Also verify overflow bindings + settledOperations (> maxFrameBytes) paginate cleanly via stateCursor.
  const dir2 = mkdtempSync(join(tmpdir(), 'pier-r2-p1-8a-state-'));
  const smallCap = 4096;
  const buf2 = eventBuffer({ spoolDir: join(dir2, 'spool') });
  const epoch2 = 'epoch-state-overflow';
  const manyBindings: BrokerBinding[] = Array.from({ length: 20 }, (_, i) => ({
    source: `src-${i}`,
    label: `Runtime ${i}`,
    mcpSources: [],
    methods: ['list', 'read'],
    adapter: { agent: `agent-${i}` as never },
  }));
  const manySettled: BrokerOperationRecord[] = Array.from({ length: 20 }, (_, i) => ({
    requestId: `op-${i}`,
    state: 'failed',
    error: { code: 'send_failed', message: `err-${i}:` + 'e'.repeat(240), status: 500 },
  }));
  const srv2 = net.createServer();
  await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
  const addr2 = srv2.address() as net.AddressInfo;
  let srvPeer2: BrokerPeer | undefined;
  let pendingState2: PendingAttachState | undefined;
  let clientSupportsChunked2 = false;
  const ackedOps2: string[] = [];

  srv2.on('connection', (sock) => {
    srvPeer2 = new BrokerPeer(
      sock,
      async (msg) => {
        if (msg.method === 'broker.attach') {
          const outcome = buildBoundedBrokerAttach({
            epoch: epoch2,
            brokerVersion: 'test-v2',
            bindings: manyBindings,
            runtimeFailures: [],
            bindingMutations: [],
            activeOperations: [],
            settledOperations: manySettled,
            releasedOperations: [],
            events: buf2,
            supportsPaginatedReplay: msg.supportsPaginatedReplay === true,
            supportsChunkedReplay: msg.supportsChunkedReplay === true,
            maxFrameBytes: smallCap,
            replayBatchBytes: 2048,
            pendingUpgrade: false,
            reloadRecommended: false,
          });
          if (!outcome.ok) throw outcome.error;
          clientSupportsChunked2 = msg.supportsChunkedReplay === true;
          pendingState2 = outcome.pendingState;
          return outcome.attachment;
        }
        if (msg.method === 'broker.replay') {
          const pageOutcome = buildBoundedBrokerReplayPage({
            epoch: epoch2,
            afterSeq: msg.afterSeq,
            chunkIndex: msg.chunkIndex,
            chunkSeq: msg.chunkSeq,
            stateCursor: msg.stateCursor,
            requestedMaxBytes: msg.maxBytes,
            pendingState: pendingState2,
            events: buf2,
            supportsChunkedReplay: clientSupportsChunked2,
            maxFrameBytes: smallCap,
            replayBatchBytes: 2048,
          });
          pendingState2 = pageOutcome.pendingState;
          return pageOutcome.result;
        }
        if (msg.method === 'broker.ack') {
          if (msg.operations) ackedOps2.push(...msg.operations);
          return {};
        }
        return {};
      },
      { maxFrameBytes: smallCap },
    );
  });

  const eventsStore2 = new EventStore(dir2);
  const journal2 = new SendJournal(dir2);
  const providers2 = new ProviderStore(dir2, {});
  const sock2 = net.connect(addr2.port, '127.0.0.1');
  await new Promise<void>((resolve) => sock2.once('connect', resolve));
  const client2 = new RuntimeBrokerClient(sock2, {
    stateDir: dir2,
    hostVersion: 'test-v2',
    journal: asJournalStorage(journal2),
    events: asEventStorage(eventsStore2),
    providers: providers2,
    servers: () => ({}),
  });
  try {
    assert.equal(await client2.attach(false), true);
    assert.equal(srvPeer2!.getBackpressureStats().rejectedOversizedFrames, 0);
    assert.equal(client2.bindings.length, 20, 'all overflow bindings must be reconstructed');
    assert.equal(ackedOps2.length, 20, 'all overflow settledOperations must be reconciled & ACKed');
  } finally {
    await client2.detachForShutdown();
    srvPeer2?.disconnect();
    await new Promise<void>((resolve) => srv2.close(() => resolve()));
    buf2.close();
    eventsStore2.close();
    journal2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('[R2-P1-8b] legacy client (supportsPaginatedReplay=false) succeeds in single frame when backlog fits and is explicitly rejected without replayInProgress deadlock when exceeding cap', () => {
  const epoch = 'epoch-legacy-negotiation';
  const maxFrameBytes = 8192;
  const replayBatchBytes = 2048;

  // 1. Small backlog (exceeds replayBatchBytes 2 KiB, but fits within maxFrameBytes 8 KiB)
  const smallBuf = eventBuffer();
  for (let seq = 1; seq <= 6; seq += 1) {
    smallBuf.push({
      type: 'stream_update',
      epoch,
      seq,
      durableSeq: seq,
      session: { id: 'codex.0123456789abcdef01234567.leg1', agent: 'codex', cwd: '/tmp/work' },
      request: `req-${seq}`,
      update: { type: 'start', messageId: `m-${seq}`, text: 's'.repeat(400) },
    });
  }
  const legacyFit = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-v2',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    releasedOperations: [],
    events: smallBuf,
    supportsPaginatedReplay: false,
    maxFrameBytes,
    replayBatchBytes,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(
    legacyFit.ok,
    true,
    'legacy client must succeed when full backlog fits maxFrameBytes',
  );
  if (legacyFit.ok) {
    assert.equal(
      legacyFit.replayInProgress,
      false,
      'legacy client must NOT enter replayInProgress',
    );
    assert.equal(legacyFit.attachment.replayHasMore, undefined);
    assert.equal(
      legacyFit.attachment.replayEvents.length,
      6,
      'all 6 events delivered in one frame',
    );
  }
  smallBuf.close();

  // 2. Oversized backlog (> maxFrameBytes 8 KiB)
  const hugeBuf = eventBuffer();
  for (let seq = 1; seq <= 25; seq += 1) {
    hugeBuf.push({
      type: 'stream_update',
      epoch,
      seq,
      durableSeq: seq,
      session: { id: 'codex.0123456789abcdef01234567.leg2', agent: 'codex', cwd: '/tmp/work' },
      request: `req-${seq}`,
      update: { type: 'start', messageId: `m-${seq}`, text: 'h'.repeat(500) },
    });
  }
  const legacyReject = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-v2',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    releasedOperations: [],
    events: hugeBuf,
    supportsPaginatedReplay: false,
    maxFrameBytes,
    replayBatchBytes,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(
    legacyReject.ok,
    false,
    'legacy client MUST be rejected when backlog exceeds maxFrameBytes',
  );
  if (!legacyReject.ok) {
    assert.equal(legacyReject.error.code, 'broker_version');
    assert.equal(legacyReject.error.status, 409);
  }

  // Modern paginated client attaching to the exact same buffer succeeds cleanly.
  const modernAttach = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-v2',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    releasedOperations: [],
    events: hugeBuf,
    supportsPaginatedReplay: true,
    maxFrameBytes,
    replayBatchBytes,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(modernAttach.ok, true);
  if (modernAttach.ok) {
    assert.equal(modernAttach.replayInProgress, true);
    assert.equal(modernAttach.attachment.replayHasMore, true);
  }
  hugeBuf.close();
});

test('[R2-P1-10] guardUnboundedDetailResponse strictly enforces 4 MiB hard cap across oversized latestPlan, approvals, pendingQuestions, session, and passthrough fields', () => {
  const fourMiB = 4 * 1024 * 1024;
  const hugePlanSteps = Array.from({ length: 2500 }, (_, i) => ({
    status: i % 2 === 0 ? 'completed' : 'in_progress',
    text: `Step ${i}: ` + 'P'.repeat(900),
  }));
  const detailWithHugePlan: Detail = {
    ...makeDetail(6, 256),
    latestPlan: {
      messageId: 'm-plan-1',
      exchangeId: 'ex-1',
      turnId: 't-0',
      text: 'Plan body: ' + 'L'.repeat(3 * 1024 * 1024),
      steps: hugePlanSteps,
    },
    approvals: [
      {
        key: 'appr-1',
        title: 'Run massive command',
        description: 'A'.repeat(1024 * 1024),
        choices: ['accept', 'decline'],
      },
    ],
    pendingQuestions: [
      {
        key: 'pq-1',
        turnId: 't-0',
        blocking: true,
        skip: 'none',
        questions: [
          {
            id: 'q-1',
            title: 'Q'.repeat(1024 * 1024),
            allowCustom: true,
          },
        ],
      },
    ],
  };
  // Also inject a multi-megabyte passthrough top-level `questions` field & oversized session.title
  const adversarialDetail = {
    ...detailWithHugePlan,
    session: {
      ...detailWithHugePlan.session,
      title: 'T'.repeat(1024 * 1024),
    },
    questions: [{ id: 'extra-q', body: 'X'.repeat(2 * 1024 * 1024) }],
  } as unknown as Detail;

  const guarded4MiB = guardUnboundedDetailResponse(adversarialDetail, fourMiB);
  assert.equal(guarded4MiB.truncated, true);
  const actual4MiB = Buffer.byteLength(JSON.stringify(guarded4MiB.detail), 'utf8');
  assert.ok(
    actual4MiB <= fourMiB,
    `4 MiB guard must physically cap serialized JSON <= ${fourMiB} B, got ${actual4MiB} B`,
  );
  assert.ok(
    guarded4MiB.detail.truncated?.truncatedFields?.includes('latestPlan'),
    'truncation metadata must record latestPlan truncation',
  );
  assert.ok(guarded4MiB.detail.messages.length > 0, 'recent messages should still be preserved');

  // Extreme tight cap (16 KiB) with >5 MiB latestPlan + oversized session.cwd must also fit <= 16 KiB!
  const extremeDetail: Detail = {
    ...detailWithHugePlan,
    session: {
      ...detailWithHugePlan.session,
      title: 'T'.repeat(200_000),
      cwd: '/' + 'd'.repeat(200_000),
    },
  };
  const tightCap = 16 * 1024;
  const guardedTight = guardUnboundedDetailResponse(extremeDetail, tightCap);
  assert.equal(guardedTight.truncated, true);
  const actualTight = Buffer.byteLength(JSON.stringify(guardedTight.detail), 'utf8');
  assert.ok(
    actualTight <= tightCap,
    `tight 16 KiB guard must cap serialized JSON <= ${tightCap} B, got ${actualTight} B`,
  );
});

test('[R3-P1-8a] lost ACK before reconnect on consecutive 5 MiB events binds chunks to seq and restarts seq 2 at chunk 0 with zero broker_replay_corrupt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-r3-p1-8a-lost-ack-'));
  const maxFrameBytes = 16 * 1024 * 1024;
  const replayBatchBytes = 4 * 1024 * 1024;
  const buf = eventBuffer({ spoolDir: join(dir, 'spool') });
  const epoch = 'epoch-r3-lost-ack-chunk-seq';
  const sessionId = 'codex.0123456789abcdef01234567.ack5m';
  const payload1 = 'A'.repeat(5 * 1024 * 1024);
  const payload2 = 'B'.repeat(5 * 1024 * 1024);

  // Two consecutive 5 MiB durable events (each exceeds 4 MiB batch -> 2 chunks each).
  buf.push({
    type: 'stream_update',
    epoch,
    seq: 1,
    durableSeq: 1,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-5m-1',
    update: { type: 'start', messageId: 'm-5m-1', text: payload1 },
  });
  buf.push({
    type: 'stream_update',
    epoch,
    seq: 2,
    durableSeq: 2,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-5m-2',
    update: { type: 'start', messageId: 'm-5m-2', text: payload2 },
  });

  // Server-side guard check: even if a stale client requests chunkIndex=1 bound to chunkSeq=1
  // (or without chunkSeq) AFTER server ACKed seq=1, server MUST reset to seq=2 chunkIndex=0!
  const probeBuf = eventBuffer();
  probeBuf.push({
    type: 'stream_update',
    epoch,
    seq: 1,
    durableSeq: 1,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-p1',
    update: { type: 'start', messageId: 'm-p1', text: payload1 },
  });
  probeBuf.push({
    type: 'stream_update',
    epoch,
    seq: 2,
    durableSeq: 2,
    session: { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    request: 'req-p2',
    update: { type: 'start', messageId: 'm-p2', text: payload2 },
  });
  const firstChunk = probeBuf.replayPage({
    afterSeq: 0,
    maxBytes: replayBatchBytes,
    chunkMaxBytes: replayBatchBytes,
  });
  assert.equal(firstChunk.replayChunk?.seq, 1);
  assert.equal(firstChunk.replayChunk?.chunkIndex, 0);
  assert.equal(firstChunk.nextChunkSeq, 1);
  assert.equal(firstChunk.nextChunkIndex, 1);
  probeBuf.acknowledge(1);
  const mismatchedWithSeq = probeBuf.replayPage({
    afterSeq: 0,
    chunkSeq: 1,
    chunkIndex: 1,
    maxBytes: replayBatchBytes,
    chunkMaxBytes: replayBatchBytes,
  });
  assert.equal(mismatchedWithSeq.replayChunk?.seq, 2);
  assert.equal(
    mismatchedWithSeq.replayChunk?.chunkIndex,
    0,
    'mismatched chunkSeq must restart target seq=2 at chunkIndex=0',
  );
  const mismatchedLegacy = probeBuf.replayPage({
    afterSeq: 0,
    chunkIndex: 1,
    maxBytes: replayBatchBytes,
    chunkMaxBytes: replayBatchBytes,
  });
  assert.equal(mismatchedLegacy.replayChunk?.seq, 2);
  assert.equal(
    mismatchedLegacy.replayChunk?.chunkIndex,
    0,
    'ackedSeq > afterSeq without chunkSeq must also restart seq=2 at chunkIndex=0',
  );
  probeBuf.close();

  // End-to-end reconnect: client ALREADY persisted seq=1 in EventStore, but ACK to broker was lost!
  const eventsStore = new EventStore(dir);
  eventsStore.applyBrokerStream(
    epoch,
    1,
    { id: sessionId, agent: 'codex', cwd: '/tmp/work' },
    'req-5m-1',
    { type: 'start', messageId: 'm-5m-1', text: payload1 },
  );
  assert.equal(eventsStore.brokerCursor(epoch), 1);

  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;

  let serverPeer: BrokerPeer | undefined;
  let clientSupportsChunked = false;
  let replayInProgress = false;
  const replayRequests: Array<{ afterSeq: number; chunkSeq?: number; chunkIndex?: number }> = [];

  server.on('connection', (sock) => {
    serverPeer = new BrokerPeer(
      sock,
      async (msg) => {
        if (msg.method === 'broker.attach') {
          const outcome = buildBoundedBrokerAttach({
            epoch,
            brokerVersion: 'test-r3',
            bindings: [],
            runtimeFailures: [],
            bindingMutations: [],
            activeOperations: [],
            settledOperations: [],
            releasedOperations: [],
            events: buf,
            supportsPaginatedReplay: msg.supportsPaginatedReplay === true,
            supportsChunkedReplay: msg.supportsChunkedReplay === true,
            maxFrameBytes,
            replayBatchBytes,
            pendingUpgrade: false,
            reloadRecommended: false,
          });
          if (!outcome.ok) throw outcome.error;
          clientSupportsChunked = msg.supportsChunkedReplay === true;
          replayInProgress = outcome.replayInProgress;
          return outcome.attachment;
        }
        if (msg.method === 'broker.replay') {
          replayRequests.push({
            afterSeq: msg.afterSeq,
            chunkSeq: msg.chunkSeq,
            chunkIndex: msg.chunkIndex,
          });
          const pageOutcome = buildBoundedBrokerReplayPage({
            epoch,
            afterSeq: msg.afterSeq,
            chunkIndex: msg.chunkIndex,
            chunkSeq: msg.chunkSeq,
            stateCursor: msg.stateCursor,
            requestedMaxBytes: msg.maxBytes,
            events: buf,
            supportsChunkedReplay: clientSupportsChunked,
            maxFrameBytes,
            replayBatchBytes,
          });
          if (!pageOutcome.result.hasMore) replayInProgress = false;
          return pageOutcome.result;
        }
        if (msg.method === 'broker.ack') {
          if (msg.seq) buf.acknowledge(msg.seq);
          return {};
        }
        return {};
      },
      { maxFrameBytes },
    );
  });

  const baseEvents = asEventStorage(eventsStore);
  const appliedRequests = new Map<string, number>();
  const spyEvents: typeof baseEvents = {
    ...baseEvents,
    async applyBrokerStream(ep, s, session, request, update) {
      if (update.type === 'start') appliedRequests.set(request, update.text?.length ?? 0);
      return baseEvents.applyBrokerStream(ep, s, session, request, update);
    },
  };
  const journal = new SendJournal(dir);
  const providers = new ProviderStore(dir, {});
  const clientSock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((resolve) => clientSock.once('connect', resolve));
  const client = new RuntimeBrokerClient(clientSock, {
    stateDir: dir,
    hostVersion: 'test-r3',
    journal: asJournalStorage(journal),
    events: spyEvents,
    providers,
    servers: () => ({}),
  });

  try {
    assert.equal(await client.attach(false), true);
    assert.equal(replayInProgress, false);
    assert.equal(eventsStore.brokerCursor(epoch), 2);
    assert.equal(buf.durableCount(), 0);
    assert.equal(
      appliedRequests.has('req-5m-1'),
      false,
      'already-persisted seq=1 must not be reassembled or re-applied',
    );
    assert.equal(
      appliedRequests.get('req-5m-2'),
      payload2.length,
      'seq=2 (5 MiB) must be reassembled completely from chunk 0 without broker_replay_corrupt',
    );
    assert.equal(
      replayRequests[0]?.afterSeq,
      1,
      'first follow-up replay request must reset to afterSeq=1 with no stale chunkIndex',
    );
    assert.equal(replayRequests[0]?.chunkIndex, undefined);
    assert.ok(
      replayRequests.some((r) => r.chunkSeq === 2 && r.chunkIndex === 1),
      'continuation chunk request for seq=2 must explicitly carry chunkSeq=2 & chunkIndex=1',
    );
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

test('[R3-P1-8b-cap] paginated-only client (without supportsChunkedReplay) is explicitly rejected with broker_version on 5 MiB event or overflow state without replayInProgress deadlock', () => {
  const epoch = 'epoch-r3-cap-negotiation';
  const maxFrameBytes = 16 * 1024 * 1024;
  const replayBatchBytes = 4 * 1024 * 1024;
  const buf = eventBuffer();
  buf.push({
    type: 'stream_update',
    epoch,
    seq: 1,
    durableSeq: 1,
    session: { id: 'codex.0123456789abcdef01234567.big5m', agent: 'codex', cwd: '/tmp/work' },
    request: 'req-5m',
    update: { type: 'start', messageId: 'm-5m', text: 'X'.repeat(5 * 1024 * 1024) },
  });

  // 1. Paginated-only client (supportsPaginatedReplay=true, supportsChunkedReplay omitted/false)
  const paginatedOnly = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-r3',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    releasedOperations: [],
    events: buf,
    supportsPaginatedReplay: true,
    maxFrameBytes,
    replayBatchBytes,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(
    paginatedOnly.ok,
    false,
    'paginated-only client without supportsChunkedReplay MUST be rejected on 5 MiB event',
  );
  if (!paginatedOnly.ok) {
    assert.equal(paginatedOnly.error.code, 'broker_version');
    assert.equal(paginatedOnly.error.status, 409);
  }

  // 2. Full client declaring BOTH supportsPaginatedReplay and supportsChunkedReplay succeeds.
  const fullClient = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-r3',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: [],
    releasedOperations: [],
    events: buf,
    supportsPaginatedReplay: true,
    supportsChunkedReplay: true,
    maxFrameBytes,
    replayBatchBytes,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(fullClient.ok, true);
  if (fullClient.ok) {
    assert.equal(fullClient.replayInProgress, true);
    assert.equal(fullClient.attachment.replayChunk?.seq, 1);
    assert.equal(fullClient.attachment.replayNextChunkSeq, 1);
    assert.equal(fullClient.attachment.replayNextChunkIndex, 1);
  }

  // 3. Paginated-only client hitting a 5 MiB event on a subsequent broker.replay page also fails closed.
  assert.throws(
    () =>
      buildBoundedBrokerReplayPage({
        epoch,
        afterSeq: 0,
        events: buf,
        supportsChunkedReplay: false,
        maxFrameBytes,
        replayBatchBytes,
      }),
    (err: unknown) =>
      err instanceof PierError && err.code === 'broker_version' && err.status === 409,
  );
  buf.close();

  // 4. Paginated-only client when bindings/operations overflow attach frame (requires stateCursor).
  const emptyBuf = eventBuffer();
  const overflowOps: BrokerOperationRecord[] = Array.from({ length: 20 }, (_, i) => ({
    requestId: `op-ov-${i}`,
    state: 'failed',
    error: { code: 'send_failed', message: 'e'.repeat(300), status: 500 },
  }));
  const stateOverflow = buildBoundedBrokerAttach({
    epoch,
    brokerVersion: 'test-r3',
    bindings: [],
    runtimeFailures: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: overflowOps,
    releasedOperations: [],
    events: emptyBuf,
    supportsPaginatedReplay: true,
    supportsChunkedReplay: false,
    maxFrameBytes: 4096,
    replayBatchBytes: 2048,
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.equal(stateOverflow.ok, false);
  if (!stateOverflow.ok) {
    assert.equal(stateOverflow.error.code, 'broker_version');
    assert.equal(stateOverflow.error.status, 409);
  }
  emptyBuf.close();
});

test('[R3-P1-8b-oom] legacy client attach streams spilled backlog up to frame budget and aborts immediately without reading full multi-tens-of-MiB spool', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-r3-p1-8b-oom-'));
  const spoolDir = join(dir, 'spool');
  let totalDiskBytesRead = 0;
  const openedSpoolFiles = new Set<string>();
  const buf = eventBuffer({
    spoolDir,
    maxMemoryFrames: 4,
    maxMemoryBytes: 512 * 1024,
    spillBatchFrames: 2,
    onSpoolRead: ({ path, bytesRead }) => {
      totalDiskBytesRead += bytesRead;
      openedSpoolFiles.add(path);
    },
  });
  const epoch = 'epoch-r3-bounded-legacy-read';
  try {
    // Push 26 x 1 MiB durable events (~26 MiB total) so >20 MiB spills across 12+ segment files.
    const oneMiBText = 'Z'.repeat(1024 * 1024);
    for (let seq = 1; seq <= 26; seq += 1) {
      buf.push({
        type: 'stream_update',
        epoch,
        seq,
        durableSeq: seq,
        session: { id: 'codex.0123456789abcdef01234567.oom1', agent: 'codex', cwd: '/tmp/work' },
        request: `req-oom-${seq}`,
        update: { type: 'start', messageId: `m-oom-${seq}`, text: oneMiBText },
      });
    }
    assert.ok(
      buf.spilledFrames() >= 20,
      `expected >=20 spilled frames, got ${buf.spilledFrames()}`,
    );
    const totalSpilledSegments = Math.floor(buf.spilledFrames() / 2);

    // Legacy client with 4 MiB frame cap: MUST abort as soon as cumulative bytes cross 4 MiB!
    const cap4MiB = 4 * 1024 * 1024;
    const outcome = buildBoundedBrokerAttach({
      epoch,
      brokerVersion: 'test-r3',
      bindings: [],
      runtimeFailures: [],
      bindingMutations: [],
      activeOperations: [],
      settledOperations: [],
      releasedOperations: [],
      events: buf,
      supportsPaginatedReplay: false,
      maxFrameBytes: cap4MiB,
      replayBatchBytes: 2 * 1024 * 1024,
      pendingUpgrade: false,
      reloadRecommended: false,
    });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.error.code, 'broker_version');
      assert.equal(outcome.error.status, 409);
    }
    assert.ok(
      totalDiskBytesRead <= cap4MiB + 256 * 1024,
      `legacy attach must early-stop disk reads near ${cap4MiB} B cap, actually read ${totalDiskBytesRead} B`,
    );
    assert.ok(
      openedSpoolFiles.size < totalSpilledSegments,
      `must NOT open all ${totalSpilledSegments} spool segments (opened ${openedSpoolFiles.size})`,
    );

    // If fixed envelope fields alone exceed maxFrameBytes, ZERO spool bytes may be read.
    totalDiskBytesRead = 0;
    openedSpoolFiles.clear();
    const hugeOps: BrokerOperationRecord[] = Array.from({ length: 20 }, (_, i) => ({
      requestId: `op-fixed-${i}`,
      state: 'failed',
      error: { code: 'send_failed', message: 'F'.repeat(512), status: 500 },
    }));
    const fixedOverflow = buildBoundedBrokerAttach({
      epoch,
      brokerVersion: 'test-r3',
      bindings: [],
      runtimeFailures: [],
      bindingMutations: [],
      activeOperations: [],
      settledOperations: hugeOps,
      releasedOperations: [],
      events: buf,
      supportsPaginatedReplay: false,
      maxFrameBytes: 4096,
      replayBatchBytes: 2048,
      pendingUpgrade: false,
      reloadRecommended: false,
    });
    assert.equal(fixedOverflow.ok, false);
    assert.equal(
      totalDiskBytesRead,
      0,
      'zero spool bytes may be read when fixed envelope overflows',
    );
  } finally {
    buf.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[R3-P1-10] guardUnboundedDetailResponse never truncates PendingQuestion option.value or slices required questions[], omitting oversized items whole instead', () => {
  const fourMiB = 4 * 1024 * 1024;
  const hugeMessagesDetail = makeDetail(50, 100 * 1024); // ~5 MiB messages -> triggers guard

  // 1. Single PendingQuestion with >128 KiB protocol option.value -> must be omitted whole (never truncated!).
  const longOptionValue = 'protocol-token-' + 'V'.repeat(160 * 1024);
  const pqLongOption: PendingQuestion = {
    key: 'pq-long-opt',
    turnId: 't-1',
    blocking: true,
    skip: 'none',
    questions: [
      {
        id: 'q-choice',
        title: 'Choose target artifact',
        allowCustom: false,
        required: true,
        options: [{ label: 'Full artifact', value: longOptionValue }],
      },
    ],
  };
  const guardedLongOpt = guardUnboundedDetailResponse(
    { ...hugeMessagesDetail, pendingQuestions: [pqLongOption] },
    fourMiB,
  );
  assert.equal(guardedLongOpt.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(guardedLongOpt.detail), 'utf8') <= fourMiB);
  assert.equal(
    guardedLongOpt.detail.pendingQuestions,
    undefined,
    'oversized PendingQuestion with huge option.value must be omitted whole, never mutated',
  );
  assert.ok(guardedLongOpt.detail.truncated?.truncatedFields?.includes('pendingQuestions'));

  // 2. Single PendingQuestion with 20 required questions exceeding 128 KiB -> omitted whole (never sliced to 16!).
  const pq20Huge: PendingQuestion = {
    key: 'pq-20-huge',
    turnId: 't-2',
    blocking: true,
    skip: 'none',
    questions: Array.from({ length: 20 }, (_, i) => ({
      id: `req-q-${i + 1}`,
      title: `Required question ${i + 1}: ` + 'Q'.repeat(8 * 1024),
      allowCustom: false,
      required: true,
      options: [{ label: 'Yes', value: `yes-${i + 1}` }],
    })),
  };
  const guarded20Huge = guardUnboundedDetailResponse(
    { ...hugeMessagesDetail, pendingQuestions: [pq20Huge] },
    fourMiB,
  );
  assert.equal(guarded20Huge.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(guarded20Huge.detail), 'utf8') <= fourMiB);
  assert.equal(
    guarded20Huge.detail.pendingQuestions,
    undefined,
    'oversized 20-required-question PendingQuestion must be omitted whole, never sliced to 16',
  );
  assert.ok(guarded20Huge.detail.truncated?.truncatedFields?.includes('pendingQuestions'));

  // 3. Mixed: one compact 20-required-question PendingQuestion (fits intact!) + one oversized PendingQuestion.
  const pq20Compact: PendingQuestion = {
    key: 'pq-20-compact',
    turnId: 't-3',
    blocking: true,
    skip: 'none',
    questions: Array.from({ length: 20 }, (_, i) => ({
      id: `compact-q-${i + 1}`,
      title: `Required item ${i + 1}`,
      allowCustom: false,
      required: true,
      options: [
        { label: `Option ${i + 1}`, value: `exact-protocol-value-${'x'.repeat(200)}-${i + 1}` },
      ],
    })),
  };
  const guardedMixed = guardUnboundedDetailResponse(
    { ...hugeMessagesDetail, pendingQuestions: [pq20Compact, pqLongOption] },
    fourMiB,
  );
  assert.equal(guardedMixed.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(guardedMixed.detail), 'utf8') <= fourMiB);
  assert.equal(guardedMixed.detail.pendingQuestions?.length, 1);
  const kept = guardedMixed.detail.pendingQuestions![0]!;
  assert.equal(kept.key, pq20Compact.key);
  assert.equal(kept.questions.length, 20, 'all 20 required questions must be preserved intact');
  assert.ok(guardedMixed.detail.truncated?.truncatedFields?.includes('pendingQuestions'));

  // Verify the kept PendingQuestion remains 100% submittable against validateQuestionResponse!
  const answers: Record<string, string[]> = {};
  for (const q of kept.questions) {
    answers[q.id] = [q.options![0]!.value];
  }
  const validated = validateQuestionResponse(pq20Compact, {
    key: kept.key,
    action: 'submit',
    answers,
  });
  assert.equal(validated.key, pq20Compact.key);
});

test('[R4-8] 14 MiB attach state + 3 MiB event (<= 4 MiB page budget) defers to standard pagination instead of rejecting paginated-only client with broker_version', () => {
  const epoch = 'epoch-r4-8-first-frame-paging';
  const maxFrameBytes = 16 * 1024 * 1024;
  const replayBatchBytes = 4 * 1024 * 1024;

  // Construct ~14 MiB of real settledOperations state so first-frame remaining space (~2 MiB) < 3 MiB event.
  const payload50KiB = 'S'.repeat(50 * 1024);
  const largeStateOps: BrokerOperationRecord[] = Array.from({ length: 280 }, (_, i) => ({
    requestId: `op-r4-8-${String(i).padStart(4, '0')}`,
    state: 'failed',
    error: { code: 'send_failed', message: payload50KiB, status: 500 },
  }));
  const stateProbeBytes = measureBrokerResponseFrameBytes({
    epoch,
    brokerVersion: 'test-r4',
    capabilities: { cancelCall: true, paginatedReplay: true, chunkedReplay: true },
    bindings: [],
    bindingMutations: [],
    activeOperations: [],
    settledOperations: largeStateOps,
    replayEvents: [],
    pendingUpgrade: false,
    reloadRecommended: false,
  });
  assert.ok(
    stateProbeBytes > 13.5 * 1024 * 1024 && stateProbeBytes < 14.5 * 1024 * 1024,
    `expected ~14 MiB attach state, got ${(stateProbeBytes / (1024 * 1024)).toFixed(2)} MiB`,
  );

  // Test both in-memory AND disk-spilled 3 MiB first event.
  const dir = mkdtempSync(join(tmpdir(), 'pier-r4-8-'));
  const text3MiB = 'M'.repeat(3 * 1024 * 1024);
  const buf = eventBuffer({
    spoolDir: join(dir, 'spool'),
    maxMemoryFrames: 4,
    maxMemoryBytes: 512 * 1024,
    spillBatchFrames: 2,
  });
  try {
    buf.push({
      type: 'stream_update',
      epoch,
      seq: 1,
      durableSeq: 1,
      session: { id: 'codex.0123456789abcdef01234567.r48', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-3m',
      update: { type: 'start', messageId: 'm-3m', text: text3MiB },
    });
    buf.push({
      type: 'stream_update',
      epoch,
      seq: 2,
      durableSeq: 2,
      session: { id: 'codex.0123456789abcdef01234567.r48', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-small',
      update: { type: 'start', messageId: 'm-small', text: 'tail-event' },
    });

    // 1. Paginated-only client (supportsPaginatedReplay=true, supportsChunkedReplay=false) MUST NOT be rejected!
    const attachOutcome = buildBoundedBrokerAttach({
      epoch,
      brokerVersion: 'test-r4',
      bindings: [],
      runtimeFailures: [],
      bindingMutations: [],
      activeOperations: [],
      settledOperations: largeStateOps,
      releasedOperations: [],
      events: buf,
      supportsPaginatedReplay: true,
      supportsChunkedReplay: false,
      maxFrameBytes,
      replayBatchBytes,
      pendingUpgrade: false,
      reloadRecommended: false,
    });
    assert.equal(
      attachOutcome.ok,
      true,
      'paginated-only client must NOT be rejected with broker_version when 3 MiB event fits standard 4 MiB page',
    );
    if (attachOutcome.ok) {
      assert.ok(measureBrokerResponseFrameBytes(attachOutcome.attachment) <= maxFrameBytes);
      assert.deepEqual(attachOutcome.attachment.replayEvents, []);
      assert.equal(attachOutcome.attachment.replayChunk, undefined);
      assert.equal(attachOutcome.attachment.replayHasMore, true);
      assert.equal(attachOutcome.attachment.replayNextAfterSeq, 0);
      assert.equal(attachOutcome.replayInProgress, true);

      // 2. Subsequent standard pagination seamlessly reads the 3 MiB event and trailing event.
      const collected: BrokerEventEnvelope[] = [];
      let cursor = attachOutcome.attachment.replayNextAfterSeq ?? 0;
      let hasMore = Boolean(attachOutcome.attachment.replayHasMore);
      while (hasMore) {
        const page = buildBoundedBrokerReplayPage({
          epoch,
          afterSeq: cursor,
          events: buf,
          supportsChunkedReplay: false,
          maxFrameBytes,
          replayBatchBytes,
        });
        assert.equal(page.result.replayChunk, undefined);
        assert.ok(measureBrokerResponseFrameBytes(page.result) <= maxFrameBytes);
        collected.push(...page.result.events);
        hasMore = page.result.hasMore;
        cursor = page.result.nextAfterSeq ?? page.result.events.at(-1)?.seq ?? cursor;
      }
      assert.deepEqual(
        collected.map((e) => e.seq),
        [1, 2],
      );
      assert.equal(
        collected[0]?.type === 'stream_update' && collected[0].update.type === 'start'
          ? collected[0].update.text?.length
          : 0,
        text3MiB.length,
        '3 MiB event payload must arrive completely via standard pagination',
      );
    }

    // 3. Control: an event truly exceeding the 4 MiB standalone page budget (5 MiB) MUST still reject paginated-only clients!
    const oversizedBuf = eventBuffer();
    try {
      oversizedBuf.push({
        type: 'stream_update',
        epoch,
        seq: 1,
        durableSeq: 1,
        session: { id: 'codex.0123456789abcdef01234567.r48big', agent: 'codex', cwd: '/tmp/work' },
        request: 'req-5m',
        update: { type: 'start', messageId: 'm-5m', text: 'B'.repeat(5 * 1024 * 1024) },
      });
      const rejectedTight = buildBoundedBrokerAttach({
        epoch,
        brokerVersion: 'test-r4',
        bindings: [],
        runtimeFailures: [],
        bindingMutations: [],
        activeOperations: [],
        settledOperations: largeStateOps,
        releasedOperations: [],
        events: oversizedBuf,
        supportsPaginatedReplay: true,
        supportsChunkedReplay: false,
        maxFrameBytes,
        replayBatchBytes,
        pendingUpgrade: false,
        reloadRecommended: false,
      });
      assert.equal(rejectedTight.ok, false);
      if (!rejectedTight.ok) {
        assert.equal(rejectedTight.error.code, 'broker_version');
        assert.equal(rejectedTight.error.status, 409);
      }
      assert.throws(
        () =>
          buildBoundedBrokerReplayPage({
            epoch,
            afterSeq: 0,
            events: oversizedBuf,
            supportsChunkedReplay: false,
            maxFrameBytes,
            replayBatchBytes,
          }),
        (err: unknown) =>
          err instanceof PierError && err.code === 'broker_version' && err.status === 409,
      );
    } finally {
      oversizedBuf.close();
    }
  } finally {
    buf.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('[R4-9] partially ACKed disk segment skips ACKed seq 1 by index and performs zero read/buffer-alloc/JSON.parse on over-budget huge seq 3', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-r4-9-'));
  const spoolDir = join(dir, 'spool');
  const epoch = 'epoch-r4-9-indexed-spool';
  let totalDiskBytesRead = 0;
  const spoolReads: Array<{ path: string; bytesRead: number }> = [];

  const buf = eventBuffer({
    spoolDir,
    maxMemoryFrames: 4,
    maxMemoryBytes: 512 * 1024,
    spillBatchFrames: 4,
    onSpoolRead: (info) => {
      totalDiskBytesRead += info.bytesRead;
      spoolReads.push(info);
    },
  });

  const hugeText6MiB = 'H'.repeat(6 * 1024 * 1024);
  try {
    // Push seq 1 (small durable with multi-byte UTF-8 to verify byte-exact offset indexing), seq 2 (expendable delta -> will be evicted), seq 3 (6 MiB durable).
    buf.push({
      type: 'stream_update',
      epoch,
      seq: 1,
      durableSeq: 1,
      session: { id: 'codex.0123456789abcdef01234567.r49', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-1',
      update: { type: 'start', messageId: 'm-1', text: '已确认事件-中文偏移校验-🚀' },
    });
    buf.push({
      type: 'stream_update',
      epoch,
      seq: 2,
      session: { id: 'codex.0123456789abcdef01234567.r49', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-2-delta',
      update: { type: 'delta', messageId: 'm-1', text: 'd'.repeat(128 * 1024) },
    });
    buf.push({
      type: 'stream_update',
      epoch,
      seq: 3,
      durableSeq: 3,
      session: { id: 'codex.0123456789abcdef01234567.r49', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-3-huge',
      update: { type: 'start', messageId: 'm-3', text: hugeText6MiB },
    });

    // Confirm seq 2 was evicted and [seq 1, seq 3] spilled into ONE single segment file.
    assert.equal(buf.spilledFrames(), 2);
    const segmentFiles = readdirSync(spoolDir);
    assert.equal(segmentFiles.length, 1, 'seq 1 and seq 3 must share one single spool segment');
    assert.match(segmentFiles[0]!, /-1-3\.ndjson$/);

    // Cumulative ACK = 2 (the evicted delta's seq): segment [1..3] is partially ACKed and stays on disk.
    buf.acknowledge(2);
    assert.equal(buf.spilledFrames(), 2);

    const runWithSpies = <T>(fn: () => T) => {
      totalDiskBytesRead = 0;
      spoolReads.length = 0;
      let jsonParseCalls = 0;
      const allocSizes: number[] = [];
      let concatCalls = 0;
      const origParse = JSON.parse;
      const origAllocUnsafe = Buffer.allocUnsafe;
      const origAlloc = Buffer.alloc;
      const origConcat = Buffer.concat;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        jsonParseCalls += 1;
        return origParse(...args);
      }) as typeof JSON.parse;
      Buffer.allocUnsafe = ((size: number) => {
        allocSizes.push(size);
        return origAllocUnsafe(size);
      }) as typeof Buffer.allocUnsafe;
      Buffer.alloc = ((
        size: number,
        fill?: string | Buffer | number,
        encoding?: BufferEncoding,
      ) => {
        allocSizes.push(size);
        return origAlloc(size, fill, encoding);
      }) as typeof Buffer.alloc;
      Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
        concatCalls += 1;
        return origConcat(list, totalLength);
      }) as typeof Buffer.concat;
      try {
        const result = fn();
        return {
          result,
          bytesRead: totalDiskBytesRead,
          readOps: spoolReads.length,
          jsonParseCalls,
          allocSizes,
          maxAlloc: allocSizes.reduce((m, s) => Math.max(m, s), 0),
          concatCalls,
        };
      } finally {
        JSON.parse = origParse;
        Buffer.allocUnsafe = origAllocUnsafe;
        Buffer.alloc = origAlloc;
        Buffer.concat = origConcat;
      }
    };

    const budget1MiB = 1 * 1024 * 1024;

    // 1. readEventsUpToBytes(0, 1 MiB): MUST skip seq 1 and reject over-budget seq 3 with ZERO read/alloc/parse!
    const boundedRun = runWithSpies(() => buf.readEventsUpToBytes(0, budget1MiB));
    assert.equal(boundedRun.result.exceeded, true);
    assert.equal(boundedRun.result.events.length, 0);
    assert.ok(boundedRun.result.bytes > 6 * 1024 * 1024);
    assert.equal(
      boundedRun.bytesRead,
      0,
      'zero disk bytes may be read for ACKed seq 1 or over-budget seq 3',
    );
    assert.equal(
      boundedRun.jsonParseCalls,
      0,
      'JSON.parse must NEVER execute on over-budget seq 3',
    );
    assert.equal(
      boundedRun.allocSizes.length,
      0,
      'no body buffer may be allocated for over-budget seq 3',
    );
    assert.equal(boundedRun.concatCalls, 0);

    // 2. replayPage with tight 1 MiB first-frame budget & 8 MiB standalone page budget -> deferred with ZERO read/alloc/parse!
    const deferRun = runWithSpies(() =>
      buf.replayPage({ afterSeq: 0, maxBytes: budget1MiB, chunkMaxBytes: 8 * 1024 * 1024 }),
    );
    assert.deepEqual(deferRun.result.events, []);
    assert.equal(deferRun.result.replayChunk, undefined);
    assert.equal(deferRun.result.hasMore, true);
    assert.equal(deferRun.result.nextAfterSeq, 2);
    assert.equal(deferRun.bytesRead, 0);
    assert.equal(deferRun.jsonParseCalls, 0);
    assert.equal(deferRun.allocSizes.length, 0);

    // 3. Controlled chunk path (1 MiB chunkMaxBytes): streams bounded slices of seq 3 directly from disk (no 6 MiB alloc, no JSON.parse, skips seq 1)!
    const chunk0Run = runWithSpies(() =>
      buf.replayPage({ afterSeq: 0, maxBytes: budget1MiB, chunkMaxBytes: budget1MiB }),
    );
    assert.equal(chunk0Run.result.replayChunk?.seq, 3);
    assert.equal(chunk0Run.result.replayChunk?.chunkIndex, 0);
    assert.ok((chunk0Run.result.replayChunk?.totalChunks ?? 0) > 1);
    assert.ok(
      chunk0Run.bytesRead > 0 && chunk0Run.bytesRead <= budget1MiB,
      `chunk 0 must read strictly bounded slice <= 1 MiB, read ${chunk0Run.bytesRead} B`,
    );
    assert.ok(
      chunk0Run.maxAlloc <= budget1MiB,
      `chunk 0 must NOT allocate full 6 MiB body buffer, maxAlloc=${chunk0Run.maxAlloc} B`,
    );
    assert.equal(chunk0Run.jsonParseCalls, 0, 'chunk slicing must not JSON.parse the 6 MiB body');

    // Reassemble all chunks of seq 3 to verify exact byte-for-byte integrity with BrokerChunkAssembler.
    const assembler = new BrokerChunkAssembler();
    assembler.reset(epoch);
    let assembled = assembler.push(chunk0Run.result.replayChunk!);
    let nextChunkIdx = chunk0Run.result.nextChunkIndex ?? 0;
    let nextAfter = chunk0Run.result.nextAfterSeq ?? 0;
    let nextChunkSeq = chunk0Run.result.nextChunkSeq;
    while (!assembled) {
      const nextPage = buf.replayPage({
        afterSeq: nextAfter,
        chunkSeq: nextChunkSeq,
        chunkIndex: nextChunkIdx,
        maxBytes: budget1MiB,
        chunkMaxBytes: budget1MiB,
      });
      assert.ok(nextPage.replayChunk);
      assembled = assembler.push(nextPage.replayChunk);
      nextChunkIdx = nextPage.nextChunkIndex ?? 0;
      nextAfter = nextPage.nextAfterSeq ?? nextAfter;
      nextChunkSeq = nextPage.nextChunkSeq;
    }
    assert.equal(assembled.seq, 3);
    assert.equal(
      assembled.type === 'stream_update' && assembled.update.type === 'start'
        ? assembled.update.text
        : '',
      hugeText6MiB,
    );
  } finally {
    buf.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Partially ACKed segment with [seq 1 (ACKed), seq 3 (small 200 B), seq 4 (huge 6 MiB)] (seq 2 evicted delta, ACK=2):
  //    MUST skip seq 1, read & parse ONLY small seq 3, and stop BEFORE reading/allocating/parsing huge seq 4!
  const dir2 = mkdtempSync(join(tmpdir(), 'pier-r4-9b-'));
  const spoolDir2 = join(dir2, 'spool');
  let readBytes2 = 0;
  const buf2 = eventBuffer({
    spoolDir: spoolDir2,
    maxMemoryFrames: 6,
    maxMemoryBytes: 512 * 1024,
    spillBatchFrames: 6,
    onSpoolRead: ({ bytesRead }) => {
      readBytes2 += bytesRead;
    },
  });
  try {
    buf2.push({
      type: 'stream_update',
      epoch,
      seq: 1,
      durableSeq: 1,
      session: { id: 'codex.0123456789abcdef01234567.r49b', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-b1',
      update: { type: 'start', messageId: 'mb-1', text: 'A'.repeat(20 * 1024) },
    });
    buf2.push({
      type: 'stream_update',
      epoch,
      seq: 2,
      session: { id: 'codex.0123456789abcdef01234567.r49b', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-b2-delta',
      update: { type: 'delta', messageId: 'mb-1', text: 'd'.repeat(128 * 1024) },
    });
    buf2.push({
      type: 'stream_update',
      epoch,
      seq: 3,
      durableSeq: 3,
      session: { id: 'codex.0123456789abcdef01234567.r49b', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-b3-small',
      update: { type: 'start', messageId: 'mb-3', text: 'small-unacked-3' },
    });
    buf2.push({
      type: 'stream_update',
      epoch,
      seq: 4,
      durableSeq: 4,
      session: { id: 'codex.0123456789abcdef01234567.r49b', agent: 'codex', cwd: '/tmp/work' },
      request: 'req-b4-huge',
      update: { type: 'start', messageId: 'mb-4', text: hugeText6MiB },
    });
    assert.equal(buf2.spilledFrames(), 3);
    assert.equal(readdirSync(spoolDir2).length, 1);
    buf2.acknowledge(2);

    readBytes2 = 0;
    let parseCount2 = 0;
    let maxAlloc2 = 0;
    const origParse = JSON.parse;
    const origAllocUnsafe = Buffer.allocUnsafe;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCount2 += 1;
      return origParse(...args);
    }) as typeof JSON.parse;
    Buffer.allocUnsafe = ((size: number) => {
      if (size > maxAlloc2) maxAlloc2 = size;
      return origAllocUnsafe(size);
    }) as typeof Buffer.allocUnsafe;
    try {
      const page = buf2.replayPage({
        afterSeq: 0,
        maxBytes: 1 * 1024 * 1024,
        chunkMaxBytes: 4 * 1024 * 1024,
      });
      assert.deepEqual(
        page.events.map((e) => e.seq),
        [3],
      );
      assert.equal(page.hasMore, true);
      assert.equal(page.nextAfterSeq, 3);
      assert.equal(
        parseCount2,
        1,
        'only small seq 3 may be parsed (never ACKed seq 1 or over-budget seq 4)',
      );
      assert.ok(
        readBytes2 > 0 && readBytes2 < 1024,
        `must skip 20 KiB seq 1 and 6 MiB seq 4 and read only ~200 B seq 3, actually read ${readBytes2} B`,
      );
      assert.ok(
        maxAlloc2 < 1024,
        `must not allocate 6 MiB buffer for seq 4, maxAlloc=${maxAlloc2} B`,
      );
    } finally {
      JSON.parse = origParse;
      Buffer.allocUnsafe = origAllocUnsafe;
    }
  } finally {
    buf2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});
