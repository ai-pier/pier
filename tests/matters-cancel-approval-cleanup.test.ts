import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Activity,
  type Adapter,
  type Approval,
  type NativeDetail,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

async function setupFixture(
  t: TestContext,
  options: {
    interruptMode?: 'succeed' | 'unsupported' | 'throw';
    approvals?: Approval[];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cancel-approval-'));
  const journal = new SendJournal(dir);
  const sessions = new Map<string, NativeDetail>();
  const interruptCalls: Array<{ nativeId: string; turnId: string }> = [];
  const decisionCalls: Array<{ nativeId: string; key: string; decision: string }> = [];
  const inspectCalls: string[] = [];

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: false,
    async list() {
      return [...sessions.values()].map((entry) => entry.session);
    },
    async lookup(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return found.session;
    },
    async read(id) {
      const found = sessions.get(id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return structuredClone(found);
    },
    async create(cwd, text) {
      const nativeId = randomUUID();
      sessions.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: text.slice(0, 40),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' },
        messages: [{ id: randomUUID(), role: 'user', text }],
      });
      return { nativeId, turnId: `turn-${nativeId.slice(0, 6)}` };
    },
    async send(nativeId) {
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
    async interrupt(nativeId, turnId) {
      interruptCalls.push({ nativeId, turnId });
      if (options.interruptMode === 'unsupported') {
        throw new PierError('interrupt_unavailable', 'Interrupt not supported', 501);
      }
      if (options.interruptMode === 'throw') {
        throw new PierError('runtime_offline', 'Runtime unavailable', 503);
      }
      const entry = sessions.get(nativeId);
      if (entry) {
        entry.session.activity = { state: 'interrupted' };
        entry.interruptibleTurnId = undefined;
      }
    },
    async inspectApprovals(nativeId) {
      inspectCalls.push(nativeId);
      return options.approvals ?? [];
    },
    async decideApproval(nativeId, key, decision) {
      decisionCalls.push({ nativeId, key, decision });
      const entry = sessions.get(nativeId);
      if (entry && decision === 'decline') {
        entry.session.activity = { state: 'idle' };
      }
    },
  };

  const service = new PierService([{ adapter, source: dir }], () => true);
  const server = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin()],
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const sdk = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(sdk);

  t.after(async () => {
    await server.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  function seedSession(nativeId: string, state: Activity['state'], turnId?: string) {
    sessions.set(nativeId, {
      session: {
        nativeId,
        cwd: dir,
        title: `Session ${nativeId}`,
        updatedAt: new Date().toISOString(),
        activity: { state },
      },
      access: { mode: 'reply' },
      messages: [{ id: randomUUID(), role: 'user', text: 'hello' }],
      ...(turnId ? { interruptibleTurnId: turnId } : {}),
    });
  }

  return {
    dir,
    sdk,
    matters,
    sessions,
    seedSession,
    interruptCalls,
    inspectCalls,
    decisionCalls,
  };
}

test('matter cancel automatically interrupts a stalled waiting-approval child session', async (t) => {
  const fx = await setupFixture(t, { interruptMode: 'succeed' });
  fx.seedSession('lead-1', 'idle');
  fx.seedSession('child-approval', 'waiting-approval', 'turn-stuck-1');

  const catalog = await fx.sdk.list();
  const leadId = catalog.sessions.find((s) => s.title === 'Session lead-1')!.id;
  const childId = catalog.sessions.find((s) => s.title === 'Session child-approval')!.id;

  const matter = await fx.matters.createMatter({ title: 'Approval Cleanup Matter' });
  await fx.matters.assignSessionMatter(matter.id, { sessionId: leadId, role: 'coordinator' });
  const delegation = await fx.matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: leadId,
    childSessionId: childId,
    goal: 'Run command that paused for approval',
  });

  const cancelled = await fx.matters.cancelDelegation(delegation.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(fx.interruptCalls, [{ nativeId: 'child-approval', turnId: 'turn-stuck-1' }]);
  assert.equal(fx.sessions.get('child-approval')?.session.activity?.state, 'interrupted');
});

