import assert from 'node:assert/strict';
import test from 'node:test';
import { eventBuffer } from '../apps/daemon/src/runtime-broker-server.ts';
import type { BrokerEventEnvelope } from '../apps/daemon/src/runtime-broker-protocol.ts';

function delta(seq: number, text = `d${seq}`): BrokerEventEnvelope {
  // The buffer only reads seq/type and the update classification; cast the
  // minimal shape because the full session/update unions are irrelevant here.
  return {
    epoch: 'test-epoch',
    seq,
    type: 'stream_update',
    session: { id: 's', cwd: '/', agent: 'codex' },
    request: 'req',
    update: { type: 'delta', text },
  } as unknown as BrokerEventEnvelope;
}

function durable(seq: number): BrokerEventEnvelope {
  return {
    epoch: 'test-epoch',
    seq,
    type: 'stream_update',
    session: { id: 's', cwd: '/', agent: 'codex' },
    request: 'req',
    update: { type: 'progress', text: 'p' },
  } as unknown as BrokerEventEnvelope;
}

test('eventBuffer preserves order and acknowledge removes the durable prefix', () => {
  const buffer = eventBuffer();
  buffer.push(delta(1));
  buffer.push(delta(2));
  buffer.push(durable(3));
  assert.deepEqual(
    buffer.replay().map((e) => e.seq),
    [1, 2, 3],
  );
  assert.equal(buffer.durableCount(), 1);

  buffer.acknowledge(2);
  assert.deepEqual(
    buffer.replay().map((e) => e.seq),
    [3],
  );
  assert.equal(buffer.durableCount(), 1);
});

test('eventBuffer evicts oldest expendable deltas past the frame bound', () => {
  const buffer = eventBuffer();
  const total = 8005;
  for (let seq = 1; seq <= total; seq += 1) buffer.push(delta(seq));
  const frames = buffer.replay();
  assert.equal(frames.length, 8000, 'expendable backlog stays at the frame cap');
  assert.equal(frames[0]!.seq, 6, 'oldest five deltas were evicted first');
  assert.equal(frames[frames.length - 1]!.seq, total);
  assert.equal(buffer.durableCount(), 0);
});

test('eventBuffer never evicts durable frames; ACK reclaims them', () => {
  const buffer = eventBuffer();
  for (let seq = 1; seq <= 8001; seq += 1) buffer.push(durable(seq));
  // Lifecycle/receipt frames are not expendable, so the cap cannot drop them.
  assert.equal(buffer.replay().length, 8001);
  assert.equal(buffer.durableCount(), 8001);
  buffer.acknowledge(8001);
  assert.equal(buffer.replay().length, 0);
  assert.equal(buffer.durableCount(), 0);
});

test('eventBuffer byte bound evicts the oldest oversized deltas', () => {
  const buffer = eventBuffer();
  buffer.push(delta(1, 'small'));
  // A single delta larger than the 32 MiB byte budget must not pin the buffer.
  buffer.push(delta(2, 'x'.repeat(34 * 1024 * 1024)));
  const frames = buffer.replay();
  assert.ok(frames.length <= 1, 'at least the oversized frame is reclaimed');
  assert.ok(
    !frames.some((e) => e.seq === 1),
    'the older small frame is evicted before the oversized tail',
  );
});
