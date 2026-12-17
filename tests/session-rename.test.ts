import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  PierError,
  sessionTitleLimits,
  type Adapter,
  type Message,
  type NativeSession,
  type Session,
  type SessionList,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { DeviceHub, remoteSession } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { FederatedService } from '../apps/daemon/src/federated-service.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createMemoryHubEventBus,
  type HubEventBusMessage,
} from '../apps/daemon/src/storage/event-bus.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';

const execFile = promisify(execFileCallback);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

function createAdapterFixture() {
  const alpha: NativeSession = {
    nativeId: 'alpha-rename',
    title: 'Original Alpha Title',
    cwd: '/workspace/alpha',
    updatedAt: '2026-12-17T08:00:00.000Z',
    activity: { state: 'idle' },
  };
  const beta: NativeSession = {
    nativeId: 'beta-rename',
    title: 'Original Beta Title',
    cwd: '/workspace/beta',
    updatedAt: '2026-12-17T07:55:00.000Z',
    activity: { state: 'failed' },
  };
  const all = [alpha, beta];
  const messagesById = new Map<string, Message[]>([
    [
      alpha.nativeId,
      [
        { id: 'u1', role: 'user', text: 'Check release plan', at: '2026-12-17T07:59:00.000Z' },
        {
          id: 'a1',
          role: 'assistant',
          text: 'Release plan looks ready.',
          at: '2026-12-17T08:00:00.000Z',
        },
      ],
    ],
    [
      beta.nativeId,
      [{ id: 'u2', role: 'user', text: 'Investigate build error', at: '2026-12-17T07:55:00.000Z' }],
    ],
  ]);

  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return all;
    },
    async locate(nativeId) {
      const found = all.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return { nativeId: found.nativeId, cwd: found.cwd };
    },
    async lookup(nativeId) {
      const found = all.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return found;
    },
    async read(nativeId) {
      const found = all.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: found,
        access: { mode: 'reply' },
        messages: messagesById.get(nativeId) ?? [],
      };
    },
    async send() {
      return { nativeId: alpha.nativeId, turnId: 't1' };
    },
  };

  return { alpha, beta, adapter };
}

