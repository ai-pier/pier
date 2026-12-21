import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  PierError,
  type AttentionSnapshot,
  type Detail,
  type PierEvent,
} from '../packages/core/src/index.ts';
import type {
  HumanSendLifecycleEvent,
  PierPluginServerHost,
  PluginOperationRecord,
} from '../packages/core/src/plugin.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createPierHub } from '../packages/hub/src/index.ts';
import { createMattersNextPlugin, matterLimits } from '../plugins/matters-next/src/index.ts';

// Real plugin registration, Fastify routing and SQLite. Only the native source is controlled here.
async function fixture(t: TestContext, { cwd }: { cwd?: string } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'pier-next-'));
  cwd ??= stateDir;
  const supervisorSessionId = 'lead';
  const created: Parameters<PierPluginServerHost['createSession']>[0][] = [];
  const sent: { sessionId: string; text: string; requestId: string }[] = [];
  const operations = new Map<string, PluginOperationRecord>();
  const details = new Map<string, Detail>();
  const escalations: PierEvent[] = [];
  const checks: string[] = [];
  function session(id: string, agent = 'codex', directory = cwd!) {
    const detail: Detail = {
      session: {
        id,
        nativeId: id,
        agent,
        title: id,
        cwd: directory,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
        pierMcp: 'read-write',
      },
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [],
      turns: [],
      replySelection: { model: 'lead', effort: 'high', permissionMode: 'full-access' },
    };
    details.set(id, detail);
    return detail;
  }
  session(supervisorSessionId);
  let event!: (e: PierEvent) => void;
  let lifecycle!: (e: HumanSendLifecycleEvent) => void;
  let createdListener!: Parameters<PierPluginServerHost['onSessionCreated']>[0];
  let contributor!: Parameters<PierPluginServerHost['registerCreatePromptContributor']>[0];
  let server!: ReturnType<typeof buildServer>;
  let pluginHost!: PierPluginServerHost;
  let journal: SendJournal;
  let rejection: PierError | undefined;
  const plugin = createMattersNextPlugin({ worktreeBase: join(stateDir, 'worktrees') });
  async function open() {
    journal = new SendJournal(stateDir);
    server = buildServer({
      service: new PierService([], () => true),
      journal,
      plugins: [
        {
          ...plugin,
          server(host) {
            pluginHost = host;
            host.onPluginEvent!((e) => {
              if (e.type === 'plugin.matters-next.delegation.escalated') escalations.push(e);
            });
            return plugin.server!({
              ...host,
              onEvent(listener) {
                event = (e) => listener(e, { cwd: details.get(e.sessionId)!.session.cwd });
                return () => {};
              },
              onHumanSendLifecycle(listener) {
                lifecycle = listener;
                return () => {};
              },
              onSessionCreated(listener) {
                createdListener = listener;
                return () => {};
              },
              registerCreatePromptContributor(fn) {
                contributor = fn;
              },
              async listDevices() {
                return [];
              },
              creationCapabilities() {
                return { pierMcp: true };
              },
              permissionModes(agent) {
                return [
                  'full-access',
                  ...(agent === 'no-readonly' ? [] : [agent === 'agy' ? 'plan' : 'read-only']),
                ].map((id) => ({ id, label: id, description: id }));
              },
              async readSession(id) {
                const detail = details.get(id);
                if (!detail) throw new PierError('session_not_found', 'Missing', 404);
                return structuredClone(detail);
              },
              async readSessionConfiguration(id) {
                return this.readSession(id);
              },
              async listSessions() {
                return { sessions: Array.from(details.values(), (d) => d.session), issues: [] };
              },
              async createSession(input) {
                if (!input.deviceId) assert.ok(existsSync(input.cwd));
                created.push(input);
                const id = randomUUID();
                session(id, input.agent, input.cwd).session.activity.state = 'running';
                return { sessionId: id, nativeId: id, turnId: 'first' };
              },
              async readOperation(requestId) {
                checks.push(requestId);
                return operations.get(requestId);
              },
              async sendSystemMessage(id, text, requestId) {
                sent.push({ sessionId: id, text, requestId });
                if (rejection) throw rejection;
                const isAgy = details.get(id)?.session.agent === 'agy';
                const receipt = {
                  sessionId: id,
                  nativeId: id,
                  turnId: isAgy ? 'turn-ephemeral-' + requestId.slice(0, 8) : requestId,
                  ...(isAgy && { clientMessageId: requestId }),
                };
                operations.set(requestId, {
                  requestId,
                  sessionId: id,
                  state: 'completed',
                  receipt,
                });
                if (id !== supervisorSessionId) details.get(id)!.session.activity.state = 'running';
                return receipt;
              },
            });
          },
        },
      ],
    });
    await server.ready();
  }
  await open();
  t.after(async () => {
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  async function api(
    method: 'POST' | 'GET' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
    expected = 200,
  ) {
    const res = await server.inject({
      method,
      url: '/api/matters-next' + path,
      headers: { authorization: 'Bearer ' + journal.token },
      payload,
    });
    assert.equal(res.statusCode, expected, method + ' ' + path + ' ' + res.body);
    return expected >= 400 ? res.json().error : res.json();
  }
  const { matter } = await api('POST', '/bootstrap', {
    title: 'Pier',
    coordinatorSessionId: supervisorSessionId,
  });
  const matterId = String(matter.id);
  const dispatch = (overrides: object = {}, expected = 200) =>
    api(
      'POST',
      '/dispatch',
      { matterId, supervisorSessionId, goal: 'test', ...overrides },
      expected,
    );
  const get = async (id: string) => (await api('GET', '/delegations/' + id)).delegation;
  let cursor = 0;
  async function finish(id: string, turnId = 'first', sourceMessageId?: string) {
    const d = details.get(id)!;
    d.session.activity.state = 'idle';
    d.turns!.push({ id: turnId, status: 'completed' });
    d.messages.push(
      { id: 'user-' + turnId, turnId, sourceMessageId, role: 'user', text: 'input' },
      { id: 'result-' + turnId, turnId, role: 'assistant', text: 'output ' + turnId },
    );
    event({
      type: 'turn.completed',
      sessionId: id,
      agent: d.session.agent,
      turnId,
      cursor: ++cursor,
      source: 'native',
      observedAt: new Date().toISOString(),
    });
    await tick();
  }
  function human(e: HumanSendLifecycleEvent) {
    lifecycle(e);
  }
  async function manual(id: string, data: object) {
    const pluginData = { 'matters-next': { matterId, ...data } };
    await contributor({ pluginData, text: 'work' });
    session(id).session.activity.state = 'running';
    await createdListener({
      sessionId: id,
      agent: 'codex',
      cwd: cwd!,
      pluginData,
      requestId: randomUUID(),
    });
  }
  async function restart() {
    await server.close();
    await open();
  }
  return {
    stateDir,
    get runtime() {
      return { host: pluginHost, journal, server };
    },
    escalations,
    api,
    dispatch,
    get,
    finish,
    emit(e: Omit<PierEvent, 'cursor' | 'source' | 'observedAt'>) {
      event({
        ...e,
        cursor: ++cursor,
        source: 'native',
        observedAt: new Date().toISOString(),
      } as PierEvent);
    },
    details,
    sent,
    created,
    matterId,
    supervisorSessionId,
    operations,
    checks,
    human,
    manual,
    restart,
    failSend(error?: PierError) {
      rejection = error;
    },
    async tool(name: string, args: object) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/agent/tools/' + name + '?access=read-write',
        headers: { authorization: 'Bearer ' + journal.token },
        payload: args,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    },
  };
}

