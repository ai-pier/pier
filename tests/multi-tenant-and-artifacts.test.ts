import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  PierError,
  computeSessionAttention,
  type Activity,
  type Adapter,
  type Message,
  type NativeChange,
  type NativeSession,
  type PierEvent,
  type Session,
} from '../packages/core/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  createPierHub,
  createPierNode,
  createWebhookEventListener,
  createWebhookHubPolicy,
} from '../packages/hub/src/index.ts';
import { MattersClient, MattersStore, createMattersPlugin } from '../plugins/matters/src/index.ts';
import { DEFAULT_ROLE_PROMPTS } from '../plugins/matters/src/prompts.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';

const run = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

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
    await delay(50);
  }
  throw lastError ?? new Error('Timed out waiting for condition');
}

function createMockAdapter(
  cwd: string,
  title: string,
  options: {
    initialActivity?: Activity;
    initialMessages?: Message[];
    updatedAt?: string;
    canFork?: boolean;
    canCreate?: boolean;
  } = {},
) {
  const nativeId = randomUUID();
  let activity: Activity = options.initialActivity ?? { state: 'idle' };
  const sessions = new Map<string, { session: NativeSession; messages: Message[] }>();
  const initialSession: NativeSession = {
    nativeId,
    cwd,
    title,
    updatedAt: options.updatedAt ?? new Date().toISOString(),
    activity,
  };
  const initialMessages: Message[] = options.initialMessages ?? [
    { id: 'm1', turnId: 't1', role: 'user', text: 'Initial prompt for ' + title },
    { id: 'm2', turnId: 't1', role: 'assistant', text: 'Secret summary for ' + title },
  ];
  sessions.set(nativeId, { session: initialSession, messages: [...initialMessages] });

  let emitChange: ((change: NativeChange) => void) | undefined;
  const sends: Array<{ nativeId: string; text: string }> = [];
  const createdTexts: string[] = [];
  const forkedTexts: string[] = [];

  const adapter: Adapter = {
    agent: 'codex',
    ...(options.canCreate && { supportsPierMcp: true }),
    ...(options.canCreate && {
      async create(dir, text) {
        createdTexts.push(text);
        const id = randomUUID();
        const now = new Date().toISOString();
        sessions.set(id, {
          session: {
            nativeId: id,
            cwd: dir,
            title: text.slice(0, 40),
            updatedAt: now,
            activity: { state: 'idle' },
          },
          messages: [
            { id: 'u1', turnId: 't1', role: 'user', text },
            { id: 'a1', turnId: 't1', role: 'assistant', text: 'Created reply' },
          ],
        });
        emitChange?.({ nativeId: id, scope: 'session' });
        return { nativeId: id, turnId: 't1' };
      },
    }),
    ...(options.canFork && {
      async fork(sourceId, forkOpts) {
        if (!sessions.has(sourceId)) throw new PierError('session_not_found', 'Not found', 404);
        forkedTexts.push(forkOpts.text ?? '');
        const id = randomUUID();
        const now = new Date().toISOString();
        sessions.set(id, {
          session: {
            nativeId: id,
            cwd,
            title: 'Forked ' + title,
            updatedAt: now,
            activity: { state: 'idle' },
          },
          messages: [{ id: 'f1', turnId: 't1', role: 'user', text: forkOpts.text ?? '' }],
        });
        return { nativeId: id, turnId: 't1' };
      },
    }),
    list: async () => [...sessions.values()].map((entry) => ({ ...entry.session })),
    lookup: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return { ...entry.session };
    },
    read: async (id) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      return {
        session: { ...entry.session },
        access: { mode: 'reply' },
        messages: [...entry.messages],
      };
    },
    send: async (id, text) => {
      const entry = sessions.get(id);
      if (!entry) throw new PierError('session_not_found', '会话不存在。', 404);
      sends.push({ nativeId: id, text });
      const turnId = 't-' + (sends.length + 1);
      entry.messages.push({ id: 'u-' + sends.length, turnId, role: 'user', text });
      entry.messages.push({
        id: 'a-' + sends.length,
        turnId,
        role: 'assistant',
        text: 'Echo: ' + text,
      });
      entry.session.updatedAt = new Date().toISOString();
      emitChange?.({
        nativeId: id,
        scope: 'messages',
        transition: { type: 'turn.completed', turnId },
      });
      return { nativeId: id, turnId };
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
    createdTexts,
    forkedTexts,
    setActivity(next: Activity) {
      activity = next;
      const entry = sessions.get(nativeId)!;
      entry.session.activity = next;
      entry.session.updatedAt = new Date().toISOString();
      emitChange?.({ nativeId, scope: 'session' });
    },
  };
}

