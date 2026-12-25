import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import {
  PierError,
  type Activity,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  createPierHub,
  createPierNode,
  createWebhookEventListener,
  createWebhookHubPolicy,
} from '../packages/hub/src/index.ts';

const execFileAsync = promisify(execFile);
const rootDir = fileURLToPath(new URL('../', import.meta.url));
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw lastError ?? new Error('Timed out waiting for condition');
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const { port } = addr;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function createFakeAdapter(
  dir: string,
  title: string,
  initialActivity: Activity = { state: 'idle' },
) {
  const nativeId = randomUUID();
  let activity: Activity = initialActivity;
  const session: NativeSession = {
    nativeId,
    cwd: dir,
    title,
    updatedAt: '2026-06-01T00:00:00.000Z',
    activity,
  };
  const messages: Message[] = [
    { id: 'm1', turnId: 't1', role: 'user', text: 'Initial prompt for ' + title },
    { id: 'm2', turnId: 't1', role: 'assistant', text: 'Assistant answer for ' + title },
  ];
  let emitChange: ((change: NativeChange) => void) | undefined;
  const sends: string[] = [];
  const adapter: Adapter = {
    agent: 'codex',
    list: async () => [{ ...session, activity }],
    lookup: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在。', 404);
      return { ...session, activity };
    },
    read: async (id) => {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: { ...session, activity },
        access: { mode: 'reply' },
        messages: [...messages],
      };
    },
    send: async (id, text) => {
      if (id !== nativeId) throw new PierError('session_not_found', '会话不存在。', 404);
      sends.push(text);
      const turnId = 't-' + (sends.length + 1);
      messages.push({ id: 'u-' + sends.length, turnId, role: 'user', text });
      messages.push({ id: 'a-' + sends.length, turnId, role: 'assistant', text: 'Echo: ' + text });
      session.updatedAt = new Date().toISOString();
      emitChange?.({
        nativeId,
        scope: 'messages',
        transition: { type: 'turn.completed', turnId },
      });
      return { nativeId, turnId };
    },
    observe: async (listener) => {
      emitChange = listener;
      return () => {
        emitChange = undefined;
      };
    },
  };
  return {
    nativeId,
    adapter,
    sends,
    setActivity(next: Activity) {
      activity = next;
      session.updatedAt = new Date().toISOString();
      emitChange?.({ nativeId, scope: 'session' });
    },
    emitTurnCompleted(turnId: string) {
      activity = { state: 'idle' };
      session.updatedAt = new Date().toISOString();
      emitChange?.({
        nativeId,
        scope: 'session',
        transition: { type: 'turn.completed', turnId },
      });
    },
  };
}

