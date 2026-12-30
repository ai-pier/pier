import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { Command } from 'commander';
import { PierError, type Session } from '@ai-pier/core';
import type { PierPluginCliContext, PierPluginServerHost } from '@ai-pier/core/runtime';
import { registerCli } from '../src/cli.ts';
import { MattersStore } from '../src/store.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { createMatterRouteContext } from '../src/routes/context.ts';
import { registerMatterRoutes } from '../src/routes/matters.ts';
import { registerSessionRoutes } from '../src/routes/sessions.ts';
import { registerDispatchRoute } from '../src/routes/dispatch.ts';
import { matterTools } from '../src/tools.ts';

async function createRouteHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dispatch-ctx-'));
  const store = new MattersStore(dir);
  const routeCalls: Array<Record<string, unknown>> = [];
  const allowedCalls: Array<Record<string, unknown>> = [];
  const createCalls: Array<{ text: string; agent: string; cwd: string }> = [];
  const deniedSessions = new Set<string>();
  const principals = new Map<string, { id: string; role: 'admin' | 'user' }>();

  const mkSession = (id: string, title: string): Session => ({
    id,
    nativeId: id,
    cwd: dir,
    agent: 'codex',
    updatedAt: '2026-12-22T05:00:00.000Z',
    activity: { state: 'idle' },
    title,
  });
  const sessions: Session[] = [
    mkSession('lead-1', 'Lead Coordinator'),
    mkSession('child-review', 'Review Worker'),
    mkSession('other-matter-sess', 'Other Matter Secret'),
    mkSession('standalone-sess', 'Standalone Private'),
  ];

  const host: Partial<PierPluginServerHost> = {
    getRequestPrincipal(req) {
      const header = (req as { headers?: Record<string, string> })?.headers?.['x-test-user'];
      return header ? principals.get(header) : undefined;
    },
    async authorizeResource(req, _action, resource) {
      const p = this.getRequestPrincipal?.(req);
      if (!p || p.role === 'admin') return true;
      return resource.ownerId === p.id;
    },
    async authorizeSession(req, _action, sessionId) {
      const p = this.getRequestPrincipal?.(req);
      if (!p || p.role === 'admin') return true;
      return !deniedSessions.has(sessionId);
    },
    async listDevices() {
      return [];
    },
    async listSessions() {
      return { sessions, issues: [] };
    },
    async readSessionConfiguration(sessionId) {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) throw new PierError('session_not_found', 'Not found', 404);
      return {
        session: { ...session, device: { id: 'node', name: 'Node', online: true } },
        replySelection: { model: 'gpt-5', effort: 'medium' },
      };
    },
    async permissionModes() {
      return [{ id: 'read-only', label: 'Read only', description: '' }];
    },
    async creationCapabilities() {
      return { pierMcp: true, permissionModes: [] };
    },
    async resolveRoute(_req, input) {
      routeCalls.push(input as unknown as Record<string, unknown>);
      return {
        status: 'recommended',
        agent: 'codex',
        settings: { model: 'gpt-5-mini', effort: 'medium' },
        reasons: ['role_policy'],
        quota: { state: 'fresh', binding: 'model' },
        revision: { catalog: 'c1', policy: 'p1', preference: 'r1' },
        validForSeconds: 60,
      };
    },
    async assertDispatchRouteAllowed(_req, input) {
      allowedCalls.push(input as unknown as Record<string, unknown>);
    },
    async createSession(input) {
      createCalls.push({ text: input.text, agent: input.agent, cwd: input.cwd });
      return {
        nativeId: `child-new-${createCalls.length}`,
        sessionId: `codex.new.${createCalls.length}`,
      };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };

  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
  });
  const ctx = createMatterRouteContext(host as PierPluginServerHost, store, engine);
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PierError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message } });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.status(status).send({ error: { code: 'error', message } });
  });
  registerMatterRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerDispatchRoute(app, ctx);
  await app.ready();

  return {
    app,
    store,
    routeCalls,
    allowedCalls,
    createCalls,
    deniedSessions,
    principals,
    async close() {
      await app.close();
      engine.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('dispatch forwards role/risk/needs/budget to resolveOrchestratedChildRoute and defaults role to work', async () => {
  const h = await createRouteHarness();
  try {
    const matter = h.store.createMatter({ title: 'Routing Passthrough' });
    h.store.assignSession(matter.id, {
      sessionId: 'lead-1',
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // 1. Default dispatch omits routing fields -> defaults to role='work', zero context preamble
    const res1 = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'lead-1',
        goal: 'Default work task',
        text: 'Plain task prompt',
      },
    });
    assert.equal(res1.statusCode, 200, res1.body);
    assert.equal(h.routeCalls[0]?.role, 'work');
    assert.equal(h.routeCalls[0]?.risk, undefined);
    assert.equal(h.routeCalls[0]?.needs, undefined);
    assert.equal(h.routeCalls[0]?.budget, undefined);
    assert.equal(h.allowedCalls[0]?.role, 'work');
    assert.equal(h.createCalls[0]?.text, 'Plain task prompt');

    // 2. Explicit role/risk/needs/budget forwarded verbatim
    const res2 = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'lead-1',
        goal: 'High risk visual review',
        text: 'Inspect screenshots',
        role: 'review',
        risk: 'high',
        needs: ['images'],
        budget: { weeklyReservePercent: 20, requireFreshQuota: true, allowLongRun: false },
      },
    });
    assert.equal(res2.statusCode, 200, res2.body);
    assert.equal(h.routeCalls[1]?.role, 'review');
    assert.equal(h.routeCalls[1]?.risk, 'high');
    assert.deepEqual(h.routeCalls[1]?.needs, ['images']);
    assert.deepEqual(h.routeCalls[1]?.budget, {
      weeklyReservePercent: 20,
      requireFreshQuota: true,
      allowLongRun: false,
    });
    assert.equal(h.allowedCalls[1]?.role, 'review');

    h.store.updateExperimentalSettings({
      enabled: true,
      dispatchProfiles: { work: { agent: 'codex', model: 'work-only' } },
    });
    for (const mode of ['debug', 'visual', 'triage', 'architecture', 'fast', 'general']) {
      const result = await h.app.inject({
        method: 'POST',
        url: '/matters/dispatch',
        payload: {
          matterId: matter.id,
          supervisorSessionId: 'lead-1',
          mode,
          goal: mode,
          text: mode,
        },
      });
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(h.routeCalls.at(-1)?.role, mode);
      assert.deepEqual(h.routeCalls.at(-1)?.explicit ?? {}, {});
      assert.deepEqual(h.routeCalls.at(-1)?.needs, mode === 'visual' ? ['images'] : undefined);
      assert.equal(h.allowedCalls.at(-1)?.model, 'gpt-5-mini');
    }

    // 3. MCP tool schema accepts routing params + contextRefs + useContextPack
    const dispatchTool = matterTools.find((t) => t.name === 'matter_dispatch');
    assert.ok(dispatchTool);
    let capturedPayload: unknown;
    await dispatchTool.handler(
      {
        matterId: matter.id,
        goal: 'Via MCP',
        mode: 'debug',
        text: 'Check code',
        role: 'debug',
        risk: 'medium',
        needs: ['images'],
        budget: { weeklyReservePercent: 15, requireFreshQuota: true },
        useContextPack: false,
        contextRefs: { memoryKeys: ['architecture'], sessionIds: ['child-review'] },
      },
      {
        access: 'read-write',
        async request(req) {
          capturedPayload = req.payload;
          return { ok: true };
        },
      },
    );
    assert.equal((capturedPayload as { mode?: string }).mode, 'debug');
    assert.equal((capturedPayload as { role?: string }).role, 'debug');
    assert.equal((capturedPayload as { risk?: string }).risk, 'medium');
    assert.deepEqual((capturedPayload as { needs?: string[] }).needs, ['images']);
    assert.equal((capturedPayload as { useContextPack?: boolean }).useContextPack, false);
  } finally {
    await h.close();
  }
});

