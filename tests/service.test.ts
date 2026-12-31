import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PierService } from '../packages/core/src/service.ts';
import { PierError, validateReplySettings } from '../packages/core/src/index.ts';
import type {
  Adapter,
  DetailReadOptions,
  NativeSession,
  QuestionResponse,
  ReplyModels,
  ReplySettings,
} from '../packages/core/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { configuration, projectPolicy } from '../apps/daemon/src/config.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';

const nativeId = 'aaaaaaaa-0000-4000-8000-000000000001';
const requestId = 'bbbbbbbb-0000-4000-8000-000000000002';
const native: NativeSession = {
  nativeId,
  title: 'Fixture',
  cwd: '/tmp',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const scope = { cwd: '/tmp', kind: 'message' } as const;
const receipt = { nativeId, turnId: 'original-turn' };
function adapter(agent: Adapter['agent'], onSend: Adapter['send']): Adapter {
  return {
    agent,
    list: async () => [native],
    lookup: async () => native,
    read: async (id) => {
      if (id !== nativeId) throw new PierError('missing', 'missing', 404);
      return { session: native, access: { mode: 'reply' }, messages: [] };
    },
    send: onSend,
  };
}

test('SDK → loopback HTTP → original source; direct fresh reads and persisted duplicate receipts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-api-'));
  const deliveries: string[] = [];
  const sources = [
    {
      source: 'home/claude',
      adapter: adapter('claude', async () => {
        deliveries.push('claude');
        return receipt;
      }),
    },
    {
      source: 'home/codex',
      adapter: adapter('codex', async () => {
        deliveries.push('codex');
        return receipt;
      }),
    },
  ];
  let app: ReturnType<typeof buildServer> | undefined;
  async function boot(visible = true) {
    const journal = new SendJournal(dir);
    app = buildServer({ journal, service: new PierService(sources, () => visible) });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    return {
      baseUrl,
      client: new PierClient({ baseUrl, token: journal.token }),
      token: journal.token,
    };
  }
  t.after(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = await boot();
  const catalog = await first.client.list();
  assert.equal(catalog.sessions.length, 2);
  assert.deepEqual(catalog.issues, []);
  const [a, b] = catalog.sessions;
  assert.notEqual(a.id, b.id);
  assert.deepEqual(a.activity, { state: 'unknown' });
  assert.deepEqual((await first.client.read(a.id)).session.activity, a.activity);
  assert.deepEqual(await first.client.send(b.id, 'hello', requestId), receipt);
  await app!.close();
  const second = await boot();
  assert.equal((await second.client.read(b.id)).session.agent, b.agent);
  assert.deepEqual(await second.client.send(b.id, 'hello', requestId), receipt);
  await assert.rejects(second.client.send(a.id, 'hello', requestId), { code: 'request_conflict' });
  assert.deepEqual(deliveries, [b.agent]);
  // Diagnostic receipts remain available even if the native client is unavailable.
  const originalLookup = sources[1].adapter.lookup;
  sources[1].adapter.lookup = async () => {
    throw Error('offline');
  };
  const trace = await second.client.operation(requestId);
  sources[1].adapter.lookup = originalLookup;
  assert.equal(trace.state, 'completed');
  assert.equal(trace.sessionId, b.id);
  assert.deepEqual(trace.receipt, receipt);
  const invalid = await fetch(second.baseUrl + '/api/sessions/' + a.id + '/messages', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + second.token, 'content-type': 'application/json' },
    body: JSON.stringify({ text: ' ', requestId }),
  });
  assert.equal(invalid.status, 400);
  const foreign = await fetch(second.baseUrl + '/api/sessions', {
    headers: { authorization: 'Bearer ' + second.token, origin: 'https://example.com' },
  });
  assert.equal(foreign.status, 403);
  await assert.rejects(
    new PierClient({ baseUrl: second.baseUrl }).list(),
    (error) => error instanceof PierClientError && error.status === 401,
  );
  await app!.close();
  const restricted = await boot(false);
  assert.deepEqual((await restricted.client.list()).sessions, []);
  await assert.rejects(restricted.client.operation(requestId), { status: 404 });
  await assert.rejects(restricted.client.read(b.id), { status: 404 });
  await assert.rejects(restricted.client.send(b.id, 'hello', requestId), { status: 404 });
});

