import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type NativeDetail,
  type PierEvent,
} from '../packages/core/src/index.ts';
import type {
  AgentToolCallEvent,
  PierPlugin,
  PierPluginServerHost,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { createCronPlugin } from '../plugins/cron/src/index.ts';
import { createFilesPlugin } from '../plugins/files/src/index.ts';
import { createGitPlugin } from '../plugins/git/src/index.ts';
import { createTerminalPlugin } from '../plugins/terminal/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';

const secret = 'private-test-value';
const memoryKey = 'private-memory-key';
const plugin = (id: string, server: NonNullable<PierPlugin['server']>): PierPlugin => ({
  protocolVersion: 1,
  id,
  name: id,
  server,
});

// Use the real daemon, journal, event store and plugin routes. Only the native runtime is simulated.
async function fixture(t: TestContext, plugins: PierPlugin[]) {
  const cwd = await mkdtemp(join(tmpdir(), 'pier-hooks-'));
  const journal = new SendJournal(cwd);
  const events = new EventStore(cwd);
  const sessions = new Map<string, NativeDetail>();
  const prompts: string[] = [];
  function add(nativeId: string, running = false) {
    sessions.set(nativeId, {
      session: {
        nativeId,
        cwd,
        title: secret,
        updatedAt: new Date().toISOString(),
        activity: { state: running ? 'running' : 'idle' },
      },
      access: { mode: 'reply' },
      messages: [],
    });
  }
  add('lead');
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    permissionModes: async () => [],
    list: async () => Array.from(sessions.values(), (d) => ({ ...d.session })),
    lookup: async (id) => ({ ...sessions.get(id)!.session }),
    read: async (id) => structuredClone(sessions.get(id)!),
    async create(_dir, text) {
      const nativeId = randomUUID();
      prompts.push(text);
      add(nativeId, true);
      return { nativeId, turnId: 'first' };
    },
    async send(nativeId, text) {
      prompts.push(text);
      return { nativeId, turnId: randomUUID() };
    },
  };
  const service = new PierService([{ adapter, source: cwd }], () => true);
  const supervisorSessionId = (await service.list()).sessions[0].id;
  const observed: PierEvent[] = [];
  const calls: AgentToolCallEvent[] = [];
  const native: PierEvent[] = [];
  const observer = plugin('observer', (host) => {
    host.onEvent((event) => native.push(event));
    host.onPluginEvent!((event) => observed.push(event));
    host.onAgentToolCall!((event) => calls.push(event));
  });
  const server = buildServer({ service, journal, events, plugins: [...plugins, observer] });
  const warnings: unknown[][] = [];
  t.mock.method(server.log, 'warn', (...args: unknown[]) => warnings.push(args));
  t.after(async () => {
    await server.close();
    events.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await server.ready();
  async function api<T = unknown>(
    url: string,
    payload?: object,
    status = 200,
    method: 'POST' | 'PUT' | 'GET' = 'POST',
  ) {
    const response = await server.inject({
      method,
      url: '/api' + url,
      payload,
      headers: { authorization: 'Bearer ' + journal.token },
    });
    assert.equal(response.statusCode, status, url + ' ' + response.body);
    return response.json<T>();
  }
  async function finish(childSessionId: string) {
    const detail = sessions.get(childSessionId.split('.').at(-1)!)!;
    detail.session.activity = { state: 'idle' };
    detail.turns = [{ id: 'first', status: 'completed' }];
    detail.messages = [{ id: 'result', role: 'assistant', turnId: 'first', text: secret }];
    events.catalog(await service.list(), () => true, ['codex']);
    events.queueNative(childSessionId, { type: 'turn.completed', turnId: 'first' });
    events.publishNative();
    await setImmediate();
  }
  function assertPrivate() {
    const json = JSON.stringify({ observed, calls });
    for (const value of [secret, memoryKey, cwd, journal.token]) assert.ok(!json.includes(value));
    const persisted = events
      .page(0)
      .map((r) => r.event)
      .filter((e) => e.source === 'plugin');
    assert.deepEqual(observed, persisted);
  }
  return {
    api,
    server,
    service,
    events,
    observed,
    calls,
    native,
    warnings,
    assertPrivate,
    finish,
    supervisorSessionId,
    prompts,
    cwd,
  };
}

const failing = plugin('failing-observer', (host) => {
  host.onPluginEvent!((event) => {
    if (event.payload) event.payload.count = 900;
    throw new Error(secret);
  });
  host.onAgentToolCall!(async () => {
    throw new Error(secret);
  });
});

test('committed plugin events stay separate from native events, even across rollback and close', async (t) => {
  let producer!: PierPluginServerHost;
  let failedCalls = 0;
  let removedCalls = 0;
  let closed = 0;
  const fail = () => {
    failedCalls++;
  };
  const failed = plugin('failed', (host) => {
    host.onAgentToolCall!(fail);
    host.onPluginEvent!(fail);
    throw new Error('registration failed');
  });
  const badRoute = plugin('bad-route', (host) => {
    host.onAgentToolCall!(fail);
    host.onPluginEvent!(fail);
    host.registerRoutes(() => {
      throw new Error('route registration failed');
    });
  });
  const emitter = plugin('emitter', (host) => {
    producer = host;
    const remove = host.onAgentToolCall!(() => removedCalls++);
    remove();
    remove();
    host.onPluginEvent!(() => removedCalls++)();
    return {
      close() {
        closed++;
        host.emitPluginEvent({ type: 'closing' });
        throw new Error('close failed');
      },
    };
  });
  const f = await fixture(t, [failed, badRoute, failing, emitter]);
  producer.emitPluginEvent({ type: 'counter.updated', payload: { count: 1 } });
  assert.equal(f.observed.length, 1);
  const [event] = f.observed;
  assert.equal(event.type, 'plugin.emitter.counter.updated');
  assert.equal(event.pluginId, 'emitter');
  assert.equal(event.source, 'plugin');
  assert.deepEqual(event.payload, { count: 1 });
  f.events.catalog(await f.service.list(), () => true, ['codex']);
  f.events.queueNative(f.supervisorSessionId, { type: 'turn.started', turnId: 'native' });
  f.events.publishNative();
  assert.ok(f.native.some((e) => e.type === 'turn.started'));
  assert.ok(f.native.every((e) => e.source !== 'plugin'));
  await f.api('/agent-tools', { tool: 'workspace_devices', args: {} });
  assert.equal(f.calls.length, 1);
  assert.equal(failedCalls, 0);
  assert.equal(removedCalls, 0);
  f.assertPrivate();
  const failures = f.warnings.filter(([, message]) => message === 'pier.plugin.observer_failed');
  assert.deepEqual(
    failures.map(([fields]) => fields),
    [
      { pluginId: failing.id, hook: 'onPluginEvent' },
      { pluginId: failing.id, hook: 'onAgentToolCall' },
    ],
  );
  assert.ok(!JSON.stringify(failures).includes(secret));
  await f.server.close();
  assert.equal(closed, 1);
  f.events.publishPluginEvent('emitter', { type: 'after.close' });
  assert.equal(f.observed.length, 1);
  assert.equal(failedCalls, 0);
  assert.equal(removedCalls, 0);
});

test('both HTTP tool routes observe each recognized call exactly once and expose metadata only', async (t) => {
  const sample = plugin('sample', (host) => {
    host.registerAgentTool({
      name: 'sample_run',
      title: secret,
      description: secret,
      access: 'read-write',
      inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      handler(args) {
        if (args.text === 'fail') throw new PierError('sample_failed', secret, 409);
        if (args.text === 'throw') throw new Error(secret);
        return { text: secret, apiKey: secret };
      },
    });
  });
  const f = await fixture(t, [failing, sample]);
  await f.api('/agent-tools', { tool: 'sessions_find', args: { query: secret } });
  await f.api('/agent-tools', { tool: 'provider_probe', args: { apiKey: secret } }, 400);
  await f.api('/agent/tools/session_read', { sessionId: f.supervisorSessionId });
  await f.api('/agent/tools/session_read', { sessionId: secret }, 404);
  const path = '/agent/tools/sample_run';
  assert.deepEqual(await f.api(path, { text: secret }), { text: secret, apiKey: secret });
  await f.api(path, { text: 'fail' }, 409);
  await f.api(path, { text: 'throw' }, 500);
  await f.api(path, { other: secret }, 400);
  await f.api(path + '?access=read', { text: secret }, 403);
  await f.api(path + '?access=invalid', { text: secret }, 400);
  await f.api('/agent-tools', { tool: secret, args: {} }, 400);
  await f.api('/agent/tools/' + secret, {}, 404);
  await f.api('/agent/tools', undefined, 200, 'GET');
  const sampleIdentity = { toolName: 'sample_run', pluginId: 'sample', access: 'read-write' };
  assert.deepEqual(
    f.calls.map(({ durationMs, at, ...metadata }) => {
      assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
      assert.equal(new Date(at).toISOString(), at);
      return metadata;
    }),
    [
      { toolName: 'sessions_find', access: 'read', ok: true },
      { toolName: 'provider_probe', access: 'read-write', ok: false, errorCode: 'invalid_request' },
      { toolName: 'session_read', access: 'read', ok: true },
      { toolName: 'session_read', access: 'read', ok: false, errorCode: 'session_not_found' },
      { ...sampleIdentity, ok: true },
      { ...sampleIdentity, ok: false, errorCode: 'sample_failed' },
      { ...sampleIdentity, ok: false, errorCode: 'internal_error' },
      { ...sampleIdentity, ok: false, errorCode: 'invalid_request' },
      { ...sampleIdentity, ok: false, errorCode: 'forbidden' },
      { ...sampleIdentity, ok: false, errorCode: 'invalid_request' },
    ],
  );
  assert.ok(f.calls.every(Object.isFrozen));
  f.assertPrivate();
});

type Bootstrap = { matter: { id: string } };
type DelegationResult = {
  delegation: { id: string; childSessionId: string; reviewRev: number; autoRounds: number };
};

for (const next of [false, true]) {
  const id = next ? 'matters-next' : 'matters';
  test(
    id + ' publishes committed memory and delegation metadata to an independent plugin',
    async (t) => {
      const matters = next
        ? createMattersNextPlugin()
        : createMattersPlugin({ coalesceMs: 60_000 });
      const f = await fixture(t, [failing, matters]);
      const { api, supervisorSessionId } = f;
      const events = (type: string) =>
        f.observed.filter((e) => e.type === 'plugin.' + id + '.' + type);
      const root = '/' + id;
      const parent = await api<Bootstrap>(root + '/bootstrap', {
        title: secret,
        initialMemory: { key: 'parent-key', content: secret },
      });
      const {
        matter: { id: matterId },
      } = await api<Bootstrap>(root + '/bootstrap', {
        title: secret,
        parentId: parent.matter.id,
        coordinatorSessionId: supervisorSessionId,
        initialMemory: { key: memoryKey, title: secret, content: secret },
      });
      const base = (next ? root + '/matters/' : root + '/') + matterId;
      await api(
        base + '/memory/' + memoryKey,
        { title: secret, content: secret + '-update' },
        200,
        'PUT',
      );
      assert.deepEqual(
        events('memory.upserted').map((e) => [e.resourceId, e.payload]),
        [
          [parent.matter.id, { matterId: parent.matter.id }],
          [matterId, { matterId }],
          [matterId, { matterId }],
        ],
      );
      assert.equal(events('memory.injected').length, 0);

      const send = '/sessions/' + supervisorSessionId + '/messages';
      const input = { requestId: randomUUID(), text: secret };
      await api(send, input);
      await api(send, input);
      await api(send, { ...input, requestId: randomUUID() });
      assert.match(f.prompts[0], /<pier-matter>/);
      assert.doesNotMatch(f.prompts[1], /<pier-matter>/);
      const dispatch = {
        matterId,
        supervisorSessionId,
        goal: secret,
        text: secret,
        acceptanceCriteria: secret,
        maxAutoRounds: 2,
        requestId: randomUUID(),
        ...(next && { worktree: 'none' }),
      };
      const { delegation } = await api<DelegationResult>(root + '/dispatch', dispatch);
      const { id: delegationId, childSessionId } = delegation;
      await api(root + '/dispatch', dispatch);
      const common = {
        matterId,
        delegationId,
        childSessionId,
        supervisorSessionId,
        maxAutoRounds: 2,
      };
      const dispatched = events('delegation.dispatched');
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].resourceId, delegationId);
      assert.equal(dispatched[0].sessionId, childSessionId);
      assert.deepEqual(dispatched[0].payload, {
        ...common,
        agent: 'codex',
        ...(next && { isCrossDevice: false, isMixedRuntime: false }),
      });
      assert.equal(events('delegation.followup').length, 0);

      const injected = events('memory.injected');
      if (next) {
        // The role/goal envelope contains no memory. Reading context is pull-based.
        await api(base + '/context', undefined, 200, 'GET');
        assert.ok(f.prompts.every((text) => !text.includes(memoryKey)));
        assert.equal(events('memory.injected').length, 0);
      } else {
        assert.ok(f.prompts[0].includes(memoryKey));
        assert.ok(f.prompts[2].includes(memoryKey));
        const counts = { matterId, ownCount: 1, inheritedCount: 1, totalCount: 2 };
        assert.deepEqual(
          injected.map((e) => [e.resourceId, e.sessionId, e.payload]),
          [
            [matterId, supervisorSessionId, { ...counts, role: 'coordinator' }],
            [matterId, childSessionId, { ...counts, role: 'member' }],
          ],
        );
      }

      await f.finish(childSessionId);
      const path = root + '/delegations/' + delegationId;
      if (next) {
        assert.equal(events('delegation.followup').length, 0);
        const { delegation: current } = await api<DelegationResult>(path, undefined, 200, 'GET');
        const review = {
          decision: 'revise',
          summary: secret,
          reviewRev: current.reviewRev,
          findings: [{ level: 'blocking', title: secret, triggerPath: secret, fix: secret }],
        };
        const revised = await api<DelegationResult>(path + '/review', review);
        assert.equal(revised.delegation.autoRounds, 1);
        await api(path + '/review', review, 409);
      } else {
        await api(path + '/escalate', { reason: secret, options: [secret], raisedBy: secret });
        assert.equal(events('delegation.escalated').length, 1);
      }
      assert.deepEqual(
        events('delegation.followup').map((e) => [e.resourceId, e.sessionId, e.payload]),
        [[delegationId, childSessionId, { ...common, round: 1 }]],
      );
      assert.ok(f.observed.every((e) => e.source === 'plugin' && e.pluginId === id));
      assert.ok(f.native.every((e) => e.source !== 'plugin'));
      f.assertPrivate();
    },
  );
}

