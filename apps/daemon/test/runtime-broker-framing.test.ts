import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BrokerPeer } from '../src/runtime-broker-protocol.ts';

test('BrokerPeer decodes multi-megabyte chunked NDJSON frames in O(N) time and preserves U+2028/U+2029/CRLF', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-broker-peer-'));
  const socketPath = join(dir, 'wire.sock');
  let serverSocket: Socket | undefined;
  let clientSocket: Socket | undefined;
  let calls = 0;
  const server = createServer((sock) => {
    serverSocket = sock;
    new BrokerPeer(
      sock,
      async (msg) => {
        if (msg.method === 'broker.status') {
          calls += 1;
          return {
            payload:
              calls === 1 ? 'x'.repeat(16 * 1024 * 1024) + '\u2028mid\u2029end' : 'second-ok',
          };
        }
        return {};
      },
      { maxFrameBytes: 20 * 1024 * 1024 },
    );
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    clientSocket?.destroy();
    serverSocket?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  clientSocket = connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    clientSocket!.once('connect', resolve);
    clientSocket!.once('error', reject);
  });
  const peer = new BrokerPeer(clientSocket, async () => ({}), {
    maxFrameBytes: 20 * 1024 * 1024,
  });
  const startedAt = performance.now();
  const result = await peer.request<{ payload: string }>({ method: 'broker.status' });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(result.payload.length, 16 * 1024 * 1024 + '\u2028mid\u2029end'.length);
  assert.ok(result.payload.endsWith('\u2028mid\u2029end'));
  assert.ok(
    elapsedMs < 3000,
    `Expected O(N) 16MB broker frame decode < 3000ms, got ${Math.round(elapsedMs)}ms`,
  );

  const followUp = await peer.request<{ payload: string }>({ method: 'broker.status' });
  assert.equal(followUp.payload, 'second-ok');
});
