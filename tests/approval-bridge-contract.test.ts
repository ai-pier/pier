import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Adapter, Decision, PermissionMode } from '../packages/core/src/index.ts';
import { PierError } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

/**
 * Regression for the approval bridge contract:
 * - the tri-state Decision ('accept' | 'always' | 'decline') reaches the adapter untouched;
 * - live session permission modes are validated against the adapter catalog and dispatched;
 * - sources without a mode protocol report an empty catalog and refuse writes honestly.
 */
function createFixture(options: { modes?: PermissionMode[]; setter?: boolean } = {}) {
  const nativeId = randomUUID();
  const decisions: Array<{ key: string; decision: Decision }> = [];
  const modeCalls: string[] = [];
  const modes = options.modes ?? [
    { id: 'default', label: 'Default', description: '' },
    { id: 'accept-edits', label: 'Accept edits', description: '' },
    { id: 'full-access', label: 'Full access', description: '' },
  ];
  const adapter: Adapter = {
    agent: 'agy',
    async list() {
      return [
        {
          nativeId,
          title: 'Approval bridge fixture',
          cwd: '/tmp/approval-bridge',
          updatedAt: new Date().toISOString(),
          activity: { state: 'waiting-approval' },
        },
      ];
    },
    async lookup(id) {
      return {
        nativeId: id,
        title: 'Approval bridge fixture',
        cwd: '/tmp/approval-bridge',
        updatedAt: new Date().toISOString(),
      };
    },
    async locate(id) {
      return { nativeId: id, cwd: '/tmp/approval-bridge' };
    },
    async read(id) {
      return {
        session: {
          nativeId: id,
          title: 'Approval bridge fixture',
          cwd: '/tmp/approval-bridge',
          updatedAt: new Date().toISOString(),
          activity: { state: 'waiting-approval' },
        },
        access: { mode: 'read-only', reason: 'waiting for native approval' },
        canReview: true,
        messages: [],
        approvals: [
          {
            key: 'approval-1',
            title: 'Run command',
            description: 'npm test',
            choices: ['accept', 'always', 'decline'],
          },
        ],
      };
    },
    async send() {
      throw new PierError('session_read_only', 'waiting for approval', 409);
    },
    async permissionModes() {
      return modes;
    },
    ...(options.setter === false
      ? {}
      : {
          async setPermissionMode(id: string, mode: string) {
            modeCalls.push(mode);
            return { permissionMode: mode };
          },
        }),
    async decideApproval(id: string, key: string, decision: Decision) {
      decisions.push({ key, decision });
    },
  };
  const service = new PierService([{ adapter, source: 'approval-bridge-fixture' }], () => true);
  const publicId = service.sourceAgents[0].prefix + '.' + nativeId;
  return { adapter, service, nativeId, publicId, decisions, modeCalls };
}

test('approval decision routes preserve the tri-state always choice', async () => {
  const ctx = createFixture();
  for (const decision of ['accept', 'always', 'decline'] as const) {
    const prepared = await ctx.service.prepareDecision(ctx.publicId, 'approval-1', decision);
    await prepared.deliver();
  }
  assert.deepEqual(ctx.decisions, [
    { key: 'approval-1', decision: 'accept' },
    { key: 'approval-1', decision: 'always' },
    { key: 'approval-1', decision: 'decline' },
  ]);
});

test('live permission mode switch validates the catalog and dispatches to the adapter', async () => {
  const ctx = createFixture();
  const modes = await ctx.service.sessionPermissionModes(ctx.publicId);
  assert.deepEqual(
    modes.map((mode) => mode.id),
    ['default', 'accept-edits', 'full-access'],
  );

  const result = await ctx.service.setSessionPermissionMode(ctx.publicId, 'accept-edits');
  assert.deepEqual(result, { permissionMode: 'accept-edits' });
  assert.deepEqual(ctx.modeCalls, ['accept-edits']);

  await assert.rejects(
    ctx.service.setSessionPermissionMode(ctx.publicId, 'not-a-real-mode'),
    (error: unknown) => error instanceof PierError && error.code === 'permission_mode_unavailable',
  );
  assert.deepEqual(ctx.modeCalls, ['accept-edits']);
});

test('a source without a permission mode protocol reports empty modes and refuses writes', async () => {
  const ctx = createFixture({ modes: [], setter: false });
  assert.deepEqual(await ctx.service.sessionPermissionModes(ctx.publicId), []);
  await assert.rejects(
    ctx.service.setSessionPermissionMode(ctx.publicId, 'accept-edits'),
    (error: unknown) => error instanceof PierError && error.code === 'permission_mode_unavailable',
  );
  assert.deepEqual(ctx.modeCalls, []);
});