test('Task 1: generic resource ACL, Matters multi-tenant isolation, legacy SQLite migration, and signed MatterGrant', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-acl-'));
  const hubDir = join(root, 'hub');
  const legacyDir = join(root, 'legacy');
  await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(legacyDir, { mode: 0o700 })]);
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Verify legacy matters.sqlite without owner_id/scope_key migrates cleanly and preserves rows.
  const legacyDb = new DatabaseSync(join(legacyDir, 'matters.sqlite'));
  legacyDb.exec(`
    CREATE TABLE matters (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      default_max_auto_rounds INTEGER NOT NULL DEFAULT 3,
      auto_wake_supervisors INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO matters VALUES ('legacy-1', NULL, 'Legacy Matter', 'Old data', 'active', 3, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  legacyDb.close();
  const migratedStore = new MattersStore(legacyDir);
  const legacyMatter = migratedStore.getMatter('legacy-1');
  assert.equal(legacyMatter?.title, 'Legacy Matter');
  assert.equal(legacyMatter?.ownerId, undefined);
  assert.equal(legacyMatter?.scopeKey, undefined);
  migratedStore.close();

  // 2. Start webhook ACL mock server verifying HMAC signatures & resourceAclUrl
  const webhookSecret = 'whsec-track2-resource-acl';
  let allowBobReadTeamAlpha = false;
  let forceAclError = false;
  const aclCalls: Array<Record<string, unknown>> = [];
  const aclHeaders: Array<Record<string, string | string[] | undefined>> = [];

  const mockAcl = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const sig = req.headers['x-pier-webhook-signature'];
    const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    if (sig !== expected) {
      res.writeHead(401).end();
      return;
    }
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    if (req.url === '/auth/resolve') {
      const auth = String(
        (body.headers as Record<string, string> | undefined)?.authorization ?? '',
      );
      if (auth === 'Bearer alice-jwt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ principal: { id: 'alice', role: 'user' } }));
        return;
      }
      if (auth === 'Bearer bob-jwt') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ principal: { id: 'bob', role: 'user' } }));
        return;
      }
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/auth/resource-acl') {
      aclCalls.push(body);
      aclHeaders.push({ ...req.headers });
      if (forceAclError) {
        res.writeHead(500).end();
        return;
      }
      const principal = body.principal as { id?: string } | undefined;
      const allowed =
        allowBobReadTeamAlpha &&
        principal?.id === 'bob' &&
        body.pluginId === 'matters' &&
        body.resourceType === 'matter' &&
        body.action === 'read' &&
        body.scopeKey === 'team-alpha';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allowed }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => mockAcl.listen(0, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => mockAcl.close(() => r())));
  const aclAddr = mockAcl.address();
  assert.ok(aclAddr && typeof aclAddr !== 'string');
  const aclBase = `http://127.0.0.1:${aclAddr.port}`;

  const policy = createWebhookHubPolicy({
    authResolveUrl: `${aclBase}/auth/resolve`,
    resourceAclUrl: `${aclBase}/auth/resource-acl`,
    webhookSecret,
    webhookForwardHeaders: [
      'x-trace-id',
      'x-canary-lane',
      'authorization',
      'cookie',
      'x-pier-spoof',
    ],
  });
  const hub = await createPierHub({
    stateDir: hubDir,
    policy,
    plugins: [createMattersPlugin()],
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const adminClient = new PierClient({ baseUrl, token: hub.masterToken });
  const aliceClient = new PierClient({ baseUrl, token: 'alice-jwt' });
  const bobClient = new PierClient({ baseUrl, token: 'bob-jwt' });
  const adminMatters = new MattersClient(adminClient);
  const aliceMatters = new MattersClient(aliceClient);
  const bobMatters = new MattersClient(bobClient);

  assert.deepEqual(await adminMatters.getExperimentalSettings(), {
    enabled: false,
    autoGroupEnabled: true,
    autoWorktreeEnabled: false,
    dispatchProfiles: {},
    rolePrompts: {},
    defaultRolePrompts: DEFAULT_ROLE_PROMPTS,
  });
  await assert.rejects(() => aliceMatters.getExperimentalSettings(), { status: 403 });
  await assert.rejects(() => aliceMatters.updateExperimentalSettings({ enabled: true }), {
    status: 403,
  });
  for (const body of [
    { enabled: 'true' },
    { experimental: true },
    { rolePrompts: { plan: '字'.repeat(4001) } },
    { rolePrompts: { admin: 'no' } },
    { dispatchProfiles: { work: { token: 'no' } } },
  ]) {
    await assert.rejects(
      () =>
        adminClient.requestJson('/api/matters/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      { status: 400 },
    );
  }
  assert.equal(
    (await adminMatters.updateExperimentalSettings({ rolePrompts: { work: '字'.repeat(4000) } }))
      .enabled,
    false,
  );

  // Admin mode works with zero friction (ownerId undefined)
  const adminMatter = await adminMatters.createMatter({ title: 'Admin Global Matter' });
  assert.equal(adminMatter.ownerId, undefined);

  // Alice creates a Matter; ownerId is auto-assigned to 'alice' and scopeKey preserved
  const aliceMatter = await aliceMatters.createMatter({
    title: 'Alice Confidential',
    scopeKey: 'team-alpha',
  });
  assert.equal(aliceMatter.ownerId, 'alice');
  assert.equal(aliceMatter.scopeKey, 'team-alpha');
  await aliceMatters.upsertMatterMemory(aliceMatter.id, {
    key: 'spec',
    title: 'Spec',
    content: 'Alice private spec',
  });

  // Alice cannot spoof another user as ownerId
  await assert.rejects(() => aliceMatters.createMatter({ title: 'Spoofed', ownerId: 'bob' }), {
    status: 403,
  });

  // Bob creates his own Matter
  const bobMatter = await bobMatters.createMatter({ title: 'Bob Private' });
  assert.equal(bobMatter.ownerId, 'bob');

  // Strict list & workspace isolation
  const aliceList = await aliceMatters.listMatters();
  assert.deepEqual(
    aliceList.map((m) => m.id),
    [aliceMatter.id],
  );
  const bobWorkspace = await bobMatters.mattersWorkspace();
  assert.equal(bobWorkspace.experimental, undefined);
  assert.equal(bobWorkspace.intakes, undefined);
  await assert.rejects(bobMatters.listProjectRoots(bobMatter.id), { status: 403 });
  await assert.rejects(bobMatters.intakeCandidates(randomUUID()), { status: 403 });
  assert.deepEqual(
    bobWorkspace.matters.map((m) => m.id),
    [bobMatter.id],
  );
  assert.equal(bobWorkspace.memoryCounts[aliceMatter.id], undefined);

  // Cross-tenant access denied (403) via resourceAclUrl
  await assert.rejects(() => bobMatters.getMatter(aliceMatter.id), { status: 403 });
  await assert.rejects(
    () =>
      bobMatters.upsertMatterMemory(aliceMatter.id, {
        key: 'hack',
        title: 'Hack',
        content: 'Blocked',
      }),
    { status: 403 },
  );
  await assert.rejects(() => bobMatters.deleteMatter(aliceMatter.id), { status: 403 });
  assert.ok(aclCalls.some((c) => c.pluginId === 'matters' && c.resourceId === aliceMatter.id));

  // When resourceAclUrl allows Bob read on team-alpha, Bob can read and allowlisted headers forward safely
  allowBobReadTeamAlpha = true;
  const bobReadRes = await fetch(`${baseUrl}/api/matters/${encodeURIComponent(aliceMatter.id)}`, {
    headers: {
      authorization: 'Bearer bob-jwt',
      cookie: 'session=secret-cookie',
      'x-trace-id': 'trace-res-acl-42',
      'x-canary-lane': 'canary-blue',
      'x-pier-spoof': 'blocked-header',
    },
  });
  assert.equal(bobReadRes.status, 200);
  const bobRead = (await bobReadRes.json()) as {
    matter: { id: string };
    memory: { own: Array<{ content: string }> };
  };
  assert.equal(bobRead.matter.id, aliceMatter.id);
  assert.equal(bobRead.memory.own[0]?.content, 'Alice private spec');
  const forwardedAclHeader = aclHeaders.at(-1)!;
  assert.equal(forwardedAclHeader['x-trace-id'], 'trace-res-acl-42');
  assert.equal(forwardedAclHeader['x-canary-lane'], 'canary-blue');
  assert.equal(forwardedAclHeader['authorization'], undefined);
  assert.equal(forwardedAclHeader['cookie'], undefined);
  assert.equal(forwardedAclHeader['x-pier-spoof'], undefined);
  await assert.rejects(() => bobMatters.updateMatter(aliceMatter.id, { title: 'Hijack' }), {
    status: 403,
  });
  await assert.rejects(() => bobMatters.issueMatterGrant(aliceMatter.id), { status: 403 });

  // Fail-closed when resourceAclUrl errors (500)
  forceAclError = true;
  await assert.rejects(() => bobMatters.getMatter(aliceMatter.id), { status: 403 });
  forceAclError = false;
  allowBobReadTeamAlpha = false;

  // 3. MatterGrant short-lived signed tokens (read-only, collaborate, tamper, revoke, expiry)
  const roGrant = await aliceMatters.issueMatterGrant(aliceMatter.id, {
    mode: 'read-only',
    ttlSeconds: 300,
    subject: 'guest-reviewer',
  });
  assert.match(roGrant.token, /^pmg_/);
  const listedGrants = await aliceMatters.listMatterGrants(aliceMatter.id);
  assert.equal(listedGrants.length, 1);
  assert.equal(listedGrants[0].grantId, roGrant.grantId);
  assert.equal('token' in listedGrants[0], false);

  const roClient = new PierClient({ baseUrl, token: roGrant.token });
  const roMatters = new MattersClient(roClient);
  await assert.rejects(() => roMatters.getExperimentalSettings(), { status: 403 });
  await assert.rejects(() => roMatters.updateExperimentalSettings({ enabled: true }), {
    status: 403,
  });
  // Read granted matter & memory succeeds
  assert.equal((await roMatters.getMatter(aliceMatter.id)).matter.title, 'Alice Confidential');
  assert.equal((await roMatters.getMatterMemory(aliceMatter.id)).own.length, 1);
  // Write, workspace, other matter, and Core routes are strictly rejected
  await assert.rejects(
    () =>
      roMatters.upsertMatterMemory(aliceMatter.id, {
        key: 'denied',
        title: 'Denied',
        content: 'Read-only grant cannot write',
      }),
    { status: 403 },
  );
  await assert.rejects(() => roMatters.listMatters(), { status: 403 });
  await assert.rejects(() => roMatters.mattersWorkspace(), { status: 403 });
  await assert.rejects(() => roMatters.getMatter(bobMatter.id), { status: 403 });
  await assert.rejects(() => roClient.list(), { status: 401 });
  await assert.rejects(() => roClient.attention(), { status: 401 });

  // Collaborate grant allows writing memory but still blocks manage (delete / issue grant / patch matter)
  const collabGrant = await aliceMatters.issueMatterGrant(aliceMatter.id, {
    mode: 'collaborate',
    ttlSeconds: 300,
  });
  const collabMatters = new MattersClient(new PierClient({ baseUrl, token: collabGrant.token }));
  await collabMatters.upsertMatterMemory(aliceMatter.id, {
    key: 'collab-note',
    title: 'Collab',
    content: 'Added by collaborate grant',
  });
  await assert.rejects(() => collabMatters.deleteMatter(aliceMatter.id), { status: 403 });
  await assert.rejects(() => collabMatters.issueMatterGrant(aliceMatter.id), { status: 403 });

  // Tampered grant token rejected with 401
  const tampered = new MattersClient(
    new PierClient({
      baseUrl,
      token: roGrant.token.slice(0, -1) + (roGrant.token.endsWith('A') ? 'B' : 'A'),
    }),
  );
  await assert.rejects(() => tampered.getMatter(aliceMatter.id), { status: 401 });

  // Revocation immediately invalidates grant
  await aliceMatters.revokeMatterGrant(aliceMatter.id, roGrant.grantId);
  await assert.rejects(() => roMatters.getMatter(aliceMatter.id), { status: 401 });

  // Expiry invalidates short-lived grant
  const shortGrant = await aliceMatters.issueMatterGrant(aliceMatter.id, {
    mode: 'read-only',
    ttlSeconds: 1,
  });
  const shortMatters = new MattersClient(new PierClient({ baseUrl, token: shortGrant.token }));
  assert.equal((await shortMatters.getMatter(aliceMatter.id)).matter.id, aliceMatter.id);
  await delay(1150);
  await assert.rejects(() => shortMatters.getMatter(aliceMatter.id), { status: 401 });
});

test('Task 2: Needs Attention Core rules, GET /api/attention aggregation, plugin attention provider, HMAC webhooks & SSE isolation', async (t) => {
  // 1. Pure Core rule verification
  const now = Date.parse('2026-12-16T12:00:00.000Z');
  const makeSession = (id: string, activity: Activity, updatedAt: string): Session => ({
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/workspace',
    updatedAt,
    activity,
  });
  const pureItems = computeSessionAttention(
    [
      makeSession(
        's-approval',
        { state: 'waiting-approval', since: '2026-12-16T11:50:00.000Z' },
        '2026-12-16T11:50:00.000Z',
      ),
      makeSession(
        's-input',
        { state: 'waiting-input', since: '2026-12-16T11:55:00.000Z' },
        '2026-12-16T11:55:00.000Z',
      ),
      makeSession(
        's-failed-recent',
        { state: 'failed', since: '2026-12-16T10:00:00.000Z' },
        '2026-12-16T11:00:00.000Z',
      ),
      makeSession(
        's-failed-dismissed',
        { state: 'failed', since: '2026-12-16T09:00:00.000Z' },
        '2026-12-16T11:00:00.000Z',
      ),
      makeSession(
        's-failed-stale',
        { state: 'failed', since: '2026-12-10T00:00:00.000Z' },
        '2026-12-10T00:00:00.000Z',
      ),
      makeSession('s-idle', { state: 'idle' }, '2026-12-16T11:59:00.000Z'),
    ],
    {
      now,
      dismissals: { 's-failed-dismissed': '2026-12-16T09:00:00.000Z' },
    },
  );
  assert.deepEqual(
    pureItems.map((i) => [i.sessionId, i.reason, i.severity, i.dismissible]),
    [
      ['s-input', 'waiting-input', 'urgent', false],
      ['s-approval', 'waiting-approval', 'urgent', false],
      ['s-failed-recent', 'failed', 'warning', true],
    ],
  );

  // 2. End-to-end Hub + Matters + Webhook + SSE
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-attention-'));
  const hubDir = join(root, 'hub');
  const aliceDir = join(root, 'alice');
  const bobDir = join(root, 'bob');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(aliceDir, { mode: 0o700 }),
    mkdir(bobDir, { mode: 0o700 }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const webhookSecret = 'whsec-track2-events';
  const webhookEvents: Array<{ event: PierEvent; metadata: Record<string, unknown> }> = [];
  const hookServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const expected = 'sha256=' + createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    assert.equal(req.headers['x-pier-webhook-signature'], expected);
    webhookEvents.push(JSON.parse(rawBody));
    res.writeHead(204).end();
  });
  await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', () => r()));
  t.after(() => new Promise<void>((r) => hookServer.close(() => r())));
  const hookAddr = hookServer.address();
  assert.ok(hookAddr && typeof hookAddr !== 'string');
  const eventWebhookUrl = `http://127.0.0.1:${hookAddr.port}/events`;

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createMattersPlugin()],
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (req.headers.authorization === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
    },
    onEvent: createWebhookEventListener({ eventWebhookUrl, webhookSecret }),
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const aliceClient = new PierClient({ baseUrl, token: 'alice-tok' });
  const bobClient = new PierClient({ baseUrl, token: 'bob-tok' });
  const aliceMatters = new MattersClient(aliceClient);
  const bobMatters = new MattersClient(bobClient);

  const aliceApproval = createMockAdapter(aliceDir, 'Alice Approval', {
    initialActivity: { state: 'waiting-approval', since: new Date().toISOString() },
  });
  const aliceFailed = createMockAdapter(aliceDir, 'Alice Failed', {
    initialActivity: { state: 'failed', since: new Date().toISOString() },
  });
  const bobApproval = createMockAdapter(bobDir, 'Bob Approval', {
    initialActivity: { state: 'waiting-approval', since: new Date().toISOString() },
  });

  const nodeA = createPierNode({
    stateDir: aliceDir,
    name: 'alice-box',
    bindings: [
      { adapter: aliceApproval.adapter, source: aliceDir + '/a1' },
      { adapter: aliceFailed.adapter, source: aliceDir + '/a2' },
    ],
  });
  const nodeB = createPierNode({
    stateDir: bobDir,
    name: 'bob-box',
    bindings: [{ adapter: bobApproval.adapter, source: bobDir + '/b1' }],
  });
  t.after(async () => {
    await nodeA.close();
    await nodeB.close();
  });

  await nodeA.pairWithCode({
    origin: baseUrl,
    code: (await aliceClient.createDevicePairCode({ origin: baseUrl })).code,
  });
  await nodeB.pairWithCode({
    origin: baseUrl,
    code: (await bobClient.createDevicePairCode({ origin: baseUrl })).code,
  });

  const aliceSessions = await waitFor(async () => {
    const list = (await aliceClient.list()).sessions;
    return list.length === 2 ? list : undefined;
  });
  const bobSessions = await waitFor(async () => {
    const list = (await bobClient.list()).sessions;
    return list.length === 1 ? list : undefined;
  });

  const aliceApprovalId = aliceSessions.find((s) => s.title === 'Alice Approval')!.id;
  const aliceFailedId = aliceSessions.find((s) => s.title === 'Alice Failed')!.id;
  const bobApprovalId = bobSessions[0].id;

  // Subscribe Alice to SSE plugin events (must receive Alice's, never Bob's!)
  const aliceSsePluginEvents: PierEvent[] = [];
  const stopSse = aliceClient.subscribe(() => {}, {
    onPluginEvent(evt) {
      aliceSsePluginEvents.push(evt);
    },
  });
  t.after(() => stopSse());
  await delay(150);

  // Create delegations and escalate for both Alice and Bob
  const aliceMatter = await aliceMatters.createMatter({ title: 'Alice Ops' });
  const aliceDel = await aliceMatters.createDelegation({
    matterId: aliceMatter.id,
    supervisorSessionId: aliceApprovalId,
    childSessionId: aliceFailedId,
    goal: 'Fix deployment',
  });
  await aliceMatters.escalateDelegation(aliceDel.id, {
    reason: 'Need production sign-off',
    options: ['Approve', 'Rollback'],
  });

  const bobMatter = await bobMatters.createMatter({ title: 'Bob Ops' });
  const bobDel = await bobMatters.createDelegation({
    matterId: bobMatter.id,
    supervisorSessionId: 'bob-sup',
    childSessionId: bobApprovalId,
    goal: 'Bob private work',
  });
  await bobMatters.escalateDelegation(bobDel.id, { reason: 'Bob private blocker' });

  // Alice's GET /api/attention returns Core (waiting-approval + failed) + Matters (needs-human), zero Bob items
  const aliceSnap = await aliceClient.attention();
  assert.equal(aliceSnap.total, 3);
  assert.ok(
    aliceSnap.items.some(
      (i) =>
        i.source === 'core' && i.reason === 'waiting-approval' && i.sessionId === aliceApprovalId,
    ),
  );
  assert.ok(
    aliceSnap.items.some(
      (i) => i.source === 'core' && i.reason === 'failed' && i.sessionId === aliceFailedId,
    ),
  );
  assert.ok(
    aliceSnap.items.some(
      (i) => i.source === 'matters' && i.reason === 'needs-human' && i.resourceId === aliceDel.id,
    ),
  );
  assert.ok(
    aliceSnap.items.every((i) => i.sessionId !== bobApprovalId && i.resourceId !== bobDel.id),
  );

  // Query filter by sessionIds
  const filtered = await aliceClient.attention({ sessionIds: [aliceApprovalId] });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].sessionId, aliceApprovalId);

  // Complete Alice's delegation and cancel Bob's delegation -> triggers webhook events
  await aliceMatters.updateDelegation(aliceDel.id, { status: 'completed', lastSummary: 'Shipped' });
  await bobMatters.updateDelegation(bobDel.id, { status: 'cancelled' });

  // Verify HMAC-signed webhooks received all three plugin.matters.delegation.* events
  await waitFor(() => {
    const types = new Set(webhookEvents.map((e) => e.event.type));
    return (
      types.has('plugin.matters.delegation.escalated') &&
      types.has('plugin.matters.delegation.completed') &&
      types.has('plugin.matters.delegation.cancelled')
    );
  });
  const escalatedHook = webhookEvents.find(
    (e) =>
      e.event.type === 'plugin.matters.delegation.escalated' && e.event.resourceId === aliceDel.id,
  );
  assert.equal(escalatedHook?.metadata.ownerId, 'alice');
  assert.equal(escalatedHook?.metadata.pluginId, 'matters');

  // Verify SSE received Alice's plugin events and NEVER received Bob's plugin events
  await waitFor(() =>
    aliceSsePluginEvents.some(
      (e) => e.type === 'plugin.matters.delegation.completed' && e.resourceId === aliceDel.id,
    ),
  );
  assert.ok(aliceSsePluginEvents.every((e) => e.resourceId !== bobDel.id));
});

