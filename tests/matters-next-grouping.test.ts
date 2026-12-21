import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Operation, PierEvent } from '../packages/core/src/index.ts';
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

test('a decision before the native receipt is pending, idempotent on replay, and boundary-1 allows direct route after research', async (t) => {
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

  // Boundary 1: research turns (inputRev > 0) with no prior decision can directly route in one step.
  const bDirect = await f.create();
  await f.send(bDirect, 'first research turn');
  await f.send(bDirect, 'now implement it');
  const directRes = await f.tool(bDirect, 'matter_route', lead(bindings[0].matterId));
  assert.equal(directRes.decision, 'join_as_coordinator');
  assert.equal(directRes.matterId, bindings[0].matterId);

  // Manual assignment still invalidates a pending suggest_only apply.
  const b = await f.create();
  await f.send(b, 'further question');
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

test('read-only restricted sessions preserve access ceiling, cannot hijack organize sessions, and respect project policy for worktrees', async (t) => {
  const f = await groupingFixture(t, {
    allowedDirs: (state, repo) => [repo, join(state, 'worktrees')],
  });
  const leadId = await f.create();
  const { matterId } = await f.tool(leadId, 'matter_route', project);

  // 1. Read-only review dispatch with childRole=coordinator keeps read ceiling across tools and direct routes.
  const dispatched = await f.tool(leadId, 'matter_dispatch', {
    matterId,
    goal: 'independent read-only audit',
    mode: 'review',
    childRole: 'coordinator',
  });
  const reviewerId = (dispatched.delegation as WorkspaceSnapshot['delegations'][number])
    .childSessionId;
  const reviewerCred = f.credential(reviewerId);
  const listedTools = (await f.call(
    'GET',
    '/api/agent/tools?access=read-write',
    undefined,
    reviewerCred,
  )) as Array<{ name: string; access: string }>;
  assert.ok(listedTools.length > 0 && listedTools.every((item) => item.access === 'read'));
  await f.call(
    'POST',
    '/api/agent/tools/matter_memory_upsert?access=read-write',
    memory(matterId),
    reviewerCred,
    403,
  );
  const corePutErr = (await f.call(
    'PUT',
    `/matters/${matterId}/memory/audit`,
    { title: 't', content: 'c' },
    reviewerCred,
    403,
  )) as { code: string; message: string };
  assert.equal(corePutErr.code, 'forbidden');
  assert.match(corePutErr.message, /只读会话凭据/);
  await f.call(
    'POST',
    '/dispatch',
    { matterId, goal: 'escalate from readonly' },
    reviewerCred,
    403,
  );
  await f.call('GET', `/matters/${matterId}/context`, undefined, reviewerCred, 200);

  // Explicit read-only auto-group session also keeps read ceiling on its credential.
  const roId = await f.create(f.repo, 'readonly question', 'auto', randomUUID(), {
    settings: { permissionMode: 'read-only' },
  });
  await f.call(
    'POST',
    '/api/agent/tools/matter_route?access=read-write',
    project,
    f.credential(roId),
    403,
  );

  // maxPermissionMode read-only ceiling also caps auto-group MCP credential even without settings.permissionMode.
  const ceilingReceipt = await f.call('POST', '/api/sessions', {
    requestId: randomUUID(),
    agent: 'codex',
    text: 'ceiling readonly question',
    cwd: f.repo,
    maxPermissionMode: 'read-only',
    pluginData: { 'matters-next': { mode: 'auto' } },
  });
  const ceilingId = String(ceilingReceipt.sessionId);
  await f.call(
    'POST',
    '/api/agent/tools/matter_route?access=read-write',
    project,
    f.credential(ceilingId),
    403,
  );
  const ceilingTools = (await f.call(
    'GET',
    '/api/agent/tools?access=read-write',
    undefined,
    f.credential(ceilingId),
  )) as Array<{ name: string; access: string }>;
  assert.ok(ceilingTools.every((item) => item.access === 'read'));

  // 1b. Read-only Fork from a restricted read-write lead caps the forked credential at read (and survives restart).
  const roForkReceipt = await f.call('POST', `/api/sessions/${leadId}/fork`, {
    requestId: randomUUID(),
    text: 'readonly audit fork',
    maxPermissionMode: 'read-only',
  });
  const roForkId = String(roForkReceipt.sessionId);
  await f.call('POST', `/sessions/${roForkId}/assign`, {
    matterId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  const checkForkReadOnly = async () => {
    const forkCred = f.credential(roForkId);
    const forkTools = (await f.call(
      'GET',
      '/api/agent/tools?access=read-write',
      undefined,
      forkCred,
    )) as Array<{ name: string; access: string }>;
    assert.ok(forkTools.length > 0 && forkTools.every((item) => item.access === 'read'));
    await f.call(
      'PUT',
      `/matters/${matterId}/memory/fork-write`,
      { title: 't', content: 'c' },
      forkCred,
      403,
    );
    await f.call('GET', `/matters/${matterId}/context`, undefined, forkCred, 200);
  };
  await checkForkReadOnly();
  await f.restart();
  await checkForkReadOnly();

  // 1c. Restricted MCP sessions have no session_read, so cross-device @mentions attach inline summaries on send & fork.
  const crossMention = {
    sessionId: `device.${randomUUID()}.${leadId}`,
    title: '远端诊断会话',
    deviceName: 'Remote Dev',
  };
  await f.call('POST', `/api/sessions/${leadId}/messages`, {
    requestId: randomUUID(),
    text: '参考 @远端诊断会话 继续分析',
    mentions: [crossMention],
  });
  const lastSendText = f.detail(leadId).messages.findLast((m) => m.role === 'user')?.text ?? '';
  assert.match(lastSendText, /<pier-mentions>/);
  assert.match(lastSendText, /\| summary="/);
  assert.doesNotMatch(lastSendText, /session_read/);

  const mentionForkReceipt = await f.call('POST', `/api/sessions/${leadId}/fork`, {
    requestId: randomUUID(),
    text: '分支引用 @远端诊断会话',
    mentions: [crossMention],
  });
  const forkUserText =
    f.detail(String(mentionForkReceipt.sessionId)).messages.find((m) => m.role === 'user')?.text ??
    '';
  assert.match(forkUserText, /<pier-mentions>/);
  assert.match(forkUserText, /\| summary="/);
  assert.doesNotMatch(forkUserText, /session_read/);

  // 2. Organize-only session cannot be hijacked into delegation by restricted lead or admin.
  const organizedId = await f.create(f.repo, 'private note', 'standalone');
  await f.call('POST', `/sessions/${organizedId}/assign`, {
    matterId,
    role: 'member',
    contextMode: 'organize',
  });
  await f.tool(
    leadId,
    'matter_delegate',
    { matterId, supervisorSessionId: leadId, childSessionId: organizedId, goal: 'hijack' },
    403,
  );
  await f.call(
    'POST',
    '/delegations',
    { matterId, supervisorSessionId: leadId, childSessionId: organizedId, goal: 'hijack' },
    undefined,
    409,
  );

  // 3. Worktree dispatch targeting a Git repo outside PIER_PROJECTS is rejected before creating branch/worktree.
  await f.tool(
    leadId,
    'matter_dispatch',
    { matterId, goal: 'escape repo', cwd: f.otherRepo, worktree: 'auto' },
    404,
  );
  const { execFileSync } = await import('node:child_process');
  const branches = execFileSync('git', ['branch', '--list', 'pier/*'], {
    cwd: f.otherRepo,
    encoding: 'utf8',
  }).trim();
  assert.equal(branches, '', 'unauthorized repo must not have pier/* branch created');
});

test('undo preserves manual roots, removes auto-added join roots, and refuses while supervising open work', async (t) => {
  const f = await groupingFixture(t);

  // 1. Auto-create in repo -> manually add otherRepo -> undo keeps matter & manual root, removes auto root.
  const creator = await f.create(f.repo);
  const { matterId: m1 } = await f.tool(creator, 'matter_route', project);
  await f.call('POST', `/matters/${m1}/roots`, { path: f.otherRepo });
  await f.call('POST', intake(creator) + 'undo');
  const m1Roots = (await f.call('GET', `/matters/${m1}/roots`)) as {
    roots: Array<{ displayPath: string }>;
  };
  assert.deepEqual(
    m1Roots.roots.map((r) => r.displayPath),
    [f.otherRepo],
  );
  // Archive m1 so otherRepo is unowned by any active project matter before Part 2.
  await f.call('PATCH', `/matters/${m1}`, { status: 'archived' });

  // 2. Auto-join existing matter from otherRepo -> undo removes only the auto-added otherRepo root.
  const baseLead = await f.create(f.repo);
  const { matterId: m2 } = await f.tool(baseLead, 'matter_route', {
    decision: 'create_matter',
    title: 'Second Project',
  });
  const joiner = await f.create(f.otherRepo);
  await f.tool(joiner, 'matter_route', lead(m2));
  const beforeUndo = (await f.call('GET', `/matters/${m2}/roots`)) as {
    roots: Array<{ displayPath: string }>;
  };
  assert.equal(beforeUndo.roots.length, 2);
  await f.call('POST', intake(joiner) + 'undo');
  const afterUndo = (await f.call('GET', `/matters/${m2}/roots`)) as {
    roots: Array<{ displayPath: string }>;
  };
  assert.deepEqual(
    afterUndo.roots.map((r) => r.displayPath),
    [f.repo],
  );

  // 3. Coordinator supervising an open delegation cannot undo until child task is settled.
  const dispatched = await f.tool(baseLead, 'matter_dispatch', {
    matterId: m2,
    goal: 'open child work',
    worktree: 'none',
  });
  const del = dispatched.delegation as WorkspaceSnapshot['delegations'][number];
  await f.call('POST', intake(baseLead) + 'undo', undefined, undefined, 409);
  // Lead binding & review ability remain intact.
  const accepted = await f.tool(baseLead, 'matter_delegate', {
    delegationId: del.id,
    decision: 'accept',
    summary: 'done',
    reviewRev: del.reviewRev,
  });
  assert.equal((accepted.delegation as typeof del).status, 'completed');
  await f.call('POST', intake(baseLead) + 'undo', undefined, undefined, 200);
});

test('dual-path resolution (standalone/re-route), persisted auto-wakeup, and grouped auto-dismiss', async (t) => {
  const f = await groupingFixture(t);
  const leadId = await f.create();
  const { matterId } = await f.tool(leadId, 'matter_route', project);

  async function waitUntil(check: () => Promise<boolean> | boolean, message: string) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(20);
    }
    assert.fail(message);
  }

  // 1. Agent suggest_only -> same-turn self-resolve blocked -> human reply allows standalone without locking out manual promotion.
  const s1 = await f.create();
  await f.tool(s1, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    reason: 'unsure',
  });
  let row1 = (await snapshot(f)).intakes.find((r) => r.sessionId === s1);
  assert.equal(row1?.suggestion?.initiatedBy, 'agent');
  assert.equal(row1?.suggestion?.suggestedInputRev, 0);
  // Cannot self-resolve or re-submit before a delivered human reply advances inputRev.
  await f.tool(s1, 'matter_route', { decision: 'suggest_only', matterId }, 409);
  await f.tool(
    s1,
    'matter_route',
    { decision: 'duplicate_in_progress', duplicateSessionId: leadId },
    409,
  );
  await f.tool(s1, 'matter_route', { decision: 'create_matter', title: 'Premature' }, 409);
  await f.tool(s1, 'matter_route', { decision: 'standalone' }, 409);
  // Failed human send keeps inputRev unchanged so premature route stays blocked.
  f.failNextSend(s1);
  await assert.rejects(() => f.send(s1, 'failed reply'));
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === s1)?.inputRev, 0);
  await f.tool(s1, 'matter_route', { decision: 'standalone' }, 409);
  // Delivered human reply increments inputRev while keeping initiatedBy='agent' and card visible.
  await f.send(s1, '不用归组，独立做就行');
  row1 = (await snapshot(f)).intakes.find((r) => r.sessionId === s1);
  assert.ok(row1?.suggestionShownAt);
  assert.equal(row1?.suggestion?.initiatedBy, 'agent');
  assert.equal(row1?.inputRev, 1);
  // Candidates still readable while suggestion is open.
  const cand1 = await f.tool(s1, 'matter_intake_candidates', {});
  assert.equal(cand1.projectName, 'demo');
  assert.equal(cand1.projectRoot, f.repo);
  // Agent finalizes standalone -> disappears immediately, blocks further matter_route (409),
  // AND does NOT lock standalone so later manual promotion as coordinator still unlocks matter_* tools!
  const standaloneRes = await f.tool(s1, 'matter_route', { decision: 'standalone' });
  assert.equal(standaloneRes.decision, 'standalone');
  assert.equal(standaloneRes.binding, undefined);
  assert.ok(!(await snapshot(f)).intakes.some((r) => r.sessionId === s1));
  await f.tool(s1, 'matter_route', project, 409);
  await f.call('POST', `/sessions/${s1}/assign`, { matterId, role: 'coordinator' });
  const ctxAfterManual = await f.tool(s1, 'matter_context', {});
  assert.equal(ctxAfterManual.matter.id, matterId);
  await f.tool(s1, 'matter_memory_upsert', {
    matterId,
    key: 'after-standalone',
    title: 'Manual Promotion',
    content: 'works cleanly',
  });
  await f.call('DELETE', `/matters/${matterId}/memory/after-standalone`);

  // 2. duplicate_in_progress -> chat reply -> re-route to create_matter -> undo cleanly deletes matter.
  const s2 = await f.create(f.otherRepo);
  await f.tool(s2, 'matter_route', {
    decision: 'duplicate_in_progress',
    duplicateSessionId: leadId,
    reason: 'looks duplicate',
  });
  assert.equal(
    (await snapshot(f)).intakes.find((r) => r.sessionId === s2)?.suggestion?.initiatedBy,
    'agent',
  );
  await f.send(s2, '不是重复的，帮我新建事项');
  const createdFromDup = await f.tool(s2, 'matter_route', {
    decision: 'create_matter',
    title: 'Other Demo',
    goal: 'independent track',
  });
  assert.equal(createdFromDup.decision, 'create_matter');
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === s2)?.canUndo, true);
  await f.call('POST', intake(s2) + 'undo');
  assert.ok(!(await snapshot(f)).matters.some((m) => m.id === createdFromDup.matterId));

  // 3. Clarification follow-up in chat + then clicking card STILL wakes up, wraps in <pier-intake-wakeup>,
  //    and delegated wakeup omits textPreview (no '用户补充' in supervisor review callback).
  const sClarify = await f.create();
  await f.tool(sClarify, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
    reason: 'confirm delegation',
  });
  await f.send(sClarify, '先问一下，这个托管怎么验收？');
  const leadMsgsBefore = f.detail(leadId).messages.length;
  const clarifyMsgsBefore = f.detail(sClarify).messages.length;
  const clarifyDel = (await f.call('POST', intake(sClarify) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'work after clarify',
  })) as { delegationId: string };
  assert.equal(f.detail(sClarify).messages.length, clarifyMsgsBefore + 2);
  assert.match(
    f.detail(sClarify).messages[clarifyMsgsBefore].text,
    /<pier-intake-wakeup kind="delegated">/,
  );
  // Supervisor receives review callback for the post-wakeup turn WITHOUT '用户补充' noise.
  await waitUntil(
    () => f.detail(leadId).messages.length > leadMsgsBefore,
    'supervisor should receive review callback after wakeup turn completes',
  );
  const reviewPrompt = f.detail(leadId).messages[leadMsgsBefore].text;
  assert.match(reviewPrompt, /<pier-matter-events>/);
  assert.doesNotMatch(reviewPrompt, /用户补充/);
  await f.call('POST', `/delegations/${clarifyDel.delegationId}/cancel`);

  // 4. Card apply wakes up idle coordinator once, no duplicate <pier-matter>, and next human send auto-dismisses undo bar.
  const s3 = await f.create();
  await f.tool(s3, 'matter_route', { decision: 'suggest_only', matterId, reason: 'confirm join' });
  const beforeApplyCount = f.detail(s3).messages.length;
  await f.call('POST', intake(s3) + 'apply', lead(matterId));
  assert.equal(f.detail(s3).messages.length, beforeApplyCount + 2);
  assert.match(
    f.detail(s3).messages[beforeApplyCount].text,
    /<pier-intake-wakeup kind="coordinator">/,
  );
  assert.equal(f.detail(s3).messages.filter((m) => m.text.includes('role=coordinator')).length, 1);
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === s3)?.canUndo, true);
  // Follow-up human send auto-dismisses undo bar without unbinding or blocking explicit undo.
  await f.send(s3, 'follow up after wakeup');
  assert.equal(f.detail(s3).messages.filter((m) => m.text.includes('role=coordinator')).length, 1);
  assert.ok(!(await snapshot(f)).intakes.some((r) => r.sessionId === s3));
  assert.ok(
    (await snapshot(f)).bindings.some((b) => b.sessionId === s3 && b.matterId === matterId),
  );
  await f.call('POST', intake(s3) + 'undo');
  assert.ok(!(await snapshot(f)).bindings.some((b) => b.sessionId === s3));

  // 5. Card dismiss wakes up idle session (duplicate_in_progress & suggest_only), idempotently, with wakeup tag.
  const s4 = await f.create();
  await f.tool(s4, 'matter_route', {
    decision: 'duplicate_in_progress',
    duplicateSessionId: leadId,
  });
  const beforeDismissCount = f.detail(s4).messages.length;
  await f.call('POST', intake(s4) + 'dismiss');
  assert.equal(f.detail(s4).messages.length, beforeDismissCount + 2);
  assert.match(
    f.detail(s4).messages[beforeDismissCount].text,
    /<pier-intake-wakeup kind="continue">/,
  );
  // Repeating dismiss does not wake up a second time.
  await f.call('POST', intake(s4) + 'dismiss');
  assert.equal(f.detail(s4).messages.length, beforeDismissCount + 2);

  // 6. Running session persists pendingWakeup and auto-flushes when idle event fires.
  // Let the daemon publish the initial completion first. Reusing that turn ID would
  // be deduplicated, leaving no new idle signal to release the pending wakeup.
  let initialCompletion: Promise<PierEvent> | undefined;
  f.beforeReceipt(async (_, id) => {
    const first = f.detail(id).turns?.at(-1);
    assert.ok(first);
    initialCompletion = f.waitForEvent(
      id,
      (e) => e.type === 'turn.completed' && e.turnId === first.id,
    );
  });
  const s5 = await f.create();
  f.beforeReceipt();
  assert.ok(initialCompletion);
  const initialEvent = await initialCompletion;
  await f.tool(s5, 'matter_route', { decision: 'suggest_only', matterId });
  const busyTurn = f.startTurn(s5);
  assert.notEqual(busyTurn, initialEvent.turnId);
  const beforeRunningCount = f.detail(s5).messages.length;
  await f.call('POST', intake(s5) + 'apply', lead(matterId));
  // Binding committed immediately, wakeup deferred while running.
  assert.equal(f.detail(s5).messages.length, beforeRunningCount);
  async function pendingRequest(id: string) {
    const state = await snapshot(f);
    assert.ok(state.bindings.some((b) => b.sessionId === id && b.matterId === matterId));
    const pending = state.intakes.find((r) => r.sessionId === id)?.pendingWakeup;
    assert.ok(pending?.requestId);
    assert.equal(pending.failed, undefined);
    return pending.requestId;
  }
  async function checkWakeup(id: string, before: number, requestId: string) {
    const messages = f.detail(id).messages;
    assert.equal(messages.length, before + 2);
    assert.match(messages[before].text, /<pier-intake-wakeup kind="coordinator">/);
    assert.equal(messages[before].sourceMessageId, requestId);
    const op: Operation = await f.call('GET', '/api/operations/' + requestId);
    assert.equal(op.sessionId, id);
    assert.equal(op.state, 'completed');
    assert.ok(op.receipt?.turnId);
    assert.equal(op.receipt.turnId, messages[before].turnId);
    const row = (await snapshot(f)).intakes.find((r) => r.sessionId === id);
    assert.ok(row);
    assert.equal(row.pendingWakeup, undefined);
  }
  const wakeRequest = await pendingRequest(s5);
  const [idleEvent] = await Promise.all([
    f.finishIdle(s5),
    waitUntil(
      () => f.detail(s5).messages.length === beforeRunningCount + 2,
      'pending wakeup should flush once running session turns idle',
    ),
  ]);
  assert.equal(idleEvent.turnId, busyTurn);
  await checkWakeup(s5, beforeRunningCount, wakeRequest);

  // 7. Persisted pendingWakeup recovers across daemon restart when session is idle after restart.
  const sRestart = await f.create();
  await f.tool(sRestart, 'matter_route', { decision: 'suggest_only', matterId });
  f.startTurn(sRestart);
  const beforeRestartCount = f.detail(sRestart).messages.length;
  await f.call('POST', intake(sRestart) + 'apply', lead(matterId));
  assert.equal(f.detail(sRestart).messages.length, beforeRestartCount);
  const restartRequest = await pendingRequest(sRestart);
  await f.restart({ completeWhileStopped: sRestart });
  await checkWakeup(sRestart, beforeRestartCount, restartRequest);
  await checkWakeup(s5, beforeRunningCount, wakeRequest);

  // 8. Human message sent while pendingWakeup is waiting cancels pendingWakeup cleanly.
  const sCancelWake = await f.create();
  await f.tool(sCancelWake, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  f.startTurn(sCancelWake);
  const cancelDel = (await f.call('POST', intake(sCancelWake) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'human supersedes wakeup',
  })) as { delegationId: string };
  await f.send(sCancelWake, '我直接补充新指令，不用系统唤醒了');
  const countAfterHuman = f.detail(sCancelWake).messages.length;
  await f.finishIdle(sCancelWake);
  await delay(60);
  assert.equal(f.detail(sCancelWake).messages.length, countAfterHuman);
  assert.ok(!f.detail(sCancelWake).messages.some((m) => m.text.includes('<pier-intake-wakeup')));
  await f.call('POST', `/delegations/${cancelDel.delegationId}/cancel`);

  // 8b. Human send with delivery_unknown pauses/cancels deferred wakeup (no duplicate instruction on idle).
  const sUnknownHuman = await f.create();
  await f.tool(sUnknownHuman, 'matter_route', { decision: 'suggest_only', matterId });
  f.startTurn(sUnknownHuman);
  await f.call('POST', intake(sUnknownHuman) + 'apply', lead(matterId));
  const beforeUnknownHuman = f.detail(sUnknownHuman).messages.length;
  f.failNextSend(sUnknownHuman, 'delivery_unknown');
  await assert.rejects(() => f.send(sUnknownHuman, '送达结果不明的新消息'));
  await f.finishIdle(sUnknownHuman);
  const unknown = (await snapshot(f)).intakes.find((r) => r.sessionId === sUnknownHuman);
  assert.equal(unknown?.pendingWakeup?.failed?.deliveryUnknown, true);
  await delay(60);
  assert.equal(f.detail(sUnknownHuman).messages.length, beforeUnknownHuman);

  // 8c. Marking a coordinator session done while busy discards deferred wakeup instead of waking an inactive lead.
  const sDoneWake = await f.create();
  await f.tool(sDoneWake, 'matter_route', { decision: 'suggest_only', matterId });
  f.startTurn(sDoneWake);
  const beforeDoneWake = f.detail(sDoneWake).messages.length;
  await f.call('POST', intake(sDoneWake) + 'apply', lead(matterId));
  await f.call('PATCH', `/sessions/${sDoneWake}/note`, { workState: 'done' });
  await f.finishIdle(sDoneWake);
  await delay(60);
  assert.equal(f.detail(sDoneWake).messages.length, beforeDoneWake);

  // 8d. Busy delegation captures late pre-confirmation turn baseline in flushPendingWakeup (initial inputRev=1),
  //     so wakeup failure + resume does NOT mis-submit the pre-confirmation turn for review.
  const sBusyDel = await f.create();
  await f.tool(sBusyDel, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  const busyDetail = f.detail(sBusyDel);
  busyDetail.session.activity = { state: 'running' };
  busyDetail.turns = [];
  const busyDelRes = (await f.call('POST', intake(sBusyDel) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'busy delegation baseline',
  })) as { delegationId: string };
  // A pre-confirmation reply completes just before deferred wakeup fires, and wakeup send fails.
  const preTurnId = f.startTurn(sBusyDel);
  busyDetail.messages.push({
    id: randomUUID(),
    role: 'assistant',
    turnId: preTurnId,
    text: 'clarifying answer finished while busy',
    at: new Date().toISOString(),
  });
  f.failNextSend(sBusyDel);
  await Promise.all([
    f.finishIdle(sBusyDel),
    waitUntil(
      async () =>
        (await snapshot(f)).delegations.find((d) => d.id === busyDelRes.delegationId)?.status ===
        'needs-human',
      'busy delegation wakeup failure should transition to needs-human',
    ),
  ]);
  const leadMsgsBeforeBusyResume = f.detail(leadId).messages.length;
  const busyResumed = (await f.call(
    'POST',
    `/delegations/${busyDelRes.delegationId}/resume`,
    {},
  )) as {
    delegation: WorkspaceSnapshot['delegations'][number];
  };
  assert.equal(busyResumed.delegation.status, 'active');
  assert.equal(busyResumed.delegation.pendingCallback, false);
  assert.equal(f.detail(leadId).messages.length, leadMsgsBeforeBusyResume);
  await f.call('POST', `/delegations/${busyDelRes.delegationId}/cancel`);

  // 8e. Idle notification arriving DURING an in-flight readSession returning a stale 'running' snapshot
  //     is NOT lost: wakeupRecheck re-reads and delivers the wakeup once idle.
  const sIdleRace = await f.create();
  await f.tool(sIdleRace, 'matter_route', { decision: 'suggest_only', matterId });
  const runningTurnId = f.startTurn(sIdleRace);
  const beforeRaceCount = f.detail(sIdleRace).messages.length;
  f.onNextRead(sIdleRace, async () => {
    const completed = await f.finishIdle(sIdleRace);
    assert.equal(completed.turnId, runningTurnId);
  });
  await f.call('POST', intake(sIdleRace) + 'apply', lead(matterId));
  assert.equal(f.detail(sIdleRace).messages.length, beforeRaceCount + 2);
  assert.match(
    f.detail(sIdleRace).messages[beforeRaceCount].text,
    /<pier-intake-wakeup kind="coordinator">/,
  );

  // 8f. Manually promoting a busy delegated session clears both pending_wakeup_json AND its leftover
  //     dispatching input so future turns are never blocked by a stale dispatching row.
  const sManualPromote = await f.create();
  await f.tool(sManualPromote, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  f.startTurn(sManualPromote);
  const promotedDel = (await f.call('POST', intake(sManualPromote) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'manual promote clears dispatching',
  })) as { delegationId: string };
  await f.call('POST', `/sessions/${sManualPromote}/assign`, { matterId, role: 'coordinator' });
  const db = new DatabaseSync(join(f.state, 'matters-next.sqlite'), { readOnly: true });
  try {
    const promoted = db
      .prepare('SELECT pending_wakeup_json FROM matter_intake_records WHERE session_id=?')
      .get(sManualPromote);
    assert.equal(promoted?.pending_wakeup_json, null);
    const stuck = db
      .prepare(
        "SELECT state FROM matter_delegation_inputs WHERE delegation_id=? AND state='dispatching'",
      )
      .all(promotedDel.delegationId);
    assert.equal(stuck.length, 0);
  } finally {
    db.close();
  }
  const beforePromotedIdle = f.detail(sManualPromote).messages.length;
  await f.finishIdle(sManualPromote);
  assert.equal(f.detail(sManualPromote).messages.length, beforePromotedIdle);
  await f.call('POST', `/delegations/${promotedDel.delegationId}/cancel`);

  // 8g. Delayed wakeup receipt after manual switch from Matter A to Matter B must NOT mark Matter B's
  //     binding as already introduced (next human send still injects Matter B's <pier-matter>).
  const { matter: matterB } = (await f.call('POST', '/matters', { title: 'Matter B' })) as {
    matter: { id: string };
  };
  const sSwitchMatter = await f.create();
  await f.tool(sSwitchMatter, 'matter_route', { decision: 'suggest_only', matterId });
  f.onNextSend(sSwitchMatter, async () => {
    await f.call('POST', `/sessions/${sSwitchMatter}/assign`, {
      matterId: matterB.id,
      role: 'coordinator',
    });
  });
  await f.call('POST', intake(sSwitchMatter) + 'apply', lead(matterId));
  const bindingB = (await snapshot(f)).bindings.find((b) => b.sessionId === sSwitchMatter);
  assert.equal(bindingB?.matterId, matterB.id);
  assert.equal(bindingB?.introducedRequestId, undefined);
  await f.send(sSwitchMatter, 'now working in Matter B');
  assert.ok(
    f.detail(sSwitchMatter).messages.some((m) => m.text.includes('matter=' + matterB.id)),
    'Matter B collaboration prompt must still be injected on first human send after switch',
  );

  // 8h. Chat standalone resolution skips inheriting deleted directories from prior suggestion.projectPaths.
  const vanishedDir = join(f.state, 'vanished-temp-dir');
  mkdirSync(vanishedDir, { recursive: true });
  const sVanished = await f.create(f.state);
  await f.tool(sVanished, 'matter_route', {
    decision: 'suggest_only',
    projectPaths: [vanishedDir],
    reason: 'temp dir suggestion',
  });
  rmSync(vanishedDir, { recursive: true, force: true });
  await f.send(sVanished, '不需要归组，保持独立');
  const vanishedRes = await f.tool(sVanished, 'matter_route', { decision: 'standalone' });
  assert.equal(vanishedRes.decision, 'standalone');

  // 8i. Pre-confirmation human send that was already dispatching before card apply(delegate_to_coordinator)
  //     must NOT cancel the newly queued pendingWakeup and must NOT register as a delegation work input.
  const sPreDel = await f.create();
  await f.tool(sPreDel, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  const leadMsgsBeforePreDel = f.detail(leadId).messages.length;
  let preDelApplied: { delegationId: string } | undefined;
  f.onNextSend(sPreDel, async () => {
    preDelApplied = (await f.call('POST', intake(sPreDel) + 'apply', {
      decision: 'delegate_to_coordinator',
      matterId,
      targetSupervisorId: leadId,
      goal: 'delegated while clarifying send in flight',
    })) as { delegationId: string };
  });
  await f.send(sPreDel, '确认前发出的澄清提问');
  assert.ok(preDelApplied?.delegationId);
  const preDelId = preDelApplied.delegationId;
  await waitUntil(async () => {
    const delRow = (await snapshot(f)).delegations.find((d) => d.id === preDelId);
    return (
      delRow?.status === 'reviewing' && f.detail(leadId).messages.length > leadMsgsBeforePreDel
    );
  }, 'the confirmed delegation must deliver its supervisor review');
  assert.ok(
    f
      .detail(sPreDel)
      .messages.some((m) => m.text.includes('<pier-intake-wakeup kind="delegated">')),
    'pendingWakeup must survive the late delivered event of a pre-confirmation human send',
  );
  const preDelDb = new DatabaseSync(join(f.state, 'matters-next.sqlite'), { readOnly: true });
  try {
    const rows = preDelDb
      .prepare('SELECT state, text_preview FROM matter_delegation_inputs WHERE delegation_id=?')
      .all(preDelId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, 'consumed');
    assert.equal(rows[0].text_preview, null);
  } finally {
    preDelDb.close();
  }
  const preDelReviewPrompt = f.detail(leadId).messages[leadMsgsBeforePreDel].text;
  assert.match(preDelReviewPrompt, /<pier-matter-events>/);
  assert.doesNotMatch(preDelReviewPrompt, /确认前发出的澄清提问|用户补充/);
  await f.call('POST', `/delegations/${preDelId}/cancel`);

  // 8j. In-flight human send that was already counted at dispatching before suggest_only must NOT
  //     double-increment inputRev on delivered and allow same-turn self-resolution.
  const sSuggestRace = await f.create();
  f.onNextSend(sSuggestRace, async () => {
    await f.tool(sSuggestRace, 'matter_route', {
      decision: 'suggest_only',
      matterId,
      reason: 'suggested while human send in flight',
    });
  });
  await f.send(sSuggestRace, '这一轮触发归组建议');
  await f.tool(sSuggestRace, 'matter_route', { decision: 'standalone' }, 409);
  await f.send(sSuggestRace, '确认不需要归组');
  const afterConfirmRes = await f.tool(sSuggestRace, 'matter_route', { decision: 'standalone' });
  assert.equal(afterConfirmRes.decision, 'standalone');

  // 8k. Queued human reply while suggestion turn is still running must NOT unlock chat matter_route
  //     until the queued message appears as a non-provisional user message in native history (including across restart).
  const sQueued = await f.create();
  await f.tool(sQueued, 'matter_route', { decision: 'suggest_only', matterId });
  const queuedTurnId = f.startTurn(sQueued);
  const queuedDetail = f.detail(sQueued);
  queuedDetail.queueableTurnId = queuedTurnId;
  const queuedReqId = randomUUID();
  await f.queueSend(sQueued, '同意加入这个事项', queuedTurnId, queuedReqId);
  await f.tool(sQueued, 'matter_route', { decision: 'standalone' }, 409);
  await f.restart();
  await f.tool(sQueued, 'matter_route', { decision: 'standalone' }, 409);
  f.deliverQueued(sQueued, '同意加入这个事项', queuedReqId);
  const afterQueuedRes = await f.tool(sQueued, 'matter_route', lead(matterId));
  assert.equal(afterQueuedRes.decision, 'join_as_coordinator');
  assert.equal(afterQueuedRes.matterId, matterId);

  // 8l. Interrupting a running turn while pendingWakeup is queued cancels/pauses the wakeup even when
  //     activity returns to 'idle' (Agy pattern: activity='idle' + last turn status='interrupted'),
  //     never resuming on subsequent idle events or after restart, and emits delegation.escalated for delegations.
  const sIntApply = await f.create();
  await f.tool(sIntApply, 'matter_route', { decision: 'suggest_only', matterId });
  const intTurnId = f.startTurn(sIntApply);
  const intDetail = f.detail(sIntApply);
  const intMsgCount = intDetail.messages.length;
  await f.call('POST', intake(sIntApply) + 'apply', lead(matterId));
  const intSeen = f.waitForEvent(
    sIntApply,
    (e) => e.type === 'turn.interrupted' && e.turnId === intTurnId,
  );
  f.interruptTurn(sIntApply);
  await intSeen;
  await delay(60);
  assert.equal(f.detail(sIntApply).messages.length, intMsgCount);
  assert.ok(
    (await snapshot(f)).intakes.find((r) => r.sessionId === sIntApply)?.pendingWakeup?.failed,
  );
  await f.restart();
  assert.equal(f.detail(sIntApply).messages.length, intMsgCount);

  // Also guard the restart/cold-idle path where turn.interrupted wasn't heard live: tryFlushPendingWakeup
  // sees lastTurnStatus='interrupted' even with activity='idle' and escalates with delegation.escalated.
  const sIntDel = await f.create();
  await f.tool(sIntDel, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  const intDelDetail = f.detail(sIntDel);
  intDelDetail.session.activity = { state: 'idle' };
  intDelDetail.turns!.push({ id: randomUUID(), status: 'interrupted' });
  const intDelMsgCount = intDelDetail.messages.length;
  const escalatedEvent = f.waitForEvent(
    sIntDel,
    (e) => e.type === 'plugin.matters-next.delegation.escalated',
  );
  const intDelRes = (await f.call('POST', intake(sIntDel) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'interrupted delegated wakeup',
  })) as { delegationId: string };
  await escalatedEvent;
  assert.equal(f.detail(sIntDel).messages.length, intDelMsgCount);
  assert.equal(
    (await snapshot(f)).delegations.find((d) => d.id === intDelRes.delegationId)?.status,
    'needs-human',
  );
  await f.call('POST', `/delegations/${intDelRes.delegationId}/cancel`);

  // Send failure on coordinator apply keeps committed binding and surfaces wakeup failure until dismissed or replied.
  const s6 = await f.create();
  await f.tool(s6, 'matter_route', { decision: 'suggest_only', matterId });
  f.failNextSend(s6);
  await f.call('POST', intake(s6) + 'apply', lead(matterId));
  assert.ok(
    (await snapshot(f)).bindings.some((b) => b.sessionId === s6 && b.matterId === matterId),
  );
  const s6Intake = (await snapshot(f)).intakes.find((r) => r.sessionId === s6);
  assert.match(s6Intake?.pendingWakeup?.failed?.reason ?? '', /自动继续失败/);
  // Restart must NOT auto-resend a failed wakeup.
  const s6CountBeforeRestart = f.detail(s6).messages.length;
  await f.restart();
  assert.equal(f.detail(s6).messages.length, s6CountBeforeRestart);
  // Manual human reply clears the wakeup failure notice automatically.
  await f.send(s6, '手动继续任务');
  assert.ok(!(await snapshot(f)).intakes.some((r) => r.sessionId === s6));

  // Send failure on non-delegated dismiss keeps dismissal, surfaces wakeup failure, and clears on explicit dismiss.
  const sDismissFail = await f.create();
  await f.tool(sDismissFail, 'matter_route', { decision: 'suggest_only', matterId });
  f.failNextSend(sDismissFail);
  await f.call('POST', intake(sDismissFail) + 'dismiss');
  const dismissFailRow = (await snapshot(f)).intakes.find((r) => r.sessionId === sDismissFail);
  assert.ok(dismissFailRow?.suggestionDismissedAt);
  assert.match(dismissFailRow?.pendingWakeup?.failed?.reason ?? '', /自动继续失败/);
  await f.call('POST', intake(sDismissFail) + 'dismiss');
  assert.ok(!(await snapshot(f)).intakes.some((r) => r.sessionId === sDismissFail));

  // Send failure on delegation apply transitions delegation to needs-human AND records baseline turn
  // so resuming without a new turn does NOT mis-submit the pre-confirmation turn for review.
  const sDelFail = await f.create();
  await f.tool(sDelFail, 'matter_route', {
    decision: 'suggest_only',
    matterId,
    targetSupervisorId: leadId,
  });
  await f.send(sDelFail, '澄清一下目标范围');
  f.failNextSend(sDelFail);
  const delFailRes = (await f.call('POST', intake(sDelFail) + 'apply', {
    decision: 'delegate_to_coordinator',
    matterId,
    targetSupervisorId: leadId,
    goal: 'delegated after confirmation',
  })) as { delegationId: string };
  const delFail = (await snapshot(f)).delegations.find((d) => d.id === delFailRes.delegationId);
  assert.equal(delFail?.status, 'needs-human');
  assert.equal(delFail?.reviewRev, 1);
  assert.equal(delFail?.pendingCallback, false);
  const leadMsgsBeforeResume = f.detail(leadId).messages.length;
  const resumed = (await f.call('POST', `/delegations/${delFailRes.delegationId}/resume`, {})) as {
    delegation: WorkspaceSnapshot['delegations'][number];
  };
  assert.equal(resumed.delegation.status, 'active');
  assert.equal(resumed.delegation.pendingCallback, false);
  assert.equal(f.detail(leadId).messages.length, leadMsgsBeforeResume);
  await f.call('POST', `/delegations/${delFailRes.delegationId}/cancel`);

  // 9. afterTurn dismiss does NOT wake up session.
  const s7 = await f.create();
  await f.send(s7, 'edit');
  await suggestion(f, s7);
  const beforeAfterTurnDismiss = f.detail(s7).messages.length;
  await f.call('POST', intake(s7) + 'dismiss');
  assert.equal(f.detail(s7).messages.length, beforeAfterTurnDismiss);

  // 10. Grouped record dismiss hides undo banner without unbinding and without blocking explicit undo API.
  const s8 = await f.create(f.otherRepo);
  const { matterId: m8 } = await f.tool(s8, 'matter_route', {
    decision: 'create_matter',
    title: 'Dismissable Undo',
  });
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === s8)?.canUndo, true);
  const beforeGroupedDismiss = f.detail(s8).messages.length;
  await f.call('POST', intake(s8) + 'dismiss');
  assert.equal(f.detail(s8).messages.length, beforeGroupedDismiss);
  assert.ok(!(await snapshot(f)).intakes.some((r) => r.sessionId === s8));
  assert.ok((await snapshot(f)).bindings.some((b) => b.sessionId === s8 && b.matterId === m8));
  await f.call('POST', intake(s8) + 'undo');
  assert.ok(!(await snapshot(f)).bindings.some((b) => b.sessionId === s8));
  assert.ok(!(await snapshot(f)).matters.some((m) => m.id === m8));
});