test('question answers use the native request even while chat is blocked and replay receipts only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-answers-'));
  const journal = new SendJournal(dir);
  const source = adapter('codex', async () => assert.fail('answer must not start a turn'));
  let delivered = 0;
  source.read = async () => ({
    session: native,
    access: { mode: 'read-only', reason: 'waiting' },
    messages: [],
    pendingQuestions: [
      {
        key: 'pending',
        turnId: 'turn',
        blocking: true,
        skip: 'none',
        questions: [{ id: 'where', title: 'Where?', allowCustom: true }],
      },
    ],
  });
  const answer: QuestionResponse = {
    key: 'pending',
    action: 'submit',
    answers: { where: ['At home'] },
  };
  source.answerQuestion = async (id, response, operationId) => {
    assert.equal(id, nativeId);
    assert.deepEqual(response, answer);
    assert.equal(operationId, requestId);
    delivered++;
  };
  const app = buildServer({
    journal,
    service: new PierService([{ adapter: source, source: 'questions' }], () => true),
  });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const [{ id }] = (await client.list()).sessions;
  assert.equal((await client.read(id)).pendingQuestions?.[0].key, 'pending');
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await client.answerQuestion(id, answer, requestId), { nativeId });
  assert.equal((await client.operation(requestId)).kind, 'question');
  const queueId = crypto.randomUUID();
  const queued = { delivery: { mode: 'queue' as const, turnId: 'turn' } };
  await assert.rejects(client.send(id, 'later', queueId, queued), { code: 'delivery_unavailable' });
  await assert.rejects(
    client.send(id, 'later', queueId, { delivery: { mode: 'steer', turnId: 'turn' } }),
    { code: 'request_conflict' },
  );
  await assert.rejects(
    client.answerQuestion(id, { ...answer, answers: { where: ['Elsewhere'] } }, requestId),
    {
      code: 'request_conflict',
    },
  );
  await assert.rejects(
    client.answerQuestion(id, { ...answer, answers: { where: [] } }, crypto.randomUUID()),
    {
      code: 'invalid_request',
    },
  );
  assert.equal(delivered, 1);
});

test('a fixed native model can accept an effort-only reply setting through the API', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-effort-'));
  const journal = new SendJournal(dir);
  const settingsApplied: ReplySettings[] = [];
  const models: ReplyModels = {
    controls: { model: false, effort: true },
    current: { model: 'fixed' },
    models: [{ id: 'fixed', name: 'Fixed', efforts: [{ id: 'high', description: '' }] }],
  };
  const source = adapter('claude', async (_id, _text, _images, settings) => {
    assert.ok(settings);
    validateReplySettings(models, settings, false);
    settingsApplied.push(settings);
    return receipt;
  });
  source.replyModels = async () => models;
  const app = buildServer({
    journal,
    service: new PierService([{ source: 'fixed', adapter: source }], () => true),
  });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: journal.token });
  const [{ id }] = (await client.list()).sessions;
  assert.deepEqual(await client.replyModels(id), models);
  await assert.rejects(
    client.send(id, 'reply', crypto.randomUUID(), { settings: { model: 'fixed' } }),
    { code: 'reply_settings_unavailable' },
  );
  await assert.rejects(
    client.send(id, 'reply', crypto.randomUUID(), { settings: { effort: 'low' } }),
    { code: 'reply_settings_invalid' },
  );
  await assert.rejects(client.send(id, 'reply', crypto.randomUUID(), { settings: {} }), {
    status: 400,
  });
  assert.deepEqual(
    await client.send(id, 'reply', requestId, { settings: { effort: 'high' } }),
    receipt,
  );
  assert.deepEqual(settingsApplied, [{ effort: 'high' }]);
});

test('permission modes resolve the exact session source without reading its transcript', async () => {
  const profile = (name: string): Adapter => ({
    ...adapter('workflow', async () => receipt),
    locate: async () => native,
    read: async () => {
      throw new Error('unexpected transcript read');
    },
    permissionModes: async () => [{ id: name, label: name, description: '' }],
  });
  const bindings = ['local workflow', 'work workflow'].map((source) => ({
    source,
    adapter: profile(source),
  }));
  const service = new PierService(bindings, () => true);
  const { sessions } = await service.list();
  const modes = await Promise.all(sessions.map(({ id }) => service.sessionPermissionModes(id)));
  assert.deepEqual(modes.flatMap((row) => row.map(({ id }) => id)).sort(), [
    'local workflow',
    'work workflow',
  ]);
  await assert.rejects(
    new PierService(bindings, () => false).sessionPermissionModes(sessions[0].id),
    { status: 404 },
  );
});