const blocker = {
  level: 'blocking',
  title: 'stale result',
  location: 'review',
  triggerPath: 'queue during review',
  fix: 'check revision',
};
const accept = { decision: 'accept', summary: 'verified' };
const revise = { decision: 'revise', summary: 'repair', findings: [blocker] };

test('escalation events and attention share a stable revision until the next escalation', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch();
  const path = '/delegations/' + d.id;
  const reason = 'Choose a target';
  const options = ['main', 'release'];
  const { delegation } = await f.api('POST', path + '/escalate', { reason, options });
  const escalationRevision = delegation.reviewRev;
  assert.equal(delegation.escalation.escalationRevision, escalationRevision);
  const eventMetadata = {
    matterId: f.matterId,
    delegationId: d.id,
    childSessionId: d.childSessionId,
    supervisorSessionId: f.supervisorSessionId,
    escalationRevision,
  };
  assert.equal(f.escalations.length, 1);
  assert.equal(f.escalations[0].resourceId, d.id);
  assert.equal(f.escalations[0].sessionId, d.childSessionId);
  assert.deepEqual(f.escalations[0].payload, eventMetadata);
  assert.equal('goal' in (f.escalations[0].payload ?? {}), false);
  assert.equal('reason' in (f.escalations[0].payload ?? {}), false);
  assert.equal('options' in (f.escalations[0].payload ?? {}), false);

  const failure = { type: 'turn.failed', agent: 'codex', sessionId: d.childSessionId } as const;
  f.emit(failure);
  f.human({
    phase: 'delivered',
    sessionId: d.childSessionId,
    requestId: randomUUID(),
    receipt: { nativeId: d.childSessionId, turnId: 'later' },
  });
  await f.restart();
  assert.ok((await f.get(d.id)).reviewRev > escalationRevision);
  assert.equal(f.escalations.length, 1);
  const { items } = await f.runtime.host.requestAs<AttentionSnapshot>(
    { id: 'admin', role: 'admin' },
    { origin: 'automation', method: 'GET', url: '/api/attention?sessionIds=' + d.childSessionId },
  );
  assert.equal(items[0].title, d.goal);
  assert.equal(items[0].summary, reason);
  assert.deepEqual(items[0].metadata, { ...eventMetadata, options, matterTitle: 'Pier' });
  const userAttention = await f.runtime.host.requestAs<AttentionSnapshot>(
    { id: 'user-1', role: 'user' },
    { origin: 'automation', method: 'GET', url: '/api/attention?sessionIds=' + d.childSessionId },
  );
  assert.deepEqual(userAttention.items, []);

  await f.api('POST', path + '/resume');
  f.emit(failure);
  f.emit(failure);
  const next = await f.get(d.id);
  assert.equal(f.escalations.length, 2);
  assert.ok(next.reviewRev > escalationRevision);
  assert.deepEqual(f.escalations[1].payload, {
    ...eventMetadata,
    escalationRevision: next.reviewRev,
  });
});

test('a failed SQLite commit publishes no escalation and leaves the input pending', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch();
  const input = { sessionId: d.childSessionId, requestId: randomUUID() };
  f.human({ ...input, phase: 'dispatching', textPreview: 'input' });
  const fail = () => f.human({ ...input, phase: 'failed', code: 'delivery_unknown' });
  const db = new DatabaseSync(join(f.stateDir, 'matters-next.sqlite'));
  try {
    // Defer the violation until COMMIT so the delegation UPDATE itself succeeds.
    db.exec(`
      CREATE TABLE deferred_check (id TEXT REFERENCES matters(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_escalation AFTER UPDATE ON matter_delegations
      WHEN NEW.status='needs-human' BEGIN INSERT INTO deferred_check VALUES ('missing'); END;
    `);
    assert.throws(fail, /FOREIGN KEY/);
    assert.equal((await f.get(d.id)).status, 'active');
    assert.deepEqual(f.escalations, []);
    db.exec('DROP TRIGGER reject_escalation');
    fail();
    assert.equal((await f.get(d.id)).status, 'needs-human');
    assert.equal(f.escalations.length, 1);
  } finally {
    db.close();
  }
});

