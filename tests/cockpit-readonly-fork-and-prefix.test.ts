import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect } from 'node:net';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  permissionPrivilegeRank,
  resolveInheritedPermissionMode,
  resolvePermissionModeForCeiling,
  type Adapter,
  type Decision,
  type Message,
  type NativeChange,
  type NativeSession,
  type PermissionMode,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  SendJournal,
  certificatePin,
  createPierHub,
  createPierNode,
  createWebhookHubPolicy,
} from '../packages/hub/src/index.ts';
import { hubOrigin, hubUrl, hubWsUrl } from '../apps/daemon/src/device-wire.ts';
import { invitationLink } from '../apps/daemon/src/device-pairing.ts';

async function waitFor<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(40);
  }
  throw lastError ?? new Error('Timed out waiting for condition');
}

const CODEX_PERMISSIONS: PermissionMode[] = [
  { id: 'read-only', label: '只读模式', description: 'read-only' },
  { id: 'ask-user', label: '请求批准', description: 'ask', isDefault: true },
  { id: 'auto-review', label: '自动编辑', description: 'auto' },
  { id: 'full-access', label: '完全访问', description: 'full', requiresConfirmation: true },
];

const CLAUDE_PERMISSIONS: PermissionMode[] = [
  { id: 'plan', label: '规划模式', description: 'plan' },
  { id: 'dontAsk', label: '拒绝写入', description: 'deny' },
  { id: 'default', label: '默认询问', description: 'ask', isDefault: true },
  { id: 'acceptEdits', label: '自动接受编辑', description: 'auto' },
  {
    id: 'bypassPermissions',
    label: '跳过权限检查',
    description: 'full',
    requiresConfirmation: true,
  },
];

interface RecordedSend {
  nativeId: string;
  text: string;
  permissionMode?: string;
}

interface RecordedFork {
  sourceId: string;
  forkedId: string;
  text?: string;
  permissionMode?: string;
}

function createPermissionAwareAdapter(options: {
  agent: 'codex' | 'claude';
  cwd: string;
  title: string;
  permissions: PermissionMode[];
}) {
  const initialId = randomUUID();
  const sessions = new Map<
    string,
    { session: NativeSession; messages: Message[]; permissionMode?: string }
  >();
  sessions.set(initialId, {
    session: {
      nativeId: initialId,
      cwd: options.cwd,
      title: options.title,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    messages: [
      { id: 'm1', turnId: 't1', role: 'user', text: 'Initial prompt for ' + options.title },
      { id: 'm2', turnId: 't1', role: 'assistant', text: 'Initial answer for ' + options.title },
    ],
  });

  let emitChange: ((change: NativeChange) => void) | undefined;
  const sends: RecordedSend[] = [];
  const forks: RecordedFork[] = [];
  const creates: Array<{ nativeId: string; text: string; permissionMode?: string }> = [];
  const decisions: Array<{ nativeId: string; key: string; decision: Decision }> = [];

  const adapter: Adapter = {
    agent: options.agent,
    supportsPierMcp: true,
    async permissionModes() {
      return options.permissions;
    },
    async list() {
      return [...sessions.values()].map((entry) => ({ ...entry.session }));
    },
    async lookup(id) {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return { ...entry.session };
    },
    async read(id) {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: { ...entry.session },
        access: { mode: 'reply' },
        canConfigureReply: true,
        ...(entry.permissionMode && {
          replySelection: { permissionMode: entry.permissionMode },
        }),
        messages: [...entry.messages],
      };
    },
    async create(dir, text, _images, settings) {
      const id = randomUUID();
      const now = new Date().toISOString();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd: dir,
          title: text.slice(0, 48) || 'Created Session',
          updatedAt: now,
          activity: { state: 'idle' },
        },
        permissionMode: settings?.permissionMode,
        messages: [
          { id: 'u1', turnId: 't1', role: 'user', text },
          { id: 'a1', turnId: 't1', role: 'assistant', text: 'Created reply' },
        ],
      });
      creates.push({ nativeId: id, text, permissionMode: settings?.permissionMode });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 't1' };
    },
    async fork(sourceId, forkOpts) {
      const source = sessions.get(sourceId);
      if (!source) throw new PierError('session_not_found', '会话不存在。', 404);
      const id = randomUUID();
      const now = new Date().toISOString();
      sessions.set(id, {
        session: {
          nativeId: id,
          cwd: source.session.cwd,
          title: `Fork of ${source.session.title}`,
          updatedAt: now,
          activity: { state: 'idle' },
        },
        permissionMode: forkOpts.settings?.permissionMode,
        messages: [
          ...source.messages,
          ...(forkOpts.text
            ? [{ id: 'fu1', turnId: 'ft1', role: 'user' as const, text: forkOpts.text }]
            : []),
        ],
      });
      forks.push({
        sourceId,
        forkedId: id,
        text: forkOpts.text,
        permissionMode: forkOpts.settings?.permissionMode,
      });
      emitChange?.({ nativeId: id, scope: 'session' });
      return { nativeId: id, turnId: 'ft1' };
    },
    async send(id, text, _images, settings?: ReplySettings) {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      sends.push({ nativeId: id, text, permissionMode: settings?.permissionMode });
      const turnId = `t-${sends.length + 1}`;
      entry.permissionMode = settings?.permissionMode ?? entry.permissionMode;
      entry.messages.push({ id: `u-${sends.length}`, turnId, role: 'user', text });
      entry.messages.push({
        id: `a-${sends.length}`,
        turnId,
        role: 'assistant',
        text: `Echo(${settings?.permissionMode ?? 'unset'}): ${text}`,
      });
      entry.session.updatedAt = new Date().toISOString();
      emitChange?.({
        nativeId: id,
        scope: 'messages',
        transition: { type: 'turn.completed', turnId },
      });
      return { nativeId: id, turnId };
    },
    async interrupt(id, turnId) {
      if (!sessions.has(id)) throw new PierError('session_not_found', '会话不存在。', 404);
      emitChange?.({
        nativeId: id,
        scope: 'session',
        transition: { type: 'turn.interrupted', turnId },
      });
    },
    async inspectApprovals(id) {
      if (!sessions.has(id)) throw new PierError('session_not_found', '会话不存在。', 404);
      return [
        {
          key: 'approval-write-1',
          title: 'Write file',
          description: 'Modify repository file',
          choices: ['accept', 'decline'],
        },
      ];
    },
    async decideApproval(id, key, decision) {
      if (!sessions.has(id)) throw new PierError('session_not_found', '会话不存在。', 404);
      decisions.push({ nativeId: id, key, decision });
    },
    async observe(listener) {
      emitChange = listener;
      return () => {
        emitChange = undefined;
      };
    },
  };

  return {
    initialId,
    adapter,
    sessions,
    sends,
    forks,
    creates,
    decisions,
  };
}

