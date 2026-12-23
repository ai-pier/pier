import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PierError } from '../packages/core/src/index.ts';
import type {
  PierDeviceStream,
  PierPlugin,
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PluginWebSocketHandle,
} from '../packages/core/src/plugin.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { connection } from '../apps/daemon/src/device-wire.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { editorRawValue } from './fixtures/editor.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => WsSocketLike;

interface WsSocketLike {
  readyState: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
}

const cliPath = resolve('apps/daemon/src/cli.ts');
const tinyPngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN49fo/AAWXAtVD+Hx3AAAAAElFTkSuQmCC';

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

async function spawnPierServe(
  t: TestContext,
  options: {
    stateDir: string;
    port: number;
    env?: Record<string, string>;
  },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliPath, 'serve'], {
    env: {
      ...process.env,
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
      PIER_HOST: '127.0.0.1',
      ...(options.env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopChild(child);
  });
  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-1500)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `pier serve ready on ${baseUrl}`,
    20_000,
  );
  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();
  return { child, baseUrl, token };
}

function connectWsExpectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number }> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected HTTP rejection for ${url}, but WebSocket upgraded (101)`));
    });
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      res.resume();
      ws.terminate();
      resolveStatus({ status: res.statusCode ?? 0 });
    });
    ws.once('error', () => {
      /* unexpected-response already handles rejection status */
    });
  });
}

function connectWsOpen(url: string, headers?: Record<string, string>): Promise<WsSocketLike> {
  return new Promise((resolveWs, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => resolveWs(ws));
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      reject(new Error(`Unexpected HTTP status ${code} for ${url}`));
    });
    ws.once('error', reject);
  });
}

/** Write a standalone ESM plugin file that implements node() RPC + duplex stream handlers. */
async function writeNodeRelayPluginModule(filePath: string) {
  await writeFile(
    filePath,
    `
import { createHash } from 'node:crypto';