test('human start, steer and queued inputs invalidate both decisions without takeover or duplicate revisions', async (t) => {
  const f = await fixture(t);
  const {
    delegation: { id, childSessionId: sessionId },
  } = await f.dispatch();
  const path = '/delegations/' + id + '/review';
  await f.finish(sessionId);
  let rev = 1;
  for (const delivery of ['start', 'steer', 'queue'] as const) {
    const current = await f.get(id);
    assert.equal(current.status, 'reviewing');
    const { reviewRev } = current;
    const requestId = randomUUID();
    const common = { sessionId, requestId, delivery };
    f.human({ ...common, phase: 'dispatching', textPreview: 'another requirement' });
    assert.equal((await f.get(id)).status, 'active');
    assert.equal((await f.api('POST', path, { ...accept, reviewRev }, 409)).code, 'review_stale');
    const turnId = randomUUID();
    const receipt = {
      nativeId: sessionId,
      turnId,
      clientMessageId: requestId,
      queuedId: delivery === 'queue' ? 'q' : undefined,
    };
    for (let n = 0; n < 2; n++) f.human({ ...common, phase: 'delivered', receipt });
    const next = await f.get(id);
    assert.equal(next.inputRev, ++rev);
    assert.equal(next.status, 'active');
    assert.equal((await f.api('POST', path, { ...revise, reviewRev }, 409)).code, 'review_stale');
    if (delivery === 'queue') {
      const second = randomUUID();
      f.human({
        phase: 'dispatching',
        sessionId,
        requestId: second,
        delivery,
        textPreview: 'last',
      });
      f.human({
        phase: 'delivered',
        sessionId,
        requestId: second,
        delivery,
        receipt: { nativeId: sessionId, queuedId: 'q2', clientMessageId: second },
      });
      rev++;
      await f.finish(sessionId, 'unrelated', second);
      assert.equal((await f.get(id)).status, 'active', 'empty queue cannot prove consumption');
    }
    await f.finish(sessionId, turnId, requestId);
    assert.equal((await f.get(id)).resultRev, rev);
  }
  const failed = { sessionId, requestId: randomUUID() };
  f.human({ ...failed, phase: 'dispatching', textPreview: 'failed' });
  f.human({ ...failed, phase: 'failed', code: 'queue_unavailable' });
  await tick();
  assert.equal((await f.get(id)).inputRev, rev);
  assert.equal((await f.get(id)).status, 'reviewing');
  const unknown = { sessionId, requestId: randomUUID() };
  f.human({ ...unknown, phase: 'dispatching', textPreview: 'uncertain' });
  f.human({ ...unknown, phase: 'failed', code: 'delivery_unknown', deliveryUnknown: true });
  f.human({
    phase: 'delivered',
    sessionId,
    requestId: randomUUID(),
    receipt: { nativeId: sessionId, turnId: 'later' },
  });
  await f.finish(sessionId, 'later');
  assert.equal((await f.get(id)).status, 'needs-human');
});

test('graded review rejects invalid decisions, records suggestions and never accepts on supervisor idle', async (t) => {
  const f = await fixture(t);
  const {
    delegation: { id, childSessionId },
  } = await f.dispatch();
  const path = '/delegations/' + id;
  await f.finish(childSessionId);
  const { reviewRev } = await f.get(id);
  await f.finish(f.supervisorSessionId, 'supervisor-idle');
  await f.api('PATCH', '/sessions/' + childSessionId + '/note', { workState: 'done' });
  await f.api('PATCH', '/sessions/' + childSessionId + '/note', { workState: 'archived' });
  assert.equal((await f.get(id)).status, 'reviewing');
  assert.equal(
    (
      await f.api(
        'POST',
        path + '/review',
        { ...accept, reviewRev, callerSessionId: 'unrelated' },
        409,
      )
    ).code,
    'review_stale',
  );
  const suggestion = { ...blocker, level: 'suggestion' };
  for (const body of [
    { ...revise, findings: [] },
    { ...revise, findings: [suggestion] },
    { ...revise, findings: [{ ...blocker, triggerPath: ' ' }] },
    { ...revise, findings: [{ ...blocker, fix: '' }] },
    { ...accept, findings: [blocker] },
  ]) {
    assert.equal(
      (await f.api('POST', path + '/review', { ...body, reviewRev }, 400)).code,
      'invalid_review_findings',
    );
  }
  assert.deepEqual((await f.api('GET', path)).reviews, []);
  await f.tool('matter_delegate', {
    ...accept,
    reviewRev,
    delegationId: id,
    callerSessionId: f.supervisorSessionId,
    findings: [suggestion],
  });
  const { delegation, reviews } = await f.api('GET', path);
  assert.equal(delegation.status, 'completed');
  assert.deepEqual(reviews[0].findings, [suggestion]);
  assert.equal(reviews[0].summary, 'verified');
  assert.deepEqual(
    f.sent.map((m) => m.sessionId),
    [f.supervisorSessionId],
  );
});

test('default maxAutoRounds is 20 and accepts 0..100 while rejecting -1 and 101', async (t) => {
  assert.equal(matterLimits.defaultMaxAutoRounds, 20);
  assert.equal(matterLimits.maxAutoRounds, 100);
  const f = await fixture(t);
  const { delegation: defaulted } = await f.dispatch();
  assert.equal(defaulted.maxAutoRounds, 20);
  for (const valid of [0, 20, 100]) {
    const { delegation } = await f.dispatch({ maxAutoRounds: valid });
    assert.equal(delegation.maxAutoRounds, valid);
  }
  for (const invalid of [-1, 101]) {
    await f.api(
      'POST',
      '/dispatch',
      {
        matterId: f.matterId,
        supervisorSessionId: f.supervisorSessionId,
        goal: 'Invalid rounds',
        maxAutoRounds: invalid,
      },
      400,
    );
  }
});

test('three requested revisions can pass, a fourth or explicit escalation keeps unresolved findings without another send', async (t) => {
  const f = await fixture(t);
  for (const decision of ['accept', 'revise', 'escalate']) {
    const {
      delegation: { id, childSessionId },
    } = await f.dispatch({ maxAutoRounds: 3 });
    const path = '/delegations/' + id;
    await f.finish(childSessionId);
    if (decision !== 'escalate')
      for (let round = 1; round <= 3; round++) {
        const reviewRev = (await f.get(id)).reviewRev;
        const { delegation } = await f.api('POST', path + '/review', {
          ...revise,
          reviewRev,
          revisionMessage: 'verify again',
        });
        assert.equal(delegation.autoRounds, round);
        assert.equal(delegation.status, 'active');
        const message = f.sent.at(-1)!;
        assert.equal(message.sessionId, childSessionId);
        assert.match(message.text, /verify again/);
        assert.match(message.text, /queue during review/);
        await f.finish(childSessionId, message.requestId);
        assert.equal((await f.get(id)).status, 'reviewing');
        assert.equal(f.sent.at(-1)?.sessionId, f.supervisorSessionId);
        assert.match(f.sent.at(-1)!.text, /check revision/);
      }
    const count = f.sent.length;
    const { delegation, reviews } = await f.api('POST', path + '/review', {
      ...(decision === 'accept' ? accept : revise),
      decision,
      reviewRev: (await f.get(id)).reviewRev,
      options: ['postpone'],
    });
    assert.equal(f.sent.length, count);
    assert.equal(delegation.status, decision === 'accept' ? 'completed' : 'needs-human');
    assert.equal(
      f.escalations.filter((e) => e.resourceId === id).length,
      decision === 'accept' ? 0 : 1,
    );
    assert.equal(reviews.length, decision === 'escalate' ? 1 : 4);
    if (decision !== 'accept') {
      assert.deepEqual(reviews.at(-1).findings, [blocker]);
      assert.deepEqual(delegation.escalation.remainingBlocking, [blocker]);
      assert.deepEqual(delegation.escalation.options, ['postpone']);
    }
  }
});

