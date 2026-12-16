import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { matterTools } from '../plugins/matters-next/src/tools.ts';
import type { WorkspaceSnapshot } from '../plugins/matters-next/src/web/api.ts';
import { groupingFixture } from './matters-next-grouping-fixture.ts';
import { groupingWeb } from './matters-next-grouping-web.ts';

type Fixture = Awaited<ReturnType<typeof groupingFixture>>;
const project = { decision: 'create_matter', title: 'Project', goal: 'build' };
const lead = (matterId: string) => ({
  decision: 'join_as_coordinator',
  matterId,
  goal: 'new goal',
});
const memory = (matterId: string) => ({
  matterId,
  title: 'Decision',
  content: 'private memory',
  key: 'context',
});
const intake = (id: string) => '/sessions/' + id + '/intake/';
const snapshot = (f: Fixture): Promise<WorkspaceSnapshot> => f.call('GET', '/workspace');
async function suggestion(f: Fixture, id: string) {
  for (let i = 0; i < 100; i++) {
    const row = (await snapshot(f)).intakes.find((r) => r.sessionId === id);
    if (row?.suggestionShownAt) return row;
    await delay(30);
  }
  assert.fail('No suggestion after a native file change');
}

test('restricted calls cannot spoof identities, access other routes or acquire generic tools on restart', async (t) => {
  const f = await groupingFixture(t);
  const a = await f.create();
  const b = await f.create();
  const auth = f.credential(a);
  assert.notEqual(auth, f.credential(b));
  assert.ok(!f.detail(a).messages[0].text.includes(auth));
  for (const [self, target] of [
    [a, b],
    [b, a],
  ]) {
    await f.tool(self, 'matter_context', { sessionId: target }, 403);
    await f.tool(
      self,
      'matter_dispatch',
      { matterId: 'other', supervisorSessionId: target, goal: 'work' },
      403,
    );
    for (const key of ['sessionId', 'callerSessionId', 'supervisorSessionId'])
      await f.tool(self, 'matter_route', { ...project, [key]: target }, 403);
  }
  await f.call('GET', '/api/sessions', undefined, auth, 403);
  await f.call('GET', '/api/unrelated', undefined, auth, 403);
  await f.call('GET', '/workspace', undefined, auth, 403);
  await f.call('GET', '/api/agent/tools', undefined, 'invalid', 401);
  await f.tool(a, 'session_send', {}, 403);
  await f.tool(a, 'unrelated_tool', {}, 403);
  await f.tool(a, 'matter_memory_upsert', memory('other'), 403);
  await f.tool(a, 'matter_intake_candidates', {});
  const { matterId } = await f.tool(a, 'matter_route', project);
  await f.tool(a, 'matter_memory_upsert', memory(matterId));
  await f.restart();
  assert.equal(f.resumed(a).env?.PIER_MCP_SESSION_CREDENTIAL, auth);
  assert.equal((await f.tool(a, 'matter_context', {})).session.sessionId, a);
  const candidates = await f.tool(b, 'matter_intake_candidates', {});
  assert.equal(candidates.candidates[0].matterId, matterId);
  assert.doesNotMatch(JSON.stringify(candidates), /private response|private memory|pier-intake/);
  await f.tool(b, 'matter_context', { matterId }, 403);
  await f.tool(b, 'matter_route', lead(matterId));
  await f.tool(a, 'matter_session_note', { sessionId: b, summary: 'forged' }, 403);
  await f.tool(a, 'matter_context', { matterId, includeDescendants: true }, 403);
  await f.tool(a, 'matter_memory_upsert', memory('other'), 403);
  await f.call('POST', intake(a) + 'undo');
  assert.equal((await f.tool(a, 'matter_context', {}, 403)).code, 'collaboration_revoked');
  await f.tool(a, 'matter_route', project, 403);
  const state = await snapshot(f);
  assert.equal(state.matters.length, 1);
  assert.deepEqual(
    state.bindings.map((b) => b.sessionId),
    [b],
  );
});

