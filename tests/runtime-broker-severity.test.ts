import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import test from 'node:test';
import { PierError } from '../packages/core/src/index.ts';
import {
  BrokerPeer,
  deserializePierError,
  serializePierError,
  type BrokerCallResult,
} from '../apps/daemon/src/runtime-broker-protocol.ts';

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