test('matter cancel falls back to declining pending approvals when no interruptibleTurnId or interrupt unsupported', async (t) => {
  const fx = await setupFixture(t, {
    interruptMode: 'unsupported',
    approvals: [
      {
        key: 'apr-1',
        title: 'Run npm test',
        description: 'npm test',
        choices: ['accept', 'decline'],
      },
      {
        key: 'apr-2',
        title: 'Edit file',
        description: 'edit foo.ts',
        choices: ['accept', 'decline'],
      },
    ],
  });
  fx.seedSession('lead-2', 'idle');
  fx.seedSession('child-no-turn', 'waiting-approval');
  fx.seedSession('child-unsup-int', 'waiting-approval', 'turn-unsup');

  const catalog = await fx.sdk.list();
  const leadId = catalog.sessions.find((s) => s.title === 'Session lead-2')!.id;
  const childNoTurnId = catalog.sessions.find((s) => s.title === 'Session child-no-turn')!.id;
  const childUnsupId = catalog.sessions.find((s) => s.title === 'Session child-unsup-int')!.id;

  const matter = await fx.matters.createMatter({ title: 'Approval Decline Fallback Matter' });
  await fx.matters.assignSessionMatter(matter.id, { sessionId: leadId, role: 'coordinator' });

  const d1 = await fx.matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: leadId,
    childSessionId: childNoTurnId,
    goal: 'No turn id approval',
  });
  await fx.matters.cancelDelegation(d1.id);
  assert.equal(fx.interruptCalls.length, 0);
  assert.deepEqual(fx.decisionCalls, [
    { nativeId: 'child-no-turn', key: 'apr-1', decision: 'decline' },
    { nativeId: 'child-no-turn', key: 'apr-2', decision: 'decline' },
  ]);

  const d2 = await fx.matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: leadId,
    childSessionId: childUnsupId,
    goal: 'Interrupt unsupported fallback',
  });
  await fx.matters.cancelDelegation(d2.id);
  assert.equal(fx.interruptCalls.length, 1);
  assert.equal(
    fx.decisionCalls.filter((c) => c.nativeId === 'child-unsup-int' && c.decision === 'decline')
      .length,
    2,
  );
});

test('matter cancel preserves running children and shared open delegations, and stays resilient if cleanup fails', async (t) => {
  const fx = await setupFixture(t, { interruptMode: 'throw' });
  fx.seedSession('lead-3', 'idle');
  fx.seedSession('child-running', 'running', 'turn-live');
  fx.seedSession('child-shared', 'waiting-approval', 'turn-shared');
  fx.seedSession('child-offline', 'waiting-approval', 'turn-offline');

  const catalog = await fx.sdk.list();
  const leadId = catalog.sessions.find((s) => s.title === 'Session lead-3')!.id;
  const runningId = catalog.sessions.find((s) => s.title === 'Session child-running')!.id;
  const sharedId = catalog.sessions.find((s) => s.title === 'Session child-shared')!.id;
  const offlineId = catalog.sessions.find((s) => s.title === 'Session child-offline')!.id;

  const matterA = await fx.matters.createMatter({ title: 'Matter A' });
  const matterB = await fx.matters.createMatter({ title: 'Matter B' });
  await fx.matters.assignSessionMatter(matterA.id, { sessionId: leadId, role: 'coordinator' });

  // 1. Live running child is NEVER interrupted on cancel.
  const dRunning = await fx.matters.createDelegation({
    matterId: matterA.id,
    supervisorSessionId: leadId,
    childSessionId: runningId,
    goal: 'Active running work',
  });
  await fx.matters.cancelDelegation(dRunning.id);
  assert.equal(fx.interruptCalls.length, 0);
  assert.equal(fx.sessions.get('child-running')?.session.activity?.state, 'running');

  // 2. Child still owned by another open delegation is NOT interrupted.
  const dShared1 = await fx.matters.createDelegation({
    matterId: matterA.id,
    supervisorSessionId: leadId,
    childSessionId: sharedId,
    goal: 'Shared 1',
  });
  await fx.matters.createDelegation({
    matterId: matterB.id,
    supervisorSessionId: leadId,
    childSessionId: sharedId,
    goal: 'Shared 2',
  });
  await fx.matters.cancelDelegation(dShared1.id);
  assert.equal(fx.interruptCalls.length, 0);
  assert.equal(fx.sessions.get('child-shared')?.session.activity?.state, 'waiting-approval');

  // 3. Offline runtime error during cleanup never fails the cancel request itself.
  const dOffline = await fx.matters.createDelegation({
    matterId: matterA.id,
    supervisorSessionId: leadId,
    childSessionId: offlineId,
    goal: 'Offline child',
  });
  const cancelledOffline = await fx.matters.cancelDelegation(dOffline.id);
  assert.equal(cancelledOffline.status, 'cancelled');
  assert.equal(fx.interruptCalls.length, 1);
});
