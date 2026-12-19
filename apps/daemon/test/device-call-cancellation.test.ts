import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { CancellationTokenSource, type CancellationToken } from 'vscode-jsonrpc/node';
import { PierError } from '@ai-pier/core';
import { DeviceHub } from '../src/device-hub.ts';
import { DevicesStore } from '../src/devices-store.ts';
import { connection, rpcFailure } from '../src/device-rpc.ts';

const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await delay(10);
  assert.ok(predicate(), 'condition was not reached in time');
};

test('cancelling a request emits $/cancelRequest and converges locally', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      wss.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      wss.removeListener('error', onError);
      resolve();
    };
    wss.once('listening', onListening);
    wss.once('error', onError);
  });
  const address = wss.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');

  const serverSockets = new Set<WsSocket>();
  const requestIds: unknown[] = [];
  const cancellationParams: unknown[] = [];
  let serverTokenCancelled = false;

  wss.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
    // vscode-jsonrpc writes the Content-Length header and body as separate
    // chunks, so reassemble complete frames before parsing.
    let framed = Buffer.alloc(0);
    socket.on('message', (raw) => {
      const chunk = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw)
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
      framed = Buffer.concat([framed, chunk]);
      for (;;) {
        const headerEnd = framed.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const header = framed.subarray(0, headerEnd).toString('ascii');
        const lengthMatch = /Content-Length: (\d+)/i.exec(header);
        if (!lengthMatch) {
          framed = framed.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(lengthMatch[1]);
        const bodyStart = headerEnd + 4;
        if (framed.length < bodyStart + length) break;
        const body = framed.subarray(bodyStart, bodyStart + length).toString('utf8');
        framed = framed.subarray(bodyStart + length);
        const message = JSON.parse(body) as {
          method?: string;
          id?: unknown;
          params?: unknown;
        };
        if (message.method === 'hang') requestIds.push(message.id);
        if (message.method === '$/cancelRequest') cancellationParams.push(message.params);
      }
    });
    const serverRpc = connection(socket);
    serverRpc.onRequest('hang', (_params, token: CancellationToken) => {
      token.onCancellationRequested(() => {
        serverTokenCancelled = true;
      });
      return new Promise<void>(() => {});
    });
    serverRpc.listen();
  });

  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  try {
    await once(client, 'open');
    await waitFor(() => serverSockets.size === 1);
    const clientRpc = connection(client);
    clientRpc.listen();

    const cts = new CancellationTokenSource();
    const request = clientRpc.sendRequest('hang', { keep: true }, cts.token);
    await waitFor(() => requestIds.length === 1);

    cts.cancel();

    const error = await request.catch((caught: unknown) => caught);
    assert.equal(rpcFailure(error)?.code, 'rpc_cancelled');

    await waitFor(() => cancellationParams.length === 1);
    const cancelParam = cancellationParams[0] as { id?: unknown };
    assert.equal(typeof cancelParam.id, 'number');
    assert.equal(cancelParam.id, requestIds[0]);
    await waitFor(() => serverTokenCancelled);

    cts.dispose();
  } finally {
    client.terminate();
    for (const socket of serverSockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

interface FakeLink {
  ready: boolean;
  socket: { readyState: number; OPEN: number };
  rpc: {
    sendRequest: (method: string, params: object, token?: CancellationToken) => Promise<unknown>;
  };
}

async function withHub(run: (hub: DeviceHub, store: DevicesStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pier-hub-call-'));
  const store = new DevicesStore(dir, 'hub-call-test');
  const hub = new DeviceHub(store);
  try {
    await run(hub, store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function installLink(hub: DeviceHub, link: FakeLink): void {
  (hub as unknown as { links: Map<string, FakeLink> }).links.set('dev-b11', link);
}

test('DeviceHub.call times out, rejects typed, and cancels the RPC token', async () => {
  await withHub(async (hub) => {
    let issuedToken: CancellationToken | undefined;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (_method, _params, token) => {
          issuedToken = token;
          return new Promise<unknown>(() => {});
        },
      },
    };
    installLink(hub, link);

    await assert.rejects(
      hub.call('dev-b11', 'hang', {}, undefined, { timeoutMs: 40 }),
      (error: unknown) => error instanceof PierError && error.code === 'device_call_timeout',
    );
    assert.ok(issuedToken?.isCancellationRequested, 'timeout must cancel the in-flight request');
  });
});

test('DeviceHub.call propagates an external AbortSignal and cancels the RPC token', async () => {
  await withHub(async (hub) => {
    let issuedToken: CancellationToken | undefined;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (_method, _params, token) => {
          issuedToken = token;
          return new Promise<unknown>(() => {});
        },
      },
    };
    installLink(hub, link);

    const controller = new AbortController();
    const pending = hub.call('dev-b11', 'hang', {}, undefined, {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    // Let the async call reach sendRequest and attach its abort listener.
    await delay(5);
    controller.abort();
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof PierError && error.code === 'device_call_aborted',
    );
    assert.ok(issuedToken?.isCancellationRequested);

    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;
    link.rpc.sendRequest = () => {
      calls += 1;
      return Promise.resolve();
    };
    await assert.rejects(
      hub.call('dev-b11', 'hang', {}, undefined, { signal: preAborted.signal }),
      (error: unknown) => error instanceof PierError && error.code === 'device_call_aborted',
    );
    assert.equal(calls, 0, 'pre-aborted calls must not touch the link');
  });
});

test('DeviceHub.call returns the response on success and reports offline links', async () => {
  await withHub(async (hub) => {
    let issuedToken: CancellationToken | undefined;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (_method, _params, token) => {
          issuedToken = token;
          return Promise.resolve({ ok: true });
        },
      },
    };
    installLink(hub, link);
    const value = await hub.call<{ ok: boolean }>('dev-b11', 'ping', {}, undefined, {
      timeoutMs: 5000,
    });
    assert.deepEqual(value, { ok: true });
    assert.equal(
      issuedToken?.isCancellationRequested,
      false,
      'a completed call must not cancel its token',
    );

    await assert.rejects(
      hub.call('missing', 'ping', {}),
      (error: unknown) => error instanceof PierError && error.code === 'device_offline',
    );

    link.ready = false;
    await assert.rejects(
      hub.call('dev-b11', 'ping', {}),
      (error: unknown) => error instanceof PierError && error.code === 'device_offline',
    );
  });
});

test('write operation timeout after dispatch surfaces delivery_unknown, not a definite failure', async () => {
  await withHub(async (hub) => {
    let issuedToken: CancellationToken | undefined;
    let registered = 0;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (_method, _params, token) => {
          issuedToken = token;
          return new Promise<unknown>(() => {});
        },
      },
    };
    installLink(hub, link);

    const error = await hub
      .call(
        'dev-b11',
        'send',
        { text: 'hi' },
        () => {
          registered += 1;
        },
        { timeoutMs: 40 },
      )
      .catch((caught: unknown) => caught);

    assert.ok(error instanceof PierError);
    assert.equal((error as PierError).code, 'delivery_unknown');
    assert.equal((error as PierError).status, 502);
    assert.equal(registered, 1, 'the operation must be registered before dispatch');
    assert.ok(issuedToken?.isCancellationRequested, 'timeout still cancels the in-flight RPC');
  });
});