test('takeover preserves running turns, resume submits only the latest unreviewed output and blocks lower open work', async (t) => {
  const f = await fixture(t);
  const {
    delegation: { id, childSessionId: sessionId },
  } = await f.dispatch({ childRole: 'coordinator' });
  const path = '/delegations/' + id;
  await f.api('POST', path + '/takeover', {});
  await f.api('POST', path + '/resume', {});
  assert.equal((await f.get(id)).status, 'active');
  await f.api('POST', path + '/takeover', {});
  for (const turnId of ['a', 'b', 'c']) {
    f.human({
      sessionId,
      requestId: randomUUID(),
      phase: 'delivered',
      receipt: { nativeId: sessionId, turnId },
    });
    await f.finish(sessionId, turnId);
  }
  assert.equal(f.sent.length, 0);
  const { delegation } = await f.api('POST', path + '/resume', {});
  assert.equal(delegation.resultTurnId, 'c');
  assert.equal(delegation.status, 'reviewing');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /output c/);
  const lower = await f.dispatch({ supervisorSessionId: sessionId });
  const decision = { ...accept, reviewRev: delegation.reviewRev };
  assert.equal((await f.api('POST', path + '/review', decision, 409)).code, 'review_stale');
  await f.api('POST', '/delegations/' + lower.delegation.id + '/cancel', {});
  f.details.get(sessionId)!.session.activity.state = 'running';
  assert.equal((await f.api('POST', path + '/review', decision, 409)).code, 'review_stale');
});

test('manual creation requires a real coordinator and rolls back binding and roster on an insert failure', async (t) => {
  const f = await fixture(t);
  await f.manual('member', { role: 'member' });
  await f.manual('child', { role: 'member' });
  const payload = {
    matterId: f.matterId,
    supervisorSessionId: 'member',
    childSessionId: 'child',
    goal: 'run',
  };
  const error = await f.api('POST', '/delegations', payload, 409);
  assert.equal(error.code, 'invalid_supervisor');
  await assert.rejects(f.manual('wrong', payloadFor('member')), { code: 'invalid_supervisor' });
  function payloadFor(supervisorSessionId: string) {
    return { supervisorSessionId, goal: 'manual task' };
  }
  const db = new DatabaseSync(join(f.stateDir, 'matters-next.sqlite'));
  try {
    db.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON matter_delegations BEGIN SELECT RAISE(ABORT,'blocked'); END",
    );
    await assert.rejects(f.manual('manual', payloadFor(f.supervisorSessionId)), /blocked/);
    assert.equal(
      db.prepare("SELECT * FROM matter_sessions WHERE session_id='manual'").get(),
      undefined,
    );
    db.exec('DROP TRIGGER fail_insert');
  } finally {
    db.close();
  }
  await f.manual('manual', payloadFor(f.supervisorSessionId));
  const snapshot = await f.api('GET', '/workspace');
  const child = snapshot.bindings.find((b: { sessionId: string }) => b.sessionId === 'manual');
  assert.equal(child.summary, 'manual task');
  assert.equal(child.contextMode, 'collaborate');
  assert.equal(snapshot.delegations[0].childSessionId, 'manual');
});

test('startup checks persisted callback ids, resends only unstarted operations and escalates ambiguity', async (t) => {
  const f = await fixture(t);
  f.details.get(f.supervisorSessionId)!.session.activity.state = 'running';
  const ids: string[] = [];
  for (let n = 0; n < 3; n++) {
    const { delegation: d } = await f.dispatch();
    await f.finish(d.childSessionId);
    ids.push(d.id);
  }
  const callbacks: string[] = [];
  for (const id of ids) callbacks.push((await f.get(id)).callbackRequestId);
  assert.equal(f.sent.length, 0);
  const sessionId = f.supervisorSessionId;
  f.operations.set(callbacks[0], {
    sessionId,
    requestId: callbacks[0],
    state: 'completed',
    receipt: { nativeId: sessionId },
  });
  f.operations.set(callbacks[1], { sessionId, requestId: callbacks[1], state: 'unknown' });
  f.details.get(sessionId)!.session.activity.state = 'idle';
  await f.restart();
  assert.deepEqual(new Set(f.checks), new Set(callbacks));
  assert.deepEqual(
    f.sent.map((s) => s.requestId),
    [callbacks[2]],
  );
  assert.equal((await f.get(ids[0])).pendingCallback, false);
  assert.equal((await f.get(ids[1])).status, 'needs-human');
  await f.restart();
  assert.deepEqual(
    f.escalations.map((e) => e.resourceId),
    [ids[1]],
  );
  assert.equal(f.sent.length, 1);
});

test('only send_in_progress backs off with the same callback operation, other conflicts need a human', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch();
  f.failSend(new PierError('send_in_progress', 'busy', 409));
  await f.finish(d.childSessionId);
  assert.equal((await f.get(d.id)).pendingCallback, true);
  f.failSend();
  for (let i = 0; i < 40 && f.sent.length < 2; i++) await delay(25);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].requestId, f.sent[1].requestId);
  assert.equal((await f.get(d.id)).pendingCallback, false);
  const next = await f.dispatch();
  f.failSend(new PierError('request_conflict', 'conflict', 409));
  await f.finish(next.delegation.childSessionId);
  assert.equal((await f.get(next.delegation.id)).status, 'needs-human');
  await delay(300);
  assert.equal(f.sent.length, 3);
});