test('a failed source is visible; its data cannot be mistaken for another source', async () => {
  const broken = adapter('codex', async () => receipt);
  broken.list = async () => {
    throw new PierError('not_installed', 'not installed', 503);
  };
  const service = new PierService(
    [
      { source: 'x', adapter: broken },
      { source: 'y', adapter: adapter('claude', async () => receipt) },
    ],
    () => true,
  );
  const list = await service.list();
  assert.deepEqual(list.issues, [
    { agent: 'codex', code: 'not_installed', message: 'not installed' },
  ]);
  assert.deepEqual(
    list.sessions.map((s) => s.agent),
    ['claude'],
  );
  assert.throws(
    () =>
      new PierService(
        [
          { source: 'x', adapter: broken },
          { source: 'x', adapter: broken },
        ],
        () => true,
      ),
    /duplicate source/,
  );
});

test('PierService.read strips maintenance hints while readBoundedLocal forwards bypassCache/proseOnly and skips latestPlan for proseOnly', async () => {
  const seen: Array<Record<string, unknown> | undefined> = [];
  let visible = true;
  let returnedNativeId = 's1';
  const planMessages = [
    { id: 'u1', role: 'user' as const, text: 'Make a plan' },
    {
      id: 'p1',
      role: 'assistant' as const,
      text: '',
      presentation: {
        kind: 'plan' as const,
        steps: [{ text: 'Step 1', status: 'pending' as const }],
      },
    },
  ];
  const adapter: Adapter = {
    agent: 'claude',
    list: async () => [
      { nativeId: 's1', cwd: '/tmp', title: 'S1', updatedAt: '2026-12-26T00:00:00Z' },
    ],
    lookup: async () => ({
      nativeId: 's1',
      cwd: '/tmp',
      title: 'S1',
      updatedAt: '2026-12-26T00:00:00Z',
    }),
    read: async (_id, options) => {
      seen.push(options ? { ...options } : undefined);
      return {
        session: {
          nativeId: returnedNativeId,
          cwd: '/tmp',
          title: 'S1',
          updatedAt: '2026-12-26T00:00:00Z',
        },
        access: { mode: 'reply' },
        messages: planMessages,
      };
    },
    send: async (id) => ({ nativeId: id }),
  };
  const service = new PierService([{ source: 'local-bounds', adapter }], () => visible);
  const { sessions } = await service.list();
  const id = sessions[0]!.id;

  await assert.rejects(() => service.read(id, { recentTurns: 21 }), { code: 'invalid_request' });
  await assert.rejects(() => service.read(id, { recentTurns: 200 }), { code: 'invalid_request' });
  await assert.rejects(() => service.readBoundedLocal(id, { recentTurns: 0 }), {
    code: 'invalid_request',
  });
  await assert.rejects(() => service.readBoundedLocal(id, { recentTurns: 201 }), {
    code: 'invalid_request',
  });

  // Compile-time guard: public DetailReadOptions must reject internal maintenance hints.
  const _assertCompileTimeIsolation = (s: PierService, sessionId: string) => {
    // @ts-expect-error bypassCache is internal to AdapterDetailReadOptions
    void s.read(sessionId, { bypassCache: true });
    // @ts-expect-error proseOnly is internal to AdapterDetailReadOptions
    void s.read(sessionId, { proseOnly: true });
  };
  void _assertCompileTimeIsolation;

  // Runtime defense in depth: even when cast / JS callers pass bypassCache & proseOnly,
  // public read() strictly strips them and still computes latestPlan.
  const publicWithHints = await service.read(id, {
    recentTurns: 20,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  } as DetailReadOptions);
  assert.ok(
    publicWithHints.latestPlan,
    'public read must keep latestPlan even if hints are passed',
  );
  const publicOnlyHints = await service.read(id, {
    bypassCache: true,
    proseOnly: true,
  } as DetailReadOptions);
  assert.ok(publicOnlyHints.latestPlan);
  const publicNoOptions = await service.read(id);
  assert.ok(publicNoOptions.latestPlan);

  // Trusted readBoundedLocal() forwards bypassCache & proseOnly and skips latestPlan when proseOnly=true.
  const boundedProseOnly = await service.readBoundedLocal(id, {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
    proseOnly: true,
  });
  assert.equal(boundedProseOnly.latestPlan, undefined);

  // Without proseOnly, readBoundedLocal() still derives latestPlan normally.
  const boundedFull = await service.readBoundedLocal(id, {
    recentTurns: 200,
    toolBodies: 'on-demand',
    bypassCache: true,
  });
  assert.ok(boundedFull.latestPlan);

  assert.deepEqual(seen, [
    { recentTurns: 20, toolBodies: 'on-demand' },
    {},
    undefined,
    { recentTurns: 200, toolBodies: 'on-demand', bypassCache: true, proseOnly: true },
    { recentTurns: 200, toolBodies: 'on-demand', bypassCache: true },
  ]);
  assert.equal('bypassCache' in (seen[0] ?? {}), false);
  assert.equal('proseOnly' in (seen[0] ?? {}), false);
  assert.equal('bypassCache' in (seen[1] ?? {}), false);
  assert.equal('proseOnly' in (seen[1] ?? {}), false);

  // Security gates remain enforced for proseOnly maintenance reads.
  returnedNativeId = 'spoofed';
  await assert.rejects(
    () =>
      service.readBoundedLocal(id, {
        recentTurns: 200,
        toolBodies: 'on-demand',
        bypassCache: true,
        proseOnly: true,
      }),
    { code: 'source_identity_mismatch' },
  );
  returnedNativeId = 's1';
  visible = false;
  await assert.rejects(
    () =>
      service.readBoundedLocal(id, {
        recentTurns: 200,
        toolBodies: 'on-demand',
        bypassCache: true,
        proseOnly: true,
      }),
    { code: 'session_not_found' },
  );
});