export default {
  protocolVersion: 1,
  id: 'relay',
  name: 'Generic Relay',
  version: '1.2.3',
  node(host) {
    host.registerMethod('echo', async (params, ctx) => {
      const localCheck = await host.inspectLocalPath(host.stateDir);
      return {
        deviceId: ctx.deviceId,
        deviceName: host.deviceName,
        pluginId: ctx.pluginId,
        callerPluginId: ctx.callerPluginId,
        configTag: host.config.tag ?? null,
        stateExists: localCheck.exists && localCheck.isDirectory,
        resolvedSubpath: host.resolveLocalPath('sub/item', host.stateDir),
        echoed: params ?? null,
      };
    });

    host.registerMethod('pathEscape', () => {
      return host.resolveLocalPath('../../outside', host.stateDir);
    });

    host.registerStreamHandler('pipe', (stream, ctx) => {
      const mode = typeof ctx.params.mode === 'string' ? ctx.params.mode : 'echo';
      if (mode === 'sink') {
        const hash = createHash('sha256');
        let receivedBytes = 0;
        let frameCount = 0;
        const pauseAfterBytes =
          typeof ctx.params.pauseAfterBytes === 'number' ? ctx.params.pauseAfterBytes : 0;
        const pauseMs = typeof ctx.params.pauseMs === 'number' ? ctx.params.pauseMs : 0;
        let pausedOnce = false;

        stream.onData((data) => {
          const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
          hash.update(buf);
          receivedBytes += buf.byteLength;
          frameCount++;
          if (pauseAfterBytes > 0 && !pausedOnce && receivedBytes >= pauseAfterBytes) {
            pausedOnce = true;
            stream.pause();
            setTimeout(() => {
              if (!stream.closed) stream.resume();
            }, pauseMs || 120);
          }
        });
        stream.onControl((msg) => {
          if (msg.type === 'finish') {
            stream.sendControl({
              type: 'stats',
              payload: {
                receivedBytes,
                frameCount,
                sha256: hash.digest('hex'),
                deviceId: ctx.deviceId,
              },
            });
          } else if (msg.type === 'pause-now') {
            stream.pause();
          } else if (msg.type === 'resume-now') {
            stream.resume();
          }
        });
        return;
      }

      // Default duplex echo mode for binary, text, and control frames.
      stream.onData((data) => {
        if (typeof data === 'string') {
          stream.send('echo:' + data);
        } else {
          const prefix = Buffer.from('BIN:');
          const merged = new Uint8Array(prefix.byteLength + data.byteLength);
          merged.set(prefix, 0);
          merged.set(data, prefix.byteLength);
          stream.send(merged);
        }
      });
      stream.onControl((msg) => {
        stream.sendControl({
          type: 'control-ack',
          payload: {
            receivedType: msg.type,
            receivedPayload: msg.payload ?? null,
            deviceId: ctx.deviceId,
          },
        });
      });
    });
  },
};
`,
  );
}

/** Connect a simulated legacy DeviceNode that does NOT announce `plugins` or `capabilities`. */
async function connectLegacySimulatedNode(
  t: TestContext,
  hubOriginUrl: string,
  pairCode: string,
): Promise<{ deviceId: string; close(): void }> {
  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('base64url');
  const pairRes = await fetch(hubOriginUrl + '/api/device-pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: pairCode,
      deviceId,
      name: 'Legacy Node v0.10',
      token: deviceToken,
    }),
  });
  assert.equal(pairRes.status, 200);
  const { hubId } = (await pairRes.json()) as { hubId: string };

  const wsUrl = hubOriginUrl.replace(/^http/, 'ws') + '/api/device-link';
  let rpc: ReturnType<typeof connection> | undefined;
  let readyResolve!: () => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
    readyResolve = resolveReady;
    readyReject = rejectReady;
  });

  const socket = new WsClient(wsUrl, {
    headers: {
      Authorization: 'Bearer ' + deviceToken,
      'X-Pier-Device': deviceId,
    },
  });
  socket.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
    const code = res.statusCode ?? 0;
    res.resume();
    socket.terminate();
    readyReject(new Error(`Legacy node unexpected HTTP ${code}`));
  });
  socket.once('error', (err: Error) => readyReject(err));
  socket.once('open', () => {
    rpc = connection(socket as never);
    rpc.onRequest('identity', async () => ({
      deviceId,
      hubId,
      version: 1,
      platform: 'linux/x64',
      nodeVersion: 'v22.0.0',
      historyWindows: true,
      // Intentionally omit `plugins` and `capabilities` to mimic legacy DeviceNode.
    }));
    rpc.onRequest('list', async () => ({ sessions: [], issues: [] }));
    rpc.onNotification('ready', () => readyResolve());
    rpc.listen();
  });

  const close = () => {
    rpc?.dispose();
    socket.terminate();
  };
  t.after(close);
  await Promise.race([
    readyPromise,
    delay(5_000).then(() => {
      throw new Error('Legacy node failed to reach ready state');
    }),
  ]);
  return { deviceId, close };
}

test(
  'dual-process federated plugin RPC, legacy node compatibility, outbound device streams, WS security gates, 512 KiB backpressure & 0-leak teardown',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-xdev-stream-'));
    const hubStateDir = join(workDir, 'hub-state');
    const nodeStateDir = join(workDir, 'node-state');
    const pluginModulePath = join(workDir, 'relay-plugin.mjs');
    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeStateDir, { recursive: true, mode: 0o700 });
    await writeNodeRelayPluginModule(pluginModulePath);
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // Load the exact same node() hook for the Hub so Hub & remote Node run 100% isomorphic node() code.
    const relayModule = (await import(pluginModulePath)).default as PierPlugin;

    let hubPluginHost!: PierPluginServerHost;
    let wsHandle!: PluginWebSocketHandle;
    const wsCloseEvents: Array<{ code?: number; reason?: string; revoked: boolean }> = [];

    const hubRelayPlugin: PierPlugin = {
      ...relayModule,
      server(host) {
        hubPluginHost = host;
        wsHandle = host.registerWebSocket(
          'ws',
          (conn) => {
            const sock = conn.socket as WsSocketLike;
            conn.onClose((info) => {
              wsCloseEvents.push(info);
            });
            sock.on('message', (raw: Buffer | string) => {
              const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
              sock.send(
                JSON.stringify({
                  echo: text,
                  principal: conn.principal,
                  deviceId: conn.deviceId ?? null,
                  meta: conn.ticket?.metadata ?? null,
                }),
              );
            });
          },
          { allowUserPrincipals: true },
        );
        host.registerRoutes(
          (rawApi) => {
            const api = rawApi as {
              get(path: string, handler: (req: unknown) => Promise<unknown>): void;
              post<TBody>(path: string, handler: (req: { body: TBody }) => Promise<unknown>): void;
            };
            api.get('/relay/devices', async (req) => host.listDevices({ request: req }));
            api.post<{
              deviceId: string;
              pluginId?: string;
              method?: string;
              params?: unknown;
            }>('/relay/echo', async (req) =>
              host.callDevicePlugin(
                req.body.deviceId,
                req.body.pluginId ?? 'relay',
                req.body.method ?? 'echo',
                req.body.params,
                { request: req },
              ),
            );
            api.post<{
              deviceId?: string;
              resource?: { type: string; id: string; ownerId?: string };
              metadata?: Record<string, unknown>;
              ttlMs?: number;
            }>('/relay/ws-ticket', async (req) =>
              host.issueStreamTicket({
                request: req,
                ...(req.body?.deviceId && { deviceId: req.body.deviceId }),
                ...(req.body?.resource && { resource: req.body.resource }),
                ...(req.body?.metadata && { metadata: req.body.metadata }),
                ...(req.body?.ttlMs && { ttlMs: req.body.ttlMs }),
              }),
            );
          },
          { allowUserPrincipals: true },
        );
      },
    };

    // Second plugin used to verify cross-plugin ownership isolation (plugin B cannot invoke plugin A).
    let observerHost!: PierPluginServerHost;
    const observerPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'observer',
      name: 'Observer',
      version: '1.0.0',
      server(host) {
        observerHost = host;
      },
    };

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Test Hub',
      plugins: [hubRelayPlugin, observerPlugin],
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user.trim()) {
            return { id: user.trim(), role: 'user' as const };
          }
          return undefined;
        },
      },
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });

    // 1. Start a REAL second OS process running `pier serve` with PIER_PLUGINS pointing to relay-plugin.mjs,
    // and pair it as a remote DeviceNode owned by 'alice'.
    const nodePort = await freePort();
    // Persist plugin config in node's plugins.json to verify host.config propagation too.
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([{ id: 'relay', module: pluginModulePath, options: { tag: 'remote-cfg' } }]),
    );
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairAlice = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairAlice.code,
      name: 'Remote Linux Box',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 'remote child DeviceNode online');

    // 2. Connect a simulated legacy DeviceNode (no `plugins`, no `capabilities`).
    const legacyPair = await hub.issuePairCode({ ownerId: 'bob', origin: hubUrl });
    const legacyNode = await connectLegacySimulatedNode(t, hubUrl, legacyPair.code);
    await waitFor(() => hub.hub.online(legacyNode.deviceId), 'legacy node online');

    // 3. Verify listDevices() reports local Hub, remote DeviceNode plugins/capabilities, and legacy node cleanly.
    const adminDevices = await hubApi.requestJson<PierPluginDeviceInfo[]>('/api/relay/devices');
    const localInfo = adminDevices.find((d) => d.id === hub.hubId);
    const remoteInfo = adminDevices.find((d) => d.id === remoteDeviceId);
    const legacyInfo = adminDevices.find((d) => d.id === legacyNode.deviceId);
    assert.ok(localInfo?.local && localInfo.online);
    assert.equal(localInfo.plugins.length, 1);
    assert.deepEqual(localInfo.plugins[0], {
      id: 'relay',
      version: '1.2.3',
      methods: ['echo', 'pathEscape'],
      streams: ['pipe'],
    });
    assert.equal(localInfo.capabilities.pluginCall, true);
    assert.equal(localInfo.capabilities.deviceStream, true);

    assert.ok(remoteInfo && !remoteInfo.local && remoteInfo.online);
    assert.deepEqual(remoteInfo.plugins, [
      {
        id: 'relay',
        version: '1.2.3',
        methods: ['echo', 'pathEscape'],
        streams: ['pipe'],
      },
    ]);
    assert.equal(remoteInfo.capabilities.pluginCall, true);
    assert.equal(remoteInfo.capabilities.deviceStream, true);

    assert.ok(legacyInfo && !legacyInfo.local && legacyInfo.online);
    assert.deepEqual(legacyInfo.plugins, []);
    assert.equal(legacyInfo.capabilities.pluginCall, undefined);
    assert.equal(legacyInfo.capabilities.deviceStream, undefined);

    // 4. Verify 100% isomorphic callDevicePlugin on Hub vs remote child DeviceNode.
    const payload = { nested: { values: [1, 2, 3] }, label: 'isomorphic-check' };
    const localEcho = await hubApi.requestJson<{
      deviceId: string;
      pluginId: string;
      callerPluginId: string;
      stateExists: boolean;
      echoed: unknown;
    }>('/api/relay/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: hub.hubId, params: payload }),
    });
    const remoteEcho = await hubApi.requestJson<{
      deviceId: string;
      pluginId: string;
      callerPluginId: string;
      configTag: string | null;
      stateExists: boolean;
      echoed: unknown;
    }>('/api/relay/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: remoteDeviceId, params: payload }),
    });
    assert.equal(localEcho.deviceId, hub.hubId);
    assert.equal(localEcho.pluginId, 'relay');
    assert.equal(localEcho.callerPluginId, 'relay');
    assert.equal(localEcho.stateExists, true);
    assert.deepEqual(localEcho.echoed, payload);

    assert.equal(remoteEcho.deviceId, remoteDeviceId);
    assert.equal(remoteEcho.pluginId, 'relay');
    assert.equal(remoteEcho.callerPluginId, 'relay');
    assert.equal(remoteEcho.configTag, 'remote-cfg');
    assert.equal(remoteEcho.stateExists, true);
    assert.deepEqual(remoteEcho.echoed, payload);

    // Verify resolveLocalPath rejects path traversal outside rootDir.
    await assert.rejects(
      () => hubPluginHost.callDevicePlugin(remoteDeviceId, 'relay', 'pathEscape', undefined),
      (err: unknown) =>
        err instanceof PierError && err.code === 'path_outside_root' && err.status === 403,
    );

    // 5. Verify legacy node returns structured 501 error (never crashes) and remains online.
    await assert.rejects(
      () => hubPluginHost.callDevicePlugin(legacyNode.deviceId, 'relay', 'echo', {}),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'plugin_unavailable_on_device' &&
        err.status === 501,
    );
    await assert.rejects(
      () =>
        hubPluginHost.openDeviceStream(legacyNode.deviceId, {
          pluginId: 'relay',
          streamType: 'pipe',
        }),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'plugin_unavailable_on_device' &&
        err.status === 501,
    );
    assert.equal(hub.hub.online(legacyNode.deviceId), true);

    // 6. Verify strict pluginId ownership + multi-tenant isolation + external Share Token rejection.
    await assert.rejects(
      () => observerHost.callDevicePlugin(remoteDeviceId, 'relay', 'echo', {}),
      (err: unknown) =>
        err instanceof PierError && err.code === 'plugin_scope_denied' && err.status === 403,
    );
    await assert.rejects(
      () =>
        observerHost.openDeviceStream(remoteDeviceId, { pluginId: 'relay', streamType: 'pipe' }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'plugin_scope_denied' && err.status === 403,
    );

    // User 'alice' only sees her own device and can invoke it, cannot invoke Hub or Bob's device.
    const aliceDevicesRes = await fetch(hubUrl + '/api/relay/devices', {
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(aliceDevicesRes.status, 200);
    const aliceDevices = (await aliceDevicesRes.json()) as PierPluginDeviceInfo[];
    assert.deepEqual(
      aliceDevices.map((d) => d.id),
      [remoteDeviceId],
    );
    const aliceCallOwn = await fetch(hubUrl + '/api/relay/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ deviceId: remoteDeviceId, params: { ok: true } }),
    });
    assert.equal(aliceCallOwn.status, 200);
    const aliceCallHub = await fetch(hubUrl + '/api/relay/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ deviceId: hub.hubId, params: { ok: true } }),
    });
    assert.equal(aliceCallHub.status, 403);
    const aliceCallBob = await fetch(hubUrl + '/api/relay/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ deviceId: legacyNode.deviceId, params: { ok: true } }),
    });
    assert.equal(aliceCallBob.status, 403);

    // External Share Token MUST be rejected with 403 on plugin routes & plugin WS.
    const shareGrant = await hub.issueSessionGrant('codex.000000000000000000000001.demo', {
      mode: 'reply',
    });
    const shareHttpRes = await fetch(hubUrl + '/api/relay/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + shareGrant.token,
      },
      body: JSON.stringify({ deviceId: remoteDeviceId }),
    });
    assert.equal(shareHttpRes.status, 403);

    // 7. Verify Hub registerWebSocket security gates:
    //    - Malicious Origin -> 403
    //    - Origin: null -> 403
    //    - Long-lived token in URL query -> 401
    //    - External Share Token -> 403
    //    - One-time WS ticket succeeds once, replay MUST fail with 401!
    const wsBase = hubUrl.replace(/^http/, 'ws') + '/api/plugins/relay/ws';
    const ticket1 = await hubApi.requestJson<{ ticket: string; expiresAt: string; ttlMs: number }>(
      '/api/relay/ws-ticket',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: remoteDeviceId, metadata: { tag: 'ws-e2e' } }),
      },
    );
    assert.ok(ticket1.ttlMs <= 30_000);

    // Malicious Origin MUST be rejected with 403 without consuming the ticket (Origin check runs first).
    const evilOrigin = await connectWsExpectStatus(`${wsBase}?ticket=${ticket1.ticket}`, {
      Origin: 'https://evil.example',
    });
    assert.equal(evilOrigin.status, 403);

    const nullOrigin = await connectWsExpectStatus(`${wsBase}?ticket=${ticket1.ticket}`, {
      Origin: 'null',
    });
    assert.equal(nullOrigin.status, 403);

    // Query token MUST be rejected with 401 even if valid masterToken!
    const queryToken = await connectWsExpectStatus(
      `${wsBase}?token=${encodeURIComponent(hub.masterToken)}`,
      { Origin: hubUrl },
    );
    assert.equal(queryToken.status, 401);

    // Share Token in Authorization header MUST be rejected with 403!
    const shareWs = await connectWsExpectStatus(`${wsBase}?ticket=${ticket1.ticket}`, {
      Origin: hubUrl,
      Authorization: 'Bearer ' + shareGrant.token,
    });
    assert.equal(shareWs.status, 403);

    // Missing ticket MUST be rejected with 401!
    const noTicket = await connectWsExpectStatus(wsBase, { Origin: hubUrl });
    assert.equal(noTicket.status, 401);

    // Same-origin with valid one-time ticket succeeds!
    const ws1 = await connectWsOpen(`${wsBase}?ticket=${ticket1.ticket}`, { Origin: hubUrl });
    const wsReply = await new Promise<string>((resolveMsg, rejectMsg) => {
      ws1.once('message', (raw) => resolveMsg(raw.toString('utf8')));
      ws1.once('error', rejectMsg);
      ws1.send('ping-ws');
    });
    assert.deepEqual(JSON.parse(wsReply), {
      echo: 'ping-ws',
      principal: { id: 'admin', role: 'admin' },
      deviceId: remoteDeviceId,
      meta: { tag: 'ws-e2e' },
    });

    // Replaying the EXACT same one-time ticket MUST be rejected with 401!
    const replayRes = await connectWsExpectStatus(`${wsBase}?ticket=${ticket1.ticket}`, {
      Origin: hubUrl,
    });
    assert.equal(replayRes.status, 401);

    // Also verify replay / bogus ticket on `/api/device-stream` is rejected with 401!
    const badDeviceStream = await connectWsExpectStatus(
      hubUrl.replace(/^http/, 'ws') + '/api/device-stream?ticket=' + ticket1.ticket,
      {
        Authorization: 'Bearer invalid',
        'X-Pier-Device': remoteDeviceId,
      },
    );
    assert.equal(badDeviceStream.status, 401);

    // Verify manual revocation via wsHandle.revoke() immediately disconnects ws1!
    const ws1Closed = new Promise<number>((resolveClose) =>
      ws1.once('close', (code) => resolveClose(code)),
    );
    assert.equal(wsHandle.activeCount(), 1);
    const revokedCount = wsHandle.revoke(
      (info) => info.deviceId === remoteDeviceId,
      'manual-revoke',
    );
    assert.equal(revokedCount, 1);
    assert.equal(await ws1Closed, 4003);
    assert.equal(wsHandle.activeCount(), 0);
    assert.equal(wsCloseEvents.at(-1)?.revoked, true);

    // 8. Verify local Hub AND remote DeviceNode duplex streams (binary, text, control frames).
    for (const targetDeviceId of [hub.hubId, remoteDeviceId]) {
      const stream = await hubPluginHost.openDeviceStream(targetDeviceId, {
        pluginId: 'relay',
        streamType: 'pipe',
      });

      const rttStart = performance.now();
      const firstEchoPromise = new Promise<Uint8Array | string>((resolveFirst) => {
        const off = stream.onData((data) => {
          off();
          resolveFirst(data);
        });
      });
      stream.send('hello-utf8-你好');
      const firstEcho = await firstEchoPromise;
      const textRttMs = performance.now() - rttStart;
      assert.equal(firstEcho, 'echo:hello-utf8-你好');

      const binInput = new Uint8Array([0, 1, 2, 254, 255, 42]);
      const binEchoPromise = new Promise<Uint8Array | string>((resolveBin) => {
        const off = stream.onData((data) => {
          off();
          resolveBin(data);
        });
      });
      stream.send(binInput);
      const binEcho = await binEchoPromise;
      assert.ok(binEcho instanceof Uint8Array);
      assert.deepEqual(
        Buffer.from(binEcho),
        Buffer.concat([Buffer.from('BIN:'), Buffer.from(binInput)]),
      );

      const ctrlPromise = new Promise<{ type: string; payload?: Record<string, unknown> }>(
        (resolveCtrl) => {
          const off = stream.onControl((msg) => {
            off();
            resolveCtrl(msg);
          });
        },
      );
      stream.sendControl({ type: 'viewport', payload: { cols: 120, rows: 36 } });
      const ctrlEcho = await ctrlPromise;
      assert.deepEqual(ctrlEcho, {
        type: 'control-ack',
        payload: {
          receivedType: 'viewport',
          receivedPayload: { cols: 120, rows: 36 },
          deviceId: targetDeviceId,
        },
      });
      if (targetDeviceId === remoteDeviceId) {
        t.diagnostic(`[perf] remote openDeviceStream first-frame RTT: ${textRttMs.toFixed(2)} ms`);
      }
      stream.close();
      await waitFor(() => stream.closed, 'stream closed');
    }

    // 9. Performance & stress test: stream 8 MiB of binary data across processes with 512 KiB backpressure,
    //    verifying throughput, SHA-256 integrity, backpressure pause/resume, hard overflow cap, and low memory delta!
    {
      const totalBytes = 8 * 1024 * 1024; // 8 MiB
      const chunkSize = 64 * 1024; // 64 KiB
      const chunkCount = totalBytes / chunkSize; // 128 chunks
      const templateChunk = randomBytes(chunkSize);
      const expectedHash = createHash('sha256');
      for (let i = 0; i < chunkCount; i++) expectedHash.update(templateChunk);
      const expectedSha256 = expectedHash.digest('hex');

      const memBefore = process.memoryUsage();
      const sinkStream = await hubPluginHost.openDeviceStream(remoteDeviceId, {
        pluginId: 'relay',
        streamType: 'pipe',
        params: { mode: 'sink', pauseAfterBytes: 1024 * 1024, pauseMs: 120 },
        maxBufferedBytes: 512 * 1024,
      });

      let statsPayload:
        | { receivedBytes: number; frameCount: number; sha256: string; deviceId: string }
        | undefined;
      let resolveStats!: () => void;
      const statsReady = new Promise<void>((r) => {
        resolveStats = r;
      });
      let backpressureTriggers = 0;
      let backpressureRecoveries = 0;
      let peakBufferedBytes = 0;
      sinkStream.onBackpressure((paused) => {
        if (paused) backpressureTriggers++;
        else backpressureRecoveries++;
      });
      sinkStream.onControl((msg) => {
        if (msg.type === 'stats' && msg.payload) {
          statsPayload = msg.payload as typeof statsPayload;
          resolveStats();
        }
      });

      const startedAt = performance.now();
      let drainWaits = 0;
      for (let i = 0; i < chunkCount; i++) {
        const ok = sinkStream.send(templateChunk);
        peakBufferedBytes = Math.max(peakBufferedBytes, sinkStream.bufferedBytes);
        if (!ok) {
          drainWaits++;
          await sinkStream.waitForDrain();
        }
      }
      sinkStream.sendControl({ type: 'finish' });
      await Promise.race([
        statsReady,
        delay(30_000).then(() => {
          throw new Error('Timeout waiting for 8 MiB sink stats ack');
        }),
      ]);
      const elapsedMs = performance.now() - startedAt;
      const throughputMBs = totalBytes / (1024 * 1024) / (elapsedMs / 1000);
      const memAfter = process.memoryUsage();
      const rssDeltaMB = (memAfter.rss - memBefore.rss) / (1024 * 1024);

      assert.equal(statsPayload!.receivedBytes, totalBytes);
      assert.equal(statsPayload!.frameCount, chunkCount);
      assert.equal(statsPayload!.sha256, expectedSha256);
      assert.equal(statsPayload!.deviceId, remoteDeviceId);
      assert.ok(drainWaits >= 1, `Expected 512 KiB backpressure drain wait, got ${drainWaits}`);
      assert.ok(backpressureTriggers >= 1, 'Expected onBackpressure(true) event');
      assert.ok(backpressureRecoveries >= 1, 'Expected onBackpressure(false) recovery');
      assert.ok(
        peakBufferedBytes <= 512 * 1024 + chunkSize * 2,
        `Buffered bytes exceeded bounded window: ${peakBufferedBytes}`,
      );

      // Verify control-plane RPC stays responsive while tunnel is active!
      const rpcPingStart = performance.now();
      const rpcPing = await hubPluginHost.callDevicePlugin<{ echoed: string }>(
        remoteDeviceId,
        'relay',
        'echo',
        'ctrl-alive',
      );
      const rpcPingMs = performance.now() - rpcPingStart;
      assert.equal(rpcPing.echoed, 'ctrl-alive');

      t.diagnostic(
        `[perf] 8 MiB dual-process stream: elapsed=${elapsedMs.toFixed(1)}ms throughput=${throughputMBs.toFixed(1)} MiB/s drainWaits=${drainWaits} bpTriggers=${backpressureTriggers} bpRecoveries=${backpressureRecoveries} peakBuf=${(peakBufferedBytes / 1024).toFixed(0)} KiB rssDelta=${rssDeltaMB.toFixed(2)} MiB ctrlRpc=${rpcPingMs.toFixed(2)}ms`,
      );
      sinkStream.close();
      await waitFor(() => hub.hub.activeStreamCount(remoteDeviceId) === 0, 'sink stream cleanup');

      // Also verify hard overflow cap rejects misbehaving producer instead of OOMing!
      const capStream = await hubPluginHost.openDeviceStream(remoteDeviceId, {
        pluginId: 'relay',
        streamType: 'pipe',
        params: { mode: 'sink' },
        maxBufferedBytes: 512 * 1024,
      });
      capStream.sendControl({ type: 'pause-now' });
      await delay(50);
      let sawFalse = false;
      let sawOverflowError = false;
      for (let i = 0; i < 40; i++) {
        try {
          if (!capStream.send(templateChunk)) sawFalse = true;
        } catch (err) {
          assert.ok(err instanceof PierError);
          assert.equal(err.code, 'stream_backpressure_exceeded');
          assert.equal(err.status, 429);
          sawOverflowError = true;
          break;
        }
      }
      assert.equal(sawFalse, true, 'Expected send() to signal backpressure (false)');
      assert.equal(sawOverflowError, true, 'Expected hard backpressure overflow protection');
      capStream.close();
      await waitFor(() => hub.hub.activeStreamCount(remoteDeviceId) === 0, 'cap stream cleanup');
    }

    // 10. Verify per-device concurrent tunnel limit (default 8) rejects 9th stream with 429.
    {
      const opened: PierDeviceStream[] = [];
      for (let i = 0; i < 8; i++) {
        opened.push(
          await hubPluginHost.openDeviceStream(remoteDeviceId, {
            pluginId: 'relay',
            streamType: 'pipe',
          }),
        );
      }
      assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 8);
      await assert.rejects(
        () =>
          hubPluginHost.openDeviceStream(remoteDeviceId, {
            pluginId: 'relay',
            streamType: 'pipe',
          }),
        (err: unknown) =>
          err instanceof PierError && err.code === 'device_stream_limit' && err.status === 429,
      );
      for (const s of opened) s.close();
      await waitFor(() => hub.hub.activeStreamCount(remoteDeviceId) === 0, '8 streams closed');
    }

    // 11. Verify instant cascade teardown on remote DeviceNode disconnect & 0 handle leaks!
    {
      const activeTunnel = await hubPluginHost.openDeviceStream(remoteDeviceId, {
        pluginId: 'relay',
        streamType: 'pipe',
      });
      const ticket2 = await hubApi.requestJson<{ ticket: string }>('/api/relay/ws-ticket', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: remoteDeviceId }),
      });
      const boundWs = await connectWsOpen(`${wsBase}?ticket=${ticket2.ticket}`, {
        Origin: hubUrl,
      });

      const tunnelClosedAt = new Promise<number>((resolveClose) =>
        activeTunnel.onClose(() => resolveClose(performance.now())),
      );
      const wsClosedAt = new Promise<number>((resolveClose) =>
        boundWs.once('close', () => resolveClose(performance.now())),
      );

      assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 1);
      assert.equal(wsHandle.activeCount(), 1);

      const killStarted = performance.now();
      remoteProc.child.kill('SIGKILL');
      const [tunnelMs, wsMs] = await Promise.all([tunnelClosedAt, wsClosedAt]);
      const tunnelTeardownMs = tunnelMs - killStarted;
      const wsTeardownMs = wsMs - killStarted;

      assert.ok(
        tunnelTeardownMs < 2000,
        `Tunnel teardown took too long: ${tunnelTeardownMs.toFixed(1)}ms`,
      );
      assert.ok(
        wsTeardownMs < 2000,
        `Bound WS teardown took too long: ${wsTeardownMs.toFixed(1)}ms`,
      );
      assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 0);
      assert.equal(hub.hub.pendingStreamCount(remoteDeviceId), 0);
      assert.equal(wsHandle.activeCount(), 0);
      assert.equal(hub.hub.online(remoteDeviceId), false);
      t.diagnostic(
        `[leak-check] remote SIGKILL teardown: tunnel=${tunnelTeardownMs.toFixed(1)}ms boundWs=${wsTeardownMs.toFixed(1)}ms activeStreams=0 pendingStreams=0 activeWs=0`,
      );
    }
  },
);

test(
  'Playwright real Web E2E (pier serve): side-pane appendComposerContext (markdown + image, never auto-sends) and registerCommand palette + shortcut across desktop & mobile light/dark',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-web-a3-'));
    const stateDir = join(workDir, 'state');
    const projectDir = join(workDir, 'project');
    const sendLogFile = join(workDir, 'send-count.txt');
    const runtimeEntry = join(workDir, 'fixture-runtime.mjs');
    const runtimeConfig = join(workDir, 'runtimes.json');
    const webEntry = join(workDir, 'workbench-plugin-web.mjs');
    const pluginEntry = join(workDir, 'workbench-plugin.mjs');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(projectDir, { recursive: true });
    await writeFile(sendLogFile, '0');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // Minimal RuntimeExtension v1 so real `pier serve` serves an editable session with image support
    // and records whether any send() was ever triggered.
    await writeFile(
      runtimeEntry,
      `
