import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  PierError,
  type Activity,
  type Adapter,
  type PierEvent,
  type Message,
  type NativeChange,
  type NativeSession,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import {
  buildServer,
  createPierHub,
  DeviceHub,
  DeviceNode,
  DevicesStore,
  enrollWithHub,
  remoteSession,
  SendJournal,
  type HubEventMetadata,
} from '../packages/hub/src/index.ts';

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

function createFixtureNode(dir: string, title: string) {
  const nativeId = randomUUID();
  let activity: Activity = { state: 'idle' };
  const session: NativeSession = {
    nativeId,
    cwd: dir,
    title,
    updatedAt: '2026-01-01T00:00:00.000Z',
    activity,
  };
  const messages: Message[] = [{ id: 'm1', role: 'user', text: 'Hello from ' + title }];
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
      messages.push({ id: 'm-' + (messages.length + 1), role: 'user', text });
      session.updatedAt = new Date().toISOString();
      emitChange?.({ nativeId, scope: 'session' });
      return { nativeId, turnId: 'turn-' + sends.length };
    },
    observe: async (listener) => {
      emitChange = listener;
      return () => {
        emitChange = undefined;
      };
    },
  };
  const store = new DevicesStore(dir, title + '-device');
  const journal = new SendJournal(dir);
  const service = new PierService([{ adapter, source: dir }], () => true);
  const hub = new DeviceHub(store);
  const node = new DeviceNode(store, service, journal);
  const daemon = buildServer({ service, journal, hub, node });
  return {
    nativeId,
    sends,
    store,
    node,
    daemon,
    service,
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

test(
  'embeddable multi-user Hub supports direct enrollment, owner isolation, remote MCP scoping, policy overrides, capability grants, CORS allowlist, onEvent, and session_wait',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-hub-embed-'));
    const hubDir = join(root, 'hub');
    const aliceDir = join(root, 'alice');
    const bobDir = join(root, 'bob');
    await Promise.all([
      mkdir(hubDir, { mode: 0o700 }),
      mkdir(aliceDir, { mode: 0o700 }),
      mkdir(bobDir, { mode: 0o700 }),
    ]);

    const serviceToken = 'svc-' + randomBytes(24).toString('base64url');
    const enrollTokens = new Map([
      ['enroll-alice', { ownerId: 'alice', name: 'Alice MacBook' }],
      ['enroll-bob', { ownerId: 'bob', name: 'Bob Workstation' }],
    ]);
    const userTokens = new Map([
      ['user-alice', { id: 'alice', role: 'user' as const }],
      ['user-bob', { id: 'bob', role: 'user' as const }],
    ]);
    const sharedReads = new Set<string>();
    const observedEvents: Array<{ event: PierEvent; meta: HubEventMetadata }> = [];

    const hub = await createPierHub({
      stateDir: hubDir,
      name: 'platform-hub',
      policy: {
        allowedOrigins: ['https://app.example.com'],
        serviceTokens: [serviceToken],
        resolvePrincipal(req) {
          const auth = req.headers.authorization ?? '';
          const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
          return userTokens.get(token);
        },
        authenticateEnroll({ bearerToken }) {
          return bearerToken ? enrollTokens.get(bearerToken) : undefined;
        },
        authorizeSession(principal, action, ctx) {
          if (ctx.ownerId === principal.id) return true;
          if (action === 'read' && sharedReads.has(`${principal.id}:${ctx.sessionId}`)) return true;
          return false;
        },
      },
      onEvent(event, meta) {
        observedEvents.push({ event, meta });
      },
    });

    const aliceFixture = createFixtureNode(aliceDir, 'Alice Task');
    const bobFixture = createFixtureNode(bobDir, 'Bob Task');

    t.after(async () => {
      await aliceFixture.daemon.close();
      await bobFixture.daemon.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    await aliceFixture.daemon.listen({ host: '127.0.0.1', port: 0 });
    await bobFixture.daemon.listen({ host: '127.0.0.1', port: 0 });

    // 1. Direct login-driven enrollment (no manual pairing codes)
    const aliceEnrolled = await enrollWithHub(aliceFixture.store, {
      origin: hubUrl,
      authToken: 'enroll-alice',
    });
    assert.equal(aliceEnrolled.hubId, hub.hubId);
    assert.equal(aliceEnrolled.ownerId, 'alice');
    await aliceFixture.node.start();

    const bobEnrolled = await enrollWithHub(bobFixture.store, {
      origin: hubUrl,
      authToken: 'enroll-bob',
    });
    assert.equal(bobEnrolled.hubId, hub.hubId);
    assert.equal(bobEnrolled.ownerId, 'bob');
    await bobFixture.node.start();

    // 2. Device hijack protection: Bob cannot re-enroll Alice's deviceId
    const hijackRes = await fetch(hubUrl + '/api/device-enroll', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer enroll-bob',
      },
      body: JSON.stringify({
        deviceId: aliceFixture.store.id,
        name: 'Hijack attempt',
        token: randomBytes(32).toString('base64url'),
      }),
    });
    assert.equal(hijackRes.status, 409);
    const hijackJson = (await hijackRes.json()) as { error: { code: string } };
    assert.equal(hijackJson.error.code, 'device_owner_conflict');

    // Wait for both nodes to connect and publish their sessions
    const adminClient = new PierClient({ baseUrl: hubUrl, token: serviceToken });
    const aliceClient = new PierClient({ baseUrl: hubUrl, token: 'user-alice' });
    const bobClient = new PierClient({ baseUrl: hubUrl, token: 'user-bob' });

    const aliceLocalId = (await aliceFixture.service.list()).sessions[0].id;
    const bobLocalId = (await bobFixture.service.list()).sessions[0].id;
    const aliceSessionId = remoteSession(aliceFixture.store.id, aliceLocalId);
    const bobSessionId = remoteSession(bobFixture.store.id, bobLocalId);

    await waitFor(async () => {
      const list = await adminClient.list();
      const ids = new Set(list.sessions.map((s) => s.id));
      return ids.has(aliceSessionId) && ids.has(bobSessionId);
    });

    // 3. Admin & serviceTokens see both users' devices and sessions
    const adminDevices = await adminClient.devices();
    assert.equal(adminDevices.devices.length, 2);
    assert.deepEqual(
      adminDevices.devices.map((d) => ({ name: d.name, ownerId: d.ownerId, online: d.online })),
      [
        { name: 'Alice MacBook', ownerId: 'alice', online: true },
        { name: 'Bob Workstation', ownerId: 'bob', online: true },
      ],
    );

    // 4. Multi-user isolation: Alice sees only Alice, Bob sees only Bob
    const aliceDevices = await aliceClient.devices();
    assert.deepEqual(
      aliceDevices.devices.map((d) => d.id),
      [aliceFixture.store.id],
    );
    const bobDevices = await bobClient.devices();
    assert.deepEqual(
      bobDevices.devices.map((d) => d.id),
      [bobFixture.store.id],
    );

    const aliceSessions = await aliceClient.list();
    assert.deepEqual(
      aliceSessions.sessions.map((s) => s.id),
      [aliceSessionId],
    );
    const bobSessions = await bobClient.list();
    assert.deepEqual(
      bobSessions.sessions.map((s) => s.id),
      [bobSessionId],
    );

    // Alice can read own session, cannot read/reply Bob's session, cannot delete Bob's device, cannot read admin password
    const aliceDetail = await aliceClient.read(aliceSessionId);
    assert.equal(aliceDetail.session.title, 'Alice Task');
    await assert.rejects(
      () => aliceClient.read(bobSessionId),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 403 &&
        err.code === 'session_access_denied',
    );
    await assert.rejects(
      () => aliceClient.send(bobSessionId, 'Intrusion', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError &&
        err.status === 403 &&
        err.code === 'session_access_denied',
    );
    await assert.rejects(
      () => aliceClient.revokeDevice(bobFixture.store.id),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'device_access_denied',
    );
    await assert.rejects(
      () => aliceClient.runtimes({ deviceId: bobFixture.store.id }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'device_access_denied',
    );
    const aliceOwnRuntimes = await aliceClient.runtimes({ deviceId: aliceFixture.store.id });
    assert.ok(Array.isArray(aliceOwnRuntimes));
    await assert.rejects(
      () => aliceClient.generatedAccessPassword(),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // 5. Remote MCP agent.call from Alice's device is strictly owner-isolated
    const remoteAliceDevices = (await aliceFixture.node.callAgentTool({
      tool: 'workspace_devices',
      args: {},
    })) as { devices: Array<{ id: string }> };
    assert.deepEqual(
      remoteAliceDevices.devices.map((d) => d.id),
      [aliceFixture.store.id],
    );
    const remoteAliceFind = (await aliceFixture.node.callAgentTool({
      tool: 'sessions_find',
      args: { query: '', limit: 10 },
    })) as { sessions: Array<{ id: string }> };
    assert.deepEqual(
      remoteAliceFind.sessions.map((s) => s.id),
      [aliceSessionId],
    );
    await assert.rejects(
      () =>
        aliceFixture.node.callAgentTool({
          tool: 'session_read',
          args: { sessionId: bobSessionId, turns: 2 },
        }),
      (err: unknown) =>
        err instanceof PierError && err.status === 403 && err.code === 'session_access_denied',
    );

    // 6. Dynamic authorizeSession policy override: grant Alice read-only access to Bob's session
    sharedReads.add(`alice:${bobSessionId}`);
    const sharedBobDetail = await aliceClient.read(bobSessionId);
    assert.equal(sharedBobDetail.session.title, 'Bob Task');
    const sharedViaMcp = (await aliceFixture.node.callAgentTool({
      tool: 'session_read',
      args: { sessionId: bobSessionId, turns: 2 },
    })) as { changed: boolean };
    assert.equal(sharedViaMcp.changed, true);
    // Reply is still denied for Alice
    await assert.rejects(
      () => aliceClient.send(bobSessionId, 'Should still fail', randomUUID()),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // 7. Passwordless single-session Capability Grants (read-only & reply & revocation)
    const readGrant = await adminClient.issueSessionGrant(aliceSessionId, {
      mode: 'read-only',
      ttlSeconds: 300,
      subject: 'reviewer-1',
    });
    assert.equal(readGrant.sessionId, aliceSessionId);
    assert.equal(readGrant.mode, 'read-only');
    assert.equal(readGrant.subject, 'reviewer-1');
    assert.ok(readGrant.token.length >= 32);

    const listedGrants = await adminClient.listSessionGrants(aliceSessionId);
    assert.equal(listedGrants.length, 1);
    assert.equal(listedGrants[0].grantId, readGrant.grantId);
    assert.equal('token' in listedGrants[0], false);

    const readGrantClient = new PierClient({ baseUrl: hubUrl, token: readGrant.token });
    const grantedDetail = await readGrantClient.read(aliceSessionId);
    assert.equal(grantedDetail.access.mode, 'read-only');
    assert.equal(grantedDetail.session.title, 'Alice Task');
    // Scoped grant can wait on its own session
    const grantWait = await readGrantClient.waitSession(aliceSessionId, {
      until: 'idle',
      timeoutSeconds: 2,
    });
    assert.equal(grantWait.matched, true);
    // Scoped read-only grant cannot send, read other sessions, list catalog, or mint new grants
    await assert.rejects(
      () => readGrantClient.send(aliceSessionId, 'Blocked', randomUUID()),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
    );
    await assert.rejects(
      () => readGrantClient.read(bobSessionId),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () => readGrantClient.list(),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );
    await assert.rejects(
      () => readGrantClient.issueSessionGrant(aliceSessionId),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // Reply grant minted in-process via hub.issueSessionGrant can send to its single session only
    const replyGrant = await hub.issueSessionGrant(aliceSessionId, {
      mode: 'reply',
      ttlSeconds: 300,
      subject: 'orchestrator',
    });
    const replyGrantClient = new PierClient({ baseUrl: hubUrl, token: replyGrant.token });
    await replyGrantClient.send(aliceSessionId, 'Approved by grant', randomUUID());
    assert.deepEqual(aliceFixture.sends, ['Approved by grant']);
    await assert.rejects(
      () => replyGrantClient.send(bobSessionId, 'Wrong session', randomUUID()),
      (err: unknown) => err instanceof PierClientError && err.status === 403,
    );

    // Revoking readGrant immediately invalidates it
    await adminClient.revokeSessionGrant(aliceSessionId, readGrant.grantId);
    await assert.rejects(
      () => readGrantClient.read(aliceSessionId),
      (err: unknown) => err instanceof PierClientError && err.status === 401,
    );

    // 8. Explicit CORS allowlist & strict rejection of unlisted origins
    const preflightOk = await fetch(hubUrl + '/api/sessions', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com' },
    });
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.equal(preflightOk.headers.get('access-control-allow-credentials'), 'true');
    assert.match(preflightOk.headers.get('vary') ?? '', /Origin/i);

    const corsGetOk = await fetch(hubUrl + '/api/sessions', {
      headers: {
        origin: 'https://app.example.com',
        authorization: 'Bearer user-alice',
      },
    });
    assert.equal(corsGetOk.status, 200);
    assert.equal(corsGetOk.headers.get('access-control-allow-origin'), 'https://app.example.com');

    const preflightDenied = await fetch(hubUrl + '/api/sessions', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(preflightDenied.status, 403);

    const corsGetDenied = await fetch(hubUrl + '/api/sessions', {
      headers: {
        origin: 'https://evil.example',
        authorization: 'Bearer user-alice',
      },
    });
    assert.equal(corsGetDenied.status, 403);

    // 9. Unfiltered SSE isolation for role: 'user'
    const aliceSseEvents: PierEvent[] = [];
    let aliceSseReady = false;
    const closeAliceSse = aliceClient.subscribe((event) => aliceSseEvents.push(event), {
      onReady: () => {
        aliceSseReady = true;
      },
    });
    t.after(closeAliceSse);
    await waitFor(() => aliceSseReady);

    bobFixture.setActivity({ state: 'running' });
    aliceFixture.setActivity({ state: 'running' });
    await waitFor(() =>
      aliceSseEvents.some((e) => e.sessionId === aliceSessionId && e.type === 'session.activity'),
    );
    await delay(250);
    assert.equal(
      aliceSseEvents.some((e) => e.sessionId === bobSessionId),
      false,
      'Alice unfiltered SSE stream must never receive Bob events',
    );
    closeAliceSse();

    // 10. Real-time onEvent callback + event-driven session_wait (turn_end, approval, timeout)
    const waitTurnPromise = aliceClient.waitSession(aliceSessionId, {
      until: 'turn_end',
      timeoutSeconds: 10,
    });
    await delay(150);
    aliceFixture.emitTurnCompleted('turn-live-99');
    const turnResult = await waitTurnPromise;
    assert.equal(turnResult.matched, true);
    assert.equal(turnResult.timedOut, false);
    assert.equal(turnResult.sessionId, aliceSessionId);
    assert.equal(turnResult.activity.state, 'idle');

    // Verify in-process onEvent observed the event with ownerId + deviceId metadata
    await waitFor(() =>
      observedEvents.some(
        (item) =>
          item.event.sessionId === aliceSessionId &&
          item.event.type === 'turn.completed' &&
          item.meta.ownerId === 'alice' &&
          item.meta.deviceId === aliceFixture.store.id,
      ),
    );

    // Verify waiting for approval wakes up immediately
    const waitApprovalPromise = aliceClient.waitSession(aliceSessionId, {
      until: 'approval',
      timeoutSeconds: 10,
    });
    await delay(150);
    aliceFixture.setActivity({ state: 'waiting-approval' });
    const approvalResult = await waitApprovalPromise;
    assert.equal(approvalResult.matched, true);
    assert.equal(approvalResult.timedOut, false);
    assert.equal(approvalResult.activity.state, 'waiting-approval');

    // Verify timeout returns cleanly with timedOut: true (HTTP 200)
    const timeoutResult = await aliceClient.waitSession(aliceSessionId, {
      until: 'turn_end',
      timeoutSeconds: 1,
    });
    assert.equal(timeoutResult.matched, false);
    assert.equal(timeoutResult.timedOut, true);
    assert.equal(timeoutResult.reason, 'timeout');
  },
);

test('allowedOrigins rejects wildcard * at startup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-hub-wildcard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(
    () =>
      createPierHub({
        stateDir: dir,
        policy: { allowedOrigins: ['*'] },
      }),
    (err: unknown) => err instanceof PierError && err.code === 'invalid_allowed_origin',
  );
});

test(
  'CLI supports direct hub enrollment (--hub --auth-command), session wait, and capability grants',
  { timeout: 30_000 },
  async (t) => {
    const execFileAsync = promisify(execFile);
    const cliPath = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'pier-hub-cli-'));
    const hubDir = join(root, 'hub');
    const nodeDir = join(root, 'carol');
    await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(nodeDir, { mode: 0o700 })]);

    const hub = await createPierHub({
      stateDir: hubDir,
      policy: {
        authenticateEnroll({ bearerToken }) {
          return bearerToken === 'sso-carol-token'
            ? { ownerId: 'carol', name: 'Carol Laptop' }
            : undefined;
        },
      },
    });
    const carolFixture = createFixtureNode(nodeDir, 'Carol Session');
    t.after(async () => {
      await carolFixture.daemon.close();
      await hub.close();
      await rm(root, { recursive: true, force: true });
    });

    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    const nodeUrl = await carolFixture.daemon.listen({ host: '127.0.0.1', port: 0 });
    const nodePort = new URL(nodeUrl).port;
    const hubPort = new URL(hubUrl).port;

    const runCli = async (stateDir: string, port: string, args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
        env: { ...process.env, PIER_STATE_DIR: stateDir, PIER_PORT: port },
      });
      return JSON.parse(stdout);
    };

    // Enroll node via CLI `pier join --hub ... --auth-command ...`
    const enrolled = (await runCli(nodeDir, nodePort, [
      'join',
      '--hub',
      hubUrl,
      '--auth-command',
      'printf sso-carol-token',
    ])) as { hubId: string; ownerId: string };
    assert.equal(enrolled.hubId, hub.hubId);
    assert.equal(enrolled.ownerId, 'carol');

    const localId = (await carolFixture.service.list()).sessions[0].id;
    const remoteId = remoteSession(carolFixture.store.id, localId);
    await waitFor(() => hub.hub.online(carolFixture.store.id));
    await waitFor(async () => (await hub.service.list()).sessions.some((s) => s.id === remoteId));

    // Wait via CLI `pier wait`
    const waited = (await runCli(hubDir, hubPort, [
      'wait',
      remoteId,
      '--until',
      'idle',
      '--timeout',
      '5',
    ])) as { matched: boolean; timedOut: boolean };
    assert.equal(waited.matched, true);
    assert.equal(waited.timedOut, false);

    // Issue, list, and revoke passwordless capability grant via CLI `pier grant`
    const created = (await runCli(hubDir, hubPort, [
      'grant',
      'create',
      remoteId,
      '--mode',
      'read-only',
      '--ttl',
      '300',
      '--subject',
      'cli-viewer',
    ])) as { grantId: string; token: string; mode: string; subject: string };
    assert.equal(created.mode, 'read-only');
    assert.equal(created.subject, 'cli-viewer');
    assert.ok(created.token.length >= 32);

    const listed = (await runCli(hubDir, hubPort, ['grant', 'list', remoteId])) as Array<{
      grantId: string;
    }>;
    assert.deepEqual(
      listed.map((g) => g.grantId),
      [created.grantId],
    );

    const revoked = (await runCli(hubDir, hubPort, [
      'grant',
      'revoke',
      remoteId,
      created.grantId,
    ])) as { ok: boolean };
    assert.equal(revoked.ok, true);
    assert.deepEqual(await runCli(hubDir, hubPort, ['grant', 'list', remoteId]), []);
  },
);