test('project routing coalesces concurrent worktrees, remembers other repositories and freezes granularity', async (t) => {
  const f = await groupingFixture(t);
  const a = await f.create();
  const b = await f.create(f.worktree);
  const separate = await f.create(f.otherRepo);
  await f.call('PATCH', '/settings', { autoGroupGranularity: 'requirement' });
  const results = await Promise.all([a, b].map((id) => f.tool(id, 'matter_route', project)));
  const { matterId } = results[0];
  assert.ok(matterId);
  assert.equal(results[1].matterId, matterId);
  const state = await snapshot(f);
  assert.equal(state.matters.length, 1);
  assert.deepEqual(
    state.bindings.map((b) => b.role),
    ['coordinator', 'coordinator'],
  );
  const roots = '/matters/' + matterId + '/roots';
  assert.equal((await f.call('GET', roots)).roots[0].rootKey, join(f.repo, '.git'));
  assert.equal((await f.call('POST', roots, { path: f.worktree })).roots.length, 1);
  const other = await f.tool(separate, 'matter_route', project);
  assert.notEqual(other.matterId, matterId);
  const independent = await f.create();
  assert.notEqual((await f.tool(independent, 'matter_route', project)).matterId, matterId);
  const cross = await f.create(f.otherRepo);
  await f.tool(cross, 'matter_route', { decision: 'suggest_only', matterId, reason: 'cross-repo' });
  assert.ok(!(await snapshot(f)).bindings.some((b) => b.sessionId === cross));
  await f.call('POST', intake(cross) + 'apply', lead(matterId));
  const linked = await f.call('GET', roots);
  assert.deepEqual(
    linked.roots.map((r: { rootKey: string }) => r.rootKey),
    [join(f.repo, '.git'), join(f.otherRepo, '.git')],
  );
  const plain = await f.call('POST', roots, { path: f.state });
  assert.equal(plain.roots.at(-1).rootKey, f.state);
  assert.equal((await f.call('DELETE', roots, { rootKey: f.state })).roots.length, 2);
});

test('fork and rate limits are scoped to one credential, including after a restart', async (t) => {
  const f = await groupingFixture(t);
  const parent = await f.create();
  const { matterId } = await f.tool(parent, 'matter_route', project);
  const { sessionId: fork } = await f.call('POST', '/api/sessions/' + parent + '/fork', {
    requestId: randomUUID(),
    pierMcp: 'read-write',
  });
  assert.notEqual(f.credential(fork), f.credential(parent));
  await f.tool(fork, 'matter_memory_upsert', memory(matterId), 403);
  await f.restart();
  const credential = f.credential(fork);
  assert.equal(f.resumed(fork).env?.PIER_MCP_SESSION_CREDENTIAL, credential);
  assert.ok(!f.resumed(fork).args.join(' ').includes(credential));
  for (let i = 0; i < 120; i++) await f.call('GET', '/api/agent/tools', undefined, credential);
  await f.call('GET', '/api/agent/tools', undefined, credential, 429);
  await f.tool(parent, 'matter_memory_upsert', memory(matterId));
});

test('a decision before the native receipt is pending, idempotent on replay, and stale after new input', async (t) => {
  const f = await groupingFixture(t);
  const requestId = randomUUID();
  let pending = false;
  f.beforeReceipt(async (auth) => {
    await f.call('POST', '/api/agent/tools/matter_intake_candidates', {}, auth);
    const result = await f.call('POST', '/api/agent/tools/matter_route', project, auth);
    pending = result.pending;
    assert.equal((await snapshot(f)).bindings.length, 0);
  });
  const a = await f.create(f.repo, 'work', 'auto', requestId);
  f.beforeReceipt();
  assert.ok(pending);
  const { bindings } = await snapshot(f);
  assert.equal(bindings[0].sessionId, a);
  assert.equal(await f.create(f.repo, 'work', 'auto', requestId), a);
  assert.equal((await snapshot(f)).bindings.length, 1);
  const b = await f.create();
  await f.send(b, 'further question');
  await f.tool(b, 'matter_route', project, 409);
  await f.tool(b, 'matter_route', { decision: 'suggest_only', matterId: bindings[0].matterId });
  await f.call('POST', '/sessions/' + b + '/assign', { matterId: bindings[0].matterId });
  await f.call('POST', intake(b) + 'apply', lead(bindings[0].matterId), undefined, 409);
  assert.equal(
    (await snapshot(f)).bindings.find((r) => r.sessionId === b)?.contextMode,
    'organize',
  );
});