test('review with no new output does not wake a supervisor again on resume', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch();
  await f.finish(d.childSessionId);
  const path = '/delegations/' + d.id;
  const { reviewRev } = await f.get(d.id);
  await f.api('POST', path + '/review', { ...revise, decision: 'escalate', reviewRev });
  const { delegation } = await f.api('POST', path + '/resume', {});
  assert.equal(delegation.status, 'active');
  assert.equal(delegation.autoRounds, 0);
  assert.equal(f.sent.length, 1);
});

test('escalated delegation resumed after a direct native-client turn submits the new turn for review', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch();
  await f.finish(d.childSessionId, 'first');
  const path = '/delegations/' + d.id;
  const { reviewRev } = await f.get(d.id);
  await f.api('POST', path + '/review', { ...revise, decision: 'escalate', reviewRev });
  assert.equal((await f.get(d.id)).status, 'needs-human');
  // User continues directly in the native client (no Pier human send hook -> inputRev unchanged).
  await f.finish(d.childSessionId, 'native-second');
  const { delegation } = await f.api('POST', path + '/resume', {});
  assert.equal(delegation.status, 'reviewing');
  assert.equal(delegation.resultTurnId, 'native-second');
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /output native-second/);
});

test('Agy steer must match a completed turn on restart and ambiguous callback failures never retry', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch({ agent: 'agy' });
  const sessionId = d.childSessionId;
  f.human({
    phase: 'delivered',
    sessionId,
    requestId: randomUUID(),
    delivery: 'steer',
    receipt: { nativeId: sessionId, turnId: 'expected' },
  });
  const child = f.details.get(sessionId)!;
  child.session.activity.state = 'idle';
  child.turns!.push({ id: 'other', status: 'completed' });
  await tick();
  await f.restart();
  assert.equal((await f.get(d.id)).status, 'needs-human');
  f.failSend(new PierError('delivery_unknown', 'uncertain', 409));
  const second = await f.dispatch();
  await f.finish(second.delegation.childSessionId);
  assert.equal((await f.get(second.delegation.id)).status, 'needs-human');
  assert.equal(f.sent.length, 1);
});

