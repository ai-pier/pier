import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test('workspace permission default API persists and drives the create chain', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-ws-perm-api-'));
  const received: { permissionMode?: string }[] = [];
  const adapter: Adapter = {
    agent: 'ws-fixture',
    supportsImageInput: false,
    supportsPierMcp: false,
    async createModels() {
      return { models: [] };
    },
    async replyModels() {
      return { models: [] };
    },
    async permissionModes() {
      return [
        { id: 'bypassPermissions', label: 'Bypass', description: '' },
        { id: 'auto-review', label: 'Auto', description: '' },
        { id: 'ask-user', label: 'Ask', description: '' },
        { id: 'plan', label: 'Plan', description: '' },
      ];
    },
    async create(_cwd, _text, _images, settings) {
      received.push({ permissionMode: settings?.permissionMode });
      return { nativeId: randomUUID() };
    },
    async list() {
      return [];
    },
    async lookup(id) {
      return { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() };
    },
    async read(id) {
      return {
        session: { nativeId: id, title: id, cwd: root, updatedAt: new Date().toISOString() },
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async send() {
      return { nativeId: randomUUID() };
    },
  };
  const service = () =>
    new PierService(
      [{ adapter, source: 'ws-fixture-source', identityNamespace: 'ws' }],
      ({ cwd }) => cwd === root,
    );
  const journal = new SendJournal(join(root, 'state'));
  const app = buildServer({ service: service(), journal });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const client = new PierClient({ baseUrl, token: journal.token });

  assert.deepEqual(await client.getWorkspacePermissionDefault(), {
    defaultDispatchPermissionMode: null,
  });

  const updated = await client.setWorkspacePermissionDefault('read-only');
  assert.equal(updated.defaultDispatchPermissionMode, 'read-only');
  assert.equal(
    (await client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode,
    'read-only',
  );

  // read-only is a plan-tier semantic id; the fixture catalog exposes `plan`.
  const receipt = await client.create('ws-fixture', root, 'first', randomUUID());
  assert.ok(receipt.sessionId);
  assert.equal(received.at(-1)?.permissionMode, 'plan');

  // Explicit mode stays authoritative even when the workspace default is set.
  await client.create('ws-fixture', root, 'second', randomUUID(), {
    settings: { permissionMode: 'ask-user' },
  });
  assert.equal(received.at(-1)?.permissionMode, 'ask-user');

  // `unset` clears the persisted default and creation falls back to native.
  await client.setWorkspacePermissionDefault('unset');
  assert.equal((await client.getWorkspacePermissionDefault()).defaultDispatchPermissionMode, null);
  await client.create('ws-fixture', root, 'third', randomUUID());
  assert.equal(received.at(-1)?.permissionMode, undefined);

  await assert.rejects(
    () =>
      client.setWorkspacePermissionDefault(
        'bogus' as Parameters<typeof client.setWorkspacePermissionDefault>[0],
      ),
    (error: unknown) => error instanceof PierClientError && error.status === 400,
  );

  const anonymous = new PierClient({ baseUrl });
  await assert.rejects(
    () => anonymous.getWorkspacePermissionDefault(),
    (error: unknown) => error instanceof PierClientError && error.status === 401,
  );
});