test(
  'PATCH /api/sessions/:id enforces single-source title overlay, normalization, validation, restart persistence, SSE/HubEventBus, MCP, and CLI',
  { timeout: 45_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-rename-api-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const fixture = createAdapterFixture();
    const service = new PierService(
      [{ adapter: fixture.adapter, source: 'rename-fixture-source' }],
      () => true,
    );
    const journal = new SendJournal(stateDir);
    const eventBus = createMemoryHubEventBus();
    const busMessages: HubEventBusMessage[] = [];
    const unsubBus = eventBus.subscribe((msg) => busMessages.push(msg));
    t.after(() => unsubBus());

    const plugin = createMattersNextPlugin({ worktreeBase: join(stateDir, 'worktrees') });
    let server = buildServer({ service, journal, eventBus, plugins: [plugin] });
    t.after(async () => {
      await server.close().catch(() => {});
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const port = new URL(baseUrl).port;
    const client = new PierClient({ baseUrl, token: journal.token });

    const initialList = await client.list();
    const alpha = initialList.sessions.find((s) => s.nativeId === fixture.alpha.nativeId)!;
    const beta = initialList.sessions.find((s) => s.nativeId === fixture.beta.nativeId)!;
    assert.equal(alpha.title, 'Original Alpha Title');
    assert.equal(alpha.customTitle, undefined);

    // Subscribe to SSE catalog notifications before renaming.
    let catalogEvents = 0;
    let resolveCatalogEvent!: () => void;
    const waitCatalogEvent = new Promise<void>((resolve) => {
      resolveCatalogEvent = resolve;
    });
    const stopStream = client.subscribe(() => {}, {
      onCatalog() {
        catalogEvents++;
        resolveCatalogEvent();
      },
    });
    t.after(() => stopStream());
    // Allow SSE connection to complete initial ready handshake.
    await new Promise((r) => setTimeout(r, 120));
    busMessages.length = 0;

    // 1. Rename with whitespace/newline/control-char normalization.
    const renamed = await client.renameSession(
      alpha.id,
      '   CoDev\r\n\tMain\u0007   Controller   ',
    );
    assert.deepEqual(renamed, {
      sessionId: alpha.id,
      title: 'CoDev Main Controller',
      customTitle: 'CoDev Main Controller',
    });

    // SSE + HubEventBus broadcast immediately.
    await Promise.race([
      waitCatalogEvent,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Expected SSE catalog broadcast after rename')), 4000),
      ),
    ]);
    assert.ok(catalogEvents >= 1);
    assert.ok(busMessages.some((msg) => msg.type === 'catalog.changed'));

    // 2. Single source of truth across GET /api/sessions, GET /api/sessions/:id,
    //    GET /api/sessions/:id/conversation, POST /api/sessions/status, GET /api/attention,
    //    MCP sessions_find & session_read!
    const listAfter = await client.list();
    const listedAlpha = listAfter.sessions.find((s) => s.id === alpha.id)!;
    assert.equal(listedAlpha.title, 'CoDev Main Controller');
    assert.equal(listedAlpha.customTitle, 'CoDev Main Controller');

    const detailAfter = await client.read(alpha.id);
    assert.equal(detailAfter.session.title, 'CoDev Main Controller');
    assert.equal(detailAfter.session.customTitle, 'CoDev Main Controller');

    const convAfter = await client.readConversation(alpha.id);
    assert.equal(convAfter.changed, true);
    assert.equal(convAfter.conversation.session.title, 'CoDev Main Controller');

    const statuses = await client.sessionStatuses([alpha.id]);
    assert.equal(statuses[0]?.found, true);
    assert.equal(statuses[0]?.title, 'CoDev Main Controller');

    const mcpFound = (await client.callAgentTool('sessions_find', {
      query: 'CoDev Main Controller',
    })) as { sessions: Session[] };
    assert.equal(mcpFound.sessions.length, 1);
    assert.equal(mcpFound.sessions[0].id, alpha.id);
    assert.equal(mcpFound.sessions[0].title, 'CoDev Main Controller');

    const mcpRead = (await client.callAgentTool('session_read', {
      sessionId: alpha.id,
    })) as { conversation: { session: Session } };
    assert.equal(mcpRead.conversation.session.title, 'CoDev Main Controller');

    // Also rename beta (failed state -> appears in /api/attention) and confirm attention reflects custom title.
    await client.renameSession(beta.id, 'Urgent Build Triage');
    const attention = await client.attention();
    const betaAttention = attention.items.find((item) => item.sessionId === beta.id);
    assert.equal(betaAttention?.title, 'Urgent Build Triage');

    // 3. Validation: max length boundary (160 allowed with outer padding, 161 rejected 400), 404 on unknown session.
    const maxAllowed = 'x'.repeat(sessionTitleLimits.maxChars);
    const paddedMax = await client.renameSession(alpha.id, `  ${maxAllowed}  `);
    assert.equal(paddedMax.title, maxAllowed);
    assert.equal(paddedMax.customTitle, maxAllowed);

    await assert.rejects(
      () => client.renameSession(alpha.id, 'x'.repeat(sessionTitleLimits.maxChars + 1)),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 400 && err.code === 'invalid_request',
    );
    await assert.rejects(
      () => client.renameSession('codex.000000000000000000000000.nonexistent', 'Ghost'),
      (err: unknown) => err instanceof PierClientError && err.status === 404,
    );

    // 4. Reset via empty / whitespace string and via null restores original runtime title cleanly (even when adapter uses locate!).
    const resetBySpaces = await client.renameSession(alpha.id, '  \n\t  ');
    assert.deepEqual(resetBySpaces, {
      sessionId: alpha.id,
      title: 'Original Alpha Title',
      customTitle: null,
    });
    const listAfterReset = await client.list();
    const alphaReset = listAfterReset.sessions.find((s) => s.id === alpha.id)!;
    assert.equal(alphaReset.title, 'Original Alpha Title');
    assert.equal(alphaReset.customTitle, undefined);

    // 5. CLI thin wrapper: `pier rename <session> <title>` and `pier rename <session> --reset`.
    const cliEnv = { ...process.env, PIER_PORT: port, PIER_STATE_DIR: stateDir };
    const cliSet = await execFile(
      process.execPath,
      [cliEntry, 'rename', alpha.id, 'CLI Renamed Session'],
      { env: cliEnv },
    );
    assert.deepEqual(JSON.parse(cliSet.stdout), {
      sessionId: alpha.id,
      title: 'CLI Renamed Session',
      customTitle: 'CLI Renamed Session',
    });

    const cliList = await execFile(process.execPath, [cliEntry, 'list'], { env: cliEnv });
    const cliListed = (JSON.parse(cliList.stdout) as SessionList).sessions.find(
      (s) => s.id === alpha.id,
    );
    assert.equal(cliListed?.title, 'CLI Renamed Session');

    // 6. Restart persistence: close server & journal, boot brand-new instance from same stateDir.
    stopStream();
    await server.close();

    const journal2 = new SendJournal(stateDir);
    const service2 = new PierService(
      [{ adapter: fixture.adapter, source: 'rename-fixture-source' }],
      () => true,
    );
    server = buildServer({ service: service2, journal: journal2 });
    const baseUrl2 = await server.listen({ host: '127.0.0.1', port: 0 });
    const port2 = new URL(baseUrl2).port;
    const client2 = new PierClient({ baseUrl: baseUrl2, token: journal2.token });

    const persistedList = await client2.list();
    assert.equal(
      persistedList.sessions.find((s) => s.id === alpha.id)?.title,
      'CLI Renamed Session',
    );
    assert.equal(
      persistedList.sessions.find((s) => s.id === beta.id)?.title,
      'Urgent Build Triage',
    );
    const persistedDetail = await client2.read(alpha.id);
    assert.equal(persistedDetail.session.title, 'CLI Renamed Session');

    // CLI `--reset` against restarted server restores original title.
    const cliReset = await execFile(process.execPath, [cliEntry, 'rename', alpha.id, '--reset'], {
      env: { ...process.env, PIER_PORT: port2, PIER_STATE_DIR: stateDir },
    });
    assert.deepEqual(JSON.parse(cliReset.stdout), {
      sessionId: alpha.id,
      title: 'Original Alpha Title',
      customTitle: null,
    });
  },
);

test(
  'PATCH /api/sessions/:id rejects share tokens (read-only & reply), session grants, unauthorized multi-tenant users, and supports owned remote device sessions',
  { timeout: 30_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-rename-acl-'));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const fixture = createAdapterFixture();
    const journal = new SendJournal(stateDir);
    const devices = new DevicesStore(stateDir, 'rename-hub');
    const hub = new DeviceHub(devices);
    const service = new FederatedService(
      [{ adapter: fixture.adapter, source: 'rename-acl-source' }],
      () => true,
      hub,
      journal,
    );

    // Enroll a remote device owned by 'alice' with one remote session.
    const aliceDeviceId = randomUUID();
    const aliceDeviceToken = randomBytes(32).toString('base64url');
    devices.enroll(aliceDeviceId, 'Alice MacBook', aliceDeviceToken, 'alice');
    const remoteLocalId = 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.remote-task-1';
    devices.snapshot(
      aliceDeviceId,
      [
        {
          id: remoteLocalId,
          nativeId: 'remote-task-1',
          agent: 'codex',
          title: 'Remote Native Title',
          cwd: '/Users/alice/app',
          updatedAt: '2026-12-17T08:05:00.000Z',
          activity: { state: 'idle' },
        },
      ],
      [],
    );
    const remoteId = remoteSession(aliceDeviceId, remoteLocalId);

    const server = buildServer({
      service,
      journal,
      hub,
      policy: {
        resolvePrincipal(req) {
          const user = req.headers['x-test-user'];
          if (typeof user === 'string' && user) {
            return { id: user, role: 'user' };
          }
          return undefined;
        },
      },
    });
    t.after(() => server.close());
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const admin = new PierClient({ baseUrl, token: journal.token });
    const alphaId = (await admin.list()).sessions.find(
      (s) => s.nativeId === fixture.alpha.nativeId,
    )!.id;

    // 1. Unauthenticated -> 401.
    const unauthRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(alphaId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should Fail' }),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Both read-only and reply share tokens -> 403 share_scope_denied.
    for (const mode of ['read-only', 'reply'] as const) {
      const share = await admin.createSessionShare(alphaId, {
        password: 'share-password-123',
        mode,
      });
      const login = await admin.loginShare(share.id, 'share-password-123');
      const shareClient = new PierClient({ baseUrl, token: login.token });
      await assert.rejects(
        () => shareClient.renameSession(alphaId, `Hacked via ${mode}`),
        (err: unknown) =>
          err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
      );
      // Shared viewer still reads the custom title set by admin (without leaking customTitle field).
      await admin.renameSession(alphaId, 'Shared Visible Title');
      const sharedDetail = await shareClient.read(alphaId);
      assert.equal(sharedDetail.session.title, 'Shared Visible Title');
      assert.equal(sharedDetail.session.customTitle, undefined);
      await admin.renameSession(alphaId, null);
    }

    // 3. Session grants (read-only & reply) -> 403 share_scope_denied.
    for (const mode of ['read-only', 'reply'] as const) {
      const grant = await admin.issueSessionGrant(alphaId, { mode, ttlSeconds: 600 });
      const grantClient = new PierClient({ baseUrl, token: grant.token });
      await assert.rejects(
        () => grantClient.renameSession(alphaId, `Grant ${mode}`),
        (err: unknown) =>
          err instanceof PierClientError && err.status === 403 && err.code === 'share_scope_denied',
      );
    }

    // 4. Multi-tenant ACL: 'bob' cannot rename Alice's remote session or center session (403);
    //    delegated read-only owner also cannot rename (403); 'alice' CAN rename & reset her owned remote session!
    journal.lockSessionPermissionMode(alphaId, 'read-only');
    journal.setSessionIsolation(alphaId, {
      visibility: 'normal',
      ephemeral: true,
      delegatedOwnerId: 'bob',
    });

    const bobRenameDelegated = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(alphaId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-test-user': 'bob' },
        body: JSON.stringify({ title: 'Bob Takeover' }),
      },
    );
    assert.equal(bobRenameDelegated.status, 403);

    const bobRenameAlice = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(remoteId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'bob' },
      body: JSON.stringify({ title: 'Bob Remote Takeover' }),
    });
    assert.equal(bobRenameAlice.status, 403);

    const aliceRename = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(remoteId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ title: 'Alice Remote Custom Title' }),
    });
    assert.equal(aliceRename.status, 200);
    assert.deepEqual(await aliceRename.json(), {
      sessionId: remoteId,
      title: 'Alice Remote Custom Title',
      customTitle: 'Alice Remote Custom Title',
    });

    const adminCatalog = await admin.list();
    assert.equal(
      adminCatalog.sessions.find((s) => s.id === remoteId)?.title,
      'Alice Remote Custom Title',
    );

    const aliceReset = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(remoteId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-user': 'alice' },
      body: JSON.stringify({ title: null }),
    });
    assert.equal(aliceReset.status, 200);
    assert.deepEqual(await aliceReset.json(), {
      sessionId: remoteId,
      title: 'Remote Native Title',
      customTitle: null,
    });
  },
);