test('Task 3: cross-session @session mention multi-tenant ACL hook (HubSessionAction = mention)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-mention-'));
  const hubDir = join(root, 'hub');
  const aliceDir = join(root, 'alice');
  const bobDir = join(root, 'bob');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(aliceDir, { mode: 0o700 }),
    mkdir(bobDir, { mode: 0o700 }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const aclLog: Array<{
    principalId: string;
    action: string;
    sessionId: string;
    ownerId?: string;
  }> = [];
  let allowAliceReadBob = false;
  let allowAliceMentionBob = false;

  const hub = await createPierHub({
    stateDir: hubDir,
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (req.headers.authorization === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
      authorizeSession(principal, action, ctx) {
        aclLog.push({
          principalId: principal.id,
          action,
          sessionId: ctx.sessionId,
          ownerId: ctx.ownerId,
        });
        if (ctx.ownerId === principal.id) return true;
        if (principal.id === 'alice' && ctx.ownerId === 'bob') {
          if (action === 'read') return allowAliceReadBob;
          if (action === 'mention') return allowAliceMentionBob;
        }
        return false;
      },
    },
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const aliceClient = new PierClient({ baseUrl, token: 'alice-tok' });
  const bobClient = new PierClient({ baseUrl, token: 'bob-tok' });

  const aliceA = createMockAdapter(aliceDir, 'Alice Primary', { canFork: true, canCreate: true });
  const aliceB = createMockAdapter(aliceDir, 'Alice Secondary');
  const bobA = createMockAdapter(bobDir, 'Bob Secret Session');

  const nodeA = createPierNode({
    stateDir: aliceDir,
    name: 'alice-node',
    bindings: [
      { adapter: aliceA.adapter, source: aliceDir + '/1' },
      { adapter: aliceB.adapter, source: aliceDir + '/2' },
    ],
  });
  const nodeB = createPierNode({
    stateDir: bobDir,
    name: 'bob-node',
    bindings: [{ adapter: bobA.adapter, source: bobDir + '/1' }],
  });
  t.after(async () => {
    await nodeA.close();
    await nodeB.close();
  });

  await nodeA.pairWithCode({
    origin: baseUrl,
    code: (await aliceClient.createDevicePairCode({ origin: baseUrl })).code,
  });
  await nodeB.pairWithCode({
    origin: baseUrl,
    code: (await bobClient.createDevicePairCode({ origin: baseUrl })).code,
  });

  const aliceSessions = await waitFor(async () => {
    const list = (await aliceClient.list()).sessions;
    return list.length === 2 ? list : undefined;
  });
  const bobSessions = await waitFor(async () => {
    const list = (await bobClient.list()).sessions;
    return list.length === 1 ? list : undefined;
  });

  const alicePrimaryId = aliceSessions.find((s) => s.title === 'Alice Primary')!.id;
  const aliceSecondaryId = aliceSessions.find((s) => s.title === 'Alice Secondary')!.id;
  const bobSessionId = bobSessions[0].id;

  // 1. Same-owner mention succeeds
  await aliceClient.send(alicePrimaryId, 'Check @Alice Secondary', randomUUID(), {
    mentions: [{ sessionId: aliceSecondaryId, title: 'Alice Secondary', mode: 'summary' }],
  });
  assert.ok(
    aclLog.some(
      (e) =>
        e.principalId === 'alice' && e.action === 'mention' && e.sessionId === aliceSecondaryId,
    ),
  );

  // 2. Cross-owner mention denied (403 mention_access_denied) even when read is granted!
  allowAliceReadBob = true;
  allowAliceMentionBob = false;
  await assert.rejects(
    () =>
      aliceClient.send(alicePrimaryId, 'Leak @Bob', randomUUID(), {
        mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
      }),
    { status: 403, code: 'mention_access_denied' },
  );
  await assert.rejects(
    () =>
      aliceClient.fork(alicePrimaryId, randomUUID(), {
        text: 'Fork leak @Bob',
        mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
      }),
    { status: 403, code: 'mention_access_denied' },
  );
  await assert.rejects(
    () =>
      aliceClient.requestJson('/api/workspace/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: nodeA.deviceId,
          agent: 'codex',
          cwd: aliceDir,
          text: 'Create leak @Bob',
          requestId: randomUUID(),
          pierMcp: 'read-write',
          mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
        }),
      }),
    { status: 403, code: 'mention_access_denied' },
  );
  assert.equal(aliceA.sends.length, 1);

  // 3. When authorizeSession explicitly allows action === 'mention', send/fork/create succeed
  allowAliceMentionBob = true;
  allowAliceReadBob = false;
  await aliceClient.send(alicePrimaryId, 'Collaborate with @Bob', randomUUID(), {
    mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
  });
  assert.equal(aliceA.sends.length, 2);
  assert.match(aliceA.sends[1].text, /Secret summary for Bob Secret Session/);

  await aliceClient.fork(alicePrimaryId, randomUUID(), {
    text: 'Fork with @Bob',
    mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
  });
  assert.equal(aliceA.forkedTexts.length, 1);
  assert.match(aliceA.forkedTexts[0], /Secret summary for Bob Secret Session/);

  await aliceClient.requestJson('/api/workspace/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId: nodeA.deviceId,
      agent: 'codex',
      cwd: aliceDir,
      text: 'Create with @Bob',
      requestId: randomUUID(),
      pierMcp: 'read-write',
      mentions: [{ sessionId: bobSessionId, title: 'Bob', mode: 'summary' }],
    }),
  });
  assert.equal(aliceA.createdTexts.length, 1);
  assert.match(aliceA.createdTexts[0], /Secret summary for Bob Secret Session/);

  // 3b. A forged sourceSessionId lineage reference is a read authorization check:
  // Alice holds mention rights but no read on Bob's session, so the switch/create
  // is rejected before any adapter create and the ACL log records the read probe.
  const aclBeforeForged = aclLog.length;
  await assert.rejects(
    () =>
      aliceClient.requestJson('/api/workspace/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: nodeA.deviceId,
          agent: 'codex',
          cwd: aliceDir,
          text: 'Forged lineage source',
          requestId: randomUUID(),
          sourceSessionId: bobSessionId,
          lineageKind: 'switch-runtime',
        }),
      }),
    { status: 403, code: 'session_access_denied' },
  );
  assert.equal(aliceA.createdTexts.length, 1, 'forged lineage never reaches the adapter');
  assert.ok(
    aclLog
      .slice(aclBeforeForged)
      .some(
        (e) => e.principalId === 'alice' && e.action === 'read' && e.sessionId === bobSessionId,
      ),
  );

  // 4. Clicking @SessionTitle preview uses GET /api/sessions/:id -> authorizeSession('read')
  await assert.rejects(() => aliceClient.read(bobSessionId), {
    status: 403,
    code: 'session_access_denied',
  });
  allowAliceReadBob = true;
  const preview = await aliceClient.read(bobSessionId);
  assert.equal(preview.session.id, bobSessionId);

  // 5. Restricted SessionGrant guest cannot mention other sessions
  const grant = await hub.issueSessionGrant(alicePrimaryId, { mode: 'reply' });
  const guest = new PierClient({ baseUrl, token: grant.token });
  await assert.rejects(
    () =>
      guest.send(alicePrimaryId, 'Guest mention', randomUUID(), {
        mentions: [{ sessionId: aliceSecondaryId }],
      }),
    { status: 403, code: 'share_scope_denied' },
  );
});