import { readFileSync, writeFileSync } from 'node:fs';

export default {
  protocolVersion: 1,
  id: 'fixture-rt',
  label: 'Fixture Runtime',
  create({ options }) {
    const session = {
      nativeId: 'session-alpha',
      title: '跨设备底座联调会话',
      cwd: options.cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    return {
      source: options.cwd,
      adapter: {
        agent: 'fixture-rt',
        supportsImageInput: true,
        async list() {
          return [session];
        },
        async lookup(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return session;
        },
        async read(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'm-1',
                role: 'assistant',
                text: '工作台已就绪，可通过右侧插件面板回传草稿上下文或通过命令面板执行动作。',
                at: session.updatedAt,
              },
            ],
          };
        },
        async send(id) {
          const prev = Number(readFileSync(options.sendLogFile, 'utf8') || '0');
          writeFileSync(options.sendLogFile, String(prev + 1));
          return { nativeId: id };
        },
      },
    };
  },
};
`,
    );
    await writeFile(
      runtimeConfig,
      JSON.stringify([{ module: runtimeEntry, options: { cwd: projectDir, sendLogFile } }]),
    );

    await writeFile(
      webEntry,
      `
const samplePng = 'data:image/png;base64,${tinyPngBase64}';

export function register(host) {
  let commandRuns = 0;
  let tabCommandRuns = 0;
  const expose = () => {
    window.__pierA3Test = {
      commandRuns,
      tabCommandRuns,
      registeredIds: host.getRegisteredCommands().map((c) => c.id),
    };
  };

  const offCmd = host.registerCommand({
    id: 'append-summary-note',
    title: '追加上下文摘要草稿',
    subtitle: '向当前输入框追加一行上下文标记（仅填草稿不发送）',
    shortcut: 'Alt+Shift+E',
    group: '工作台扩展',
    run: async () => {
      commandRuns++;
      await host.appendComposerContext({
        text: '[command-triggered-' + commandRuns + ']',
        focus: true,
      });
      expose();
    },
  });
  expose();

  const offTab = host.registerSidePaneTab({
    id: 'context-bridge',
    title: '上下文回传',
    order: 5,
    keepMounted: true,
    isVisible: (ctx) => Boolean(ctx.sessionId),
    mount(container, ctx) {
      let currentCtx = ctx;
      const offTabCmd = ctx.registerCommand({
        id: 'tab-scoped-ping',
        title: '面板内快捷动作',
        subtitle: '关闭面板后自动注销',
        group: '面板命令',
        run: () => {
          tabCommandRuns++;
          expose();
        },
      });
      expose();

      const wrap = document.createElement('div');
      wrap.style.padding = '16px';
      wrap.style.display = 'flex';
      wrap.style.flexDirection = 'column';
      wrap.style.gap = '12px';

      const heading = document.createElement('h3');
      heading.textContent = '通用草稿回传验证面板';
      heading.style.margin = '0';
      heading.style.fontSize = '15px';

      const desc = document.createElement('p');
      desc.textContent = '点击下方按钮将 Markdown 代码块与截图附件回填到当前会话草稿区（不自动发送）。';
      desc.style.margin = '0';
      desc.style.fontSize = '13px';
      desc.style.opacity = '0.8';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.testid = 'append-context-btn';
      btn.textContent = '回填 Markdown + 图片草稿';
      btn.style.padding = '10px 14px';
      btn.style.borderRadius = '8px';
      btn.style.border = '1px solid currentColor';
      btn.style.cursor = 'pointer';
      btn.addEventListener('click', () => {
        void currentCtx.appendComposerContext({
          markdown: '### 回传片段\\n\`\`\`ts\\nexport const verified = true;\\n\`\`\`',
          images: [{ name: 'snapshot.png', mimeType: 'image/png', dataUrl: samplePng }],
          focus: true,
        });
      });

      wrap.append(heading, desc, btn);
      container.replaceChildren(wrap);
      return {
        update(nextCtx) {
          currentCtx = nextCtx;
        },
        dispose() {
          offTabCmd();
          container.replaceChildren();
          expose();
        },
      };
    },
  });

  return () => {
    offTab();
    offCmd();
  };
}
`,
    );

    await writeFile(
      pluginEntry,
      `