test('Agy revise and follow-up resolve disk turnId via clientMessageId when receipt.turnId is ephemeral', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch({ agent: 'agy' });
  const childId = d.childSessionId;
  await f.finish(childId, 'turn-0', 'round 1 result');
  const afterR1 = await f.get(d.id);
  assert.equal(afterR1.status, 'reviewing');
  assert.equal(f.sent.length, 1);

  // Coordinator requests revise -> Agy returns ephemeral turnId + clientMessageId = reviseReqId.
  await f.api('POST', `/delegations/${d.id}/review`, {
    decision: 'revise',
    summary: 'fix edge case',
    reviewRev: afterR1.reviewRev,
    findings: [
      {
        level: 'blocking',
        title: 'edge case',
        location: 'src/a.ts:10',
        triggerPath: 'call',
        fix: 'handle null',
      },
    ],
  });
  await tick();
  assert.equal(f.sent.length, 2);
  const reviseReqId = f.sent[1].requestId;
  assert.equal(f.sent[1].sessionId, childId);

  // Disk flushes turn-2 with sourceMessageId = reviseReqId (different from ephemeral receipt.turnId).
  const child = f.details.get(childId)!;
  child.session.activity.state = 'idle';
  child.messages.push(
    {
      id: 'turn-2/step-2',
      turnId: 'turn-2',
      sourceMessageId: reviseReqId,
      role: 'user',
      text: f.sent[1].text,
    },
    {
      id: 'turn-2/step-3',
      turnId: 'turn-2',
      role: 'assistant',
      text: 'round 2 fixed',
    },
  );
  child.turns!.push({ id: 'turn-2', status: 'completed' });
  f.emit({
    type: 'turn.completed',
    sessionId: childId,
    agent: 'agy',
    turnId: 'turn-2',
  });
  await tick();
  const afterR2 = await f.get(d.id);
  assert.equal(afterR2.status, 'reviewing');
  assert.equal(afterR2.resultTurnId, 'turn-2');
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].sessionId, 'lead');

  // Interrupted Agy human follow-up with ephemeral receipt.turnId is also acknowledged via source.turnId
  // once a later completed turn succeeds.
  const followUpReqId = randomUUID();
  f.human({
    phase: 'delivered',
    sessionId: childId,
    requestId: followUpReqId,
    delivery: 'start',
    receipt: {
      nativeId: childId,
      turnId: 'turn-ephemeral-followup',
      clientMessageId: followUpReqId,
    },
  });
  child.session.activity.state = 'idle';
  child.messages.push(
    {
      id: 'turn-4/step-4',
      turnId: 'turn-4',
      sourceMessageId: followUpReqId,
      role: 'user',
      text: 'interrupted follow-up',
    },
    {
      id: 'turn-5/step-5',
      turnId: 'turn-5',
      role: 'assistant',
      text: 'recovered output',
    },
  );
  child.turns!.push({ id: 'turn-4', status: 'interrupted' }, { id: 'turn-5', status: 'completed' });
  f.emit({
    type: 'turn.completed',
    sessionId: childId,
    agent: 'agy',
    turnId: 'turn-5',
  });
  await tick();
  const afterR3 = await f.get(d.id);
  assert.equal(afterR3.status, 'reviewing');
  assert.equal(afterR3.resultTurnId, 'turn-5');
  assert.equal(f.sent.length, 4);
});
function checkoutGit(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function checkoutFixture(t: import('node:test').TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'pier 项目 ')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  checkoutGit(cwd, 'init');
  checkoutGit(cwd, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  checkoutGit(cwd, 'config', 'user.email', 'pier@example.invalid');
  checkoutGit(cwd, 'config', 'user.name', 'Pier');
  checkoutGit(cwd, 'config', 'commit.gpgSign', 'false');
  checkoutGit(cwd, 'config', 'core.hooksPath', '/dev/null');
  writeFileSync(join(cwd, 'file'), 'baseline');
  checkoutGit(cwd, 'add', 'file');
  checkoutGit(cwd, 'commit', '-m', 'baseline');
  return cwd;
}

test('dispatch applies profiles per mode, enforces read-only review and blind planning, and allows explicit overrides', async (t) => {
  const cwd = checkoutFixture(t);
  const { api, dispatch, created } = await fixture(t, { cwd });
  const unsupported = await dispatch({ mode: 'plan', agent: 'no-readonly' }, 409);
  assert.equal(unsupported.code, 'permission_mode_unavailable');
  assert.equal(created.length, 0);
  await api('PATCH', '/settings', {
    dispatchProfiles: { review: { agent: 'agy', model: 'reviewer', effort: 'low' } },
  });

  const review = await dispatch({ mode: 'review' });
  assert.equal(review.delegation.dispatchMode, 'review');
  assert.equal(review.worktree.managed, false);
  assert.equal(created.at(-1)!.cwd, cwd);
  assert.equal(created.at(-1)!.agent, 'agy');
  assert.equal(created.at(-1)!.settings?.model, 'reviewer');
  assert.equal(created.at(-1)!.settings?.effort, 'low');
  assert.equal(created.at(-1)!.settings?.permissionMode, 'plan');

  await dispatch({
    mode: 'review',
    agent: 'codex',
    settings: { model: 'special', permissionMode: 'full-access' },
  });
  assert.equal(created.at(-1)!.agent, 'codex');
  assert.equal(created.at(-1)!.settings?.model, 'special');
  assert.equal(created.at(-1)!.settings?.permissionMode, 'read-only');

  const plan = await dispatch({ mode: 'plan', text: 'Estimate startup latency' });
  assert.equal(plan.delegation.dispatchMode, 'plan');
  assert.equal(plan.worktree.managed, false);
  const request = created.at(-1)!;
  assert.equal(request.pierMcp, 'read');
  assert.equal(request.agent, 'codex');
  assert.equal(request.settings?.model, 'lead');
  assert.equal(request.settings?.effort, 'high');
  assert.equal(request.settings?.permissionMode, 'read-only');
  assert.match(request.text, /Estimate startup latency/);
  assert.match(request.text, /盲|原始诉求|independent|blind/i);

  await dispatch({ settings: { permissionMode: 'read-only' } });
  assert.equal(created.at(-1)!.cwd, cwd);
  assert.equal(checkoutGit(cwd, 'worktree', 'list', '--porcelain').split('worktree ').length, 2);
});

test('dispatch enforces coordinator permission ceiling and blocks privilege escalation', async (t) => {
  const cwd = checkoutFixture(t);
  const f = await fixture(t, { cwd });
  f.details.get(f.supervisorSessionId)!.replySelection = {
    model: 'lead',
    effort: 'high',
    permissionMode: 'ask-user',
  };
  const escalated = await f.dispatch({ settings: { permissionMode: 'full-access' } }, 403);
  assert.equal(escalated.code, 'permission_locked');
  assert.equal(f.created.length, 0);

  // Downward override to read-only remains permitted.
  await f.dispatch({ settings: { permissionMode: 'read-only' } });
  assert.equal(f.created.at(-1)!.settings?.permissionMode, 'read-only');
  assert.equal(f.created.at(-1)!.pierMcp, 'read');
});

test('dispatch isolates writable work before native creation, reuses linked checkouts and removes only owned, unchanged worktrees', async (t) => {
  const cwd = checkoutFixture(t);
  const { api, dispatch, created } = await fixture(t, { cwd });
  writeFileSync(join(cwd, 'file'), 'uncommitted');
  const { delegation, worktree } = await dispatch();
  assert.equal(delegation.dispatchMode, 'work');
  assert.equal(delegation.worktreeManaged, true);
  assert.equal(delegation.worktreePath, worktree.path);
  assert.equal(delegation.worktreeBaseCommit, checkoutGit(cwd, 'rev-parse', 'HEAD'));
  assert.equal(worktree.managed, true);
  assert.ok(worktree.warning);
  assert.equal(worktree.repoRoot, cwd);
  assert.match(worktree.branch, /^pier\//);
  assert.equal(created.at(-1)!.cwd, worktree.path);
  assert.equal(created.at(-1)!.settings?.permissionMode, 'full-access');
  assert.equal(checkoutGit(worktree.path, 'symbolic-ref', '--short', 'HEAD'), worktree.branch);
  assert.equal(
    checkoutGit(worktree.path, 'rev-parse', 'HEAD'),
    checkoutGit(cwd, 'rev-parse', 'HEAD'),
  );
  assert.equal(readFileSync(join(worktree.path, 'file'), 'utf8'), 'baseline');

  const reuse = await dispatch({ cwd: worktree.path });
  assert.equal(reuse.worktree.managed, false);
  assert.equal(created.at(-1)!.cwd, worktree.path);
  await api('POST', `/delegations/${reuse.delegation.id}/cancel`, {});
  await api('POST', `/delegations/${reuse.delegation.id}/worktree/cleanup`, {}, 409);
  assert.ok(existsSync(worktree.path));

  checkoutGit(cwd, 'commit', '--allow-empty', '-m', 'advance main');
  const fork = await dispatch({ cwd: worktree.path, worktree: 'create', baseBranch: 'main' });
  assert.notEqual(fork.worktree.path, worktree.path);
  assert.equal(fork.worktree.managed, true);
  assert.equal(
    checkoutGit(fork.worktree.path, 'rev-parse', 'HEAD'),
    checkoutGit(cwd, 'rev-parse', 'HEAD'),
  );
  await api('POST', `/delegations/${fork.delegation.id}/cancel`, {});
  assert.ok(!existsSync(fork.worktree.path));
  await api('POST', `/delegations/${delegation.id}/cancel`, {});
  assert.ok(!existsSync(worktree.path));
  assert.equal(checkoutGit(cwd, 'branch', '--list', worktree.branch), '');
  assert.equal(readFileSync(join(cwd, 'file'), 'utf8'), 'uncommitted');
});

test('worktree cleanup preserves dirty or unmerged checkouts, then verifies the actual merge target', async (t) => {
  const cwd = checkoutFixture(t);
  const { api, dispatch } = await fixture(t, { cwd });
  const { delegation, worktree } = await dispatch();
  const prefix = `/delegations/${delegation.id}`;
  const cleanup = prefix + '/worktree/cleanup';
  writeFileSync(join(worktree.path, 'feature'), 'changes');
  assert.equal((await api('POST', prefix + '/cancel', {})).worktreePreserved, true);
  assert.equal((await api('POST', cleanup, {}, 409)).code, 'worktree_dirty');
  checkoutGit(worktree.path, 'add', 'feature');
  checkoutGit(worktree.path, 'commit', '-m', 'feature');
  assert.equal((await api('POST', cleanup, {}, 409)).code, 'worktree_unmerged');
  assert.equal(
    (await api('POST', cleanup, { targetBranch: worktree.branch }, 409)).code,
    'worktree_unmerged',
  );
  assert.ok(existsSync(worktree.path));
  checkoutGit(cwd, 'merge', '--ff-only', worktree.branch);
  await api('POST', cleanup, {});
  assert.ok(!existsSync(worktree.path));
  assert.equal(readFileSync(join(cwd, 'feature'), 'utf8'), 'changes');

  const committed = await dispatch();
  checkoutGit(committed.worktree.path, 'commit', '--allow-empty', '-m', 'keep this commit');
  const cancel = `/delegations/${committed.delegation.id}/cancel`;
  assert.equal((await api('POST', cancel, {})).worktreePreserved, true);
  assert.ok(existsSync(committed.worktree.path));
});

test('worktree none flags concurrent writes, auto skips non-Git and remote directories, create rejects both before launch', async (t) => {
  const cwd = checkoutFixture(t);
  const { dispatch, created } = await fixture(t, { cwd });
  const first = await dispatch({ worktree: 'none' });
  assert.ok(!first.collisionWarning);
  assert.equal(created.at(-1)!.cwd, cwd);
  assert.ok((await dispatch({ worktree: 'none' })).collisionWarning);
  const plain = mkdtempSync(join(tmpdir(), 'pier-docs-'));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  const plainRes = await dispatch({ cwd: plain });
  assert.equal(created.at(-1)!.cwd, plain);
  assert.equal(plainRes.worktree.managed, false);
  assert.match(plainRes.worktree.warning ?? '', /不是 Git 仓库/);
  const remoteRes = await dispatch({ deviceId: 'remote', cwd });
  assert.equal(created.at(-1)!.cwd, cwd);
  assert.equal(remoteRes.worktree.warning, undefined);
  const count = created.length;
  await dispatch({ cwd: plain, worktree: 'create' }, 400);
  await dispatch({ deviceId: 'remote', cwd, worktree: 'create' }, 400);
  assert.equal(created.length, count);
});

test('auto-created worktree preserves repository subdirectory for child cwd while keeping worktree root for cleanup', async (t) => {
  const repo = checkoutFixture(t);
  const sub = join(repo, 'apps', 'web');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'index.ts'), 'export const ok = true;\n');
  checkoutGit(repo, 'add', 'apps/web/index.ts');
  checkoutGit(repo, 'commit', '-m', 'add web subdir');

  const { api, dispatch, created } = await fixture(t, { cwd: sub });
  const { delegation, worktree } = await dispatch({ cwd: sub, worktree: 'auto' });
  assert.equal(worktree.managed, true);
  assert.equal(created.at(-1)!.cwd, join(worktree.path, 'apps', 'web'));
  assert.equal(delegation.cwd, join(worktree.path, 'apps', 'web'));
  assert.equal(delegation.worktreePath, worktree.path);

  const cancelled = await api('POST', `/delegations/${delegation.id}/cancel`, {});
  assert.equal(cancelled.worktreePreserved, false);
  assert.ok(!existsSync(worktree.path));
});

