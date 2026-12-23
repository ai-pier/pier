import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Command } from 'commander';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession, type ReplySettings } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { PierClient, PierClientError } from '@ai-pier/sdk';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { registerCli } from '../src/cli.ts';
import { ExternalDirectoryClient } from '../src/directory-client.ts';
import { sanitizeDirectoryMessagePreview } from '../src/directory-model.ts';
import {
  createMattersPlugin,
  MattersStore,
  parseSkillFrontmatterDescription,
  PostgresMattersStore,
} from '../src/index.ts';
import { createMatterRouteContext } from '../src/routes/context.ts';
import { registerDirectoryRoutes } from '../src/routes/directory.ts';
import { matterDirectoryTools } from '../src/tools-directory.ts';

class DirectoryMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly supportsPierMcp = true;
  readonly supportsDisallowedTools = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly sent: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  sendDelayMs = 0;

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }

  async list() {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [
        {
          id: 'u1',
          turnId: 't1',
          role: 'user' as const,
          text: session.title,
          at: session.updatedAt,
        },
      ],
      turns: [{ id: 't1', status: 'completed' as const }],
      access: { mode: 'reply' as const },
    };
  }

  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    if (this.sendDelayMs > 0) await delay(this.sendDelayMs);
    this.sent.push({ nativeId, text, settings });
    return { nativeId, turnId: `turn-${this.sent.length}` };
  }
}

test('sanitizeDirectoryMessagePreview redacts composite token keys and Basic/Digest/Bearer auth headers', () => {
  const input = [
    'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
    'Authorization: Digest username="alice", response="deadbeef1234"',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'access_token=abc123456789 refresh_token=xyz987654321 accessToken=tok555666777',
    'x-api-key: super-secret-key-999',
  ].join(' ');
  const preview = sanitizeDirectoryMessagePreview(input);
  assert.ok(preview.length <= 240);
  for (const secret of [
    'dXNlcjpzZWNyZXRwYXNz',
    'deadbeef1234',
    'eyJhbGciOiJIUzI1NiJ9',
    'abc123456789',
    'xyz987654321',
    'tok555666777',
    'super-secret-key-999',
  ]) {
    assert.equal(preview.includes(secret), false, `Preview leaked secret fragment: ${secret}`);
  }
  assert.ok(preview.includes('[REDACTED]'));
});

test('SKILL.md frontmatter description stays within 380-char hard limit', () => {
  const markdown = readFileSync(
    new URL('../skills/pier-matters/SKILL.md', import.meta.url),
    'utf8',
  );
  const desc = parseSkillFrontmatterDescription(markdown);
  assert.ok(desc.length <= 380, `SKILL.md description length ${desc.length} exceeds 380 chars`);
  assert.ok(markdown.includes('pier matter directory'), 'SKILL.md must document directory CLI');
});