/**
 * Real prefix-stripping reverse proxy supporting HTTP, SSE streaming, and raw WebSocket upgrades.
 * Rejects any request that does not begin with `prefix` so missing-prefix bugs fail loudly with 404.
 */
async function startPrefixReverseProxy(options: {
  upstreamPort: number;
  prefix: string;
  tls?: { key: Buffer; cert: Buffer };
}) {
  const { upstreamPort, prefix, tls } = options;
  const httpRequests: string[] = [];
  const wsUpgrades: string[] = [];
  // Raw upgrade sockets are detached from the HTTP server's connection accounting,
  // and the outbound upstream sockets are not owned by the server at all. Track
  // every paired socket so teardown can destroy both ends instead of leaking
  // handles (which keep the test process alive and slow the suite).
  const upgradedSockets = new Set<import('node:stream').Duplex>();

  const stripPrefix = (rawUrl: string | undefined): string | undefined => {
    const url = rawUrl || '/';
    if (url === prefix) return '/';
    if (url.startsWith(prefix + '/')) return url.slice(prefix.length);
    if (url.startsWith(prefix + '?')) return '/' + url.slice(prefix.length);
    return undefined;
  };

  const handleRequest = (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => {
    httpRequests.push(`${req.method} ${req.url}`);
    const stripped = stripPrefix(req.url);
    if (!stripped) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 'prefix_missing', message: 'Missing proxy prefix' } }),
      );
      return;
    }
    const upstreamReq = httpRequest(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        method: req.method,
        path: stripped,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${upstreamPort}`,
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  };

  const server = tls ? createHttpsServer(tls, handleRequest) : createHttpServer(handleRequest);

  server.on('upgrade', (req, clientSocket, head) => {
    wsUpgrades.push(req.url || '');
    const stripped = stripPrefix(req.url);
    if (!stripped) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const upstreamSocket = netConnect(upstreamPort, '127.0.0.1', () => {
      const headerLines: string[] = [`${req.method} ${stripped} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const value =
          key.toLowerCase() === 'host' ? `127.0.0.1:${upstreamPort}` : req.rawHeaders[i + 1];
        headerLines.push(`${key}: ${value}`);
      }
      upstreamSocket.write(headerLines.join('\r\n') + '\r\n\r\n');
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    upgradedSockets.add(clientSocket);
    upgradedSockets.add(upstreamSocket);
    const release = () => {
      upgradedSockets.delete(clientSocket);
      upgradedSockets.delete(upstreamSocket);
    };
    clientSocket.once('close', release);
    upstreamSocket.once('close', release);
    upstreamSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSocket.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const scheme = tls ? 'https' : 'http';
  const baseUrl = `${scheme}://127.0.0.1:${addr.port}${prefix}`;

  return {
    baseUrl,
    port: addr.port,
    httpRequests,
    wsUpgrades,
    close: () =>
      new Promise<void>((resolve) => {
        // Destroy residual upgraded pairs first: they are not tracked by the
        // server's regular connection set, so closeAllConnections alone leaks
        // the outbound upstream handles.
        for (const socket of upgradedSockets) socket.destroy();
        upgradedSockets.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test('1. hubOrigin path-prefix normalization, security rejections, URL builders, and @ai-pier/setup passthrough', async () => {
  // Root origins remain 100% backward compatible.
  assert.equal(hubOrigin('https://hub.example.com'), 'https://hub.example.com');
  assert.equal(hubOrigin('https://hub.example.com/'), 'https://hub.example.com');
  assert.equal(hubOrigin('http://127.0.0.1:4477'), 'http://127.0.0.1:4477');
  assert.equal(hubOrigin('http://localhost:4477/'), 'http://localhost:4477');
  assert.equal(hubOrigin('http://[::1]:4477/'), 'http://[::1]:4477');

  // Clean normalized path prefixes are preserved without trailing slash.
  assert.equal(hubOrigin('https://host.example/pier-hub'), 'https://host.example/pier-hub');
  assert.equal(hubOrigin('https://host.example/pier-hub/'), 'https://host.example/pier-hub');
  assert.equal(
    hubOrigin('https://host.example/gateway/v1.2/pier-hub/'),
    'https://host.example/gateway/v1.2/pier-hub',
  );
  assert.equal(hubOrigin('http://127.0.0.1:9000/pier-hub/'), 'http://127.0.0.1:9000/pier-hub');

  // URL and WebSocket endpoint builders preserve the prefix.
  assert.equal(
    hubUrl('https://host.example/pier-hub/', '/api/device-pair').href,
    'https://host.example/pier-hub/api/device-pair',
  );
  assert.equal(
    hubUrl('https://host.example/pier-hub', '/api/device-enroll').href,
    'https://host.example/pier-hub/api/device-enroll',
  );
  assert.equal(
    hubWsUrl('https://host.example/pier-hub/', '/api/device-link').href,
    'wss://host.example/pier-hub/api/device-link',
  );
  assert.equal(
    hubWsUrl('https://host.example/pier-hub', '/api/device-stream').href,
    'wss://host.example/pier-hub/api/device-stream',
  );
  assert.equal(
    hubWsUrl('https://host.example', '/api/device-link').href,
    'wss://host.example/api/device-link',
  );

  // Security rejections: HTTP non-loopback, credentials, query, hash, traversal, double slash, backslash.
  const rejected = [
    'http://host.example/pier-hub',
    'https://user:pass@host.example/pier-hub',
    'https://host.example/pier-hub?foo=1',
    'https://host.example/pier-hub#frag',
    'https://host.example/pier-hub/../escape',
    'https://host.example/pier-hub/..',
    'https://host.example/pier-hub/./sub',
    'https://host.example/pier-hub/%2e%2e/escape',
    'https://host.example/pier-hub//nested',
    'https://host.example/pier-hub//',
    'https://host.example//',
    'https://host.example/pier-hub\\evil',
    'https://host.example/pier-hub/%2f',
    'ftp://host.example/pier-hub',
    'not-a-url',
  ];
  for (const bad of rejected) {
    assert.throws(
      () => hubOrigin(bad),
      (err: unknown) =>
        err instanceof PierError && err.code === 'invalid_hub' && err.status === 400,
      `Expected invalid_hub for ${bad}`,
    );
  }

  // Invitation link preserves normalized path prefix.
  const link = invitationLink('https://host.example/pier-hub/', randomUUID(), 'A'.repeat(43));
  assert.equal(new URL(link).searchParams.get('hub'), 'https://host.example/pier-hub');

  // @ai-pier/setup preserves path-prefix hub URLs in parsed args and install.sh forwarding.
  const setupMod = (await import(
    new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url).href
  )) as {
    parseSetupArgs: (argv: string[]) => Record<string, unknown>;
    buildInstallArgs: (parsed: Record<string, unknown>) => string[];
  };
  const parsed = setupMod.parseSetupArgs([
    '--hub',
    'https://host.example/pier-hub',
    '--pair',
    'A'.repeat(43),
  ]);
  assert.equal(parsed.hub, 'https://host.example/pier-hub');
  assert.deepEqual(setupMod.buildInstallArgs(parsed), [
    '--hub',
    'https://host.example/pier-hub',
    '--pair',
    'A'.repeat(43),
  ]);
});

test(
  '2. Real E2E path-prefix reverse proxy (/pier-hub/* -> /*): pair, enroll, pinned HTTPS, WSS tunnel, device-stream, and PierClient',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-prefix-e2e-'));
    const hubDir = join(root, 'hub');
    const nodeADir = join(root, 'node-a');
    const nodeBDir = join(root, 'node-b');
    const nodeTlsDir = join(root, 'node-tls');
    await Promise.all([
      mkdir(hubDir, { mode: 0o700 }),
      mkdir(nodeADir, { mode: 0o700 }),
      mkdir(nodeBDir, { mode: 0o700 }),
      mkdir(nodeTlsDir, { mode: 0o700 }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Generate self-signed cert for pinned HTTPS path-prefix proxy verification.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(root, 'proxy-key.pem'),
        '-out',
        join(root, 'proxy-cert.pem'),
        '-subj',
        '/CN=localhost',
        '-days',
        '1',
      ],
      { stdio: 'ignore' },
    );
    const proxyKey = await readFile(join(root, 'proxy-key.pem'));
    const proxyCert = await readFile(join(root, 'proxy-cert.pem'));
    const proxyPin = certificatePin(proxyCert);

    // Lightweight generic echo stream plugin to exercise /pier-hub/api/device-stream end-to-end.
    const streamPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'prefix-echo',
      name: 'Prefix Echo',
      version: '1.0.0',
      node(nodeHost) {
        nodeHost.registerStreamHandler('echo', (stream) => {
          stream.onData((chunk) => {
            if (typeof chunk === 'string') {
              stream.send('echo:' + chunk);
            }
          });
        });
      },
      server(serverHost) {
        serverHost.registerRoutes((rawApi) => {
          const api = rawApi as {
            post: (
              path: string,
              handler: (req: { body: { deviceId: string; message: string } }) => Promise<unknown>,
            ) => void;
          };
          api.post('/plugins/prefix-echo/roundtrip', async (req) => {
            const stream = await serverHost.openDeviceStream(req.body.deviceId, {
              streamType: 'echo',
            });
            try {
              const reply = await new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('stream echo timeout')), 5000);
                stream.onData((chunk) => {
                  if (typeof chunk === 'string') {
                    clearTimeout(timer);
                    resolve(chunk);
                  }
                });
                stream.onClose(() => {
                  clearTimeout(timer);
                  reject(new Error('stream closed before echo'));
                });
                stream.send(req.body.message);
              });
              return { reply };
            } finally {
              stream.close(1000, 'done');
            }
          });
        });
      },
    };

    const hub = await createPierHub({
      stateDir: hubDir,
      name: 'PrefixHub',
      publicCertPem: proxyCert,
      plugins: [streamPlugin],
      policy: {
        authenticateEnroll: ({ bearerToken }) =>
          bearerToken === 'enroll-secret-b' ? { ownerId: 'alice', name: 'NodeB' } : undefined,
      },
    });
    const upstreamUrl = await hub.listen();
    t.after(() => hub.close());
    const upstreamPort = Number(new URL(upstreamUrl).port);

    const httpProxy = await startPrefixReverseProxy({
      upstreamPort,
      prefix: '/pier-hub',
    });
    t.after(() => httpProxy.close());

    const httpsProxy = await startPrefixReverseProxy({
      upstreamPort,
      prefix: '/pier-hub',
      tls: { key: proxyKey, cert: proxyCert },
    });
    t.after(() => httpsProxy.close());

    const client = new PierClient({
      baseUrl: httpProxy.baseUrl + '/',
      token: hub.masterToken,
    });

    // 1. Issue pair code with prefixed origin (trailing slash normalized cleanly).
    const pair = await client.createDevicePairCode({ origin: httpProxy.baseUrl + '/' });
    assert.equal(pair.command, `pier connect --hub ${httpProxy.baseUrl} --pair ${pair.code}`);

    // 2. Pair NodeA via /pier-hub/api/device-pair and connect WSS via /pier-hub/api/device-link.
    const nodeAMock = createPermissionAwareAdapter({
      agent: 'codex',
      cwd: root,
      title: 'Prefixed Remote Session',
      permissions: CODEX_PERMISSIONS,
    });
    const nodeA = createPierNode({
      stateDir: nodeADir,
      name: 'NodeA',
      bindings: [{ adapter: nodeAMock.adapter, source: nodeADir }],
      plugins: [streamPlugin],
    });
    t.after(() => nodeA.close());

    const t0 = performance.now();
    const pairedA = await nodeA.pairWithCode({
      origin: httpProxy.baseUrl + '/',
      code: pair.code,
    });
    assert.equal(pairedA.origin, httpProxy.baseUrl);
    await waitFor(() => hub.hub.online(nodeA.deviceId) && nodeA.status() === 'connected');
    const pairConnectMs = Math.round(performance.now() - t0);

    // 3. Enroll NodeB via /pier-hub/api/device-enroll over the same prefixed proxy.
    const nodeB = createPierNode({
      stateDir: nodeBDir,
      name: 'NodeB-raw',
      bindings: [],
    });
    t.after(() => nodeB.close());
    const enrolledB = await nodeB.enroll({
      origin: httpProxy.baseUrl,
      authToken: 'enroll-secret-b',
    });
    assert.equal(enrolledB.origin, httpProxy.baseUrl);
    assert.equal(enrolledB.ownerId, 'alice');
    await waitFor(() => hub.hub.online(nodeB.deviceId));

    // 4. Pair NodeTls via pinned HTTPS path-prefix invitation link (/pier-hub + --pin + WSS).
    const inv = await client.deviceInvitation(httpsProxy.baseUrl + '/');
    const invUrl = new URL(inv.link);
    assert.equal(invUrl.searchParams.get('hub'), httpsProxy.baseUrl);
    assert.equal(invUrl.searchParams.get('pin'), proxyPin);
    const nodeTls = createPierNode({
      stateDir: nodeTlsDir,
      name: 'NodeTls',
      bindings: [],
    });
    t.after(() => nodeTls.close());
    const joinedTls = await nodeTls.join(inv.link);
    assert.equal(joinedTls.origin, httpsProxy.baseUrl);
    await waitFor(() => hub.hub.online(nodeTls.deviceId) && nodeTls.status() === 'connected');

    // 5. Verify PierClient full lifecycle over /pier-hub: list, read, SSE events, send, and /api/device-stream!
    const catalog = await waitFor(async () => {
      const list = await client.list();
      return list.sessions.length > 0 ? list : undefined;
    });
    const remoteId = catalog.sessions[0].id;
    assert.equal(catalog.sessions[0].title, 'Prefixed Remote Session');

    const observedEvents: string[] = [];
    const unsubscribe = client.subscribe((event) => {
      if (event.sessionId === remoteId) observedEvents.push(event.type);
    });
    t.after(() => unsubscribe());

    const detail = await client.read(remoteId);
    assert.equal(detail.session.id, remoteId);

    const sendT0 = performance.now();
    await client.send(remoteId, 'hello via prefix proxy', randomUUID());
    const rpcSendMs = Math.round(performance.now() - sendT0);
    assert.equal(nodeAMock.sends.length, 1);
    assert.equal(nodeAMock.sends[0].text, 'hello via prefix proxy');
    await waitFor(() => observedEvents.includes('turn.completed'));

    // Exercise outbound /pier-hub/api/device-stream duplex WebSocket tunnel.
    const streamResult = await client.requestJson<{ reply: string }>(
      '/api/plugins/prefix-echo/roundtrip',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: nodeA.deviceId, message: 'ping-prefix' }),
      },
    );
    assert.equal(streamResult.reply, 'echo:ping-prefix');
    await waitFor(() => hub.hub.activeStreamCount() === 0 && nodeA.node.activeStreamCount() === 0);

    // Confirm every single HTTP & WS upgrade went through /pier-hub without dropping the prefix.
    assert.ok(
      httpProxy.httpRequests.some((r) => r.startsWith('POST /pier-hub/api/device-pair')),
      'expected POST /pier-hub/api/device-pair',
    );
    assert.ok(
      httpProxy.httpRequests.some((r) => r.startsWith('POST /pier-hub/api/device-enroll')),
      'expected POST /pier-hub/api/device-enroll',
    );
    assert.ok(
      httpProxy.httpRequests.some((r) => r.startsWith('GET /pier-hub/api/events')),
      'expected GET /pier-hub/api/events',
    );
    assert.ok(
      httpProxy.wsUpgrades.includes('/pier-hub/api/device-link'),
      'expected WS upgrade on /pier-hub/api/device-link',
    );
    assert.ok(
      httpProxy.wsUpgrades.includes('/pier-hub/api/device-stream'),
      'expected WS upgrade on /pier-hub/api/device-stream',
    );
    assert.ok(
      httpsProxy.httpRequests.some((r) => r.startsWith('POST /pier-hub/api/device-pair')),
      'expected pinned HTTPS POST /pier-hub/api/device-pair',
    );
    assert.ok(
      httpsProxy.wsUpgrades.includes('/pier-hub/api/device-link'),
      'expected pinned WSS upgrade on /pier-hub/api/device-link',
    );
    assert.ok(pairConnectMs < 10_000 && rpcSendMs < 5_000);
  },
);