test('intervening human input, manual assignment and undo invalidate an early decision', async (t) => {
  const f = await groupingFixture(t);
  const { matter } = await f.call('POST', '/matters', { title: 'manual' });
  for (const action of ['input', 'manual', 'undo']) {
    f.beforeReceipt(async (auth, id) => {
      await f.call('POST', '/api/agent/tools/matter_route', project, auth);
      if (action === 'input') await f.send(id, 'changed request');
      if (action === 'manual')
        await f.call('POST', '/sessions/' + id + '/assign', { matterId: matter.id });
      if (action === 'undo') await f.call('POST', intake(id) + 'undo');
    });
    const id = await f.create();
    const state = await snapshot(f);
    assert.deepEqual(state.matters, [matter]);
    assert.equal(
      state.bindings.find((b) => b.sessionId === id)?.matterId,
      action === 'manual' ? matter.id : undefined,
    );
    if (action === 'undo') await f.tool(id, 'matter_intake_candidates', {}, 403);
  }
});

test('delegation and duplicate decisions validate live targets and undo only the recorded delegation', async (t) => {
  const f = await groupingFixture(t);
  const a = await f.create();
  const { matterId } = await f.tool(a, 'matter_route', project);
  const b = await f.create();
  const delegate = {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: a,
    goal: 'fix',
  };
  await f.tool(b, 'matter_route', { ...delegate, targetSupervisorId: b }, 409);
  const worker = await f.tool(b, 'matter_route', delegate);
  assert.ok(worker.delegationId);
  assert.equal(worker.binding.role, 'member');
  await f.tool(b, 'matter_context', { matterId });
  await f.tool(b, 'matter_session_note', { sessionId: b, summary: 'fix in progress' });
  await f.tool(b, 'matter_memory_upsert', memory(matterId), 403);
  await f.tool(b, 'matter_dispatch', { supervisorSessionId: a, matterId, goal: 'escape' }, 403);
  const c = await f.create();
  const duplicate = { decision: 'duplicate_in_progress', duplicateSessionId: b };
  await f.tool(c, 'matter_route', { ...duplicate, duplicateSessionId: c }, 409);
  await f.tool(c, 'matter_route', duplicate);
  const state = await snapshot(f);
  assert.equal(state.intakes.find((r) => r.sessionId === c)?.duplicateSessionId, b);
  assert.equal(state.delegations.length, 1);
  await f.call('POST', '/delegations/' + worker.delegationId + '/cancel', {});
  const { delegation } = await f.call('POST', '/delegations', {
    matterId,
    supervisorSessionId: a,
    childSessionId: b,
    goal: 'manual follow-up',
  });
  const db = new DatabaseSync(join(f.state, 'matters-next.sqlite'));
  db.exec(`CREATE TRIGGER reject_undo BEFORE UPDATE OF undone_at ON matter_intake_records
           WHEN NEW.undone_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'undo rejected'); END`);
  await f.call('POST', intake(b) + 'undo', undefined, undefined, 500);
  assert.equal((await snapshot(f)).delegations.length, 2);
  assert.ok((await snapshot(f)).bindings.some((r) => r.sessionId === b));
  db.exec('DROP TRIGGER reject_undo');
  db.close();
  await f.call('POST', intake(b) + 'undo');
  assert.deepEqual(
    (await snapshot(f)).delegations.map((d) => d.id),
    [delegation.id],
  );
  await f.tool(b, 'matter_context', { matterId }, 403);
});