test('short pair code, createPierNode, device metadata, force disconnect, and offline pruning', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-v07-node-'));
  const hubDir = join(root, 'hub');
  const nodeADir = join(root, 'node-a');
  const nodeBDir = join(root, 'node-b');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(nodeADir, { mode: 0o700 }),
    mkdir(nodeBDir, { mode: 0o700 }),
  ]);

  const hub = await createPierHub({
    stateDir: hubDir,
    policy: {
      resolvePrincipal(req) {
        const auth = req.headers.authorization;
        if (auth === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (auth === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        if (auth === 'Bearer admin-tok') return { id: 'admin', role: 'admin' };
        return undefined;
      },
    },
  });
  const hubOrigin = await hub.listen();
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  const alice = new PierClient({ baseUrl: hubOrigin, token: 'alice-tok' });
  const bob = new PierClient({ baseUrl: hubOrigin, token: 'bob-tok' });
  const admin = new PierClient({ baseUrl: hubOrigin, token: 'admin-tok' });

  // Alice generates a short one-time pair code (zero browser cookies required on devbox).
  const pair = await alice.createDevicePairCode({ origin: hubOrigin });
  assert.match(pair.code, /^[A-Za-z0-9_-]+$/);
  assert.ok(pair.command?.includes(`pier connect --hub ${hubOrigin} --pair ${pair.code}`));

  const fakeA = createFakeAdapter(nodeADir, 'Alice Desktop');
  const statuses: string[] = [];
  const nodeA = createPierNode({
    stateDir: nodeADir,
    name: 'alice-laptop',
    bindings: [{ adapter: fakeA.adapter, source: nodeADir }],
  });
  nodeA.onStatusChange((state) => statuses.push(state));
  t.after(() => nodeA.close());

  const paired = await nodeA.pairWithCode({ origin: hubOrigin, code: pair.code });
  assert.equal(paired.origin, hubOrigin);

  // Wait for both Hub online state and client hello_ack connected callback.
  await waitFor(
    async () =>
      statuses.includes('connected') && (await alice.devices()).devices.some((d) => d.online),
  );
  assert.ok(statuses.includes('connected'));

  const aliceDevices = await alice.devices();
  assert.equal(aliceDevices.devices.length, 1);
  assert.equal(aliceDevices.devices[0].name, 'alice-laptop');
  assert.equal(aliceDevices.devices[0].platform, `${process.platform}/${process.arch}`);
  assert.equal(aliceDevices.devices[0].nodeVersion, process.version);

  // Owner isolation: Bob must not see Alice's pair-code-joined device.
  const bobDevices = await bob.devices();
  assert.equal(bobDevices.devices.length, 0);

  // Pair code is strictly single-use.
  const fakeB = createFakeAdapter(nodeBDir, 'Bob Desktop');
  const nodeB = createPierNode({
    stateDir: nodeBDir,
    name: 'bob-laptop',
    bindings: [{ adapter: fakeB.adapter, source: nodeBDir }],
  });
  t.after(() => nodeB.close());
  await assert.rejects(
    () => nodeB.pairWithCode({ origin: hubOrigin, code: pair.code }),
    (err: unknown) => err instanceof PierError && err.status >= 400,
  );

  // Pair nodeB with a fresh code from Bob so we have 1 online + 1 offline device to test pruning.
  const bobPair = await bob.createDevicePairCode({ origin: hubOrigin });
  await nodeB.pairWithCode({ origin: hubOrigin, code: bobPair.code });
  await waitFor(async () => (await bob.devices()).devices.some((d) => d.online));

  // Cross-owner re-pair must be rejected with 409 device_owner_conflict (Bob cannot hijack Alice's device).
  const bobHijackCode = await bob.createDevicePairCode({ origin: hubOrigin });
  await assert.rejects(
    () => nodeA.pairWithCode({ origin: hubOrigin, code: bobHijackCode.code }),
    (err: unknown) =>
      err instanceof PierError && err.status === 409 && err.code === 'device_owner_conflict',
  );

  // Same-owner smooth re-pair with a fresh valid pair code rotates credentials and reconnects online cleanly.
  const aliceRepairCode = await alice.createDevicePairCode({ origin: hubOrigin });
  const repaired = await nodeA.pairWithCode({
    origin: hubOrigin,
    code: aliceRepairCode.code,
    name: 'alice-laptop-renamed',
  });
  assert.equal(repaired.origin, hubOrigin);
  await waitFor(async () => {
    const devs = (await alice.devices()).devices;
    return devs.some(
      (d) => d.id === nodeA.deviceId && d.online && d.name === 'alice-laptop-renamed',
    );
  });

  // Force-disconnect nodeA cleanly while connected; verify status transitions to disconnected and stays offline.
  nodeA.disconnect();
  assert.equal(nodeA.status(), 'disconnected');
  await waitFor(async () => {
    const dev = (await alice.devices()).devices[0];
    return dev && !dev.online;
  });

  // Prune offline devices with maxAgeDays=0 (prunes all currently offline devices while preserving online nodeB).
  const pruned = await admin.pruneOfflineDevices(0);
  assert.deepEqual(pruned.removed, [nodeA.deviceId]);
  const remaining = await admin.devices();
  assert.equal(remaining.devices.length, 1);
  assert.equal(remaining.devices[0].id, nodeB.deviceId);
  assert.equal(remaining.devices[0].online, true);
});