test('3. Semantic permission tiers (plan <-> read-only), privilege rank order, and monotonic SendJournal locks', async (t) => {
  // Cross-runtime inheritance between Claude `plan` and Codex `read-only`.
  assert.equal(resolveInheritedPermissionMode('plan', CODEX_PERMISSIONS), 'read-only');
  assert.equal(resolveInheritedPermissionMode('read-only', CLAUDE_PERMISSIONS), 'plan');
  assert.equal(resolveInheritedPermissionMode('read-only', CODEX_PERMISSIONS), 'read-only');
  assert.equal(resolveInheritedPermissionMode('plan', CLAUDE_PERMISSIONS), 'plan');

  // Ceiling resolution maps cross-runtime read-only modes cleanly without escalating.
  assert.equal(resolvePermissionModeForCeiling('read-only', CLAUDE_PERMISSIONS), 'plan');
  assert.equal(resolvePermissionModeForCeiling('plan', CODEX_PERMISSIONS), 'read-only');
  assert.equal(resolvePermissionModeForCeiling('dontAsk', CODEX_PERMISSIONS), 'read-only');

  // Privilege rank ordering: read-only/plan/dontAsk (0) < ask (1) < auto (2) < full-access (3).
  assert.equal(permissionPrivilegeRank('read-only'), 0);
  assert.equal(permissionPrivilegeRank('plan'), 0);
  assert.equal(permissionPrivilegeRank('dontAsk'), 0);
  assert.equal(permissionPrivilegeRank('ask'), 1);
  assert.equal(permissionPrivilegeRank('ask-user'), 1);
  assert.equal(permissionPrivilegeRank('default'), 1);
  assert.equal(permissionPrivilegeRank('auto'), 2);
  assert.equal(permissionPrivilegeRank('auto-review'), 2);
  assert.equal(permissionPrivilegeRank('acceptEdits'), 2);
  assert.equal(permissionPrivilegeRank('full-access'), 3);
  assert.equal(permissionPrivilegeRank('bypassPermissions'), 3);
  assert.equal(permissionPrivilegeRank('custom-unknown'), undefined);

  assert.equal(isReadOnlyPermissionMode('read-only'), true);
  assert.equal(isReadOnlyPermissionMode('plan'), true);
  assert.equal(isReadOnlyPermissionMode('dontAsk'), true);
  assert.equal(isReadOnlyPermissionMode('ask'), false);
  assert.equal(isReadOnlyPermissionMode('full-access'), false);

  // Ceiling checks fail closed for unknown modes and any higher tier.
  assert.equal(isPermissionModeWithinCeiling('read-only', 'read-only'), true);
  assert.equal(isPermissionModeWithinCeiling('plan', 'read-only'), true);
  assert.equal(isPermissionModeWithinCeiling('dontAsk', 'read-only'), true);
  assert.equal(isPermissionModeWithinCeiling('ask', 'read-only'), false);
  assert.equal(isPermissionModeWithinCeiling('auto', 'read-only'), false);
  assert.equal(isPermissionModeWithinCeiling('full-access', 'read-only'), false);
  assert.equal(isPermissionModeWithinCeiling('custom-unknown', 'read-only'), false);
  assert.equal(isPermissionModeWithinCeiling('read-only', 'ask'), true);
  assert.equal(isPermissionModeWithinCeiling('ask-user', 'ask'), true);
  assert.equal(isPermissionModeWithinCeiling('auto', 'ask'), false);

  // SendJournal lock monotonicity: tightening allowed, raising rejected with 403 permission_locked.
  const dir = await mkdtemp(join(tmpdir(), 'pier-lock-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = new SendJournal(dir);
  t.after(() => journal.close());

  const locked = journal.lockSessionPermissionMode('codex.abc.s1', 'ask-user');
  assert.equal(locked.maxPermissionMode, 'ask-user');
  const tightened = journal.lockSessionPermissionMode('codex.abc.s1', 'read-only');
  assert.equal(tightened.maxPermissionMode, 'read-only');
  assert.throws(
    () => journal.lockSessionPermissionMode('codex.abc.s1', 'ask-user'),
    (err: unknown) =>
      err instanceof PierError && err.code === 'permission_locked' && err.status === 403,
  );
  assert.throws(
    () => journal.lockSessionPermissionMode('codex.abc.s1', 'full-access'),
    (err: unknown) =>
      err instanceof PierError && err.code === 'permission_locked' && err.status === 403,
  );
});

test(
  '4. Real E2E multi-tenant RFC-1 (fork-readonly + unbreakable permission lock) & RFC-3 (hidden/ephemeral/delegatedOwnerId + restart persistence)',
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-rfc1-rfc3-e2e-'));
    const hubDir = join(root, 'hub');
    const aliceNodeDir = join(root, 'node-alice');
    await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(aliceNodeDir, { mode: 0o700 })]);
    t.after(() => rm(root, { recursive: true, force: true }));

    // Real HMAC-signed webhook ACL server:
    // - alice owns nodeA (all actions on her own device sessions)
    // - bob is a collaborator on alice's original sessions with ONLY `read` + `fork-readonly` (NO `reply` / `manage`)
    // - charlie has NO access to alice's sessions
    const webhookSecret = 'whsec-rfc1-rfc3-test';
    const aclCalls: Array<{ principalId: string; action: string; sessionId: string }> = [];
    const aclServer = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const sig = req.headers['x-pier-webhook-signature'];
      const expected =
        'sha256=' + createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
      if (sig !== expected) {
        res.writeHead(401).end();
        return;
      }
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      if (req.url === '/auth/resolve') {
        const auth = String(
          (body.headers as Record<string, string> | undefined)?.authorization ?? '',
        );
        const map: Record<string, { id: string; role: 'user' | 'admin' }> = {
          'Bearer alice-token': { id: 'alice', role: 'user' },
          'Bearer bob-token': { id: 'bob', role: 'user' },
          'Bearer charlie-token': { id: 'charlie', role: 'user' },
        };
        const principal = map[auth] ?? null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ principal }));
        return;
      }
      if (req.url === '/auth/enroll') {
        const token = String(body.bearerToken ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ownerId: token === 'alice-enroll' ? 'alice' : null }));
        return;
      }
      if (req.url === '/auth/session-acl') {
        const principal = body.principal as { id: string };
        const action = String(body.action ?? '');
        const sessionId = String(body.sessionId ?? '');
        const ownerId = typeof body.ownerId === 'string' ? body.ownerId : undefined;
        aclCalls.push({ principalId: principal.id, action, sessionId });
        let allowed = false;
        if (ownerId && principal.id === ownerId) {
          allowed = true;
        } else if (
          principal.id === 'bob' &&
          ownerId === 'alice' &&
          (action === 'read' || action === 'fork-readonly')
        ) {
          allowed = true;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ allowed }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => aclServer.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => aclServer.close(() => resolve())));
    const aclAddr = aclServer.address();
    assert.ok(aclAddr && typeof aclAddr !== 'string');
    const aclBase = `http://127.0.0.1:${aclAddr.port}`;

    const localCodex = createPermissionAwareAdapter({
      agent: 'codex',
      cwd: root,
      title: 'Hub Local Session',
      permissions: CODEX_PERMISSIONS,
    });
    const policy = createWebhookHubPolicy({
      authResolveUrl: `${aclBase}/auth/resolve`,
      enrollAuthUrl: `${aclBase}/auth/enroll`,
      sessionAclUrl: `${aclBase}/auth/session-acl`,
      webhookSecret,
    });

    let hub = await createPierHub({
      stateDir: hubDir,
      name: 'MultiTenantHub',
      bindings: [{ adapter: localCodex.adapter, source: hubDir }],
      policy,
    });
    let hubUrlStr = await hub.listen();
    t.after(async () => {
      await hub.close();
    });

    const aliceCodex = createPermissionAwareAdapter({
      agent: 'codex',
      cwd: root,
      title: 'Alice Codex Session',
      permissions: CODEX_PERMISSIONS,
    });
    const aliceClaude = createPermissionAwareAdapter({
      agent: 'claude',
      cwd: root,
      title: 'Alice Claude Session',
      permissions: CLAUDE_PERMISSIONS,
    });
    const aliceNode = createPierNode({
      stateDir: aliceNodeDir,
      name: 'AliceMac',
      bindings: [
        { adapter: aliceCodex.adapter, source: join(aliceNodeDir, 'codex') },
        { adapter: aliceClaude.adapter, source: join(aliceNodeDir, 'claude') },
      ],
    });
    t.after(() => aliceNode.close());
    await aliceNode.enroll({ origin: hubUrlStr, authToken: 'alice-enroll' });
    await waitFor(() => hub.hub.online(aliceNode.deviceId));

    const makeClients = (baseUrl: string, masterToken: string) => ({
      admin: new PierClient({ baseUrl, token: masterToken }),
      alice: new PierClient({ baseUrl, token: 'alice-token' }),
      bob: new PierClient({ baseUrl, token: 'bob-token' }),
      charlie: new PierClient({ baseUrl, token: 'charlie-token' }),
    });
    let { admin, alice, bob, charlie } = makeClients(hubUrlStr, hub.masterToken);

    const aliceCatalog = await waitFor(async () => {
      const list = await alice.list();
      return list.sessions.length >= 2 ? list : undefined;
    });
    const aliceCodexId = aliceCatalog.sessions.find((s) => s.agent === 'codex')!.id;
    const aliceClaudeId = aliceCatalog.sessions.find((s) => s.agent === 'claude')!.id;

    // 4a. Collaborator Bob can READ Alice's session, but CANNOT send messages or interrupt it (403).
    const readOriginal = await bob.read(aliceCodexId);
    assert.equal(readOriginal.session.title, 'Alice Codex Session');

    await assert.rejects(
      () => bob.send(aliceCodexId, 'unauthorized mutation', randomUUID()),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () => bob.interrupt(aliceCodexId, 't1', randomUUID()),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    assert.equal(aliceCodex.sends.length, 0);

    // 4b. Collaborator Bob CANNOT fork with non-readonly permissionMode (403 permission_locked).
    await assert.rejects(
      () =>
        bob.fork(aliceCodexId, randomUUID(), {
          text: 'escalated fork attempt',
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );

    // 4c. Anti-spoofing: ordinary user CANNOT forge delegatedOwnerId for another user or on non-readonly fork.
    await assert.rejects(
      () =>
        bob.fork(aliceCodexId, randomUUID(), {
          text: 'spoof delegated owner',
          settings: { permissionMode: 'read-only' },
          visibility: 'hidden',
          ephemeral: true,
          delegatedOwnerId: 'charlie',
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () =>
        alice.fork(aliceCodexId, randomUUID(), {
          text: 'non-readonly delegated fork',
          settings: { permissionMode: 'full-access' },
          delegatedOwnerId: 'alice',
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // Outsider Charlie CANNOT read or fork Alice's session at all.
    await assert.rejects(
      () =>
        charlie.fork(aliceCodexId, randomUUID(), {
          text: 'outsider fork',
          settings: { permissionMode: 'read-only' },
        }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // 4d. Bob initiates a read-only hidden + ephemeral fork of Alice's Codex session via `fork-readonly`.
    aclCalls.length = 0;
    const forkReceipt = await bob.fork(aliceCodexId, randomUUID(), {
      text: 'Summarize architecture read-only',
      settings: { permissionMode: 'read-only' },
      visibility: 'hidden',
      ephemeral: true,
      delegatedOwnerId: 'bob',
    });
    assert.ok(forkReceipt.sessionId);
    const forkedCodexId = forkReceipt.sessionId;
    assert.ok(
      aclCalls.some(
        (c) =>
          c.principalId === 'bob' && c.action === 'fork-readonly' && c.sessionId === aliceCodexId,
      ),
      'expected webhook ACL check for fork-readonly',
    );
    assert.equal(aliceCodex.forks.at(-1)?.permissionMode, 'read-only');

    // 4e. Bob IMMEDIATELY accesses the forked session (200) via delegatedOwnerId auto-authorization.
    const forkedDetail = await bob.read(forkedCodexId);
    assert.equal(forkedDetail.session.id, forkedCodexId);
    assert.equal(forkedDetail.session.visibility, 'hidden');
    assert.equal(forkedDetail.session.ephemeral, true);
    assert.equal(forkedDetail.session.maxPermissionMode, 'read-only');
    assert.equal(forkedDetail.replySelection?.permissionMode, 'read-only');

    // Permission modes endpoint for locked session only exposes modes within ceiling.
    const forkedModes = await bob.sessionPermissionModes(forkedCodexId);
    assert.deepEqual(
      forkedModes.map((m) => m.id),
      ['read-only'],
    );

    // 4f. Bob replies within ceiling (explicit 'read-only' AND omitted permissionMode -> server fills 'read-only'!).
    await bob.send(forkedCodexId, 'Follow up explicit read-only', randomUUID(), {
      settings: { permissionMode: 'read-only' },
    });
    assert.equal(aliceCodex.sends.at(-1)?.permissionMode, 'read-only');

    await bob.send(forkedCodexId, 'Follow up omitted permissionMode', randomUUID());
    assert.equal(
      aliceCodex.sends.at(-1)?.permissionMode,
      'read-only',
      'omitted permissionMode MUST be forced to locked ceiling mode',
    );

    // 4g. Any attempt to escalate permissionMode on messages returns 403 permission_locked.
    for (const escalated of ['ask-user', 'auto-review', 'full-access', 'custom-escalate']) {
      await assert.rejects(
        () =>
          bob.send(forkedCodexId, `escalate to ${escalated}`, randomUUID(), {
            settings: { permissionMode: escalated },
          }),
        (err: unknown) =>
          err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
        `Expected 403 permission_locked for ${escalated}`,
      );
    }

    // 4h. Approval bypass protection: `accept` rejected with 403 permission_locked, `decline` allowed.
    await assert.rejects(
      () => bob.decide(forkedCodexId, 'approval-write-1', 'accept'),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );
    await bob.decide(forkedCodexId, 'approval-write-1', 'decline');
    assert.equal(aliceCodex.decisions.at(-1)?.decision, 'decline');

    // 4i. Re-fork protection: cannot raise or remove lock (null / full-access -> 403 permission_locked),
    // and omitted mode inherits the unbreakable ceiling lock transitively!
    await assert.rejects(
      () =>
        bob.fork(forkedCodexId, randomUUID(), {
          text: 'refork escalate',
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );
    const rawUnlockRes = await fetch(
      `${hubUrlStr}/api/sessions/${encodeURIComponent(forkedCodexId)}/fork`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer bob-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          requestId: randomUUID(),
          text: 'attempt unlock',
          maxPermissionMode: null,
        }),
      },
    );
    assert.equal(rawUnlockRes.status, 403);
    assert.equal((await rawUnlockRes.json()).error?.code, 'permission_locked');

    const grandchildFork = await bob.fork(forkedCodexId, randomUUID(), {
      text: 'grandchild fork inheriting lock',
      visibility: 'hidden',
      ephemeral: true,
    });
    assert.ok(grandchildFork.sessionId);
    await assert.rejects(
      () =>
        bob.send(grandchildFork.sessionId!, 'escalate grandchild', randomUUID(), {
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );

    // 4j. Delegated access does NOT grant `manage` (shares/grants) and isolates Charlie completely.
    await assert.rejects(
      () => bob.createSessionShare(forkedCodexId, { password: 'secret-password' }),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () => charlie.read(forkedCodexId),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () => charlie.send(forkedCodexId, 'intrusion', randomUUID()),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // 4k. Cross-runtime Claude read-only fork (omitting permissionMode & delegatedOwnerId -> resolves to `plan` + auto-delegates to Bob).
    const claudeFork = await bob.fork(aliceClaudeId, randomUUID(), {
      text: 'Inspect Claude session read-only',
      visibility: 'hidden',
      ephemeral: true,
    });
    assert.ok(claudeFork.sessionId);
    const claudeForkId = claudeFork.sessionId;
    assert.equal(aliceClaude.forks.at(-1)?.permissionMode, 'plan');
    const claudeForkDetail = await bob.read(claudeForkId);
    assert.equal(claudeForkDetail.session.maxPermissionMode, 'plan');
    await bob.send(claudeForkId, 'follow up omitted on claude fork', randomUUID());
    assert.equal(aliceClaude.sends.at(-1)?.permissionMode, 'plan');
    await bob.send(claudeForkId, 'follow up dontAsk on claude fork', randomUUID(), {
      settings: { permissionMode: 'dontAsk' },
    });
    assert.equal(aliceClaude.sends.at(-1)?.permissionMode, 'dontAsk');
    for (const escalated of ['default', 'acceptEdits', 'bypassPermissions', 'full-access']) {
      await assert.rejects(
        () =>
          bob.send(claudeForkId, `escalate claude ${escalated}`, randomUUID(), {
            settings: { permissionMode: escalated },
          }),
        (err: unknown) =>
          err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
      );
    }

    // 4l. Verify visibility filtering on GET /api/sessions (default hides hidden; ?includeHidden=true respects tenant scope)
    // and ensure native session records were never mutated with isolation fields.
    await waitFor(async () => {
      const all = await admin.list({ includeHidden: true });
      return all.sessions.some((s) => s.id === forkedCodexId) &&
        all.sessions.some((s) => s.id === claudeForkId)
        ? all
        : undefined;
    });

    const adminDefault = await admin.list();
    assert.equal(
      adminDefault.sessions.some((s) => s.id === forkedCodexId || s.id === claudeForkId),
      false,
      'default GET /api/sessions must filter hidden sessions',
    );
    const adminHidden = await admin.list({ includeHidden: true });
    const hiddenEntry = adminHidden.sessions.find((s) => s.id === forkedCodexId);
    assert.ok(hiddenEntry);
    assert.equal(hiddenEntry.visibility, 'hidden');
    assert.equal(hiddenEntry.ephemeral, true);
    assert.equal(hiddenEntry.maxPermissionMode, 'read-only');

    // Re-calling admin.list() without includeHidden must still hide hidden sessions (ETag cache isolation).
    const adminDefaultAgain = await admin.list();
    assert.equal(
      adminDefaultAgain.sessions.some((s) => s.id === forkedCodexId),
      false,
    );

    // Search endpoint also hides hidden sessions by default.
    const adminSearch = await admin.find('Fork of');
    assert.equal(
      adminSearch.sessions.some((s) => s.id === forkedCodexId),
      false,
    );

    // Tenant-scoped ?includeHidden=true: Alice (owner) & Bob (delegatedOwnerId) see forkedCodexId; Charlie sees nothing!
    const aliceDefault = await alice.list();
    assert.equal(
      aliceDefault.sessions.some((s) => s.id === forkedCodexId),
      false,
    );
    const aliceHidden = await alice.list({ includeHidden: true });
    assert.equal(
      aliceHidden.sessions.some((s) => s.id === forkedCodexId),
      true,
    );

    const bobDefault = await bob.list();
    assert.equal(bobDefault.sessions.length, 0);
    const bobHidden = await bob.list({ includeHidden: true });
    assert.equal(
      bobHidden.sessions.some((s) => s.id === forkedCodexId),
      true,
    );
    assert.equal(
      bobHidden.sessions.some((s) => s.id === aliceCodexId),
      false,
    );

    const charlieHidden = await charlie.list({ includeHidden: true });
    assert.equal(charlieHidden.sessions.length, 0);

    // Batch status summary exposes visibility/ephemeral/maxPermissionMode to authorized callers and hides from outsiders.
    const bobStatuses = await bob.sessionStatuses([forkedCodexId]);
    assert.equal(bobStatuses.length, 1);
    assert.equal(bobStatuses[0].found, true);
    assert.equal(bobStatuses[0].visibility, 'hidden');
    assert.equal(bobStatuses[0].ephemeral, true);
    assert.equal(bobStatuses[0].maxPermissionMode, 'read-only');
    const charlieStatuses = await charlie.sessionStatuses([forkedCodexId]);
    assert.equal(charlieStatuses[0].found, false);

    // Delegated owner can subscribe to live SSE events for their read-only forked session.
    const bobSseEvents: string[] = [];
    const stopBobSse = bob.subscribe(
      (event) => {
        if (event.sessionId === forkedCodexId) bobSseEvents.push(event.type);
      },
      { session: forkedCodexId },
    );
    t.after(() => stopBobSse());
    await bob.send(forkedCodexId, 'sse check on delegated fork', randomUUID());
    await waitFor(() => bobSseEvents.includes('turn.completed'));

    // Verify native adapter history objects were never polluted.
    const rawNativeFork = aliceCodex.sessions.get(forkReceipt.nativeId)
      ?.session as unknown as Record<string, unknown>;
    assert.equal('visibility' in rawNativeFork, false);
    assert.equal('ephemeral' in rawNativeFork, false);
    assert.equal('delegatedOwnerId' in rawNativeFork, false);
    assert.equal('maxPermissionMode' in rawNativeFork, false);

    // 4m. POST /api/sessions with explicit maxPermissionMode + visibility + ephemeral.
    const createdLocal = await admin.create(
      'codex',
      root,
      'Hidden ceiling local session',
      randomUUID(),
      {
        maxPermissionMode: 'ask-user',
        visibility: 'hidden',
        ephemeral: true,
      },
    );
    assert.ok(createdLocal.sessionId);
    assert.equal(localCodex.creates.at(-1)?.permissionMode, 'ask-user');
    await admin.send(createdLocal.sessionId, 'read-only ok under ask lock', randomUUID(), {
      settings: { permissionMode: 'read-only' },
    });
    await assert.rejects(
      () =>
        admin.send(createdLocal.sessionId!, 'auto blocked under ask lock', randomUUID(), {
          settings: { permissionMode: 'auto-review' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );
    const adminHiddenAfterCreate = await waitFor(async () => {
      const list = await admin.list({ includeHidden: true });
      return list.sessions.some((s) => s.id === createdLocal.sessionId) ? list : undefined;
    });
    assert.equal(
      adminHiddenAfterCreate.sessions.some((s) => s.id === createdLocal.sessionId),
      true,
    );
    const adminAfterCreate = await admin.list();
    assert.equal(
      adminAfterCreate.sessions.some((s) => s.id === createdLocal.sessionId),
      false,
    );

    // 4n. Hub restart persistence: lock & isolation metadata survive intact in pier.sqlite!
    const oldPort = Number(new URL(hubUrlStr).port);
    await hub.close();
    hub = await createPierHub({
      stateDir: hubDir,
      name: 'MultiTenantHub',
      bindings: [{ adapter: localCodex.adapter, source: hubDir }],
      policy,
    });
    hubUrlStr = await hub.listen({ port: oldPort });
    ({ admin, alice, bob, charlie } = makeClients(hubUrlStr, hub.masterToken));
    await waitFor(() => hub.hub.online(aliceNode.deviceId));

    const persistedDetail = await bob.read(forkedCodexId);
    assert.equal(persistedDetail.session.visibility, 'hidden');
    assert.equal(persistedDetail.session.ephemeral, true);
    assert.equal(persistedDetail.session.maxPermissionMode, 'read-only');
    await assert.rejects(
      () =>
        bob.send(forkedCodexId, 'post-restart escalate', randomUUID(), {
          settings: { permissionMode: 'full-access' },
        }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'permission_locked',
    );
    const postRestartDefault = await admin.list();
    assert.equal(
      postRestartDefault.sessions.some((s) => s.id === forkedCodexId),
      false,
    );
  },
);
