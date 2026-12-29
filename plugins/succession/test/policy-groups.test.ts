import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import type { PierPluginServerHost, PluginPrincipal } from '@ai-pier/core/plugin';
import { registerSuccessionServer, SqliteSuccessionStore } from '../src/index.ts';

test('policy groups resolve visible candidates first and only use configured history for admins', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-policy-groups-'));
  const store = new SqliteSuccessionStore(stateDir);
  store.updatePolicy({
    groupOverrides: {
      own: { preset: 'lightweight_daily' },
      hidden: { preset: 'coding' },
      past: { preset: 'remind_only' },
    },
    exemptGroupIds: ['shared', 'legacy', 'unknown'],
  });
  for (const groupId of ['own', 'past', 'legacy', 'unrelated']) {
    store.createProposal({
      id: groupId,
      sessionId: 'old-' + groupId,
      groupId,
      groupTitle: 'History ' + groupId,
      reason: 'manual',
      triggeredReasons: [],
      remindedAt: new Date().toISOString(),
      autoExecuteAt: null,
      executionRequestId: groupId,
    });
    store.updateProposal(groupId, { status: 'completed' });
  }
  store.close();

  const app = Fastify();
  let principal: PluginPrincipal = { role: 'user', id: 'me' };
  const reads: string[] = [];
  const cohosts: Array<{ sessionId: string; ownerId: string }> = [];
  const host = {
    stateDir,
    registerRoutes(register: (api: unknown) => void) {
      app.register(async (api) => register(api), { prefix: '/api' });
    },
    registerAgentTool() {},
    registerAttentionProvider() {},
    onHumanSend: () => () => {},
    onEvent: () => () => {},
    notifyWorkspaceChange() {},
    log() {},
    getRequestPrincipal: () => principal,
    async readSessionTopology(ctx: { request: unknown; principal: PluginPrincipal }) {
      assert.ok(ctx.request);
      assert.equal(ctx.principal, principal);
      return new Map([
        ['s-own', { groupId: 'own' }],
        ['s-shared', { groupId: 'shared' }],
        ...cohosts.map(({ sessionId }) => [sessionId, { groupId: 'own' }] as const),
      ]);
    },
    // s-hidden is readable but its group is private. The reverse holds for restricted.
    authorizeSession: async (_req: unknown, action: string, sessionId: string) =>
      action === 'read' && !['private', 'restricted'].includes(sessionId),
    async listSuccessionCandidates() {
      const candidates = ['hidden', 'own', 'shared', 'own'].map((groupId) => ({
        groupId,
        groupTitle: 'Active ' + groupId,
        sessionId: 's-' + groupId,
        ownerId: groupId === 'own' ? 'me' : 'other',
        isCutoverBlocked: false,
        openWorkCount: 0,
      }));
      return [
        ...candidates,
        ...cohosts.map((c) => ({
          ...c,
          groupId: 'own',
          groupTitle: 'Active own',
          isCutoverBlocked: false,
          openWorkCount: 0,
        })),
      ];
    },
    async listSessionsForRequest() {
      return {
        sessions: [
          { id: 's-own', agent: 'agy', model: 'previous-model' },
          { id: 's-hidden', agent: 'agy', model: 'Neon' },
          { id: 'unset', agent: 'agy', model: 'Neon' },
        ],
        issues: [],
      };
    },
    async readSessionConfiguration(id: string) {
      reads.push(id);
      if (id === 's-hidden') throw new Error('offline');
      if (id === 's-own') return { session: { agent: 'agy' }, replySelection: { model: 'Neon-1' } };
      if (id === 'unset') return { session: { agent: 'agy', model: 'Neon' } };
      return { session: { agent: 'codex' }, replySelection: { model: 'gpt' } };
    },
  } as unknown as PierPluginServerHost;
  const handle = await registerSuccessionServer(host, { sweepIntervalMs: 0 });
  t.after(async () => {
    await handle.close();
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const url = '/api/plugins/succession/policy';
  const user = await app.inject({ url });
  assert.equal(user.statusCode, 200);
  assert.deepEqual(user.json().groups, [
    {
      groupId: 'own',
      groupTitle: 'Active own',
      sessionId: 's-own',
      active: true,
      agent: 'agy',
      model: 'Neon-1',
      calibrationStatus: 'verified',
      effectiveMode: 'auto',
      effectivePreset: 'lightweight_daily',
    },
    {
      groupId: 'shared',
      groupTitle: 'Active shared',
      sessionId: 's-shared',
      active: true,
      agent: 'codex',
      model: 'gpt',
      calibrationStatus: 'experimental',
      effectiveMode: 'disabled',
      effectivePreset: 'disabled',
    },
  ]);
  assert.deepEqual(reads.sort(), ['s-own', 's-shared']);
  assert.doesNotMatch(user.body, /hidden|History|legacy|unknown|past/);

  await t.test(
    'all and only authorized coordinators use their current reply selection, never the catalog model',
    async () => {
      cohosts.push(
        { sessionId: 'second', ownerId: 'me' },
        { sessionId: 'unset', ownerId: 'me' },
        { sessionId: 'private', ownerId: 'other' },
        { sessionId: 'restricted', ownerId: 'me' },
      );
      reads.length = 0;
      const response = await app.inject({ url });
      const group = response.json().groups[0];
      assert.equal(group.effectivePreset, 'lightweight_daily');
      assert.deepEqual(group.coordinators, [
        {
          sessionId: 's-own',
          agent: 'agy',
          model: 'Neon-1',
          calibrationStatus: 'verified',
          effectiveMode: 'auto',
        },
        {
          sessionId: 'second',
          agent: 'codex',
          model: 'gpt',
          calibrationStatus: 'experimental',
          effectiveMode: 'remind_only',
        },
        {
          sessionId: 'unset',
          agent: 'agy',
          calibrationStatus: 'experimental',
          effectiveMode: 'remind_only',
        },
      ]);
      assert.deepEqual(reads.sort(), ['s-own', 's-shared', 'second', 'unset']);
      assert.doesNotMatch(response.body, /private|restricted|previous-model/);
      cohosts.length = 0;
    },
  );

  principal = { role: 'admin', id: 'admin' };
  const patch = await app.inject({ method: 'PATCH', url, payload: { autoEnabled: false } });
  assert.equal(patch.statusCode, 200);
  const admin = (await app.inject({ url })).json();
  assert.equal(admin.groups.length, 6);
  const byId = Object.fromEntries(admin.groups.map((g: { groupId: string }) => [g.groupId, g]));
  assert.equal(byId.own.groupTitle, 'Active own');
  assert.equal(byId.own.effectiveMode, 'remind_only');
  assert.equal(byId.hidden.agent, 'agy');
  assert.equal(byId.hidden.model, undefined);
  assert.equal(byId.hidden.calibrationStatus, 'experimental');
  assert.equal(byId.past.active, false);
  assert.equal(byId.past.groupTitle, 'History past');
  assert.equal(byId.legacy.groupTitle, 'History legacy');
  assert.equal(byId.legacy.effectivePreset, 'disabled');
  assert.equal(byId.unknown.groupTitle, 'unknown');
  assert.equal(byId.unrelated, undefined);
});