test('webhook-delegated Managed Hub policy, HMAC event push, Chrome PNA preflight, and batch session status', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-v07-webhook-'));
  const hubDir = join(root, 'hub');
  const nodeADir = join(root, 'node-a');
  const nodeBDir = join(root, 'node-b');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(nodeADir, { mode: 0o700 }),
    mkdir(nodeBDir, { mode: 0o700 }),
  ]);

  const webhookSecret = 'whsec-test-secret-070';
  let sharedSessionForBob = '';
  const receivedEvents: Array<{
    signature: string | undefined;
    rawBody: string;
    payload: {
      event: { type: string; sessionId: string };
      metadata: { ownerId?: string; deviceId?: string };
    };
  }> = [];

  const mockBff = createHttpServer(async (req, res) => {
    const url = req.url ?? '';
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    // Verify HMAC signature on every outbound webhook request from Pier Hub.
    const sig = req.headers['x-pier-webhook-signature'];
    const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    if (sig !== expected) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_signature' }));
      return;
    }

    if (url === '/auth/resolve') {
      const headers = (body.headers ?? {}) as Record<string, string>;
      const auth = String(headers.authorization ?? '');
      const cookie = String(headers.cookie ?? '');
      if (auth === 'Bearer alice-sso' || cookie.includes('sso=alice')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ principal: { id: 'alice', role: 'user' } }));
        return;
      }
      if (auth === 'Bearer bob-sso') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ principal: { id: 'bob', role: 'user' } }));
        return;
      }
      res.writeHead(401).end();
      return;
    }

    if (url === '/auth/enroll') {
      const token = String(body.bearerToken ?? '');
      if (token === 'enroll-alice') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ownerId: 'alice', name: 'alice-webhook-box' }));
        return;
      }
      if (token === 'enroll-bob') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ownerId: 'bob', name: 'bob-webhook-box' }));
        return;
      }
      res.writeHead(401).end();
      return;
    }

    if (url === '/auth/acl') {
      const principal = body.principal as { id?: string } | undefined;
      const ownerId = typeof body.ownerId === 'string' ? body.ownerId : undefined;
      const sessionId = String(body.sessionId ?? '');
      const action = String(body.action ?? '');
      if (
        (principal?.id && ownerId && principal.id === ownerId) ||
        (principal?.id === 'bob' && sessionId === sharedSessionForBob && action === 'read')
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ allowed: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allowed: false }));
      return;
    }

    if (url === '/webhooks/events') {
      receivedEvents.push({
        signature: typeof sig === 'string' ? sig : undefined,
        rawBody,
        payload: body as (typeof receivedEvents)[number]['payload'],
      });
      res.writeHead(204).end();
      return;
    }

    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mockBff.listen(0, '127.0.0.1', resolve));
  const bffAddr = mockBff.address();
  assert.ok(bffAddr && typeof bffAddr !== 'string');
  const bffOrigin = `http://127.0.0.1:${bffAddr.port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        mockBff.closeAllConnections();
        mockBff.close(() => resolve());
      }),
  );

  const policy = createWebhookHubPolicy({
    allowedOrigins: ['https://app.example.com'],
    serviceTokens: ['svc-root-token'],
    authResolveUrl: `${bffOrigin}/auth/resolve`,
    enrollAuthUrl: `${bffOrigin}/auth/enroll`,
    sessionAclUrl: `${bffOrigin}/auth/acl`,
    webhookSecret,
  });
  const onEvent = createWebhookEventListener({
    eventWebhookUrl: `${bffOrigin}/webhooks/events`,
    webhookSecret,
  });

  const hub = await createPierHub({ stateDir: hubDir, policy, onEvent });
  const hubOrigin = await hub.listen();
  t.after(async () => {
    await hub.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Chrome Private Network Access (PNA) preflight checks.
  const pnaAllowed = await fetch(`${hubOrigin}/api/sessions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://app.example.com',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  assert.equal(pnaAllowed.status, 204);
  assert.equal(pnaAllowed.headers.get('access-control-allow-origin'), 'https://app.example.com');
  assert.equal(pnaAllowed.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(pnaAllowed.headers.get('access-control-allow-private-network'), 'true');

  const pnaBlocked = await fetch(`${hubOrigin}/api/sessions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://evil.example.com',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  assert.equal(pnaBlocked.status, 403);
  assert.equal(pnaBlocked.headers.get('access-control-allow-private-network'), null);

  // 2. Enroll Alice and Bob nodes via webhook authenticateEnroll.
  const fakeA = createFakeAdapter(nodeADir, 'Alice Task', { state: 'running' });
  const fakeB = createFakeAdapter(nodeBDir, 'Bob Task', { state: 'idle' });
  const nodeA = createPierNode({
    stateDir: nodeADir,
    bindings: [{ adapter: fakeA.adapter, source: nodeADir }],
  });
  const nodeB = createPierNode({
    stateDir: nodeBDir,
    bindings: [{ adapter: fakeB.adapter, source: nodeBDir }],
  });
  t.after(async () => {
    await nodeA.close();
    await nodeB.close();
  });

  await nodeA.enroll({ origin: hubOrigin, authToken: 'enroll-alice' });
  await nodeB.enroll({ origin: hubOrigin, authToken: 'enroll-bob' });

  const alice = new PierClient({ baseUrl: hubOrigin, token: 'alice-sso' });
  const bob = new PierClient({ baseUrl: hubOrigin, token: 'bob-sso' });
  const svc = new PierClient({ baseUrl: hubOrigin, token: 'svc-root-token' });

  const aliceSessionId = await waitFor(async () => (await alice.list()).sessions[0]?.id);
  const bobSessionId = await waitFor(async () => (await bob.list()).sessions[0]?.id);
  assert.ok(aliceSessionId && bobSessionId);

  // 3. Batch session status lookup with strict multi-user + ACL isolation.
  const aliceBatch = await alice.sessionStatuses([aliceSessionId, bobSessionId, 'nonexistent-id']);
  assert.equal(aliceBatch.length, 3);
  assert.equal(aliceBatch[0].found, true);
  assert.equal(aliceBatch[0].device?.online, true);
  assert.equal(aliceBatch[0].activity?.state, 'running');
  assert.equal(aliceBatch[0].device?.name, 'alice-webhook-box');
  assert.equal(aliceBatch[1].found, false);
  assert.equal(aliceBatch[2].found, false);

  // Grant Bob read ACL on Alice's session via BFF webhook and confirm batch status reflects ACL.
  sharedSessionForBob = aliceSessionId;
  const bobBatch = await bob.sessionStatuses([aliceSessionId, bobSessionId]);
  assert.equal(bobBatch[0].found, true);
  assert.equal(bobBatch[0].title, 'Alice Task');
  assert.equal(bobBatch[1].found, true);
  assert.equal(bobBatch[1].title, 'Bob Task');

  // Service token sees everything.
  const svcBatch = await svc.sessionStatuses([aliceSessionId, bobSessionId]);
  assert.deepEqual(
    svcBatch.map((s) => s.found),
    [true, true],
  );

  // 4. Real-time HMAC-signed event push webhook on turn.completed.
  fakeA.emitTurnCompleted('turn-wh-1');
  const delivered = await waitFor(() =>
    receivedEvents.find(
      (item) =>
        item.payload.event.type === 'turn.completed' &&
        item.payload.event.sessionId === aliceSessionId,
    ),
  );
  assert.ok(delivered);
  assert.equal(delivered.payload.metadata.ownerId, 'alice');
  assert.equal(delivered.payload.metadata.deviceId, nodeA.deviceId);
});

test(
  'CLI one-command daemon lifecycle: pier connect --hub --pair, status, disconnect --stop',
  { timeout: 45_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-v07-cli-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'node');
    const claudeHome = join(root, 'claude-home');
    const codexHome = join(root, 'codex-home');
    await Promise.all([
      mkdir(hubDir, { mode: 0o700 }),
      mkdir(nodeDir, { mode: 0o700 }),
      mkdir(claudeHome, { mode: 0o700 }),
      mkdir(codexHome, { mode: 0o700 }),
    ]);

    const hub = await createPierHub({ stateDir: hubDir });
    const hubOrigin = await hub.listen();
    const nodePort = await freePort();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PIER_PORT: String(nodePort),
      PIER_STATE_DIR: nodeDir,
      PIER_PROJECTS: JSON.stringify([nodeDir]),
      PIER_CLAUDE_HOME: claudeHome,
      CODEX_HOME: codexHome,
      PIER_CODEX_ENDPOINT: 'unix://' + join(root, 'inactive-codex.sock'),
      PIER_LOG_LEVEL: 'warn',
    };
    delete env.PIER_PUBLIC_CERT;
    delete env.PIER_RUNTIME_CONFIG;

    t.after(async () => {
      // Ensure background test daemon is always cleaned up even on assertion failure.
      try {
        await execFileAsync(process.execPath, [cliEntry, 'disconnect', '--stop'], { env });
      } catch {
        /* ignore if already stopped */
      }
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const pair = await hub.issuePairCode({ origin: hubOrigin });
    const { stdout: connectOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'connect', '--hub', hubOrigin, '--pair', pair.code, '--name', 'cli-devbox'],
      { env },
    );
    const connected = JSON.parse(connectOut);
    assert.equal(connected.daemon.running, true);
    assert.equal(connected.daemon.started, true);
    assert.ok(Number.isInteger(connected.daemon.pid));
    assert.equal(connected.workspace.role, 'node');
    assert.equal(connected.workspace.hub.connection, 'connected');
    assert.equal(existsSync(join(nodeDir, 'daemon.pid')), true);
    assert.equal(existsSync(join(nodeDir, 'daemon.log')), true);

    // Hub sees the CLI device online with platform/nodeVersion metadata.
    const hubClient = new PierClient({ baseUrl: hubOrigin, token: hub.masterToken });
    const hubWorkspace = await waitFor(async () => {
      const ws = await hubClient.devices();
      return ws.devices.some((d) => d.online && d.name === 'cli-devbox') ? ws : undefined;
    });
    assert.ok(hubWorkspace);
    assert.equal(hubWorkspace.devices[0].platform, `${process.platform}/${process.arch}`);

    // pier --version / -v reports the package version.
    const { stdout: versionOut } = await execFileAsync(process.execPath, [cliEntry, '--version'], {
      env,
    });
    assert.match(versionOut.trim(), /^\d+\.\d+\.\d+/);

    // pier status reports live background daemon, version, and connection state.
    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliEntry, 'status'], {
      env,
    });
    const status = JSON.parse(statusOut);
    assert.equal(status.running, true);
    assert.equal(status.version, versionOut.trim());
    assert.equal(status.pid, connected.daemon.pid);
    assert.equal(status.role, 'node');
    assert.equal(status.hub.connection, 'connected');
    assert.equal(typeof status.sessionCount, 'number');

    // Re-running pier connect with a fresh pair code on an already-paired node rotates credentials smoothly.
    const repair = await hub.issuePairCode({ origin: hubOrigin });
    const { stdout: repairedOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'connect', '--hub', hubOrigin, '--pair', repair.code, '--name', 'cli-devbox-v2'],
      { env },
    );
    const repaired = JSON.parse(repairedOut);
    assert.equal(repaired.workspace.hub.connection, 'connected');
    await waitFor(async () => {
      const ws = await hubClient.devices();
      return ws.devices.some((d) => d.online && d.name === 'cli-devbox-v2') ? ws : undefined;
    });

    // Simulate machine reboot (stop daemon process without unpairing), then run bare `pier connect`:
    // it must start the background daemon and wait until hub.connection === 'connected'.
    process.kill(connected.daemon.pid, 'SIGTERM');
    await waitFor(async () => {
      const { stdout } = await execFileAsync(process.execPath, [cliEntry, 'status'], { env });
      return JSON.parse(stdout).running === false ? true : undefined;
    });
    const { stdout: reconnectOut } = await execFileAsync(process.execPath, [cliEntry, 'connect'], {
      env,
    });
    const reconnected = JSON.parse(reconnectOut);
    assert.equal(reconnected.daemon.running, true);
    assert.equal(reconnected.daemon.started, true);
    assert.equal(reconnected.workspace.role, 'node');
    assert.equal(reconnected.workspace.hub.connection, 'connected');

    // pier disconnect --stop leaves Hub and terminates background daemon cleanly.
    const { stdout: disconnectOut } = await execFileAsync(
      process.execPath,
      [cliEntry, 'disconnect', '--stop'],
      { env },
    );
    const disconnected = JSON.parse(disconnectOut);
    assert.equal(disconnected.ok, true);
    assert.equal(disconnected.disconnected, true);
    assert.equal(disconnected.daemonStopped, true);

    const { stdout: afterStatusOut } = await execFileAsync(process.execPath, [cliEntry, 'status'], {
      env,
    });
    assert.equal(JSON.parse(afterStatusOut).running, false);
    await waitFor(async () => {
      const ws = await hubClient.devices();
      return ws.devices.every((d) => !d.online);
    });
  },
);

test(
  'React and Vue high-level PierSessionPicker & PierSessionEmbed work live in Chromium',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-v07-ui-'));
    const hubDir = join(root, 'hub');
    const onlineNodeDir = join(root, 'node-online');
    const offlineNodeDir = join(root, 'node-offline');
    await Promise.all([
      mkdir(hubDir, { mode: 0o700 }),
      mkdir(onlineNodeDir, { mode: 0o700 }),
      mkdir(offlineNodeDir, { mode: 0o700 }),
    ]);

    // Build React and Vue browser apps first and start static host to obtain its exact origin for CORS.
    const reactAppSource = `
      import { createElement, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/react';
      import '@ai-pier/react/styles.css';

      const params = new URLSearchParams(location.search);
      const hubOrigin = params.get('hub');
      const token = params.get('token');
      const initialToken = params.get('expired') === '1' ? 'expired-tok' : token;
      const mode = params.get('mode') || 'auto';

      function App() {
        const [selected, setSelected] = useState('');
        const [refreshed, setRefreshed] = useState(0);
        return createElement('div', { style: { display: 'grid', gridTemplateColumns: '320px 1fr', gap: '16px', height: '620px' } },
          createElement(PierSessionPicker, {
            hubOrigin,
            token,
            selectedSessionId: selected,
            onSelect: (session) => setSelected(session.id),
          }),
          selected
            ? createElement('div', null,
                createElement('div', { 'data-testid': 'refresh-count' }, String(refreshed)),
                createElement(PierSessionEmbed, {
                  hubOrigin,
                  token: initialToken,
                  sessionId: selected,
                  mode,
                  onTokenExpired: async () => {
                    setRefreshed((c) => c + 1);
                    return token;
                  },
                }),
              )
            : createElement('p', null, 'Select a session'),
        );
      }
      createRoot(document.getElementById('root')).render(createElement(App));
    `;

    const vueAppSource = `
      import { createApp, defineComponent, h, ref } from 'vue';
      import { PierSessionPicker, PierSessionEmbed } from '@ai-pier/vue';
      import '@ai-pier/vue/styles.css';

      const params = new URLSearchParams(location.search);
      const hubOrigin = params.get('hub') || '';
      const token = params.get('token') || '';

      const App = defineComponent({
        setup() {
          const selected = ref('');
          return () => h('div', { style: { display: 'grid', gridTemplateColumns: '320px 1fr', gap: '16px', height: '620px' } }, [
            h(PierSessionPicker, {
              hubOrigin,
              token,
              selectedSessionId: selected.value,
              onSelect: (session) => { selected.value = session.id; },
            }),
            selected.value
              ? h(PierSessionEmbed, {
                  hubOrigin,
                  token,
                  sessionId: selected.value,
                  mode: 'read-only',
                })
              : h('p', 'Pick a Vue session'),
          ]);
        },
      });
      createApp(App).mount('#root');
    `;

    const reactBundle = await build({
      stdin: {
        contents: reactAppSource,
        sourcefile: 'react-host.tsx',
        resolveDir: join(rootDir, 'packages/react'),
        loader: 'tsx',
      },
      outdir: 'out',
      entryNames: 'react-host',
      chunkNames: 'react-chunk-[hash]',
      splitting: true,
      format: 'esm',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      minify: true,
      write: false,
      bundle: true,
    });

    const vueBundle = await build({
      stdin: {
        contents: vueAppSource,
        sourcefile: 'vue-host.ts',
        resolveDir: join(rootDir, 'packages/vue'),
        loader: 'ts',
      },
      outdir: 'out',
      entryNames: 'vue-host',
      chunkNames: 'vue-chunk-[hash]',
      splitting: true,
      format: 'esm',
      jsx: 'automatic',
      define: {
        'process.env.NODE_ENV': '"production"',
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      },
      minify: true,
      write: false,
      bundle: true,
    });

    const assets = new Map<string, Uint8Array>();
    for (const file of [...reactBundle.outputFiles, ...vueBundle.outputFiles]) {
      assets.set('/' + basename(file.path), file.contents);
    }

    const hostServer = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/react') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/react-host.css"></head><body><div id="root"></div><script type="module" src="/react-host.js"></script></body></html>',
        );
        return;
      }
      if (url.pathname === '/vue') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/vue-host.css"></head><body><div id="root"></div><script type="module" src="/vue-host.js"></script></body></html>',
        );
        return;
      }
      const asset = assets.get(url.pathname);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      });
      res.end(asset);
    });
    await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
    const hostAddr = hostServer.address();
    assert.ok(hostAddr && typeof hostAddr !== 'string');
    const hostOrigin = `http://127.0.0.1:${hostAddr.port}`;
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    const hub = await createPierHub({
      stateDir: hubDir,
      policy: {
        allowedOrigins: [hostOrigin],
        resolvePrincipal(req) {
          if (req.headers.authorization === 'Bearer embed-valid-token') {
            return { id: 'alice', role: 'user' };
          }
          return undefined;
        },
        authenticateEnroll({ bearerToken }) {
          if (bearerToken === 'enroll-alice') return { ownerId: 'alice' };
          return undefined;
        },
      },
    });
    const hubOrigin = await hub.listen();

    const fakeOnline = createFakeAdapter(onlineNodeDir, 'Embed Live Session');
    const nodeOnline = createPierNode({
      stateDir: onlineNodeDir,
      name: 'workstation-online',
      bindings: [{ adapter: fakeOnline.adapter, source: onlineNodeDir }],
    });
    const fakeOffline = createFakeAdapter(offlineNodeDir, 'Stale Session');
    const nodeOffline = createPierNode({
      stateDir: offlineNodeDir,
      name: 'workstation-offline',
      bindings: [{ adapter: fakeOffline.adapter, source: offlineNodeDir }],
    });
    t.after(async () => {
      await browser?.close();
      await nodeOnline.close();
      await nodeOffline.close();
      await hub.close();
      await new Promise<void>((resolve) => {
        hostServer.closeAllConnections();
        hostServer.close(() => resolve());
      });
      await rm(root, { recursive: true, force: true });
    });

    await nodeOnline.enroll({ origin: hubOrigin, authToken: 'enroll-alice' });
    await nodeOffline.enroll({ origin: hubOrigin, authToken: 'enroll-alice' });

    const api = new PierClient({ baseUrl: hubOrigin, token: 'embed-valid-token' });
    await waitFor(async () => (await api.devices()).devices.filter((d) => d.online).length === 2);
    // Take nodeOffline offline so picker displays both online & offline chips + remove button.
    await nodeOffline.close();
    await waitFor(async () => (await api.devices()).devices.filter((d) => !d.online).length === 1);

    browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      headless: true,
    });

    // Part A: React <PierSessionPicker /> + <PierSessionEmbed /> with token expiry auto-refresh & reply.
    const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    page.setDefaultTimeout(10_000);
    const reactErrors: string[] = [];
    page.on('pageerror', (err) => reactErrors.push(err.message));

    await page.goto(
      `${hostOrigin}/react?hub=${encodeURIComponent(hubOrigin)}&token=embed-valid-token&expired=1`,
    );
    await page.locator('.dlg-chip', { hasText: 'workstation-online' }).waitFor();
    await page.locator('.dlg-chip', { hasText: 'workstation-offline' }).waitFor();
    // Remove offline device directly from chip bar.
    await page.getByRole('button', { name: '移除离线设备 workstation-offline' }).click();
    await page
      .locator('.dlg-chip', { hasText: 'workstation-offline' })
      .waitFor({ state: 'detached' });

    // Select the live session -> initial expired token triggers onTokenExpired -> auto-retries with fresh token.
    await page.getByRole('option', { name: /Embed Live Session/ }).click();
    await page.getByText('Assistant answer for Embed Live Session').waitFor();
    assert.equal(await page.getByTestId('refresh-count').textContent(), '1');

    // Send a follow-up reply through the embedded composer.
    await page.locator('.dlg-embed-input').fill('Follow-up from embedded React');
    await page.getByRole('button', { name: '发送' }).click();
    await page.getByText('Echo: Follow-up from embedded React').waitFor();
    assert.deepEqual(fakeOnline.sends, ['Follow-up from embedded React']);
    assert.deepEqual(reactErrors, []);

    // Part B: Vue 3 <PierSessionPicker /> + <PierSessionEmbed mode="read-only" />.
    const vuePage = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    vuePage.setDefaultTimeout(10_000);
    const vueErrors: string[] = [];
    vuePage.on('pageerror', (err) => vueErrors.push(err.message));

    await vuePage.goto(
      `${hostOrigin}/vue?hub=${encodeURIComponent(hubOrigin)}&token=embed-valid-token`,
    );
    await vuePage.getByRole('option', { name: /Embed Live Session/ }).click();
    await vuePage.getByText('Echo: Follow-up from embedded React').waitFor();
    // Read-only mode must hide composer and show read-only footer.
    assert.equal(await vuePage.locator('.dlg-embed-input').count(), 0);
    await vuePage.getByText('当前处于只读嵌入模式').waitFor();
    assert.deepEqual(vueErrors, []);
  },
);