test('write operation abort after dispatch surfaces delivery_unknown and cancels', async () => {
  await withHub(async (hub) => {
    let issuedToken: CancellationToken | undefined;
    let registered = 0;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (_method, _params, token) => {
          issuedToken = token;
          return new Promise<unknown>(() => {});
        },
      },
    };
    installLink(hub, link);

    const controller = new AbortController();
    const pending = hub.call(
      'dev-b11',
      'send',
      { text: 'hi' },
      () => {
        registered += 1;
      },
      { timeoutMs: 30_000, signal: controller.signal },
    );
    await delay(5);
    controller.abort();
    const error = await pending.catch((caught: unknown) => caught);

    assert.ok(error instanceof PierError);
    assert.equal((error as PierError).code, 'delivery_unknown');
    assert.equal((error as PierError).status, 502);
    assert.equal(registered, 1);
    assert.ok(issuedToken?.isCancellationRequested);
  });
});

test('pre-aborted write call does not register the operation or touch the link', async () => {
  await withHub(async (hub) => {
    let sendCalls = 0;
    let registered = 0;
    const link: FakeLink = {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: () => {
          sendCalls += 1;
          return Promise.resolve();
        },
      },
    };
    installLink(hub, link);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      hub.call(
        'dev-b11',
        'send',
        {},
        () => {
          registered += 1;
        },
        { signal: controller.signal },
      ),
      (error: unknown) => error instanceof PierError && error.code === 'device_call_aborted',
    );
    assert.equal(registered, 0);
    assert.equal(sendCalls, 0);
  });
});