test(
  'research stays independent, native writes suggest once, same stdio connection gains and loses true lead privileges',
  { timeout: 45_000 },
  async (t) => {
    const f = await groupingFixture(t);
    const leadId = await f.create();
    const { matterId } = await f.tool(leadId, 'matter_route', project);
    const id = await f.create();
    const ignored = await f.create();
    const mcp = new Client({ name: 'grouping-test', version: '1' });
    t.after(() => mcp.close());
    await mcp.connect(new StdioClientTransport({ ...f.launch(id)!, stderr: 'pipe' }));
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    assert.deepEqual(names.sort(), matterTools.map((tool) => tool.name).sort());
    const invoke = async (name: string, args: Record<string, unknown>, status = 200) => {
      const result = CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
      if (status === 200) assert.ok(!result.isError, JSON.stringify(result.content));
      else
        assert.equal(
          (result.structuredContent?.error as { httpStatus: number }).httpStatus,
          status,
        );
      return result.structuredContent!;
    };
    assert.deepEqual(
      (await snapshot(f)).intakes.map((r) => r.sessionId),
      [leadId],
    );
    await invoke('matter_memory_upsert', memory(matterId), 403);
    await f.send(ignored, 'edit');
    await suggestion(f, ignored);
    await f.call('POST', intake(ignored) + 'dismiss');
    await f.send(ignored, 'edit');
    await f.send(id, 'edit');
    assert.equal((await suggestion(f, id)).suggestion?.matterId, matterId);
    assert.ok(!(await snapshot(f)).intakes.some((i) => i.sessionId === ignored));
    const history = structuredClone(f.detail(id).messages);
    await f.call('POST', intake(id) + 'apply', lead(matterId));
    assert.deepEqual(f.detail(id).messages, history);
    await invoke('matter_memory_upsert', memory(matterId));
    await f.send(id, 'first after promotion');
    await f.send(id, 'second after promotion');
    assert.equal(
      f.detail(id).messages.filter((m) => m.text.includes('role=coordinator')).length,
      1,
    );
    const result = await invoke('matter_dispatch', {
      matterId,
      goal: 'implement',
      worktree: 'none',
    });
    const child = result.delegation as WorkspaceSnapshot['delegations'][number];
    assert.equal(child.supervisorSessionId, id);
    assert.equal(child.status, 'reviewing');
    const worker = child.childSessionId;
    assert.notEqual(f.credential(worker), f.credential(id));
    await f.tool(worker, 'matter_context', { matterId });
    await f.tool(worker, 'matter_memory_upsert', memory(matterId), 403);
    const review = {
      delegationId: child.id,
      decision: 'accept',
      summary: 'verified',
      reviewRev: child.reviewRev,
    };
    await f.tool(leadId, 'matter_delegate', review, 403);
    await invoke('matter_delegate', { ...review, callerSessionId: leadId }, 403);
    await invoke('matter_delegate', { ...review, reviewRev: child.reviewRev + 1 }, 409);
    const accepted = await invoke('matter_delegate', review);
    assert.equal((accepted.delegation as typeof child).status, 'completed');
    await f.call('POST', intake(id) + 'undo');
    await invoke('matter_memory_upsert', memory(matterId), 403);
  },
);

test('single transaction undo deletes only empty, unedited automatic matters and persists the lock', async (t) => {
  const f = await groupingFixture(t);
  await f.call('PATCH', '/settings', { autoGroupGranularity: 'requirement' });
  for (const type of ['empty', 'edited', 'memory', 'child', 'member']) {
    const id = await f.create();
    const { matterId } = await f.tool(id, 'matter_route', project);
    if (type === 'edited') await f.call('PATCH', '/matters/' + matterId, { summary: 'edited' });
    if (type === 'memory') await f.tool(id, 'matter_memory_upsert', memory(matterId));
    if (type === 'child') await f.call('POST', '/matters', { title: 'child', parentId: matterId });
    if (type === 'member') await f.tool(await f.create(), 'matter_route', lead(matterId));
    await f.call('POST', intake(id) + 'undo');
    const state = await snapshot(f);
    assert.equal(
      state.matters.some((m) => m.id === matterId),
      type !== 'empty',
    );
    assert.ok(!state.bindings.some((b) => b.sessionId === id));
    await f.tool(id, 'matter_intake_candidates', {}, 403);
    if (type === 'empty') {
      await f.restart();
      await f.tool(id, 'matter_route', project, 403);
      const db = new DatabaseSync(join(f.state, 'matters-next.sqlite'), { readOnly: true });
      const row = db.prepare('SELECT * FROM matter_intake_records WHERE session_id=?').get(id);
      db.close();
      assert.ok(row?.undone_at && row.locked_standalone === 1);
    }
  }
});

test('standalone, organize and disabled auto add no prompt and no MCP server', async (t) => {
  const f = await groupingFixture(t);
  const first = await f.create();
  await f.tool(first, 'matter_route', project);
  const next = await f.create();
  assert.match(f.detail(next).messages[0].text, /<pier-intake>/);
  assert.equal(f.detail(next).messages[0].text, f.detail(first).messages[0].text);
  for (const mode of ['standalone', 'organize', 'auto']) {
    if (mode === 'auto') await f.call('PATCH', '/settings', { autoGroupEnabled: false });
    const id = await f.create(f.repo, 'original', mode);
    assert.equal(f.detail(id).messages[0].text, 'original');
    assert.equal(f.launch(id), undefined);
  }
  await f.tool(first, 'matter_context', {});
});

test(
  'web grouping, collision, inline promotion, dismissal, undo and project directories',
  { timeout: 60_000 },
  groupingWeb,
);