test('Task 4: Matters unassign cascade cleanup & symmetric CLI delegations/delegation commands', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-unassign-'));
  const hubDir = join(root, 'hub');
  const homeDir = join(root, 'home');
  await Promise.all([mkdir(hubDir, { mode: 0o700 }), mkdir(homeDir, { mode: 0o700 })]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const hub = await createPierHub({
    stateDir: hubDir,
    plugins: [createMattersPlugin()],
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const port = new URL(baseUrl).port;
  const env = {
    ...process.env,
    HOME: homeDir,
    PIER_STATE_DIR: hubDir,
    PIER_PORT: port,
  };
  const pierCli = async (...args: string[]) =>
    (await run(process.execPath, [cliEntry, ...args], { env })).stdout;

  // Register local matters plugin into this temporary stateDir so CLI loads `pier matter ...`
  await pierCli('plugin', 'add', resolve('plugins/matters/src/index.ts'));

  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const matters = new MattersClient(api);

  const rootMatter = await matters.createMatter({ title: 'Parent Project' });
  const childMatter = await matters.createMatter({ title: 'Sub Project', parentId: rootMatter.id });

  const supId = 'codex.111111111111111111111111.sup-1';
  const childId = 'codex.111111111111111111111111.child-1';
  const childKeepId = 'codex.111111111111111111111111.child-keep';
  await matters.assignSessionMatter(childMatter.id, { sessionId: supId, role: 'coordinator' });
  await matters.assignSessionMatter(childMatter.id, { sessionId: childId, role: 'member' });
  await matters.assignSessionMatter(childMatter.id, { sessionId: childKeepId, role: 'member' });

  const dActive = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Active work',
  });
  const dReview = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Review work',
  });
  await matters.updateDelegation(dReview.id, { status: 'reviewing' });
  const dHuman = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Escalated work',
  });
  await matters.escalateDelegation(dHuman.id, { reason: 'Blocked on schema' });
  const dPaused = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Paused work',
  });
  await matters.updateDelegation(dPaused.id, { status: 'paused-by-human' });
  const dDone = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childId,
    goal: 'Already completed',
  });
  await matters.updateDelegation(dDone.id, { status: 'completed' });

  // Verify symmetric CLI: `pier matter delegations` + `--status` + `pier matter delegation <id> --status ...`
  const listedNeedsHuman = JSON.parse(
    await pierCli('matter', 'delegations', childMatter.id, '--status', 'needs-human'),
  ) as Array<{ id: string; status: string }>;
  assert.deepEqual(
    listedNeedsHuman.map((d) => d.id),
    [dHuman.id],
  );

  // Confirm `GET /api/attention` currently includes dHuman
  assert.ok((await api.attention()).items.some((i) => i.resourceId === dHuman.id));

  // Create a delegation for childKeepId and close via CLI `pier matter delegation`
  const dKeep = await matters.createDelegation({
    matterId: childMatter.id,
    supervisorSessionId: supId,
    childSessionId: childKeepId,
    goal: 'CLI closeable work',
  });
  const cliUpdated = JSON.parse(
    await pierCli(
      'matter',
      'delegation',
      dKeep.id,
      '--status',
      'completed',
      '--summary',
      'Verified via CLI',
    ),
  ) as { id: string; status: string; lastSummary?: string };
  assert.equal(cliUpdated.status, 'completed');
  assert.equal(cliUpdated.lastSummary, 'Verified via CLI');

  // Reopen via `pier matter delegation update <id> --status active` alias, then unassign with --keep-delegations
  const cliReopened = JSON.parse(
    await pierCli('matter', 'delegation', 'update', dKeep.id, '--status', 'active'),
  ) as { status: string };
  assert.equal(cliReopened.status, 'active');

  const keepUnassign = JSON.parse(
    await pierCli('matter', 'unassign', childKeepId, '--keep-delegations'),
  ) as { unbound: boolean; cancelledDelegationIds: string[] };
  assert.equal(keepUnassign.unbound, true);
  assert.deepEqual(keepUnassign.cancelledDelegationIds, []);
  // Cancel dKeep cleanly via CLI now
  await pierCli('matter', 'delegation', dKeep.id, '--status', 'cancelled');

  // Now unassign childId with default cascade cleanup via CLI
  const cascadeResult = JSON.parse(await pierCli('matter', 'unassign', childId)) as {
    unbound: boolean;
    cancelledDelegationIds: string[];
  };
  assert.equal(cascadeResult.unbound, true);
  assert.deepEqual(
    cascadeResult.cancelledDelegationIds.sort(),
    [dActive.id, dReview.id, dHuman.id, dPaused.id].sort(),
  );

  // Verify parent's child summary counts refreshed to 0 active / 0 needs-human
  const parentCtx = await matters.getMatter(rootMatter.id);
  const subSummary = parentCtx.children.find((c) => c.id === childMatter.id)!;
  assert.equal(subSummary.activeDelegations, 0);
  assert.equal(subSummary.needsHumanCount, 0);

  // Verify dDone remained completed and attention queue no longer shows dHuman
  const remaining = await matters.listDelegations({ matterId: childMatter.id });
  assert.equal(remaining.find((d) => d.id === dDone.id)?.status, 'completed');
  assert.equal(
    remaining.filter((d) => d.status !== 'completed' && d.status !== 'cancelled').length,
    0,
  );
  assert.ok(!(await api.attention()).items.some((i) => i.resourceId === dHuman.id));
});