test('real hub call over a wire sends no $/cancelRequest on success or pre-abort', async () => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      wss.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      wss.removeListener('error', onError);
      resolve();
    };
    wss.once('listening', onListening);
    wss.once('error', onError);
  });
  const address = wss.address();
  if (!address || typeof address === 'string') throw new Error('expected tcp address');

  const serverSockets = new Set<WsSocket>();
  let cancelCount = 0;
  let requestCount = 0;
  wss.on('connection', (socket) => {
    serverSockets.add(socket);
    socket.on('close', () => serverSockets.delete(socket));
    let framed = Buffer.alloc(0);
    socket.on('message', (raw) => {
      const chunk = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw)
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
      framed = Buffer.concat([framed, chunk]);
      for (;;) {
        const headerEnd = framed.indexOf('\r\n\r\n');
        if (headerEnd < 0) break;
        const header = framed.subarray(0, headerEnd).toString('ascii');
        const lengthMatch = /Content-Length: (\d+)/i.exec(header);
        if (!lengthMatch) {
          framed = framed.subarray(headerEnd + 4);
          continue;
        }
        const length = Number(lengthMatch[1]);
        const bodyStart = headerEnd + 4;
        if (framed.length < bodyStart + length) break;
        const body = framed.subarray(bodyStart, bodyStart + length).toString('utf8');
        framed = framed.subarray(bodyStart + length);
        const message = JSON.parse(body) as { method?: string };
        if (message.method === 'ping') requestCount += 1;
        if (message.method === '$/cancelRequest') cancelCount += 1;
      }
    });
    const serverRpc = connection(socket);
    serverRpc.onRequest('ping', () => ({ pong: true }));
    serverRpc.listen();
  });

  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  const dir = await mkdtemp(join(tmpdir(), 'pier-hub-wire-'));
  const store = new DevicesStore(dir, 'hub-wire-test');
  const hub = new DeviceHub(store);
  try {
    await once(client, 'open');
    await waitFor(() => serverSockets.size === 1);
    const clientRpc = connection(client);
    clientRpc.listen();
    installLink(hub, {
      ready: true,
      socket: { readyState: WebSocket.OPEN, OPEN: WebSocket.OPEN },
      rpc: {
        sendRequest: (method, params, token) =>
          clientRpc.sendRequest(method, params, token as CancellationToken),
      },
    });

    const value = await hub.call<{ pong: boolean }>('dev-b11', 'ping', {}, undefined, {
      timeoutMs: 5000,
    });
    assert.deepEqual(value, { pong: true });
    await delay(20);
    assert.equal(requestCount, 1);
    assert.equal(cancelCount, 0, 'a successful call must not emit $/cancelRequest');

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      hub.call('dev-b11', 'ping', {}, undefined, { signal: preAborted.signal }),
      (error: unknown) => error instanceof PierError && error.code === 'device_call_aborted',
    );
    await delay(20);
    assert.equal(requestCount, 1, 'pre-aborted call must not send a request');
    assert.equal(cancelCount, 0, 'pre-aborted call must not emit $/cancelRequest');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
    client.terminate();
    for (const socket of serverSockets) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