test('remote device sessions cannot serve as Hub coordinators while remote filing and execution workers remain allowed', async (t) => {
  const f = await fixture(t);
  const remoteId = 'remote.dev-2.codex.src.lead-1';
  f.details.set(remoteId, {
    session: {
      id: remoteId,
      nativeId: 'lead-1',
      agent: 'codex',
      title: 'Remote Session',
      cwd: '/remote/repo',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
      pierMcp: 'read-write',
      device: { id: 'dev-2', name: 'Remote Mac', online: true },
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
    turns: [],
    replySelection: { permissionMode: 'full-access' },
  });

  // Remote sessions cannot be assigned, bootstrapped, or dispatched as coordinators.
  assert.equal(
    (
      await f.api(
        'POST',
        `/sessions/${encodeURIComponent(remoteId)}/assign`,
        { matterId: f.matterId, role: 'coordinator', contextMode: 'collaborate' },
        409,
      )
    ).code,
    'invalid_supervisor',
  );
  assert.equal(
    (
      await f.api(
        'POST',
        '/bootstrap',
        { title: 'Remote Lead Matter', coordinatorSessionId: remoteId },
        409,
      )
    ).code,
    'invalid_supervisor',
  );
  assert.equal(
    (
      await f.api(
        'POST',
        '/bootstrap',
        {
          title: 'Remote Launch Matter',
          deviceId: 'dev-2',
          agent: 'codex',
          cwd: '/remote/repo',
          prompt: 'start remote lead',
        },
        409,
      )
    ).code,
    'invalid_supervisor',
  );
  assert.equal(
    (await f.dispatch({ deviceId: 'dev-2', cwd: '/remote/repo', childRole: 'coordinator' }, 409))
      .code,
    'invalid_supervisor',
  );

  // Remote sessions remain allowed for filing (organize) and delegated worker execution.
  await f.api('POST', `/sessions/${encodeURIComponent(remoteId)}/assign`, {
    matterId: f.matterId,
    role: 'member',
    contextMode: 'organize',
  });
  const remoteWorker = await f.dispatch({ deviceId: 'dev-2', cwd: '/remote/repo' });
  assert.equal(remoteWorker.delegation.deviceId, 'dev-2');
});

test(
  'CLI and stdio MCP share the same tree, seed memory and inherited updates',
  { timeout: 45_000 },
  async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pier-next-cli-'));
    const hub = await createPierHub({ stateDir, plugins: [createMattersNextPlugin()] });
    const mcp = new Client({ name: 'matters-next-test', version: '1' });
    t.after(async () => {
      await mcp.close();
      await hub.close();
      await rm(stateDir, { recursive: true, force: true });
    });
    const cli = resolve('apps/daemon/src/cli.ts');
    const env = {
      HOME: stateDir,
      PATH: process.env.PATH!,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: new URL(await hub.listen()).port,
      PIER_PLUGINS: resolve('plugins/matters-next'),
    };
    const command = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [cli, 'matter', ...args], {
        env,
      });
      return JSON.parse(stdout);
    };
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--access', 'read-write'],
        env,
        stderr: 'pipe',
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent!;
    };

    const root = await call('matter_bootstrap', {
      title: 'Release',
      initialMemory: { content: 'Core first' },
    });
    const parentId = (root.matter as { id: string }).id;
    const { matter } = await command('create', 'CLI', '--parent', parentId);
    assert.deepEqual((await call('matters_list', { parentId })).matters, [matter]);
    const inherited = async () => (await command('show', matter.id)).memory.ancestors[0].entries;
    const [seed] = await inherited();
    assert.equal(seed.key, 'context');
    assert.equal(seed.content, 'Core first');
    const updated = await command(
      'memory',
      parentId,
      '--set',
      seed.key,
      '--title',
      'Scope',
      '--content',
      'Core + CLI',
    );
    assert.equal(updated.memory.content, 'Core + CLI');
    const { memory } = await call('matter_context', { matterId: matter.id });
    assert.deepEqual(memory, {
      matterId: matter.id,
      own: [],
      ancestors: [
        {
          matterId: parentId,
          matterTitle: 'Release',
          entries: [updated.memory],
        },
      ],
    });
    assert.deepEqual(await call('matter_memory_delete', { matterId: parentId, key: seed.key }), {
      deleted: true,
    });
    assert.deepEqual(await inherited(), []);
  },
);