test('cron observes completed executions without job names, prompts or error text', async (t) => {
  const f = await fixture(t, [createCronPlugin()]);
  const path = '/plugins/cron/jobs';
  for (const ok of [true, false]) {
    const { job } = await f.api<{ job: { id: string } }>(
      path,
      {
        name: secret,
        kind: 'once',
        runAt: new Date(Date.now() + 3_600_000).toISOString(),
        targetMode: 'existing-session',
        sessionId: ok ? f.supervisorSessionId : 'unknown',
        prompt: secret,
      },
      201,
    );
    const { run } = await f.api<{ run: { durationMs: number } }>(path + '/' + job.id + '/run');
    const triggered = f.observed.filter(
      (e) => e.type === 'plugin.cron.job.triggered' && e.resourceId === job.id,
    );
    assert.deepEqual(
      triggered.map((e) => e.payload),
      [{ jobId: job.id, kind: 'once', ok, durationMs: run.durationMs }],
    );
  }
  assert.ok(f.observed.every((e) => !Object.hasOwn(e.payload!, 'error')));
  f.assertPrivate();
});

test('file, commit and terminal events omit private paths, subjects and credentials', async (t) => {
  // The real HTTP handlers receive controlled device replies without writing files or opening a shell.
  const f = await fixture(t, [
    {
      ...createFilesPlugin(),
      node(host) {
        host.registerMethod('writeFile', () => ({ relPath: secret, size: 3, mtimeMs: 1 }));
      },
    },
    {
      ...createGitPlugin(),
      node(host) {
        host.registerMethod('commit', () => ({
          commit: { hash: 'abcd1234', shortHash: 'abcd', subject: secret },
          status: {},
        }));
      },
    },
    {
      ...createTerminalPlugin(),
      node(host) {
        host.registerMethod('createPty', () => ({
          id: 'term-test',
          ownerId: 'admin',
          title: secret,
          cwd: '/' + secret,
          backend: 'pipe',
        }));
        host.registerMethod('closePty', () => ({}));
      },
    },
  ]);
  const sessionId = f.supervisorSessionId;
  await f.api('/plugins/files/write', { sessionId, path: secret, content: secret }, 200, 'PUT');
  await f.api('/plugins/git/commit', { sessionId, message: secret });
  const terminal = await f.api<{ streamToken: string; wsTicket: string }>(
    '/plugins/terminal/sessions',
    { cwd: f.cwd, title: secret },
    201,
  );
  assert.deepEqual(
    f.observed.map((e) => e.type),
    ['plugin.files.file.written', 'plugin.git.committed', 'plugin.terminal.session.started'],
  );
  for (const token of [terminal.streamToken, terminal.wsTicket]) {
    assert.ok(token && !JSON.stringify(f.observed).includes(token));
  }
  f.assertPrivate();
});

