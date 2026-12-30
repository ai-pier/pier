import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { BrokerDetachedError } from '../../apps/daemon/src/runtime-broker-protocol.ts';
import { createPostgresHubStorage } from '../../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../../apps/daemon/src/storage/sqlite.ts';

export function registerBrokerStorageTests() {
  for (const driver of ['sqlite', 'postgres']) {
    test(`${driver} replays unacknowledged broker frames and reconciles detached operations`, async (t) => {
      const stateDir = await mkdtemp(join(tmpdir(), 'pier-broker-db-'));
      const executor = driver === 'postgres' ? new PGlite() : undefined;
      const open = () =>
        executor
          ? createPostgresHubStorage({ stateDir, executor })
          : createSqliteHubStorage({ stateDir });
      let storage = open();
      t.after(async () => {
        await storage.close();
        await executor?.close();
        await rm(stateDir, { recursive: true, force: true });
      });
      await storage.init();
      const session = { id: 'test.source.native', agent: 'test', cwd: '/workspace' };
      const requestId = 'create';
      const frames = [
        { type: 'start', messageId: 'reply', text: 'A' },
        { type: 'delta', messageId: 'reply', text: 'B' },
        { type: 'complete', messageId: 'reply', sourceMessageId: 'source-reply' },
      ] as const;
      const replay = async (applied: boolean) => {
        for (const [i, frame] of frames.entries()) {
          assert.equal(
            await storage.events.applyBrokerStream('epoch', i + 1, session, requestId, frame),
            applied,
          );
        }
      };
      await replay(true);
      const scope = {
        cwd: session.cwd,
        kind: 'message',
        creation: true,
        restrictedPluginId: 'plugin',
        pierMcp: 'read',
      } as const;
      const mutation = {
        type: 'mcp.remember',
        seq: 1,
        source: 'test:source',
        nativeId: 'native',
        access: 'read-write',
        scope: { requestId },
      } as const;
      const provisional = 'test.source.' + requestId;
      await assert.rejects(
        storage.journal.dispatch(
          provisional,
          'input',
          requestId,
          async () => {
            await storage.journal.savePendingOperationSecurity(requestId, {
              permissionMode: 'read-only',
              persistPermission: true,
              maxPermissionMode: 'read-only',
              isolation: { visibility: 'hidden', ephemeral: true, delegatedOwnerId: 'owner' },
              sessionCreated: {
                agent: 'test',
                cwd: session.cwd,
                requestId,
                pierMcp: 'read',
                pluginData: { matterId: 'matter-1', role: 'member' },
              },
            });
            await storage.journal.applyRuntimeBinding(mutation);
            throw new BrokerDetachedError();
          },
          scope,
        ),
        { code: 'delivery_unknown' },
      );

      // The daemon stopped after committing the frames and binding, before ACK or receipt.
      await storage.close();
      storage = open();
      await storage.init();
      const { journal, events } = storage;
      await replay(false);
      assert.deepEqual(
        (await events.readLive(session.id)).messages.map((m) => m.text),
        ['AB'],
      );
      assert.equal((await events.replay(0, session.id)).rows.length, 3);
      await assert.rejects(
        events.applyBrokerStream('epoch', 4, session, requestId, frames[1]),
        /no open message/,
      );
      assert.equal(await events.brokerCursor('epoch'), 3);
      assert.equal(await events.advanceBrokerCursor('epoch', 4), true);
      assert.equal(await events.advanceBrokerCursor('epoch', 4), false);
      assert.equal(await events.brokerCursor('new-epoch'), 0);

      // An over-cap preview delta must still advance the broker cursor and preserve completion.
      const capReq = 'cap-req';
      assert.equal(
        await events.applyBrokerStream('epoch', 5, session, capReq, {
          type: 'start',
          messageId: 'cap-msg',
          text: 'x'.repeat(3_999_995),
        }),
        true,
      );
      assert.equal(
        await events.applyBrokerStream('epoch', 6, session, capReq, {
          type: 'delta',
          messageId: 'cap-msg',
          text: '0123456789',
        }),
        true,
      );
      assert.equal(await events.brokerCursor('epoch'), 6);
      assert.equal(
        await events.applyBrokerStream('epoch', 7, session, capReq, {
          type: 'complete',
          messageId: 'cap-msg',
          sourceMessageId: 'cap-source',
        }),
        true,
      );
      assert.equal(await events.brokerCursor('epoch'), 7);

      // Duplicate native turnFailed frames (e.g. Agy disconnect race) must be idempotent and advance cursor.
      assert.equal(
        await events.applyBrokerStream('epoch', 8, session, 'dup-req', {
          type: 'turnFailed',
          turnId: 'dup-turn',
        }),
        true,
      );
      assert.equal(
        await events.applyBrokerStream('epoch', 9, session, 'dup-req', {
          type: 'turnFailed',
          turnId: 'dup-turn',
        }),
        true,
      );
      assert.equal(await events.brokerCursor('epoch'), 9);
      const dupRows = (await events.replay(0, session.id)).rows.filter(
        (r) =>
          r.event.type === 'turn.failed' && 'turnId' in r.event && r.event.turnId === 'dup-turn',
      );
      assert.equal(dupRows.length, 1);

      await journal.applyRuntimeBinding(mutation);
      journal.setActiveOperationProbe?.((id) => id === requestId);
      assert.equal((await journal.operation(requestId)).state, 'submitted');
      // While the broker still owns a submitted operation on this session, another request must be rejected.
      let concurrentCalled = false;
      await assert.rejects(
        journal.dispatch(
          provisional,
          'second input',
          'second-request',
          async () => {
            concurrentCalled = true;
            return { nativeId: 'native' };
          },
          scope,
        ),
        { code: 'send_in_progress' },
      );
      assert.equal(concurrentCalled, false);
      journal.setActiveOperationProbe?.(() => false);
      assert.equal((await journal.operation(requestId)).state, 'unknown');
      const receipt = { nativeId: 'native', sessionId: session.id };
      const outcome = { state: 'completed', receipt } as const;
      assert.equal(await journal.reconcileOperation(requestId, outcome), true);
      assert.equal(await journal.reconcileOperation(requestId, outcome), false);
      assert.deepEqual(
        await journal.dispatch(
          provisional,
          'input',
          requestId,
          async () => assert.fail('resent'),
          scope,
        ),
        receipt,
      );
      await storage.close();
      storage = open();
      await storage.init();
      const restored = storage.journal;
      assert.deepEqual((await restored.operation(requestId)).receipt, receipt);
      assert.equal(
        (await restored.sessionPermissionLock(session.id))?.maxPermissionMode,
        'read-only',
      );
      assert.equal(await restored.sessionPermissionMode(session.id), 'read-only');
      const isolation = await restored.sessionIsolation(session.id);
      assert.equal(isolation?.visibility, 'hidden');
      assert.equal(isolation?.ephemeral, true);
      assert.equal(isolation?.delegatedOwnerId, 'owner');
      assert.equal(
        restored.sessionCredentials.readCreatedSessionId('plugin', requestId),
        session.id,
      );
      assert.deepEqual((await restored.runtimeBindings()).mcpAccess, [
        ['test:source\0native', 'read'],
      ]);
      const pendingCreated = await restored.listPendingSessionCreated!();
      assert.deepEqual(pendingCreated, [
        {
          sessionId: session.id,
          agent: 'test',
          cwd: session.cwd,
          requestId,
          pierMcp: 'read',
          pluginData: { matterId: 'matter-1', role: 'member' },
        },
      ]);
      await restored.clearPendingSessionCreated!(requestId);
      assert.deepEqual(await restored.listPendingSessionCreated!(), []);
    });
  }
}