test('contextPacks inherit role -> default and contextRefs enforce strict matter & session authorization', async () => {
  const h = await createRouteHarness();
  try {
    h.principals.set('alice', { id: 'alice', role: 'user' });
    const root = h.store.createMatter({
      title: 'Root Org',
      ownerId: 'alice',
      contextPacks: {
        default: 'Root default constraint: always run lint.',
        review: 'Root review constraint: report P0/P1/P2.',
      },
    });
    const sub = h.store.createMatter({
      title: 'Sub Feature',
      parentId: root.id,
      ownerId: 'alice',
    });
    const otherMatter = h.store.createMatter({
      title: 'Other Matter',
      ownerId: 'alice',
    });
    h.store.upsertMemory(root.id, {
      key: 'architecture',
      title: 'Root Arch',
      content: 'Use strict module isolation.',
    });
    h.store.upsertMemory(otherMatter.id, {
      key: 'secret-key',
      title: 'Other Secret',
      content: 'Top secret from another matter.',
    });

    // Put context pack on sub via dedicated REST API
    const putPack = await h.app.inject({
      method: 'PUT',
      url: `/matters/${sub.id}/context-packs/work`,
      headers: { 'x-test-user': 'alice' },
      payload: { content: 'Sub work constraint: keep files <= 600 lines.' },
    });
    assert.equal(putPack.statusCode, 200, putPack.body);
    const getPacks = await h.app.inject({
      method: 'GET',
      url: `/matters/${sub.id}/context-packs`,
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(getPacks.statusCode, 200);
    assert.equal(
      getPacks.json<{ contextPacks: Record<string, string> }>().contextPacks.work,
      'Sub work constraint: keep files <= 600 lines.',
    );
    assert.equal(getPacks.json<{ inherited: unknown[] }>().inherited.length, 1);

    h.store.assignSession(sub.id, {
      sessionId: 'lead-1',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    h.store.assignSession(sub.id, {
      sessionId: 'child-review',
      role: 'member',
      contextMode: 'collaborate',
    });
    h.store.updateSessionIndex('child-review', {
      summary: 'Found one P1 null check bug',
      receipt: { outcome: 'changes_requested', findings: { p0: 0, p1: 1, p2: 0 } },
      indexedSessionUpdatedAt: '2026-12-22T05:00:00.000Z',
    });
    h.store.assignSession(otherMatter.id, {
      sessionId: 'other-matter-sess',
      role: 'member',
      contextMode: 'collaborate',
    });

    // 1. Dispatch with role='work' uses sub's work pack + authorized memoryKeys & same-matter sessionIds
    const okWork = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Fix review issue',
        text: 'Please fix the P1 bug.',
        role: 'work',
        contextRefs: {
          memoryKeys: ['architecture'],
          sessionIds: ['child-review'],
        },
      },
    });
    assert.equal(okWork.statusCode, 200, okWork.body);
    const sentWorkText = h.createCalls.at(-1)!.text;
    assert.match(sentWorkText, /<pier-matter-context>/);
    assert.match(sentWorkText, /Sub work constraint: keep files <= 600 lines\./);
    assert.match(
      sentWorkText,
      /architecture \(Root Arch, inherited\): Use strict module isolation\./,
    );
    assert.match(sentWorkText, /sessionId=child-review/);
    assert.match(sentWorkText, /findings=P0:0\/P1:1\/P2:0/);
    assert.match(sentWorkText, /Please fix the P1 bug\.$/);

    // 2. Dispatch with role='review' inherits root's review pack; useContextPack=false omits pack
    const okReview = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Review PR',
        text: 'Audit diff.',
        role: 'review',
      },
    });
    assert.equal(okReview.statusCode, 200);
    assert.match(h.createCalls.at(-1)!.text, /Root review constraint: report P0\/P1\/P2\./);

    const noPack = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Raw prompt',
        text: 'Raw text only.',
        role: 'review',
        useContextPack: false,
      },
    });
    assert.equal(noPack.statusCode, 200);
    assert.equal(h.createCalls.at(-1)!.text, 'Raw text only.');

    // 3. Security boundary: cross-matter sessionId -> 403 context_ref_forbidden
    const crossMatterSession = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Sneak cross-matter session',
        text: 'Try read',
        contextRefs: { sessionIds: ['other-matter-sess'] },
      },
    });
    assert.equal(crossMatterSession.statusCode, 403);
    assert.equal(
      crossMatterSession.json<{ error: { code: string } }>().error.code,
      'context_ref_forbidden',
    );

    // 4. Security boundary: unbound standalone sessionId -> 403 context_ref_forbidden
    const standaloneSession = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Sneak standalone session',
        text: 'Try read',
        contextRefs: { sessionIds: ['standalone-sess'] },
      },
    });
    assert.equal(standaloneSession.statusCode, 403);
    assert.equal(
      standaloneSession.json<{ error: { code: string } }>().error.code,
      'context_ref_forbidden',
    );

    // 5. Security boundary: user principal denied by authorizeSession -> 403 context_ref_forbidden
    h.deniedSessions.add('child-review');
    const unauthorizedSession = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Unauthorized session read',
        text: 'Try read',
        contextRefs: { sessionIds: ['child-review'] },
      },
    });
    assert.equal(unauthorizedSession.statusCode, 403);
    assert.equal(
      unauthorizedSession.json<{ error: { code: string } }>().error.code,
      'context_ref_forbidden',
    );
    h.deniedSessions.delete('child-review');

    // 6. Security boundary: memory key from another unrelated matter -> 404 memory_not_found
    const crossMatterMemory = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Sneak cross-matter memory',
        text: 'Try read',
        contextRefs: { memoryKeys: ['secret-key'] },
      },
    });
    assert.equal(crossMatterMemory.statusCode, 404);
    assert.equal(
      crossMatterMemory.json<{ error: { code: string } }>().error.code,
      'memory_not_found',
    );

    // 7. Delete context pack via REST
    const delPack = await h.app.inject({
      method: 'DELETE',
      url: `/matters/${sub.id}/context-packs/work`,
      headers: { 'x-test-user': 'alice' },
    });
    assert.equal(delPack.statusCode, 200);
    assert.equal(delPack.json<{ deleted: boolean }>().deleted, true);

    // 8. P1-01: Near-64_000 original text stays intact and finalText strictly <= 64_000
    await h.app.inject({
      method: 'PUT',
      url: `/matters/${sub.id}/context-packs/work`,
      headers: { 'x-test-user': 'alice' },
      payload: { content: 'P'.repeat(1800) },
    });
    const nearLimitText = 'TAIL_MARKER_START:' + 'T'.repeat(63_200) + ':TAIL_MARKER_END';
    const nearLimitRes = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Near-limit prompt test',
        text: nearLimitText,
        role: 'work',
        contextRefs: {
          memoryKeys: ['architecture'],
          sessionIds: ['child-review'],
        },
      },
    });
    assert.equal(nearLimitRes.statusCode, 200, nearLimitRes.body);
    const sentNearLimit = h.createCalls.at(-1)!.text;
    assert.ok(
      sentNearLimit.length <= 64_000,
      `Expected finalText <= 64000, got ${sentNearLimit.length}`,
    );
    assert.ok(sentNearLimit.endsWith(nearLimitText), 'Original task text must remain 100% intact');

    // Exact 64_000 text -> omits optional preamble cleanly without exceeding 64_000
    const exactLimitText = 'X'.repeat(64_000);
    const exactLimitRes = await h.app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      headers: { 'x-test-user': 'alice' },
      payload: {
        matterId: sub.id,
        supervisorSessionId: 'lead-1',
        goal: 'Exact limit prompt',
        text: exactLimitText,
        role: 'work',
        contextRefs: { memoryKeys: ['architecture'] },
      },
    });
    assert.equal(exactLimitRes.statusCode, 200, exactLimitRes.body);
    assert.equal(h.createCalls.at(-1)!.text, exactLimitText);

    // 9. P1-02: Marking session done via PATCH /matters/sessions/:id/index must NOT close reviewing delegation in another matter
    const foreignDel = h.store.createDelegation({
      matterId: otherMatter.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-review',
      goal: 'Foreign reviewing task',
    });
    h.store.transitionDelegation(foreignDel.id, {
      status: 'reviewing',
      pendingCallback: false,
      lastChildActivity: 'idle',
      autoRounds: 1,
    });
    const ownDel = h.store.createDelegation({
      matterId: sub.id,
      supervisorSessionId: 'lead-1',
      childSessionId: 'child-review',
      goal: 'Own reviewing task',
    });
    h.store.transitionDelegation(ownDel.id, {
      status: 'reviewing',
      pendingCallback: false,
      lastChildActivity: 'idle',
      autoRounds: 1,
    });
    // Ensure child-review is bound to sub
    h.store.assignSession(sub.id, {
      sessionId: 'child-review',
      role: 'member',
      contextMode: 'collaborate',
    });
    const markDoneRes = await h.app.inject({
      method: 'PATCH',
      url: '/matters/sessions/child-review/index',
      headers: { 'x-test-user': 'alice' },
      payload: { workState: 'done' },
    });
    assert.equal(markDoneRes.statusCode, 200, markDoneRes.body);
    assert.equal(h.store.requireDelegation(ownDel.id).status, 'completed');
    assert.equal(
      h.store.requireDelegation(foreignDel.id).status,
      'reviewing',
      'marking session done in sub must never close reviewing delegation in otherMatter',
    );
  } finally {
    await h.close();
  }
});