test('memory counts follow the actual envelope cap, deduplication and opt-in', async (t) => {
  const f = await fixture(t, [createMattersPlugin()]);
  const bootstrap = (parentId?: string) =>
    f.api<Bootstrap>('/matters/bootstrap', { title: secret, parentId });
  const { matter: parent } = await bootstrap();
  const { matter } = await bootstrap(parent.id);
  const create = (contextMode: string) =>
    f.api('/sessions', {
      agent: 'codex',
      cwd: f.cwd,
      text: secret,
      requestId: randomUUID(),
      pluginData: { matters: { matterId: matter.id, role: 'member', contextMode } },
    });
  await create('collaborate');
  for (let i = 0; i < 14; i++) {
    await f.api(
      '/matters/' + (i === 0 ? parent.id : matter.id) + '/memory/key-' + (i || 1),
      { title: secret, content: secret },
      200,
      'PUT',
    );
  }
  await create('organize');
  assert.ok(!f.observed.some((e) => e.type.endsWith('memory.injected')));
  await create('collaborate');
  const keys = f.prompts
    .at(-1)
    ?.match(/memory_keys=(.+)/)?.[1]
    .split(', ');
  assert.equal(new Set(keys).size, 12);
  assert.deepEqual(
    f.observed.filter((e) => e.type.endsWith('memory.injected')).map((e) => e.payload),
    [{ matterId: matter.id, role: 'member', ownCount: 11, inheritedCount: 1, totalCount: 12 }],
  );
  f.assertPrivate();
});