test('External Coordinator Directory: Postgres (PGlite) v14 migration & store parity', async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());

  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });

  const dbCtx: PluginPostgresDatabaseContext = {
    driver: 'postgres',
    schema: 'public',
    ...makeExecutor(pg),
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExecutor(tx)));
    },
    async ping() {
      return true;
    },
  };

  const store = new PostgresMattersStore(dbCtx);
  await store.init();
  t.after(() => store.close());

  const created = await store.createExternalCoordinator({
    name: 'Payments Coordinator',
    module: 'payments-api',
    description: 'Handles checkout schema and webhook contracts',
    sessionId: 'codex.src.pay-coord',
    ownerName: 'Alice',
    maxRelayRounds: 4,
    defaultDisallowedTools: ['Bash', 'Write'],
  });
  assert.equal(created.enabled, true);
  assert.equal(created.maxRelayRounds, 4);
  assert.deepEqual(created.defaultDisallowedTools, ['Bash', 'Write']);

  const searchHit = await store.listExternalCoordinators({ q: 'webhook' });
  assert.equal(searchHit.length, 1);
  assert.equal(searchHit[0]!.id, created.id);

  const disabled = await store.updateExternalCoordinator(created.id, { enabled: false });
  assert.equal(disabled.enabled, false);
  assert.equal((await store.listExternalCoordinators({ enabledOnly: true })).length, 0);

  await store.recordDirectoryCall({
    directoryId: created.id,
    directoryName: created.name,
    fromSessionId: 'codex.src.caller',
    targetSessionId: created.sessionId,
    requestId: randomUUID(),
    relayRound: 1,
    replyMode: 'send-back',
    status: 'sent',
    messagePreview: 'Hello payments',
  });
  const recentCount = await store.countRecentPairSentCalls(
    'codex.src.pay-coord',
    'codex.src.caller',
    new Date(Date.now() - 60_000).toISOString(),
  );
  assert.equal(recentCount, 1, 'Undirected pair count matches both (A,B) and (B,A)');
  const calls = await store.listDirectoryCalls({ directoryId: created.id, limit: 10 });
  assert.equal(calls.length, 1);
  assert.equal(await store.deleteExternalCoordinator(created.id), true);
});