test('CLI wires dispatch routing/refs, note receipt, context-pack, handover 2.0, and callback-batch-window flags', async () => {
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
  const outputs: unknown[] = [];

  async function runCli(argv: string[]) {
    const program = new Command();
    program.exitOverride();
    const ctx = {
      program,
      output(data: unknown) {
        outputs.push(data);
      },
      client() {
        return {
          async requestJson(path: string, init?: RequestInit) {
            const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
            requests.push({ path, method: init?.method ?? 'GET', body });
            return { ok: true, receipt: { nativeId: 'n1' } };
          },
        };
      },
      config: {},
      pluginDataDir: tmpdir(),
      env: {},
      options: {},
    } as unknown as PierPluginCliContext;
    registerCli(ctx);
    await program.parseAsync(['node', 'pier', ...argv]);
  }

  await runCli([
    'matter',
    'dispatch',
    'm-1',
    '--goal',
    'Review diff',
    '--branch',
    'feat/review-diff',
    '--role',
    'coordinator',
    '--route-role',
    'review',
    '--risk',
    'high',
    '--needs',
    'images',
    '--weekly-reserve',
    '25',
    '--require-fresh-quota',
    '--no-allow-long-run',
    '--ref-memory',
    'arch,decisions',
    '--ref-session',
    's-1',
    '--no-context-pack',
    '--supervisor',
    'lead-1',
  ]);
  const dispatchReq = requests.at(-1)!;
  assert.equal(dispatchReq.path, '/api/matters/dispatch');
  const dispatchBody = dispatchReq.body as Record<string, unknown>;
  assert.equal(dispatchBody.branch, 'feat/review-diff');
  assert.equal(dispatchBody.childRole, 'coordinator');
  assert.equal(dispatchBody.role, 'review');
  assert.equal(dispatchBody.risk, 'high');
  assert.deepEqual(dispatchBody.needs, ['images']);
  assert.deepEqual(dispatchBody.budget, {
    weeklyReservePercent: 25,
    requireFreshQuota: true,
    allowLongRun: false,
  });
  assert.equal(dispatchBody.useContextPack, false);
  assert.deepEqual(dispatchBody.contextRefs, {
    memoryKeys: ['arch', 'decisions'],
    sessionIds: ['s-1'],
  });

  await runCli([
    'matter',
    'note',
    's-1',
    '--summary',
    'Done',
    '--outcome',
    'ready',
    '--commit',
    'abc1234',
    '--branch',
    'feat/x',
    '--changed-files',
    '3',
    '--test-status',
    'passed',
    '--test-summary',
    '10 passed',
    '--findings',
    'p0=0,p1=0,p2=1',
    '--artifact',
    'src/a.ts::new module',
    '--next-action',
    'Merge',
  ]);
  const noteBody = requests.at(-1)!.body as { receipt?: Record<string, unknown> };
  assert.deepEqual(noteBody.receipt, {
    outcome: 'ready',
    commitSha: 'abc1234',
    branch: 'feat/x',
    changedFilesCount: 3,
    testStatus: 'passed',
    testSummary: '10 passed',
    findings: { p0: 0, p1: 0, p2: 1 },
    artifacts: [{ path: 'src/a.ts', note: 'new module' }],
    nextAction: 'Merge',
  });

  await runCli([
    'matter',
    'context-pack',
    'm-1',
    '--set',
    'work',
    '--content',
    'Keep <= 600 lines',
  ]);
  assert.equal(requests.at(-1)!.path, '/api/matters/m-1/context-packs/work');
  assert.equal(requests.at(-1)!.method, 'PUT');

  await runCli([
    'matter',
    'handover',
    'm-1',
    '--to',
    'lead-2',
    '--decision',
    'Pick A or B',
    '--worktree',
    '/repo/wt-1',
    '--artifact',
    'src/x.ts',
    '--max-card-chars',
    '3200',
  ]);
  const handoverBody = requests.at(-1)!.body as Record<string, unknown>;
  assert.deepEqual(handoverBody.openDecisions, ['Pick A or B']);
  assert.deepEqual(handoverBody.worktrees, ['/repo/wt-1']);
  assert.deepEqual(handoverBody.activeArtifacts, ['src/x.ts']);
  assert.equal(handoverBody.maxCardChars, 3200);

  await runCli(['matter', 'update', 'm-1', '--callback-batch-window', '15000']);
  assert.deepEqual(requests.at(-1)!.body, { policy: { callbackBatchWindowMs: 15000 } });
});