test('Task 5: secure file:// artifact preview (local + federated RPC, whitelist, blacklist, limits, XSS headers, share/tenant isolation, legacy 501)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-artifact-'));
  const hubDir = join(root, 'hub');
  const nodeDir = join(root, 'node');
  const workDir = join(root, 'workspace');
  const scratchDir = join(root, 'outside-scratch');
  const sshDir = join(workDir, '.ssh');
  const subDir = join(workDir, 'subdir');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(nodeDir, { mode: 0o700 }),
    mkdir(workDir, { recursive: true }),
    mkdir(scratchDir, { recursive: true }),
    mkdir(sshDir, { recursive: true }),
    mkdir(subDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const htmlFile = join(workDir, 'report.html');
  const mdFile = join(workDir, 'my notes.md');
  const codeFile = join(workDir, 'app.ts');
  const pngFile = join(workDir, 'diagram.png');
  const svgFile = join(workDir, 'icon.svg');
  const outsideMd = join(scratchDir, 'plan.md');
  const unreferencedSibling = join(workDir, 'sibling.txt');
  const envFile = join(workDir, '.env');
  const envLocalFile = join(workDir, '.env.local');
  const idRsaFile = join(sshDir, 'id_rsa');
  const keyFile = join(workDir, 'tls.key');
  const secretFile = join(workDir, 'client_secret.json');
  const symlinkToEnv = join(workDir, 'innocent-link.txt');
  const danglingSymlink = join(workDir, 'dangling.txt');
  const bigTextFile = join(workDir, 'huge.txt');
  const bigImageFile = join(workDir, 'huge.png');

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  await Promise.all([
    writeFile(htmlFile, '<html><body><script>alert(1)</script><h1>Hi</h1></body></html>'),
    writeFile(mdFile, '# Design Notes\nLine 2\n'),
    writeFile(codeFile, 'export const answer = 42;\n'),
    writeFile(pngFile, pngBytes),
    writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    writeFile(outsideMd, '# Outside CWD Scratch Artifact\n'),
    writeFile(unreferencedSibling, 'Never mentioned in messages'),
    writeFile(envFile, 'API_KEY=super-top-value'),
    writeFile(envLocalFile, 'DB_PASS=12345'),
    writeFile(idRsaFile, '-----BEGIN OPENSSH PRIVATE KEY-----'),
    writeFile(keyFile, 'PRIVATE KEY DATA'),
    writeFile(secretFile, '{"token":"hidden"}'),
    writeFile(bigTextFile, 'x'.repeat(2 * 1024 * 1024 + 10)),
    writeFile(bigImageFile, Buffer.alloc(5 * 1024 * 1024 + 10, 0xab)),
  ]);
  await symlink(envFile, symlinkToEnv);
  await symlink(join(workDir, 'missing-target.txt'), danglingSymlink);

  const fileUri = (p: string, suffix = '') => pathToFileURL(p).href + suffix;
  const sessionMessages: Message[] = [
    {
      id: 'm1',
      turnId: 't1',
      role: 'assistant',
      text: [
        `Rendered [report.html](${fileUri(htmlFile)}) and [notes](${fileUri(mdFile, '#L1-L2')}).`,
        `Code at ${fileUri(codeFile, '#L1')}, image <${fileUri(pngFile)}>, vector ${fileUri(svgFile)}.`,
        `Scratch artifact: [plan.md](${fileUri(outsideMd)}).`,
        `Sensitive refs that must STILL be blocked: ${fileUri(envFile)} ${fileUri(envLocalFile)} ${fileUri(idRsaFile)} ${fileUri(keyFile)} ${fileUri(secretFile)} ${fileUri(symlinkToEnv)}`,
        `Special cases: ${fileUri(subDir)} ${fileUri(danglingSymlink)} ${fileUri(bigTextFile)} ${fileUri(bigImageFile)}`,
      ].join('\n'),
    },
  ];

  const remoteAdapter = createMockAdapter(workDir, 'Remote Artifact Session', {
    initialMessages: sessionMessages,
  });

  const hub = await createPierHub({
    stateDir: hubDir,
    policy: {
      resolvePrincipal(req) {
        if (req.headers.authorization === 'Bearer alice-tok') return { id: 'alice', role: 'user' };
        if (req.headers.authorization === 'Bearer bob-tok') return { id: 'bob', role: 'user' };
        return undefined;
      },
    },
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  const alice = new PierClient({ baseUrl, token: 'alice-tok' });
  const bob = new PierClient({ baseUrl, token: 'bob-tok' });

  const node = createPierNode({
    stateDir: nodeDir,
    name: 'alice-devbox',
    bindings: [{ adapter: remoteAdapter.adapter, source: nodeDir }],
  });
  t.after(() => node.close());

  await node.pairWithCode({
    origin: baseUrl,
    code: (await alice.createDevicePairCode({ origin: baseUrl })).code,
  });

  const sessionId = await waitFor(async () => (await alice.list()).sessions[0]?.id);

  // 1. Valid referenced artifacts over federated WSS RPC (HTML, MD with URI encoding + #L anchor, TS, PNG, SVG, outside-cwd)
  const htmlRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/artifact?path=${encodeURIComponent(htmlFile)}`,
    { headers: { authorization: 'Bearer alice-tok' } },
  );
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /^application\/json\b/i);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const htmlArtifact = (await htmlRes.json()) as {
    kind: string;
    mimeType: string;
    content?: string;
    name: string;
  };
  assert.equal(htmlArtifact.kind, 'html');
  assert.equal(htmlArtifact.name, 'report.html');
  assert.match(htmlArtifact.content ?? '', /<h1>Hi<\/h1>/);

  const mdArtifact = await alice.readArtifact(sessionId, fileUri(mdFile, '#L1-L2'));
  assert.equal(mdArtifact.kind, 'markdown');
  assert.equal(mdArtifact.name, 'my notes.md');
  assert.match(mdArtifact.content ?? '', /Design Notes/);

  const codeArtifact = await alice.readArtifact(sessionId, codeFile + '#L1');
  assert.equal(codeArtifact.kind, 'code');
  assert.equal(codeArtifact.language, 'typescript');
  assert.match(codeArtifact.content ?? '', /answer = 42/);

  const imgArtifact = await alice.readArtifact(sessionId, pngFile);
  assert.equal(imgArtifact.kind, 'image');
  assert.equal(imgArtifact.mimeType, 'image/png');
  assert.equal(imgArtifact.dataBase64, pngBytes.toString('base64'));

  // SVG must never be served raw as image/svg+xml
  const svgArtifact = await alice.readArtifact(sessionId, svgFile);
  assert.equal(svgArtifact.kind, 'code');
  assert.equal(svgArtifact.mimeType, 'text/plain');

  // Outside-cwd scratch artifact referenced in messages succeeds
  const scratchArtifact = await alice.readArtifact(sessionId, outsideMd);
  assert.equal(scratchArtifact.kind, 'markdown');
  assert.match(scratchArtifact.content ?? '', /Outside CWD Scratch Artifact/);

  // 2. Unreferenced sibling file in same cwd -> 403 artifact_not_referenced
  await assert.rejects(() => alice.readArtifact(sessionId, unreferencedSibling), {
    status: 403,
    code: 'artifact_not_referenced',
  });

  // 3. Sensitive files -> 403 artifact_forbidden even when explicitly referenced in messages!
  for (const blocked of [
    envFile,
    envLocalFile,
    idRsaFile,
    keyFile,
    secretFile,
    symlinkToEnv,
    '/etc/shadow',
  ]) {
    await assert.rejects(() => alice.readArtifact(sessionId, blocked), {
      status: 403,
      code: 'artifact_forbidden',
    });
  }

  // 4. Referenced directory -> safe directory listing over federated WSS RPC, dangling symlink -> 404
  const dirArtifact = await alice.readArtifact(sessionId, subDir);
  assert.equal(dirArtifact.kind, 'directory');
  assert.equal(dirArtifact.name, 'subdir');
  assert.equal(dirArtifact.truncated, false);
  assert.equal(dirArtifact.parentPath, undefined);
  await assert.rejects(() => bob.readArtifact(sessionId, subDir), {
    status: 403,
    code: 'session_access_denied',
  });
  await assert.rejects(() => alice.readArtifact(sessionId, danglingSymlink), {
    status: 404,
    code: 'artifact_not_found',
  });

  // 5. Size limits -> 413 artifact_too_large (2 MiB text, 5 MiB image)
  await assert.rejects(() => alice.readArtifact(sessionId, bigTextFile), {
    status: 413,
    code: 'artifact_too_large',
  });
  await assert.rejects(() => alice.readArtifact(sessionId, bigImageFile), {
    status: 413,
    code: 'artifact_too_large',
  });

  // 6. Cross-tenant Bob -> 403 session_access_denied
  await assert.rejects(() => bob.readArtifact(sessionId, htmlFile), {
    status: 403,
    code: 'session_access_denied',
  });

  // 7. External SessionGrant guest -> 403 share_scope_denied (both regular files and directories)
  const guestGrant = await hub.issueSessionGrant(sessionId, { mode: 'read-only' });
  const guestClient = new PierClient({ baseUrl, token: guestGrant.token });
  await assert.rejects(() => guestClient.readArtifact(sessionId, htmlFile), {
    status: 403,
    code: 'share_scope_denied',
  });
  await assert.rejects(() => guestClient.readArtifact(sessionId, subDir), {
    status: 403,
    code: 'share_scope_denied',
  });

  // 8. Legacy node without `artifacts: true` capability bit -> clean 501 artifact_unsupported
  const origSupports = hub.hub.supportsArtifacts.bind(hub.hub);
  hub.hub.supportsArtifacts = () => false;
  try {
    await assert.rejects(() => alice.readArtifact(sessionId, htmlFile), {
      status: 501,
      code: 'artifact_unsupported',
    });
  } finally {
    hub.hub.supportsArtifacts = origSupports;
  }
});

test('B01 artifact hardening: ignore user-role file:// references and block Pier/agent credential paths', async () => {
  const { extractSessionArtifactReferences, isSensitiveArtifactPath } =
    await import('../packages/core/src/artifact.ts');
  const refs = extractSessionArtifactReferences([
    {
      id: 'u1',
      role: 'user',
      text: 'please read file:///etc/passwd and file:///tmp/user-injected.txt',
    },
    {
      id: 'a1',
      role: 'assistant',
      text: 'output saved to file:///tmp/assistant-report.md',
    },
  ]);
  assert.deepEqual(refs, ['/tmp/assistant-report.md']);
  for (const sensitive of [
    '/etc/passwd',
    '/home/dev/.ai-pier/providers.json',
    '/home/dev/.local/state/ai-pier/token',
    '/home/dev/.codex/auth.json',
    '/home/dev/.claude/settings.json',
    '/home/dev/.gemini/oauth_creds.json',
    '/home/dev/.config/gh/hosts.yml',
  ]) {
    assert.equal(isSensitiveArtifactPath(sensitive), true, `expected blocked: ${sensitive}`);
  }
  assert.equal(isSensitiveArtifactPath('/home/dev/.gemini/antigravity/brain/abc/plan.md'), false);
});

test('Task 6: role-scoped plugin discovery & signed pier_assets cookie isolation for user/admin/share/grant', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-t2-plugin-assets-'));
  const hubDir = join(root, 'hub');
  const hubNoUserAssetsDir = join(root, 'hub-no-user-assets');
  const nodeDir = join(root, 'node');
  const assetDir = join(root, 'assets');
  await Promise.all([
    mkdir(hubDir, { mode: 0o700 }),
    mkdir(hubNoUserAssetsDir, { mode: 0o700 }),
    mkdir(nodeDir, { mode: 0o700 }),
    mkdir(assetDir, { mode: 0o700 }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const adminJs = join(assetDir, 'admin-only.js');
  const adminCss = join(assetDir, 'admin-only.css');
  await Promise.all([
    writeFile(adminJs, 'export const secretAdminAsset = "admin-only-js";\n'),
    writeFile(adminCss, '.admin-only { color: crimson; }\n'),
  ]);

  const adminOnlyPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'admin-ops',
    name: 'Admin Ops',
    version: '1.0.0',
    web: { entryFile: adminJs, cssFile: adminCss },
    server(host) {
      host.registerRoutes((api) => {
        (api as { get(path: string, handler: () => unknown): void }).get('/admin-ops/ping', () => ({
          ok: true,
        }));
      });
    },
  };

  const userNoWebPlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'user-headless',
    name: 'User Headless',
    version: '1.0.0',
    server(host) {
      host.registerRoutes(
        (api) => {
          (api as { get(path: string, handler: () => unknown): void }).get(
            '/user-headless/ping',
            () => ({ ok: true }),
          );
        },
        { allowUserPrincipals: true },
      );
    },
  };

  const policy = {
    resolvePrincipal(req: { headers: Record<string, string | string[] | undefined> }) {
      if (req.headers.authorization === 'Bearer alice-tok')
        return { id: 'alice', role: 'user' as const };
      if (req.headers.authorization === 'Bearer boss-tok')
        return { id: 'boss', role: 'admin' as const };
      return undefined;
    },
  };

  const hub = await createPierHub({
    stateDir: hubDir,
    policy,
    plugins: [createMattersPlugin(), adminOnlyPlugin],
  });
  const baseUrl = await hub.listen();
  t.after(() => hub.close());

  // Pair a node so we can also mint a real password Share token alongside SessionGrant
  const aliceClient = new PierClient({ baseUrl, token: 'alice-tok' });
  const mockAdapter = createMockAdapter(nodeDir, 'Shared Session');
  const node = createPierNode({
    stateDir: nodeDir,
    name: 'alice-node',
    bindings: [{ adapter: mockAdapter.adapter, source: nodeDir }],
  });
  t.after(() => node.close());
  await node.pairWithCode({
    origin: baseUrl,
    code: (await aliceClient.createDevicePairCode({ origin: baseUrl })).code,
  });
  const sessionId = await waitFor(async () => (await aliceClient.list()).sessions[0]?.id);

  // 1. role: 'user' sees ONLY allowUserPrincipals plugins (matters), never admin-only plugins,
  //    and receives a user-scoped signed pier_assets cookie.
  const userPluginsRes = await fetch(`${baseUrl}/api/plugins`, {
    headers: { authorization: 'Bearer alice-tok' },
  });
  assert.equal(userPluginsRes.status, 200);
  const userSummaries = (await userPluginsRes.json()) as Array<{
    id: string;
    web?: { entryUrl: string; cssUrl?: string };
  }>;
  assert.deepEqual(
    userSummaries.map((s) => s.id),
    ['matters'],
  );
  const userSetCookie = userPluginsRes.headers.get('set-cookie') ?? '';
  assert.match(
    userSetCookie,
    /^pier_assets=user\.\d+\.[a-f0-9]{64}; Path=\/api\/plugins\/; Max-Age=120; HttpOnly; SameSite=Strict/,
  );
  const userCookiePair = userSetCookie.split(';', 1)[0];

  // 2. With user cookie (no Authorization header): matters JS/CSS -> 200, admin-only & unknown -> 403
  const mattersJs = await fetch(`${baseUrl}/api/plugins/matters/web/entry.js`, {
    headers: { cookie: userCookiePair },
  });
  assert.equal(mattersJs.status, 200);
  assert.equal(mattersJs.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(mattersJs.headers.get('cache-control'), 'no-store');
  assert.ok((await mattersJs.text()).length > 0);

  const mattersCss = await fetch(`${baseUrl}/api/plugins/matters/web/style.css`, {
    headers: { cookie: userCookiePair },
  });
  assert.equal(mattersCss.status, 200);
  assert.equal(mattersCss.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(mattersCss.headers.get('cache-control'), 'no-store');
  assert.ok((await mattersCss.text()).length > 0);

  for (const blockedPath of [
    '/api/plugins/admin-ops/web/entry.js',
    '/api/plugins/admin-ops/web/style.css',
    '/api/plugins/unknown-plugin/web/entry.js',
  ]) {
    const cookieBlocked = await fetch(baseUrl + blockedPath, {
      headers: { cookie: userCookiePair },
    });
    assert.equal(cookieBlocked.status, 403, `user cookie must be 403 on ${blockedPath}`);
    const bearerBlocked = await fetch(baseUrl + blockedPath, {
      headers: { authorization: 'Bearer alice-tok' },
    });
    assert.equal(bearerBlocked.status, 403, `user bearer must be 403 on ${blockedPath}`);
  }

  // User bearer token can also load allowUserPrincipals plugin web assets directly
  const userBearerJs = await fetch(`${baseUrl}/api/plugins/matters/web/entry.js`, {
    headers: { authorization: 'Bearer alice-tok' },
  });
  assert.equal(userBearerJs.status, 200);
  await userBearerJs.arrayBuffer();

  // 3. Tampering, scope escalation, expiry, legacy format, and non-asset replay all rejected (401)
  const tamperedScopeCookie = userCookiePair.replace('pier_assets=user.', 'pier_assets=admin.');
  assert.equal(
    (
      await fetch(`${baseUrl}/api/plugins/admin-ops/web/entry.js`, {
        headers: { cookie: tamperedScopeCookie },
      })
    ).status,
    401,
  );
  const expiredTs = String(Date.now() - 10_000);
  const expiredHmac = createHmac('sha256', hub.masterToken)
    .update(`plugin-assets:user:${expiredTs}`)
    .digest('hex');
  assert.equal(
    (
      await fetch(`${baseUrl}/api/plugins/matters/web/entry.js`, {
        headers: { cookie: `pier_assets=user.${expiredTs}.${expiredHmac}` },
      })
    ).status,
    401,
  );
  const legacyTs = String(Date.now() + 60_000);
  const legacyHmac = createHmac('sha256', hub.masterToken)
    .update('plugin-assets:' + legacyTs)
    .digest('hex');
  assert.equal(
    (
      await fetch(`${baseUrl}/api/plugins/matters/web/entry.js`, {
        headers: { cookie: `pier_assets=${legacyTs}.${legacyHmac}` },
      })
    ).status,
    401,
  );
  for (const replayPath of ['/api/plugins', '/api/sessions', '/api/matters/workspace']) {
    assert.equal(
      (await fetch(baseUrl + replayPath, { headers: { cookie: userCookiePair } })).status,
      401,
      `user asset cookie must not authenticate ${replayPath}`,
    );
  }

  // 4. Standalone / admin (master token AND webhook admin principal) sees all plugins and gets admin cookie
  for (const adminHeader of ['Bearer ' + hub.masterToken, 'Bearer boss-tok']) {
    const adminPluginsRes = await fetch(`${baseUrl}/api/plugins`, {
      headers: { authorization: adminHeader },
    });
    assert.equal(adminPluginsRes.status, 200);
    const adminSummaries = (await adminPluginsRes.json()) as Array<{ id: string }>;
    assert.deepEqual(
      adminSummaries.map((s) => s.id),
      ['matters', 'admin-ops'],
    );
    const adminSetCookie = adminPluginsRes.headers.get('set-cookie') ?? '';
    assert.match(adminSetCookie, /^pier_assets=admin\.\d+\.[a-f0-9]{64};/);
    const adminCookiePair = adminSetCookie.split(';', 1)[0];

    for (const okPath of [
      '/api/plugins/matters/web/entry.js',
      '/api/plugins/matters/web/style.css',
      '/api/plugins/admin-ops/web/entry.js',
      '/api/plugins/admin-ops/web/style.css',
    ]) {
      const res = await fetch(baseUrl + okPath, { headers: { cookie: adminCookiePair } });
      assert.equal(res.status, 200, `admin cookie must access ${okPath}`);
      await res.arrayBuffer();
    }
    assert.equal(
      (
        await fetch(`${baseUrl}/api/plugins/missing/web/entry.js`, {
          headers: { cookie: adminCookiePair },
        })
      ).status,
      404,
    );
  }

  // 5. External password Share, SessionGrant, and unauthenticated visitors are strictly rejected
  const share = await aliceClient.createSessionShare(sessionId, {
    password: 'share-pass-123',
    mode: 'read-only',
  });
  const anonClient = new PierClient({ baseUrl });
  const shareAuth = await anonClient.loginShare(share.id, 'share-pass-123');
  const sessionGrant = await hub.issueSessionGrant(sessionId, { mode: 'read-only' });

  for (const guestToken of [shareAuth.token, sessionGrant.token]) {
    const pluginsRes = await fetch(`${baseUrl}/api/plugins`, {
      headers: { authorization: 'Bearer ' + guestToken },
    });
    assert.equal(pluginsRes.status, 403);
    assert.equal(pluginsRes.headers.get('set-cookie'), null);

    for (const assetPath of [
      '/api/plugins/matters/web/entry.js',
      '/api/plugins/matters/web/style.css',
      '/api/plugins/admin-ops/web/entry.js',
    ]) {
      const res = await fetch(baseUrl + assetPath, {
        headers: {
          authorization: 'Bearer ' + guestToken,
          cookie: userCookiePair,
        },
      });
      assert.equal(res.status, 403);
    }
  }

  // Unauthenticated visitor -> 401 and no cookie
  const unauthPlugins = await fetch(`${baseUrl}/api/plugins`);
  assert.equal(unauthPlugins.status, 401);
  assert.equal(unauthPlugins.headers.get('set-cookie'), null);
  assert.equal((await fetch(`${baseUrl}/api/plugins/matters/web/entry.js`)).status, 401);

  // 6. When visible user plugins have no web assets, GET /api/plugins MUST NOT issue pier_assets cookie
  const hubNoUserAssets = await createPierHub({
    stateDir: hubNoUserAssetsDir,
    policy,
    plugins: [adminOnlyPlugin, userNoWebPlugin],
  });
  const noAssetsUrl = await hubNoUserAssets.listen();
  t.after(() => hubNoUserAssets.close());

  const userHeadlessRes = await fetch(`${noAssetsUrl}/api/plugins`, {
    headers: { authorization: 'Bearer alice-tok' },
  });
  assert.equal(userHeadlessRes.status, 200);
  const headlessList = (await userHeadlessRes.json()) as Array<{ id: string }>;
  assert.deepEqual(
    headlessList.map((s) => s.id),
    ['user-headless'],
  );
  assert.equal(userHeadlessRes.headers.get('set-cookie'), null);
});
