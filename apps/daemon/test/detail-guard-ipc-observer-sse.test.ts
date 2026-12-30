import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import type { Detail, Message } from '@ai-pier/core';
import { guardUnboundedDetailResponse } from '../src/server/detail-guard.ts';
import { BrokerPeer } from '../src/runtime-broker-peer.ts';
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
});