export default {
  protocolVersion: 1,
  id: 'context-bridge',
  name: 'Context Bridge Test Plugin',
  version: '1.0.0',
  web: {
    entryFile: ${JSON.stringify(webEntry)},
  },
};
`,
    );

    const port = await freePort();
    const { baseUrl, token } = await spawnPierServe(t, {
      stateDir,
      port,
      env: {
        PIER_RUNTIME_CONFIG: runtimeConfig,
        PIER_PLUGINS: pluginEntry,
      },
    });

    const screenshotDir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(token));
    await page.locator('[data-testid="session-row"]').first().click();
    await page.waitForSelector('[data-testid="reply-input"]');
    await page.waitForSelector('[data-testid="plugin-sidepane-trigger"]');

    // 1. Open the side pane plugin tab and click "回填 Markdown + 图片草稿".
    await page.click('[data-testid="plugin-sidepane-trigger"]');
    await page.waitForSelector('[data-testid="append-context-btn"]');
    await page.click('[data-testid="append-context-btn"]');

    // 2. Verify Composer draft text + image attachment appeared AND textarea is focused AND 0 messages sent!
    const textarea = page.locator('[data-testid="reply-input"]');
    await waitFor(
      async () => (await editorRawValue(textarea)).includes('export const verified = true;'),
      'composer received appended markdown',
    );
    await page.waitForSelector('.draft-photos img');
    assert.equal(await page.locator('.draft-photos img').count(), 1);
    const isFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'reply-input',
    );
    assert.equal(isFocused, true, 'Composer textarea must be focused after appendComposerContext');
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0', 'Must NEVER auto-send draft');

    // Capture Desktop Light (SidePane + Composer Markdown/Image draft)
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-light-draft.png') });
    }

    // 3. Verify registerCommand is registered and consumable from CommandBar palette!
    const testStateBefore = await page.evaluate(
      () =>
        (
          window as unknown as {
            __pierA3Test: {
              commandRuns: number;
              tabCommandRuns: number;
              registeredIds: string[];
            };
          }
        ).__pierA3Test,
    );
    assert.ok(testStateBefore.registeredIds.includes('append-summary-note'));
    assert.ok(testStateBefore.registeredIds.includes('tab-scoped-ping'));

    await page.click('[data-testid="command-palette-trigger"]');
    await page.waitForSelector('[data-testid="command-palette-dialog"][open]');
    assert.equal(
      await page.locator('[data-testid="plugin-command-item"]:not([data-plugin="host"])').count(),
      2,
    );
    assert.ok(
      (await page.locator('[data-testid="plugin-command-item"][data-plugin="host"]').count()) >= 1,
    );

    // Capture Desktop Light Command Palette
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-light-palette.png') });
    }

    // Toggle dark theme and capture Desktop Dark screenshots (palette + draft)
    await page.keyboard.press('Escape');
    const themeToggle = page.locator(
      'button.rail-btn[aria-label*="深色"], button.rail-btn[aria-label*="dark" i]',
    );
    await themeToggle.click();
    await delay(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'desktop-dark-draft.png') });
      await page.click('[data-testid="command-palette-trigger"]');
      await page.waitForSelector('[data-testid="command-palette-dialog"][open]');
      await page.screenshot({ path: join(screenshotDir, 'desktop-dark-palette.png') });
    } else {
      await page.click('[data-testid="command-palette-trigger"]');
      await page.waitForSelector('[data-testid="command-palette-dialog"][open]');
    }

    // Click the command item in palette and verify it executes run() cleanly!
    await page.click('[data-command-id="append-summary-note"]');
    await waitFor(
      async () => (await editorRawValue(textarea)).includes('[command-triggered-1]'),
      'command palette run appended draft',
    );
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0');

    // Trigger via registered keyboard shortcut Alt+Shift+E!
    await page.keyboard.press('Alt+Shift+E');
    await waitFor(
      async () => (await editorRawValue(textarea)).includes('[command-triggered-2]'),
      'keyboard shortcut triggered registered command',
    );
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0');

    // Close the side pane tab and verify tab-scoped command is automatically disposed!
    await page.click('.pier-sp-tab-close');
    await waitFor(async () => {
      const ids = await page.evaluate(
        () =>
          (
            window as unknown as {
              __pierA3Test: { registeredIds: string[] };
            }
          ).__pierA3Test.registeredIds,
      );
      return ids.includes('append-summary-note') && !ids.includes('tab-scoped-ping');
    }, 'tab-scoped command auto-disposed on close');

    // Capture Mobile (390x844) Dark & Light screenshots (Composer with Markdown + image draft, and Command Palette sheet)
    if (screenshotDir) {
      await page.setViewportSize({ width: 390, height: 844 });
      await delay(150);
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark-draft.png') });

      // Return to the mobile session list to open the unified command palette from the top search box.
      await page.locator('.thread-head .back').click();
      await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
      await page.getByTestId('command-palette-trigger').click();
      await page.waitForSelector('[data-testid="command-palette-dialog"][open]');
      await page.screenshot({ path: join(screenshotDir, 'mobile-dark-palette.png') });
      await page.keyboard.press('Escape');

      // Theme switching lives in the More layer; return to the thread for the light draft shot.
      await page.getByTestId('mobile-tab-more').click();
      await page.getByTestId('mobile-more-page').waitFor();
      await page.getByRole('button', { name: /浅色|light/i }).click();
      await delay(150);
      await page.getByTestId('mobile-tab-console').click();
      await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
      await page.locator('[data-testid="session-row"]').first().click();
      await page.waitForSelector('[data-testid="reply-input"]');
      await page.screenshot({ path: join(screenshotDir, 'mobile-light-draft.png') });

      await page.locator('.thread-head .back').click();
      await page.locator('.app-frame[data-mobile-layer="list"]').waitFor();
      await page.getByTestId('command-palette-trigger').click();
      await page.waitForSelector('[data-testid="command-palette-dialog"][open]');
      await page.screenshot({ path: join(screenshotDir, 'mobile-light-palette.png') });
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 900 });
    }

    assert.deepEqual(pageErrors, []);
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0', 'No messages were auto-sent');
  },
);
