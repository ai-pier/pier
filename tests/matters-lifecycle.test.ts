import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { callbackFixture } from '../plugins/matters/test/callback-contract.ts';
import { callback } from '../plugins/matters/src/callback-state.ts';
import {
  Grouping,
  MattersStore,
  PostgresMattersStore,
  parseMatterCallbackEnvelope,
} from '../plugins/matters/src/index.ts';
import type { Message, TurnSummary } from '../packages/core/src/index.ts';
import { makeDirectPluginDb } from './helpers/plugin-db.ts';

for (const backend of ['SQLite', 'PGlite']) {
  test(backend + ' human input, recovery and callback regressions', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-review-'));
    const pg = backend === 'PGlite' ? new PGlite() : undefined;
    const db = pg && makeDirectPluginDb(pg, 'public');
    t.after(async () => {
      await pg?.close();
      await rm(dir, { recursive: true, force: true });
    });
    const open = async () => {
      if (!db) return new MattersStore(dir);
      const store = new PostgresMattersStore(db);
      await store.init();
      return store;
    };
    async function setup(ctx: typeof t) {
      const f = await callbackFixture(ctx, open);
      const sessionId = randomUUID();
      const id = await f.add(sessionId);
      const input = { sessionId, requestId: randomUUID() };
      const messages: Message[] = [{ id: 'a', role: 'assistant', turnId: 'old', text: 'Old' }];
      const turns: TurnSummary[] = [{ id: 'old', status: 'completed' }];
      const read = f.host.readSession!;
      f.host.readSession = async (id) => ({ ...(await read(id)), messages, turns });
      await f.engine.flushSupervisor('parent');
      const delivery = callback(await f.get(id)).delivery;
      await f.engine.handleHumanSendLifecycle({
        ...input,
        phase: 'dispatching',
        textPreview: 'new',
      });
      const reply = (status: TurnSummary['status']) => {
        turns.push({ id: 'new', status });
        messages.push({
          role: 'user',
          id: 'u',
          sourceMessageId: input.requestId,
          turnId: 'new',
          text: 'new',
        });
        if (status === 'completed')
          messages.push({ role: 'assistant', id: 'b', turnId: 'new', text: 'result' });
      };
      return {
        ...f,
        id,
        input,
        delivery,
        reply,
        messages,
        turns,
        current: () => f.get(id),
        inputs: () => f.store.listDelegationInputs(id),
      };
    }

    for (const [queued, status] of [
      [false, 'completed'],
      [true, 'completed'],
      [true, 'failed'],
      [true, 'interrupted'],
    ] as const) {
      const kind = queued ? 'queued' : 'no-turn';
      await t.test(kind + ' receipt matches requestId on ' + status, async (ctx) => {
        const f = await setup(ctx);
        await f.event(f.engine, 'turn.completed', 'old', f.input.sessionId);
        await f.engine.handleHumanSendLifecycle({
          ...f.input,
          phase: 'delivered',
          receipt: {
            nativeId: f.input.sessionId,
            ...(queued && { queuedId: 'q', turnId: 'old' }),
          },
        });
        assert.equal((await f.current()).status, 'active');
        assert.equal((await f.inputs())[0].state, 'delivered');
        f.reply(status);
        await f.event(
          f.engine,
          ('turn.' + status) as 'turn.completed' | 'turn.failed' | 'turn.interrupted',
          'new',
          f.input.sessionId,
        );
        assert.equal((await f.current()).status, 'reviewing');
        assert.deepEqual(await f.inputs(), []);
        await f.store.updateDelegation(f.id, { status: 'completed' });
      });
    }
    await t.test('unidentified turns require a committed answer after this input', async (ctx) => {
      const f = await setup(ctx);
      f.turns.length = 0;
      f.messages[0].turnId = undefined;
      await f.event(f.engine, 'turn.completed', undefined, f.input.sessionId);
      f.messages.push(
        { role: 'user', id: 'u', sourceMessageId: f.input.requestId, text: 'new' },
        { role: 'assistant', id: 'b', text: 'draft', provisional: true },
      );
      await f.engine.handleHumanSendLifecycle({
        ...f.input,
        phase: 'delivered',
        receipt: { nativeId: f.input.sessionId },
      });
      assert.equal((await f.current()).status, 'active');
      f.messages.push({ role: 'assistant', id: 'c', text: 'result' });
      await f.event(f.engine, 'turn.completed', undefined, f.input.sessionId);
      assert.equal((await f.current()).status, 'reviewing');
      assert.deepEqual(await f.inputs(), []);
      await f.store.updateDelegation(f.id, { status: 'completed' });
    });
    for (const recovery of ['direct', 'failed', 'completed'] as const) {
      await t.test('human send outcome ' + recovery, async (ctx) => {
        const f = await setup(ctx);
        let engine = f.engine;
        if (recovery === 'direct') {
          await engine.handleHumanSendLifecycle({
            ...f.input,
            phase: 'failed',
            code: 'send_failed',
          });
        } else {
          engine.close();
          engine = (await f.second()).engine;
          await engine.recoverCallbacks();
          assert.equal((await f.inputs())[0].state, 'dispatching');
          f.host.readOperation = async () => ({ ...f.input, state: 'unknown' });
          await engine.recoverCallbacks();
          assert.equal((await f.inputs())[0].state, 'unknown');
          f.host.readOperation = async (requestId) => ({
            ...f.input,
            requestId,
            state: recovery,
            receipt:
              recovery === 'completed' ? { nativeId: f.input.sessionId, turnId: 'new' } : undefined,
          });
          if (recovery === 'completed') f.reply('completed');
          await engine.recoverCallbacks();
          await engine.recoverCallbacks();
        }
        const current = await f.current();
        assert.equal(current.status, 'reviewing');
        if (recovery === 'completed') {
          assert.equal(current.inputRev, 2);
          assert.equal(current.autoRounds, 2);
          assert.deepEqual(await f.inputs(), []);
          await f.store.updateDelegation(f.id, { status: 'completed' });
        } else {
          assert.ok(f.delivery);
          assert.deepEqual(callback(current).delivery, f.delivery);
          await engine.flushSupervisor('parent');
          assert.equal(f.calls.length, 1);
          await f.event(engine, 'turn.completed', 'review', 'parent');
          assert.equal(await f.status(f.id), 'completed');
        }
      });
    }
    await t.test(
      'coalesced final replies fit the remote limit and keep each digest',
      async (ctx) => {
        const f = await callbackFixture(ctx, open);
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push(await f.add('batch-' + i));
        const read = f.host.readSession!;
        f.host.readSession = async (id) => ({
          ...(await read(id)),
          messages: [
            { id: 'u', role: 'user', text: 'task' },
            { id: 'r', role: 'assistant', text: 'digest-' + id + 'x'.repeat(25000) },
          ],
        });
        await f.engine.flushSupervisor('parent');
        const text = f.calls[0].text;
        assert.ok(text.length < 64000, String(text.length));
        assert.equal(parseMatterCallbackEnvelope(text).items.length, 3);
        for (const [i, id] of ids.entries()) {
          assert.ok(text.includes('delegationId=' + id));
          assert.ok(
            text
              .split('\n')
              .some(
                (line) => line.includes('delegationId=' + id) && line.includes('digest-batch-' + i),
              ),
          );
        }
      },
    );
    await t.test(
      'recovery retires expired empty intake but preserves unknown delivery',
      async (ctx) => {
        const f = await callbackFixture(ctx, open);
        await f.store.updateExperimentalSettings({ enabled: true, autoGroupEnabled: true });
        const grouping = new Grouping(f.store, f.host as ConstructorParameters<typeof Grouping>[1]);
        ctx.after(() => grouping.close());
        const missing = randomUUID();
        const unknown = randomUUID();
        const failed = randomUUID();
        const fresh = randomUUID();
        for (const id of [missing, unknown, failed]) await f.store.startIntake(id, dir);
        f.host.readOperation = async (requestId) => {
          if (requestId === unknown) return { requestId, sessionId: '', state: 'unknown' };
          if (requestId === failed)
            return {
              requestId,
              sessionId: '',
              state: 'failed',
              error: { code: 'delivery_unknown', message: 'unknown', status: 502 },
            };
        };
        ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 86_400_000 });
        await f.store.startIntake(fresh, dir);
        await grouping.recover();
        assert.deepEqual(
          new Set((await f.store.listPendingIntakes()).map((i) => i.requestId)),
          new Set([unknown, failed, fresh]),
        );
      },
    );
    await t.test(
      'turnStatus=failed receipt without turnId does not stall reviewing',
      async (ctx) => {
        const f = await setup(ctx);
        await f.engine.handleHumanSendLifecycle({
          ...f.input,
          phase: 'delivered',
          receipt: { nativeId: f.input.sessionId, turnStatus: 'failed' },
        });
        assert.equal((await f.store.listDelegationInputs(f.id)).length, 0);
        assert.equal(await f.status(f.id), 'reviewing');
      },
    );
    await t.test(
      'failed human send settles reviewing when supervisor finished during dispatching',
      async (ctx) => {
        const f = await setup(ctx);
        const read = f.host.readSession!;
        const parentTurn = f.delivery?.turnId;
        f.host.readSession = async (id, turns) =>
          id === 'parent'
            ? {
                ...(await read(id, turns)),
                session: {
                  ...(await read(id, turns)).session,
                  activity: { state: 'idle' },
                },
                turns: parentTurn ? [{ id: parentTurn, status: 'completed' }] : [],
                messages: [
                  { id: 's-u', role: 'user', turnId: parentTurn, text: 'callback' },
                  { id: 's-a', role: 'assistant', turnId: parentTurn, text: 'accepted' },
                ],
              }
            : read(id, turns);
        await f.engine.handleHumanSendLifecycle({
          ...f.input,
          phase: 'failed',
          code: 'send_failed',
        });
        assert.equal(await f.status(f.id), 'completed');
      },
    );
    await t.test(
      'recovery marks unknown operation as unknown and PATCH resume rejects active escalation claim',
      async (ctx) => {
        const f = await setup(ctx);
        f.host.readOperation = async (requestId) =>
          requestId === f.input.requestId
            ? { requestId, sessionId: f.input.sessionId, state: 'unknown' }
            : undefined;
        await f.engine.recoverCallbacks();
        assert.equal((await f.store.listDelegationInputs(f.id))[0]?.state, 'unknown');
        await f.store.updateDelegation(f.id, {
          status: 'needs-human',
          escalation: {
            reason: 'need decision',
            options: ['A'],
            raisedBy: 'system',
            raisedAt: new Date().toISOString(),
          },
        });
        const escalated = await f.get(f.id);
        await f.store.claimEscalationResolution(f.id, {
          requestId: randomUUID(),
          escalationRevision: escalated.escalationRevision,
          target: 'child',
          optionIndex: 0,
        });
        await assert.rejects(
          async () => await f.store.updateDelegation(f.id, { status: 'active' }),
          {
            code: 'escalation_resolve_in_progress',
          },
        );
        await assert.rejects(
          async () => await f.store.updateDelegation(f.id, { status: 'paused-by-human' }),
          {
            code: 'escalation_resolve_in_progress',
          },
        );
      },
    );
  });
}