test(
  'External Coordinator Directory E2E: CRUD, search, cross-coordinator calls, self-call block, relay loop limit (429), disabled block, audit redaction, CLI & MCP',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-directory-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const adapter = new DirectoryMockAdapter();
    adapter.seed('coord-a', dir, 'Team A Coordinator');
    adapter.seed('coord-b', dir, 'Team B Payments Coordinator');

    const service = new PierService([{ adapter, source: 'src' }], () => true);
    const journal = new SendJournal(dir);
    const server = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin()],
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const pierClient = new PierClient({ baseUrl, token: journal.token });
    const dirClient = new ExternalDirectoryClient(pierClient);
    const catalogSessions = (await pierClient.list()).sessions;
    const sessionA = catalogSessions.find((s) => s.nativeId === 'coord-a')!.id;
    const sessionB = catalogSessions.find((s) => s.nativeId === 'coord-b')!.id;

    // 1. Register two external coordinators & search
    const entryB = await dirClient.register({
      name: 'Payments Lead',
      module: 'payments-api',
      description: 'Answers billing and refund API questions only',
      sessionId: sessionB,
      ownerName: 'Bob',
      maxRelayRounds: 2,
      defaultDisallowedTools: ['Bash'],
    });
    const entryA = await dirClient.register({
      name: 'Checkout Lead',
      module: 'checkout-web',
      description: 'Frontend cart and checkout flows',
      sessionId: sessionA,
      ownerName: 'Alice',
      maxRelayRounds: 2,
    });

    const foundByKeyword = await dirClient.list({ q: 'refund' });
    assert.deepEqual(
      foundByKeyword.map((e) => e.id),
      [entryB.id],
    );
    const foundByOwner = await dirClient.list({ q: 'alice' });
    assert.deepEqual(
      foundByOwner.map((e) => e.id),
      [entryA.id],
    );

    // 2. Self-call denial (400 self_call_denied) + audit record
    await assert.rejects(
      () =>
        dirClient.call(entryB.id, {
          fromSessionId: sessionB,
          text: 'Calling myself',
          replyMode: 'caller-waits',
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 400 && e.code === 'self_call_denied',
    );

    // 3. Round 1 call A -> B (merges disallowedTools + anti-loop envelope + redacts audit preview)
    const call1 = await dirClient.call(entryB.id, {
      fromSessionId: sessionA,
      text: 'Verify invoice webhook with Bearer supersecrettoken123456',
      disallowedTools: ['Write'],
    });
    assert.equal(call1.call.status, 'sent');
    assert.equal(call1.call.relayRound, 1);
    assert.equal(call1.call.replyMode, 'send-back');
    assert.equal(call1.call.messagePreview.includes('supersecrettoken123456'), false);
    assert.ok(call1.call.messagePreview.includes('Bearer [REDACTED]'));
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]!.nativeId, 'coord-b');
    assert.ok(adapter.sent[0]!.text.includes('[external-directory-call round=1/2'));
    assert.deepEqual(adapter.sent[0]!.settings?.disallowedTools, ['Bash', 'Write']);

    // 4. Explicit relayRound > maxRelayRounds -> 429 relay_loop_limit
    await assert.rejects(
      () =>
        dirClient.call(entryB.id, {
          fromSessionId: sessionA,
          relayRound: 3,
          text: 'Exceeding explicit round',
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 429 && e.code === 'relay_loop_limit',
    );

    // 5. Round 2 opposite direction B -> A: even if client forces relayRound=1, server derives round=2
    const call2 = await dirClient.call(entryA.id, {
      fromSessionId: sessionB,
      relayRound: 1,
      replyMode: 'none',
      text: 'Webhook schema confirmed v2',
    });
    assert.equal(call2.call.status, 'sent');
    assert.equal(
      call2.call.relayRound,
      2,
      'Server must derive effectiveRelayRound from pair count',
    );
    assert.ok(adapter.sent.at(-1)!.text.includes('[external-directory-call round=2/2'));

    // 6. Third call between same pair (A -> B) forcing relayRound=1 still hits 429 relay_loop_limit
    await assert.rejects(
      () =>
        dirClient.call(entryB.id, {
          fromSessionId: sessionA,
          relayRound: 1,
          text: 'Another ping that would loop',
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 429 && e.code === 'relay_loop_limit',
    );

    // 6b. Missing fromSessionId uses stable principal:<id> key and triggers 429 after maxRelayRounds
    const entryNoFrom = await dirClient.register({
      name: 'NoFrom Target',
      module: 'ops-mod',
      sessionId: sessionA,
      maxRelayRounds: 2,
    });
    const nf1 = await dirClient.call(entryNoFrom.id, { text: 'First call without fromSessionId' });
    assert.equal(nf1.call.relayRound, 1);
    assert.equal(nf1.call.fromSessionId, 'principal:admin');
    const nf2 = await dirClient.call(entryNoFrom.id, {
      text: 'Second call without fromSessionId',
      relayRound: 1,
    });
    assert.equal(nf2.call.relayRound, 2);
    await assert.rejects(
      () =>
        dirClient.call(entryNoFrom.id, {
          text: 'Third call without fromSessionId must block',
          relayRound: 1,
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 429 && e.code === 'relay_loop_limit',
    );
    await dirClient.remove(entryNoFrom.id);

    // 6c. Concurrent check-then-send serialization: 4 parallel calls against maxRelayRounds=2 -> exactly 2 sent, 2 blocked 429
    const entryRace = await dirClient.register({
      name: 'Race Guard Target',
      module: 'race-mod',
      sessionId: sessionB,
      maxRelayRounds: 2,
    });
    const raceCaller = 'codex.0123456789abcdef01234567.race-caller';
    const sentBeforeRace = adapter.sent.length;
    adapter.sendDelayMs = 35;
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: 4 }, (_, idx) =>
          dirClient.call(entryRace.id, {
            fromSessionId: raceCaller,
            replyMode: 'caller-waits',
            relayRound: 1,
            text: `Concurrent ping #${idx + 1}`,
          }),
        ),
      );
      const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
      const rejected429 = outcomes.filter(
        (o) =>
          o.status === 'rejected' &&
          o.reason instanceof PierClientError &&
          o.reason.status === 429 &&
          o.reason.code === 'relay_loop_limit',
      );
      assert.equal(fulfilled.length, 2, 'Exactly 2 concurrent calls may pass maxRelayRounds=2');
      assert.equal(rejected429.length, 2, 'Remaining 2 concurrent calls must fail with 429');
      assert.equal(adapter.sent.length - sentBeforeRace, 2);
    } finally {
      adapter.sendDelayMs = 0;
      await dirClient.remove(entryRace.id);
    }

    // 7. Disabled entry -> 403 directory_entry_disabled
    await dirClient.update(entryB.id, { enabled: false });
    assert.equal((await dirClient.list({ enabledOnly: true })).length, 1);
    await assert.rejects(
      () =>
        dirClient.call(entryB.id, {
          fromSessionId: sessionA,
          text: 'Call while disabled',
        }),
      (e: unknown) =>
        e instanceof PierClientError && e.status === 403 && e.code === 'directory_entry_disabled',
    );

    // 8. Audit log records sent + blocked_loop + failed entries
    const auditLogs = await dirClient.listCalls({ limit: 20 });
    assert.ok(auditLogs.some((c) => c.status === 'sent' && c.directoryId === entryB.id));
    assert.ok(
      auditLogs.some((c) => c.status === 'blocked_loop' && c.errorCode === 'self_call_denied'),
    );
    assert.ok(
      auditLogs.some((c) => c.status === 'blocked_loop' && c.errorCode === 'relay_loop_limit'),
    );
    assert.ok(
      auditLogs.some((c) => c.status === 'failed' && c.errorCode === 'directory_entry_disabled'),
    );

    // 9. CLI end-to-end: list / register / update / calls / remove
    const outputs: unknown[] = [];
    const program = new Command('pier');
    registerCli({
      program,
      client: () => pierClient,
      output: (v) => outputs.push(v),
      config: { port: 0, state: dir, baseUrl },
      pluginDataDir: (id) => join(dir, id),
      env: {},
      options: {},
    });
    await program.parseAsync([
      'node',
      'pier',
      'matter',
      'directory',
      'register',
      '--name',
      'Search Lead',
      '--module',
      'search-core',
      '--session',
      sessionA,
      '--max-relay-rounds',
      '3',
    ]);
    const cliRegistered = outputs.at(-1) as { id: string; name: string };
    assert.equal(cliRegistered.name, 'Search Lead');

    await program.parseAsync(['node', 'pier', 'matter', 'directory', 'list', '-q', 'search']);
    const cliList = outputs.at(-1) as Array<{ id: string }>;
    assert.equal(cliList.length, 1);

    await program.parseAsync(['node', 'pier', 'matter', 'directory', 'calls', '--limit', '5']);
    const cliCalls = outputs.at(-1) as Array<{ id: string }>;
    assert.ok(cliCalls.length > 0 && cliCalls.length <= 5);

    await program.parseAsync(['node', 'pier', 'matter', 'directory', 'remove', cliRegistered.id]);
    assert.deepEqual(outputs.at(-1), { deleted: true, id: cliRegistered.id });

    // 10. MCP tool handlers parity check
    const toolCtx = {
      access: 'read-write' as const,
      async request(input: { method: string; url: string; payload?: object }) {
        return pierClient.requestJson<object>(input.url, {
          method: input.method,
          ...(input.payload && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input.payload),
          }),
        });
      },
    };
    const listTool = matterDirectoryTools.find((t) => t.name === 'matter_directory_list')!;
    const regTool = matterDirectoryTools.find((t) => t.name === 'matter_directory_register')!;
    const callsTool = matterDirectoryTools.find((t) => t.name === 'matter_directory_calls')!;

    const mcpReg = (await regTool.handler(
      { name: 'MCP Lead', module: 'mcp-mod', sessionId: sessionA, maxRelayRounds: 2 },
      toolCtx,
    )) as { id: string };
    const mcpList = (await listTool.handler({ q: 'mcp-mod' }, toolCtx)) as {
      entries: Array<{ id: string }>;
    };
    assert.equal(mcpList.entries.length, 1);
    assert.equal(mcpList.entries[0]!.id, mcpReg.id);
    const mcpCalls = (await callsTool.handler({ limit: 5 }, toolCtx)) as {
      calls: Array<{ id: string }>;
    };
    assert.ok(mcpCalls.calls.length > 0);
  },
);

