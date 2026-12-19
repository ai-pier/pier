import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PierDeviceStream } from '@ai-pier/core/plugin';
import { createLocalMemoryStreamPair } from '../src/device-stream.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

interface QueueBudgetView {
  pendingInboundBytes: number;
  pendingDataBytes: number;
  pendingControlBytes: number;
}

function budgetOf(stream: PierDeviceStream): QueueBudgetView {
  return stream as unknown as QueueBudgetView;
}

test('a queued control frame cannot head-of-line-block data drained later', async () => {
  const pair = createLocalMemoryStreamPair({
    deviceId: 'dev-queue',
    pluginId: 'plug-queue',
    streamType: 'io',
    idleTimeoutMs: 0,
  });
  try {
    // Both frames arrive before any listener is attached: the control frame has
    // no control consumer and would sit at the head of a single FIFO.
    pair.hubStream.sendControl({ type: 'ready' });
    pair.hubStream.send('data-after-control');
    await tick();
    await tick();

    const data: string[] = [];
    pair.nodeStream.onData((chunk) => {
      if (typeof chunk === 'string') data.push(chunk);
    });
    await tick();
    await tick();
    assert.deepEqual(data, ['data-after-control']);

    // The control frame is still buffered for its own consumer, not dropped.
    const controls: string[] = [];
    pair.nodeStream.onControl((message) => controls.push(message.type));
    await tick();
    await tick();
    assert.deepEqual(controls, ['ready']);
  } finally {
    pair.hubStream.close();
    pair.nodeStream.close();
  }
});

test('data is delivered immediately when only onData is subscribed', async () => {
  const pair = createLocalMemoryStreamPair({
    deviceId: 'dev-queue',
    pluginId: 'plug-queue',
    streamType: 'io',
    idleTimeoutMs: 0,
  });
  try {
    const data: string[] = [];
    pair.nodeStream.onData((chunk) => {
      if (typeof chunk === 'string') data.push(chunk);
    });

    pair.hubStream.sendControl({ type: 'ping' });
    pair.hubStream.send('first');
    pair.hubStream.send('second');
    await delay(20);

    assert.deepEqual(data, ['first', 'second']);
  } finally {
    pair.hubStream.close();
    pair.nodeStream.close();
  }
});

test('data and control queues share one strictly bounded inbound byte budget', async () => {
  const maxBufferedBytes = 4096;
  const pair = createLocalMemoryStreamPair({
    deviceId: 'dev-budget',
    pluginId: 'plug-budget',
    streamType: 'io',
    maxBufferedBytes,
    idleTimeoutMs: 0,
  });
  try {
    const frame = 'x'.repeat(1000);
    for (let i = 0; i < 60; i += 1) {
      if (i % 2 === 0) pair.hubStream.sendControl({ type: 'flow', payload: { i } });
      else pair.hubStream.send(frame);
    }
    await delay(20);

    const budget = budgetOf(pair.nodeStream);
    assert.ok(budget.pendingInboundBytes > 0, 'expected frames buffered inbound');
    assert.equal(
      budget.pendingInboundBytes,
      budget.pendingDataBytes + budget.pendingControlBytes,
      'total budget must equal the sum of both queue counters',
    );
    // The peer flush gate stops once the shared total reaches the high-water
    // mark; at most one oversized frame can overshoot it.
    assert.ok(
      budget.pendingInboundBytes <= maxBufferedBytes + frame.length + 128,
      `inbound budget grew unbounded: ${budget.pendingInboundBytes}`,
    );
    assert.equal(pair.hubStream.backpressured, true);
  } finally {
    pair.hubStream.close();
    pair.nodeStream.close();
  }
});

test('draining data releases the shared budget and resumes the sender', async () => {
  const pair = createLocalMemoryStreamPair({
    deviceId: 'dev-drain',
    pluginId: 'plug-drain',
    streamType: 'io',
    maxBufferedBytes: 4096,
    idleTimeoutMs: 0,
  });
  try {
    const frame = 'y'.repeat(1000);
    for (let i = 0; i < 40; i += 1) pair.hubStream.send(frame);
    await delay(20);
    const before = budgetOf(pair.nodeStream).pendingInboundBytes;
    assert.ok(before > 0);

    const received: number[] = [];
    pair.nodeStream.onData(() => received.push(1));
    await delay(30);

    assert.ok(received.length >= 5, `expected buffered frames to drain, got ${received.length}`);
    // Once consumers drain below low water the peer keeps flushing; the queue
    // must not retain the whole burst.
    const after = budgetOf(pair.nodeStream).pendingInboundBytes;
    assert.ok(after < before, `budget should shrink after drain: ${before} -> ${after}`);
  } finally {
    pair.hubStream.close();
    pair.nodeStream.close();
  }
});