test('resume submits a newer completed turn after an earlier delivered input was interrupted', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch({ worktree: 'none' });
  const child = d.childSessionId as string;
  const reqId = randomUUID();
  f.human({
    phase: 'dispatching',
    sessionId: child,
    requestId: reqId,
    textPreview: 'follow-up before interrupt',
    delivery: 'start',
  });
  f.human({
    phase: 'delivered',
    sessionId: child,
    requestId: reqId,
    receipt: { nativeId: child, turnId: 'turn-interrupted' },
    delivery: 'start',
  });
  // Native turn is interrupted -> delegation escalates to needs-human.
  const detail = f.details.get(child)!;
  detail.turns = [{ id: 'turn-interrupted', status: 'interrupted' }];
  detail.session.activity.state = 'interrupted';
  f.emit({
    type: 'turn.interrupted',
    sessionId: child,
    agent: 'codex',
    turnId: 'turn-interrupted',
  });
  assert.equal((await f.get(d.id)).status, 'needs-human');

  // Resuming while interrupted turn is still the last turn does NOT falsely submit old output.
  detail.session.activity.state = 'idle';
  await f.api('POST', '/delegations/' + d.id + '/resume');
  assert.equal((await f.get(d.id)).status, 'active');

  // After user resolves issue and child completes a newer turn, reconcile submits the new result.
  await f.finish(child, 'turn-fixed');
  await delay(30);
  const updated = await f.get(d.id);
  assert.equal(updated.status, 'reviewing');
  assert.equal(updated.resultTurnId, 'turn-fixed');
});

test('recover preserves submitted broker-owned human send and settles on reconciled delivery', async (t) => {
  const f = await fixture(t);
  const { delegation: d } = await f.dispatch({ worktree: 'none' });
  const child = d.childSessionId as string;
  const reqId = randomUUID();
  f.human({
    phase: 'dispatching',
    sessionId: child,
    requestId: reqId,
    textPreview: 'in-flight across restart',
    delivery: 'start',
  });
  // Operation is still in flight inside the detached broker when the new daemon boots.
  f.operations.set(reqId, { requestId: reqId, sessionId: child, state: 'submitted' });
  await f.restart();
  assert.equal((await f.get(d.id)).status, 'active');

  // Reconciled delivery for the tracked human send settles cleanly without needs-human.
  f.human({
    phase: 'delivered',
    sessionId: child,
    requestId: reqId,
    delivery: 'start',
    receipt: { nativeId: child, turnId: 'turn-after-restart' },
  });
  await f.finish(child, 'turn-after-restart');
  await delay(30);
  const updated = await f.get(d.id);
  assert.equal(updated.status, 'reviewing');
  assert.equal(updated.resultTurnId, 'turn-after-restart');
});

test('session roles enforce requestAs permissions and restricted callers can only read their own role', async (t) => {
  const f = await fixture(t);
  const { delegation } = await f.dispatch();
  const subCoord = await f.dispatch({ childRole: 'coordinator' });
  const { host, journal, server } = f.runtime;
  const path = (id: string) => '/api/matters-next/sessions/' + id + '/role';
  const readRole = (id: string, role: 'admin' | 'user') =>
    host.requestAs({ id: role, role }, { origin: 'automation', method: 'GET', url: path(id) });
  assert.deepEqual(await readRole(f.supervisorSessionId, 'admin'), { role: 'coordinator' });
  assert.deepEqual(await readRole(delegation.childSessionId, 'admin'), {
    role: 'member',
    delegated: true,
  });
  assert.deepEqual(await readRole(subCoord.delegation.childSessionId, 'admin'), {
    role: 'coordinator',
    delegated: true,
  });
  assert.deepEqual(await readRole('unbound', 'admin'), { role: 'standalone' });
  await assert.rejects(readRole(f.supervisorSessionId, 'user'), { status: 403, code: 'forbidden' });

  const sessionId = delegation.childSessionId;
  const requestId = randomUUID();
  await journal.sessionCredentials.create(
    requestId,
    { cwd: f.stateDir, kind: 'message', restrictedPluginId: 'matters-next', pierMcp: 'read' },
    async () => ({ sessionId, nativeId: sessionId }),
  );
  const mcp = journal.sessionMcp(f.stateDir, () => ({
    pier_sessions: { command: process.execPath, args: [] },
  }));
  const { env } = mcp.servers('read', { requestId }).pier_sessions;
  const headers = { 'x-pier-mcp-session-credential': env!.PIER_MCP_SESSION_CREDENTIAL };
  const own = await server.inject({ url: path(sessionId), headers });
  assert.deepEqual(own.json(), { role: 'member', delegated: true });
  const other = await server.inject({ url: path(f.supervisorSessionId), headers });
  assert.equal(other.statusCode, 403);
});

test('release workflow PACKAGES includes plugin-matters-next', () => {
  const workflow = readFileSync(resolve('.github/workflows/release.yml'), 'utf8');
  assert.match(workflow, /PACKAGES=\([^)]*\bplugin-matters-next\b[^)]*\)/);
});