test('two independent services serialize concurrent sends per original and persist uncertain outcomes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-journal-'));
  const one = new SendJournal(dir),
    two = new SendJournal(dir);
  t.after(() => {
    one.close();
    two.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let finish!: (value: typeof receipt) => void;
  const held = one.dispatch(
    's',
    'first',
    requestId,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    scope,
  );
  assert.equal(two.operation(requestId).state, 'submitted');
  // Cross-instance SQLite cannot prove live lock ownership from historical rows:
  // replay returns plain 409 delivery_unknown without fabricating `inFlight: true`.
  await assert.rejects(
    two.dispatch('s', 'first', requestId, async () => receipt, scope),
    (error: unknown) => {
      assert.equal((error as PierError).code, 'delivery_unknown');
      assert.equal((error as PierError).status, 409);
      const details = (error as PierError).details as
        | { activeOperation?: { inFlight?: boolean } }
        | undefined;
      assert.notEqual(details?.activeOperation?.inFlight, true);
      return true;
    },
  );
  await assert.rejects(
    two.dispatch('s', 'second', 'new', async () => receipt, scope),
    (error: unknown) => {
      assert.equal((error as PierError).code, 'send_in_progress');
      assert.equal((error as PierError).status, 409);
      // Cross-instance SQLite has no verified live-owner probe: MUST NOT fabricate
      // `inFlight: true` or expose an unverified historical `operationId`.
      assert.equal((error as PierError).details, undefined);
      return true;
    },
  );
  assert.deepEqual(
    await two.dispatch('other', 'second', 'other', async () => receipt, scope),
    receipt,
  );
  finish(receipt);
  await held;
  await assert.rejects(
    one.dispatch(
      's',
      'third',
      'third',
      async () => {
        throw Error('disconnected');
      },
      scope,
    ),
    { code: 'delivery_unknown' },
  );
  assert.equal(two.operation('third').state, 'unknown');
  await assert.rejects(
    two.dispatch('s', 'third', 'third', async () => assert.fail('must not redeliver'), scope),
    { code: 'delivery_unknown' },
  );
});

test('project boundary follows physical roots, excludes prefix lookalikes and escaping symlinks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pier-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, 'app'),
    outside = join(root, 'app-backup');
  mkdirSync(allowed);
  mkdirSync(outside);
  symlinkSync(outside, join(allowed, 'alias'));
  const visible = projectPolicy([allowed]);
  assert.equal(visible({ cwd: allowed }), true);
  assert.equal(visible({ cwd: outside }), false);
  assert.equal(visible({ cwd: join(allowed, 'alias') }), false);
});