test(
  'External Coordinator Directory Security: role="user" receives 403 on all 6 routes and spoofed MCP fromSessionId returns 403 caller_identity_mismatch',
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-matters-directory-sec-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const adapter = new DirectoryMockAdapter();
    adapter.seed('coord-sec', dir, 'Secured Coordinator');
    const service = new PierService([{ adapter, source: 'src' }], () => true);
    const journal = new SendJournal(dir);
    const userToken = 'user-token-' + randomUUID();
    const server = buildServer({
      service,
      journal,
      plugins: [createMattersPlugin()],
      policy: {
        resolvePrincipal(req) {
          const auth = req.headers.authorization;
          if (auth === `Bearer ${userToken}`) {
            return { id: 'user-bob', role: 'user' as const };
          }
          return undefined;
        },
      },
    });
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    t.after(() => server.close());

    const adminClient = new PierClient({ baseUrl, token: journal.token });
    const adminDirClient = new ExternalDirectoryClient(adminClient);
    const userClient = new PierClient({ baseUrl, token: userToken });
    const userDirClient = new ExternalDirectoryClient(userClient);

    const sessionId = (await adminClient.list()).sessions[0]!.id;
    const entry = await adminDirClient.register({
      name: 'Admin Only Entry',
      module: 'core-sec',
      sessionId,
      maxRelayRounds: 2,
    });

    // All 6 routes must reject role: 'user' with 403 forbidden
    const isForbidden = (e: unknown) =>
      e instanceof PierClientError && e.status === 403 && e.code === 'forbidden';
    await assert.rejects(() => userDirClient.list(), isForbidden);
    await assert.rejects(() => userDirClient.listCalls(), isForbidden);
    await assert.rejects(
      () => userDirClient.register({ name: 'Sneaky', module: 'x', sessionId }),
      isForbidden,
    );
    await assert.rejects(() => userDirClient.update(entry.id, { enabled: false }), isForbidden);
    await assert.rejects(() => userDirClient.remove(entry.id), isForbidden);
    await assert.rejects(
      () => userDirClient.call(entry.id, { text: 'Unauthorized call' }),
      isForbidden,
    );

    // Trusted MCP caller mismatch -> 403 caller_identity_mismatch
    const store = new MattersStore(dir);
    t.after(() => store.close());
    const localEntry = store.createExternalCoordinator({
      name: 'MCP Guard Entry',
      module: 'mcp-guard',
      sessionId: 'codex.0123456789abcdef01234567.target',
      maxRelayRounds: 3,
    });
    const trustedCaller = 'codex.0123456789abcdef01234567.real-mcp';
    const spoofedCaller = 'codex.0123456789abcdef01234567.spoofed';
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof PierError) {
        return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
      }
      return reply.code(500).send({ error: { code: 'internal_error', message: String(err) } });
    });
    const fakeHost = {
      getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
      getMcpCaller: () => ({ sessionId: trustedCaller }),
      captureSubject: () => ({ id: 'admin', role: 'admin' as const }),
      notifyWorkspaceChange: () => {},
      requestAs: async () => ({
        sessionId: localEntry.sessionId,
        requestId: randomUUID(),
        turnId: 't-1',
      }),
    } as unknown as PierPluginServerHost;
    const routeCtx = createMatterRouteContext(fakeHost, store, {} as never);
    registerDirectoryRoutes(app, routeCtx);
    t.after(() => app.close());

    const spoofRes = await app.inject({
      method: 'POST',
      url: `/plugins/matters/directory/${localEntry.id}/call`,
      payload: {
        text: 'Attempting spoof',
        fromSessionId: spoofedCaller,
      },
    });
    assert.equal(spoofRes.statusCode, 403);
    assert.equal(
      spoofRes.json<{ error: { code: string } }>().error.code,
      'caller_identity_mismatch',
    );
  },
);