test('projectName/projectRoot resolution, projectPaths visibility/binding/coalescing/undo, and exact canUndo transitions', async (t) => {
  // Part A: Visibility policy strictly blocks unauthorized projectPaths.
  const restricted = await groupingFixture(t, {
    allowedDirs: (state, repo) => [repo, join(state, 'worktrees')],
  });
  const rLead = await restricted.create(restricted.repo);
  await restricted.tool(
    rLead,
    'matter_route',
    { decision: 'create_matter', title: 'Escape', projectPaths: [restricted.otherRepo] },
    404,
  );
  await restricted.tool(
    rLead,
    'matter_route',
    { decision: 'create_matter', title: 'Relative', projectPaths: ['relative/path'] },
    400,
  );
  assert.equal((await snapshot(restricted)).matters.length, 0);

  // Part B: Worktree & non-Git projectName + multi-repo projectPaths + coalescing + shared-root undo.
  const f = await groupingFixture(t);
  const wtSession = await f.create(f.worktree);
  const wtCand = await f.tool(wtSession, 'matter_intake_candidates', {});
  assert.equal(wtCand.projectName, 'demo');
  assert.equal(wtCand.projectRoot, f.repo);

  const nonGit1 = await f.create(f.state);
  const nonGitCand = await f.tool(nonGit1, 'matter_intake_candidates', {});
  assert.equal(nonGitCand.projectName, undefined);
  assert.equal(nonGitCand.projectRoot, undefined);

  const multi = await f.tool(nonGit1, 'matter_route', {
    decision: 'create_matter',
    title: 'Multi Repo',
    projectPaths: [f.repo, f.otherRepo],
  });
  const mId = multi.matterId as string;
  const rootsAfterCreate = (await f.call('GET', `/matters/${mId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.deepEqual(
    rootsAfterCreate.roots.map((r) => r.rootKey),
    [join(f.repo, '.git'), join(f.otherRepo, '.git')],
  );

  // Coalescing on projectPaths[0] in project granularity.
  const nonGit2 = await f.create(f.state);
  const coalesced = await f.tool(nonGit2, 'matter_route', {
    decision: 'create_matter',
    title: 'Duplicate Multi',
    projectPaths: [f.otherRepo],
  });
  assert.equal(coalesced.matterId, mId);
  assert.equal(coalesced.decision, 'join_as_coordinator');

  // Undo nonGit1 removes repo (not shared) while keeping otherRepo (shared with nonGit2).
  await f.call('POST', intake(nonGit1) + 'undo');
  const rootsAfterFirstUndo = (await f.call('GET', `/matters/${mId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.deepEqual(
    rootsAfterFirstUndo.roots.map((r) => r.rootKey),
    [join(f.otherRepo, '.git')],
  );
  // Undo nonGit2 removes the last auto-added root too.
  await f.call('POST', intake(nonGit2) + 'undo');
  const rootsAfterSecondUndo = (await f.call('GET', `/matters/${mId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.equal(rootsAfterSecondUndo.roots.length, 0);

  // Part C: Exact canUndo transitions in /workspace intakes.
  await f.call('PATCH', '/settings', { autoGroupGranularity: 'requirement' });
  const reqSession = await f.create(f.repo);
  const { matterId: mReq } = await f.tool(reqSession, 'matter_route', {
    decision: 'create_matter',
    title: 'Req Matter',
  });
  let reqIntake = (await snapshot(f)).intakes.find((r) => r.sessionId === reqSession);
  assert.equal(reqIntake?.canUndo, true);
  assert.equal(reqIntake?.projectName, undefined);

  // Writing memory flips canUndo to false.
  await f.tool(reqSession, 'matter_memory_upsert', memory(mReq));
  reqIntake = (await snapshot(f)).intakes.find((r) => r.sessionId === reqSession);
  assert.equal(reqIntake?.canUndo, false);

  // Renaming matter flips canUndo to false.
  const renameSession = await f.create(f.repo);
  const { matterId: mRename } = await f.tool(renameSession, 'matter_route', {
    decision: 'create_matter',
    title: 'Original Title',
  });
  assert.equal(
    (await snapshot(f)).intakes.find((r) => r.sessionId === renameSession)?.canUndo,
    true,
  );
  await f.call('PATCH', `/matters/${mRename}`, { title: 'Renamed Title' });
  assert.equal(
    (await snapshot(f)).intakes.find((r) => r.sessionId === renameSession)?.canUndo,
    false,
  );

  // Coordinator dispatching a child task flips canUndo to false (both open and after completion).
  await f.call('PATCH', '/settings', { autoGroupGranularity: 'project' });
  const leadSession = await f.create(f.repo);
  const { matterId: mLead } = await f.tool(leadSession, 'matter_route', {
    decision: 'create_matter',
    title: 'demo',
  });
  let leadIntake = (await snapshot(f)).intakes.find((r) => r.sessionId === leadSession);
  assert.equal(leadIntake?.canUndo, true);
  // Grouped records omit projectName to avoid redundant Git scans during /workspace refreshes.
  assert.equal(leadIntake?.projectName, undefined);

  // Open suggest_only records DO expose projectName in project granularity, match extra projectPaths,
  // and inherit projectPaths on conversational resolution (while explicit [] overrides).
  const suggestProj = await f.create(f.otherRepo);
  await f.tool(suggestProj, 'matter_route', {
    decision: 'suggest_only',
    reason: 'check project name',
  });
  assert.equal(
    (await snapshot(f)).intakes.find((r) => r.sessionId === suggestProj)?.projectName,
    'demo',
  );
  await f.call('POST', intake(suggestProj) + 'dismiss');

  // Multi-repo suggest_only from non-Git parent includes existing matter matched by projectPaths.
  // Explicitly creating a new matter over shown candidate(s) creates a separate matter, skips roots
  // already owned by mLead (f.repo), and preserves unowned suggested roots (f.otherRepo).
  const multiSuggestExisting = await f.create(f.state);
  await f.tool(multiSuggestExisting, 'matter_route', {
    decision: 'suggest_only',
    projectPaths: [f.repo, f.otherRepo],
    reason: 'multi-repo hits existing demo',
  });
  const matchedSuggest = (await snapshot(f)).intakes.find(
    (r) => r.sessionId === multiSuggestExisting,
  );
  assert.ok(matchedSuggest?.suggestion?.matterIds?.includes(mLead));
  assert.equal(matchedSuggest?.suggestion?.matterId, mLead);
  const separateFromCard = (await f.call('POST', intake(multiSuggestExisting) + 'apply', {
    decision: 'create_matter',
    title: 'Separate Unowned Track',
  })) as { decision: string; matterId: string };
  assert.equal(separateFromCard.decision, 'create_matter');
  assert.notEqual(separateFromCard.matterId, mLead);
  const separateRoots = (await f.call('GET', `/matters/${separateFromCard.matterId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.deepEqual(
    separateRoots.roots.map((r) => r.rootKey),
    [join(f.otherRepo, '.git')],
  );
  await f.call('POST', intake(multiSuggestExisting) + 'undo');
  assert.ok(!(await snapshot(f)).matters.some((m) => m.id === separateFromCard.matterId));

  // Real stale race: suggest_only showed NO candidates on unowned f.otherRepo, then another session
  // creates a project matter on f.otherRepo before card apply(create_matter) OR chat route(create_matter)
  // -> BOTH reject consistently with 409 intake_stale (never silently joining an unshown matter).
  const staleRaceCard = await f.create(f.otherRepo);
  await f.tool(staleRaceCard, 'matter_route', {
    decision: 'suggest_only',
    matterIds: [],
    reason: 'no candidate yet',
  });
  const staleRaceChat = await f.create(f.otherRepo);
  await f.tool(staleRaceChat, 'matter_route', {
    decision: 'suggest_only',
    matterIds: [],
    reason: 'no candidate yet for chat',
  });
  const racer = await f.create(f.otherRepo);
  const racerCreated = await f.tool(racer, 'matter_route', {
    decision: 'create_matter',
    title: 'Raced Project',
  });
  await f.call(
    'POST',
    intake(staleRaceCard) + 'apply',
    { decision: 'create_matter', title: 'Should Reject Stale Race' },
    undefined,
    409,
  );
  await f.send(staleRaceChat, '就按建议新建吧');
  await f.tool(
    staleRaceChat,
    'matter_route',
    { decision: 'create_matter', title: 'Should Also Reject Unshown Match' },
    409,
  );
  await f.call('POST', intake(staleRaceCard) + 'dismiss');
  await f.call('POST', intake(staleRaceChat) + 'dismiss');
  await f.call('POST', intake(racer) + 'undo');
  assert.ok(!(await snapshot(f)).matters.some((m) => m.id === racerCreated.matterId));

  // suggest_only in project granularity automatically includes root-matched active project matters
  // even when caller explicitly suggests a different matter.
  const { matter: altCandidate } = (await f.call('POST', '/matters', {
    title: 'Alt Candidate',
  })) as { matter: { id: string } };
  const sAutoMergeCand = await f.create(f.repo);
  await f.tool(sAutoMergeCand, 'matter_route', {
    decision: 'suggest_only',
    matterId: altCandidate.id,
    reason: 'suggest alt only',
  });
  const mergedSuggest = (await snapshot(f)).intakes.find((r) => r.sessionId === sAutoMergeCand);
  assert.deepEqual(mergedSuggest?.suggestion?.matterIds, [altCandidate.id, mLead]);
  await f.call('POST', intake(sAutoMergeCand) + 'dismiss');
  await f.call('DELETE', `/matters/${altCandidate.id}`);

  // Chat confirmation explicitly requesting a separate new matter over shown candidate creates a separate matter
  // instead of silently coalescing into mLead, and keeps f.repo exclusively owned by mLead.
  const chatSeparate = await f.create(f.repo);
  await f.tool(chatSeparate, 'matter_route', {
    decision: 'suggest_only',
    matterId: mLead,
    reason: 'same repo candidate',
  });
  await f.send(chatSeparate, '不要并入已有事项，单开一个独立专题');
  const chatSepRes = await f.tool(chatSeparate, 'matter_route', {
    decision: 'create_matter',
    title: 'Chat Separate Topic',
    goal: 'independent topic on same repo',
  });
  assert.equal(chatSepRes.decision, 'create_matter');
  assert.notEqual(chatSepRes.matterId, mLead);
  const chatSepRoots = (await f.call('GET', `/matters/${chatSepRes.matterId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.equal(chatSepRoots.roots.length, 0);
  await f.call('POST', intake(chatSeparate) + 'undo');

  // create_matter carrying an existing matterId is rejected with 400 (never skips creation or binds old matter).
  const badCreate = await f.create(f.otherRepo);
  await f.tool(
    badCreate,
    'matter_route',
    { decision: 'create_matter', title: 'Invalid Combined', matterId: mLead },
    400,
  );
  assert.ok(!(await snapshot(f)).bindings.some((b) => b.sessionId === badCreate));

  // Conversational resolution inherits suggested projectPaths; explicit [] overrides.
  const chatInherit = await f.create(f.state);
  await f.tool(chatInherit, 'matter_route', {
    decision: 'suggest_only',
    projectPaths: [f.otherRepo],
    reason: 'confirm otherRepo',
  });
  await f.send(chatInherit, '按建议新建吧');
  const chatCreated = await f.tool(chatInherit, 'matter_route', {
    decision: 'create_matter',
    title: 'Inherited Multi',
    goal: 'from chat',
  });
  const chatRoots = (await f.call('GET', `/matters/${chatCreated.matterId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.deepEqual(
    chatRoots.roots.map((r) => r.rootKey),
    [join(f.otherRepo, '.git')],
  );
  await f.call('POST', intake(chatInherit) + 'undo');

  const chatOverride = await f.create(f.state);
  await f.tool(chatOverride, 'matter_route', {
    decision: 'suggest_only',
    projectPaths: [f.otherRepo],
    reason: 'confirm override',
  });
  await f.send(chatOverride, '不要绑定目录，直接新建');
  const overrideCreated = await f.tool(chatOverride, 'matter_route', {
    decision: 'create_matter',
    title: 'Override Empty Roots',
    projectPaths: [],
  });
  const overrideRoots = (await f.call('GET', `/matters/${overrideCreated.matterId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.equal(overrideRoots.roots.length, 0);
  await f.call('POST', intake(chatOverride) + 'undo');

  // Delegated worker has canUndo=true while open, false once completed; supervisor loses canUndo permanently.
  const workerSession = await f.create(f.repo);
  const delRes = await f.tool(workerSession, 'matter_route', {
    decision: 'delegate_to_coordinator',
    matterId: mLead,
    targetSupervisorId: leadSession,
    goal: 'subtask',
  });
  let snap = await snapshot(f);
  assert.equal(snap.intakes.find((r) => r.sessionId === leadSession)?.canUndo, false);
  assert.equal(snap.intakes.find((r) => r.sessionId === workerSession)?.canUndo, true);

  // Complete the delegation -> both lead and worker have canUndo=false.
  const del = snap.delegations.find((d) => d.id === delRes.delegationId)!;
  await f.tool(leadSession, 'matter_delegate', {
    delegationId: del.id,
    decision: 'accept',
    summary: 'ok',
    reviewRev: del.reviewRev,
  });
  snap = await snapshot(f);
  assert.equal(snap.intakes.find((r) => r.sessionId === leadSession)?.canUndo, false);
  assert.equal(snap.intakes.find((r) => r.sessionId === workerSession)?.canUndo, false);

  // Part D: Writing shared memory in a joined existing matter flips canUndo to false.
  const memJoiner = await f.create(f.repo);
  await f.tool(memJoiner, 'matter_route', lead(mLead));
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === memJoiner)?.canUndo, true);
  await f.tool(memJoiner, 'matter_memory_upsert', {
    matterId: mLead,
    key: 'joiner-note',
    title: 'Joiner Memory',
    content: 'recorded decision',
  });
  assert.equal((await snapshot(f)).intakes.find((r) => r.sessionId === memJoiner)?.canUndo, false);

  // Part E: Manual root-bound matter coalesces, multi-repo conflict returns 409 without cross-project pollution,
  // and non-Git parent directory candidates sort descendant-root matters with containsRoots=true (matched=false).
  const { matter: manualMatter } = (await f.call('POST', '/matters', {
    title: 'Manual Repo Matter',
  })) as { matter: { id: string } };
  await f.call('POST', `/matters/${manualMatter.id}/roots`, { path: f.otherRepo });
  // Coalesce into manually created root-bound active matter in project granularity.
  const joinManual = await f.create(f.otherRepo);
  const manualCoalesce = await f.tool(joinManual, 'matter_route', {
    decision: 'create_matter',
    title: 'Should Coalesce Into Manual',
  });
  assert.equal(manualCoalesce.matterId, manualMatter.id);
  assert.equal(manualCoalesce.decision, 'join_as_coordinator');

  // Multi-repo create_matter spanning two distinct active matters (mLead on f.repo + manualMatter on f.otherRepo) -> 409 conflict!
  const conflictSession = await f.create(f.repo);
  const conflictErr = await f.tool(
    conflictSession,
    'matter_route',
    {
      decision: 'create_matter',
      title: 'Cross Project Conflict',
      projectPaths: [f.otherRepo],
    },
    409,
  );
  assert.equal(conflictErr.code, 'project_root_conflict');
  // Neither matter's roots were polluted by the rejected call.
  const leadRootsAfterConflict = (await f.call('GET', `/matters/${mLead}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.ok(!leadRootsAfterConflict.roots.some((r) => r.rootKey === join(f.otherRepo, '.git')));

  // Joining mLead from a multi-repo suggestion skips f.otherRepo (already owned by manualMatter).
  const multiJoinExisting = await f.create(f.state);
  await f.tool(multiJoinExisting, 'matter_route', {
    decision: 'suggest_only',
    matterIds: [mLead, manualMatter.id],
    projectPaths: [f.repo, f.otherRepo],
    reason: 'choose which matter to join',
  });
  await f.call('POST', intake(multiJoinExisting) + 'apply', {
    decision: 'join_as_coordinator',
    matterId: mLead,
    goal: 'join mLead only',
    projectPaths: [f.repo, f.otherRepo],
  });
  const leadRootsAfterMultiJoin = (await f.call('GET', `/matters/${mLead}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.ok(!leadRootsAfterMultiJoin.roots.some((r) => r.rootKey === join(f.otherRepo, '.git')));
  await f.call('POST', intake(multiJoinExisting) + 'undo');

  // Non-Git parent directory candidate sorting: descendant-root matters get containsRoots=true, matched=false,
  // and sort ahead of unrelated matters without descendant roots.
  const { matter: unrelatedMatter } = (await f.call('POST', '/matters', {
    title: 'Unrelated Matter',
  })) as { matter: { id: string } };
  const parentSession = await f.create(f.state);
  const parentCand = (await f.tool(parentSession, 'matter_intake_candidates', {})) as {
    candidates: Array<{
      matterId: string;
      matched: boolean;
      containsRoots?: boolean;
    }>;
  };
  const mLeadCand = parentCand.candidates.find((c) => c.matterId === mLead);
  const manualCand = parentCand.candidates.find((c) => c.matterId === manualMatter.id);
  const unrelatedCand = parentCand.candidates.find((c) => c.matterId === unrelatedMatter.id);
  assert.equal(mLeadCand?.matched, false);
  assert.equal(mLeadCand?.containsRoots, true);
  assert.equal(manualCand?.matched, false);
  assert.equal(manualCand?.containsRoots, true);
  assert.equal(unrelatedCand?.matched, false);
  assert.equal(unrelatedCand?.containsRoots, undefined);
  assert.ok(
    parentCand.candidates.findIndex((c) => c.matterId === mLead) <
      parentCand.candidates.findIndex((c) => c.matterId === unrelatedMatter.id),
  );

  // Part F: Undoing a later joiner preserves the shared project root when the original creator session
  // was manually switched to 'organize' (manual_override=1) while still bound to the same matter.
  await f.call('DELETE', `/matters/${manualMatter.id}/roots`, {
    rootKey: join(f.otherRepo, '.git'),
  });
  const keepCreator = await f.create(f.otherRepo);
  const { matterId: keepMatterId } = await f.tool(keepCreator, 'matter_route', {
    decision: 'create_matter',
    title: 'Keep Root Matter',
  });
  // Switch original creator to 'organize' (sets manual_override=1 while keeping matter_sessions binding).
  await f.call('POST', `/sessions/${keepCreator}/assign`, {
    matterId: keepMatterId,
    role: 'member',
    contextMode: 'organize',
  });
  const undoJoiner = await f.create(f.otherRepo);
  await f.tool(undoJoiner, 'matter_route', lead(keepMatterId));
  await f.call('POST', intake(undoJoiner) + 'undo');
  const rootsAfterUndoJoiner = (await f.call('GET', `/matters/${keepMatterId}/roots`)) as {
    roots: Array<{ rootKey: string }>;
  };
  assert.deepEqual(
    rootsAfterUndoJoiner.roots.map((r) => r.rootKey),
    [join(f.otherRepo, '.git')],
  );
  // A subsequent session in f.otherRepo still coalesces into keepMatterId instead of creating a duplicate.
  const keepCoalesce = await f.create(f.otherRepo);
  const coalesceRes = await f.tool(keepCoalesce, 'matter_route', {
    decision: 'create_matter',
    title: 'Should Coalesce Keep Root',
  });
  assert.equal(coalesceRes.matterId, keepMatterId);
  assert.equal(coalesceRes.decision, 'join_as_coordinator');

  // Linked worktree (state/linked) created outside the main repo's parent (state/a) still matches
  // containsRoots via rootKey's repoRoot (state/a/demo).
  await f.call('PATCH', `/matters/${mLead}`, { status: 'archived' });
  const wtOnlySession = await f.create(f.worktree);
  const { matterId: wtMatterId } = await f.tool(wtOnlySession, 'matter_route', {
    decision: 'create_matter',
    title: 'Worktree Origin Matter',
  });
  const parentOfRepoSession = await f.create(join(f.state, 'a'));
  const wtParentCand = (await f.tool(parentOfRepoSession, 'matter_intake_candidates', {})) as {
    candidates: Array<{ matterId: string; matched: boolean; containsRoots?: boolean }>;
  };
  const wtMatch = wtParentCand.candidates.find((c) => c.matterId === wtMatterId);
  assert.equal(wtMatch?.matched, false);
  assert.equal(wtMatch?.containsRoots, true);
});