test('process death retains intent and releases ownership; a new instance never replays it', async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'pier-process-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = new URL('../apps/daemon/src/journal.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import {SendJournal} from ${JSON.stringify(moduleUrl)};
    const journal=new SendJournal(process.argv[1]);
    await journal.dispatch('session','message','killed', async()=>process.exit(73),{cwd:'/tmp',kind:'message'});
  `,
      dir,
    ],
    { stdio: 'ignore' },
  );
  const [code] = await once(child, 'exit');
  assert.equal(code, 73);
  const reader = new SendJournal(dir);
  try {
    assert.throws(
      () =>
        reader.operation('killed', () => {
          throw new PierError('session_not_found', 'hidden', 404);
        }),
      { code: 'session_not_found' },
    );
    const database = new DatabaseSync(join(dir, 'pier.sqlite'), { readOnly: true });
    try {
      assert.equal(
        database.prepare('SELECT state FROM sends WHERE id=?').get('killed')?.state,
        'submitted',
      );
    } finally {
      database.close();
    }
    let finish!: (value: typeof receipt) => void;
    const next = reader.dispatch(
      'session',
      'next user action',
      'fresh',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      scope,
    );
    const ended = reader.operation('killed');
    assert.equal(
      ended.state,
      'unknown',
      'the next holder cannot keep the prior submission in progress',
    );
    assert.equal(ended.error?.code, 'delivery_unknown');
    assert.equal(reader.operation('fresh').state, 'submitted');
    await assert.rejects(
      reader.dispatch('session', 'message', 'killed', async () => assert.fail('replayed'), scope),
      { code: 'delivery_unknown' },
    );
    finish(receipt);
    assert.deepEqual(await next, receipt);
    const reopened = new SendJournal(dir);
    try {
      assert.deepEqual(reopened.operation('killed'), ended);
      assert.equal(reopened.operation('fresh').state, 'completed');
    } finally {
      reopened.close();
    }
  } finally {
    reader.close();
  }
});

test('explicit project scopes always require a directory array', () => {
  assert.equal(configuration({}).roots, null);
  assert.deepEqual(configuration({ PIER_PROJECTS: '[]' }).roots, []);
  for (const value of ['null', '', '{}'])
    assert.throws(() => configuration({ PIER_PROJECTS: value }));
});

test('every HTTP entry for private session data requires authentication before dispatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-auth-'));
  const service = new PierService(
    [{ source: 'a', adapter: adapter('claude', async () => assert.fail('unexpected dispatch')) }],
    () => true,
  );
  const app = buildServer({ service, journal: new SendJournal(dir) });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [method, path] of [
    ['GET', '/api/events'],
    ['GET', '/api/sessions'],
    ['GET', '/api/sessions/search?query=test'],
    ['GET', '/api/workspace/devices'],
    ['POST', '/api/agent-tools'],
    ['POST', '/api/sessions/refresh'],
    ['GET', '/api/sessions/id'],
    ['GET', '/api/sessions/id/live'],
    ['GET', '/api/sessions/id/history?turns=4&before=cursor'],
    ['GET', '/api/sessions/id/tool-body?turnId=t&itemId=i&revision=' + '0'.repeat(64)],
    ['GET', '/api/sessions/id/models'],
    ['POST', '/api/sessions/id/messages'],
    ['POST', '/api/sessions/id/approvals/inspect'],
    ['POST', '/api/sessions/id/approvals/decision'],
    ['POST', '/api/sessions/id/questions/answer'],
    ['GET', '/api/operations/id'],
  ] as const) {
    const response = await app.inject({ method, url: path });
    assert.equal(response.statusCode, 401, path);
  }
});

test('authorization links survive a fresh journal and redeem at most once through the workspace origin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-access-link-'));
  const issuer = new SendJournal(dir);
  const invite = issuer.issueAccessLink();
  const earlier = Date.now() - 11 * 60 * 1000;
  const clock = t.mock.method(Date, 'now', () => earlier);
  const expired = issuer.issueAccessLink();
  clock.mock.restore();
  issuer.close();

  const journal = new SendJournal(dir);
  const service = new PierService(
    [{ source: 'a', adapter: adapter('claude', async () => assert.fail('unexpected dispatch')) }],
    () => true,
  );
  const app = buildServer({ service, journal });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const redeem = (code: string, origin?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/access/redeem',
      headers: { host: '127.0.0.1:4477', ...(origin && { origin }) },
      payload: { invite: code },
    });
  const origin = 'http://127.0.0.1:4477';
  assert.equal((await redeem(invite)).statusCode, 403);
  assert.equal((await redeem(invite, 'https://foreign.example')).statusCode, 403);
  assert.equal((await redeem(expired, origin)).statusCode, 410);
  const claim = await Promise.all([redeem(invite, origin), redeem(invite, origin)]);
  assert.deepEqual(claim.map((response) => response.statusCode).sort(), [200, 410]);
  const winner = claim.find((response) => response.statusCode === 200)!;
  const winnerBody = winner.json();
  assert.equal(typeof winnerBody.token, 'string');
  assert.notEqual(
    winnerBody.token,
    journal.token,
    '/api/access/redeem must issue a revocable web_session token instead of Master Token',
  );
  assert.match(String(winner.headers['set-cookie'] ?? ''), /pier_refresh=[A-Za-z0-9_-]{43}/);
  const accessCheck = await app.inject({
    method: 'GET',
    url: '/api/access',
    headers: { authorization: 'Bearer ' + winnerBody.token },
  });
  assert.equal(accessCheck.statusCode, 200);
  assert.equal(accessCheck.json().isAdmin, true);
});

test('conditional conversation reads re-authorize and revalidate the selected native view even at identical catalog time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-revision-'));
  let currentText = 'first public answer';
  let allowed = true;
  let sourceAvailable = true;
  let canReply = true;
  const source = adapter('codex', async () => receipt);
  source.read = async () => {
    if (!sourceAvailable) throw new PierError('origin_offline', 'offline', 503);
    return {
      session: native,
      access: canReply ? { mode: 'reply' } : { mode: 'read-only', reason: 'source busy' },
      messages: [
        {
          id: 'stable-item',
          turnId: 'stable-turn',
          role: 'assistant',
          phase: 'final_answer',
          text: currentText,
        },
      ],
    };
  };
  const twin = adapter('claude', async () => receipt);
  twin.read = source.read;
  const service = new PierService(
    [
      { source: 'isolated', adapter: source },
      { source: 'isolated', adapter: twin },
    ],
    () => allowed,
  );
  const journal = new SendJournal(dir);
  const server = buildServer({ service, journal });
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { sessions } = await service.list();
  const id = sessions.find((s) => s.agent === 'codex')!.id;
  const other = sessions.find((s) => s.agent === 'claude')!.id;
  const get = (session: string, tag?: string, turns = 2) =>
    server.inject({
      url: '/api/sessions/' + session + '/conversation?turns=' + turns,
      headers: { authorization: 'Bearer ' + journal.token, ...(tag && { 'if-none-match': tag }) },
    });
  const first = await get(id);
  assert.equal(first.statusCode, 200);
  const tag = String(first.headers.etag);
  assert.match(tag, /^"[\da-f]{64}"$/);
  const unchanged = await get(id, tag);
  assert.equal(unchanged.statusCode, 304);
  assert.equal(unchanged.payload, '');
  assert.equal(unchanged.headers['cache-control'], 'no-store');
  assert.equal((await get(other, tag)).statusCode, 200);
  assert.equal((await get(id, tag, 3)).statusCode, 200);
  currentText = 'updated in place with the same id and updatedAt';
  const changed = await get(id, tag);
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.json().exchanges[0].messages[0].text, currentText);
  const nextTag = String(changed.headers.etag);
  assert.notEqual(nextTag, tag);
  canReply = false;
  const readOnly = await get(id, nextTag);
  assert.equal(readOnly.statusCode, 200);
  assert.equal(readOnly.json().access.mode, 'read-only');
  const readOnlyTag = String(readOnly.headers.etag);
  sourceAvailable = false;
  assert.equal((await get(id, readOnlyTag)).statusCode, 503);
  sourceAvailable = true;
  allowed = false;
  assert.equal((await get(id, readOnlyTag)).statusCode, 404);
  assert.equal(
    (
      await server.inject({
        url: '/api/sessions/' + id + '/conversation',
        headers: { 'if-none-match': readOnlyTag },
      })
    ).statusCode,
    401,
  );
  assert.equal((await get(id, undefined, 11)).statusCode, 400);
});
