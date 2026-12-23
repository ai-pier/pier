import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as http2 from 'node:http2';
import { get } from 'node:https';
import { createRequire } from 'node:module';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { LanTlsManager } from '../apps/daemon/src/lan-tls.ts';

const host = '127.0.0.1';
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { WebSocket, WebSocketServer } = daemonRequire('ws');

async function listen(server: NetServer) {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function startProxy(t: TestContext) {
  const upstream = createServer();
  const targetPort = await listen(upstream);
  const reservation = createNetServer();
  const defaultPort = await listen(reservation);
  await reservation[Symbol.asyncDispose]();
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-lan-http2-'));
  const manager = new LanTlsManager({
    stateDir,
    defaultPort,
    getTargetPort: () => targetPort,
    detectIp: () => host,
  });
  t.after(async () => {
    await manager.close();
    upstream.closeAllConnections();
    await upstream[Symbol.asyncDispose]();
    await rm(stateDir, { recursive: true, force: true });
  });
  const { origin } = await manager.enable({ host });
  const ca = manager.caCertificate()?.certPem;
  assert.ok(origin && ca);
  return { upstream, origin, ca };
}

function nextRequest(upstream: Server) {
  return once(upstream, 'request') as Promise<[IncomingMessage, ServerResponse]>;
}

test('LAN h2 multiplexes SSE and isolates stream failures', { timeout: 20_000 }, async (t) => {
  const { upstream, origin, ca } = await startProxy(t);
  const session = http2.connect(origin, { ca });
  t.after(() => session.destroy());
  await once(session, 'connect');
  assert.equal(session.alpnProtocol, 'h2');

  const events = session.request({ ':path': '/api/events', 'last-event-id': '42' });
  const [subscription, feed] = await nextRequest(upstream);
  assert.equal(subscription.headers['last-event-id'], '42');
  feed.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
  feed.flushHeaders();
  const [sseHeaders] = await once(events, 'response');
  assert.equal(sseHeaders['content-type'], 'text/event-stream');
  feed.write('data: ready\n\n');
  assert.equal(String((await once(events, 'data'))[0]), 'data: ready\n\n');

  const post = session.request({
    ':method': 'POST',
    ':path': '/echo?q=1',
    ':authority': 'client.example.test:9443',
    te: 'trailers',
    'x-forwarded-host': 'spoofed.example.test',
    'x-forwarded-proto': 'http',
    'x-forwarded-for': '192.0.2.1',
  });
  post.end('payload');
  const [req, res] = await nextRequest(upstream);
  assert.equal(req.httpVersion, '1.1');
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/echo?q=1');
  assert.equal(req.headers.host, 'client.example.test:9443');
  assert.equal(req.headers.te, undefined);
  assert.equal(req.headers['x-forwarded-host'], new URL(origin).host);
  assert.equal(req.headers['x-forwarded-proto'], 'https');
  assert.equal(req.headers['x-forwarded-for'], `192.0.2.1, ${host}`);
  assert.equal(await text(req), 'payload');
  const hopHeaders = {
    connection: 'keep-alive, X-Local, x-SECOND',
    'x-local': 'private',
    'x-second': 'private',
    'keep-alive': 'timeout=60',
    'proxy-connection': 'keep-alive',
    'transfer-encoding': 'chunked',
    trailer: 'X-Checksum',
  };
  res.writeHead(201, { ...hopHeaders, 'set-cookie': ['a=1', 'b=2'] });
  res.end('created');
  const [headers] = await once(post, 'response');
  assert.equal(headers[':status'], 201);
  assert.deepEqual(headers['set-cookie'], ['a=1', 'b=2']);
  for (const name of Object.keys(hopHeaders)) {
    assert.equal(headers[name], undefined, name);
  }
  assert.equal(await text(post), 'created');

  const unavailable = session.request({ ':path': '/unavailable' });
  const [, refused] = await nextRequest(upstream);
  refused.destroy();
  assert.equal((await once(unavailable, 'response'))[0][':status'], 502);
  assert.equal(JSON.parse(await text(unavailable)).error.code, 'bad_gateway');

  const invalid = session.request({ ':path': '/invalid-status' });
  const [, nonstandard] = await nextRequest(upstream);
  nonstandard.writeHead(600).end();
  assert.equal((await once(invalid, 'response'))[0][':status'], 502);
  assert.equal(JSON.parse(await text(invalid)).error.code, 'bad_gateway');

  const interrupted = session.request({ ':path': '/interrupted' });
  const [, partial] = await nextRequest(upstream);
  partial.write('partial');
  assert.equal(String((await once(interrupted, 'data'))[0]), 'partial');
  partial.destroy();
  const [error] = await once(interrupted, 'error');
  assert.equal(error.code, 'ERR_HTTP2_STREAM_ERROR');
  assert.equal(interrupted.rstCode, http2.constants.NGHTTP2_INTERNAL_ERROR);

  feed.write('data: alive\n\n');
  assert.equal(String((await once(events, 'data'))[0]), 'data: alive\n\n');
  const released = once(feed, 'close');
  events.close(http2.constants.NGHTTP2_CANCEL);
  await released;
  assert.equal(feed.writableEnded, false);
  const followUp = session.request({ ':path': '/healthz' });
  const [, health] = await nextRequest(upstream);
  health.end('ok');
  assert.equal(await text(followUp), 'ok');
});

test('LAN falls back to HTTP/1.1 for SSE and WebSockets', { timeout: 20_000 }, async (t) => {
  const { upstream, origin, ca } = await startProxy(t);
  const tls = { ca, ALPNProtocols: ['http/1.1'] };
  const request = get(`${origin}/api/events`, { ...tls, agent: false });
  const [, feed] = await nextRequest(upstream);
  feed.writeHead(200, { 'content-type': 'text/event-stream' });
  feed.flushHeaders();
  const [events] = await once(request, 'response');
  assert.equal(events.socket.alpnProtocol, 'http/1.1');
  assert.equal(events.httpVersion, '1.1');
  feed.write('data: ready\n\n');
  assert.equal(String((await once(events, 'data'))[0]), 'data: ready\n\n');
  events.destroy();

  const sockets = new WebSocketServer({ server: upstream });
  t.after(() => sockets.close());
  for (const path of ['/api/device-link', '/api/device-stream', '/api/plugins/echo/ws?ticket=t']) {
    const client = new WebSocket(origin.replace(/^https:/, 'wss:') + path, {
      ...tls,
      headers: { 'x-pier-stream-ticket': 'test-ticket', 'x-forwarded-proto': 'http' },
    });
    const [[peer, req], [upgrade]] = await Promise.all([
      once(sockets, 'connection'),
      once(client, 'upgrade'),
      once(client, 'open'),
    ]);
    assert.equal(upgrade.statusCode, 101);
    assert.equal(req.url, path);
    assert.equal(req.headers['x-pier-stream-ticket'], 'test-ticket');
    assert.equal(req.headers['x-forwarded-proto'], 'https');
    const payload = Buffer.from([0, 1, 255]);
    client.send(payload);
    const [frame] = await once(peer, 'message');
    peer.send(frame);
    assert.deepEqual((await once(client, 'message'))[0], payload);
    client.close();
    await once(client, 'close');
  }
});
