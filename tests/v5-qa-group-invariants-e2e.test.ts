import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { lab, drivers, rejects, inputs, until } from './helpers/v5-lab.ts';

for (const driver of drivers)
  test(
    'QA-4.4/5/7/9/11/13/15 ' + driver + ' CAS, ABA, cold direct sends and release',
    async (t) => {
      const l = await lab(t, driver);
      const a = await l.seed('甲会话'),
        b = await l.seed('乙会话'),
        c = await l.seed('丙会话');
      let h = await l.spawnDaemon(['matters']);
      const id = await h.ids();
      const A = id(a),
        B = id(b),
        C = id(c);
      const matter = await h.lead('交接', A);
      async function invariant(active?: string) {
        const prefix = l.db ? 'qa5.pier_' : '';
        const sql =
          'SELECT g.group_id FROM ' +
          prefix +
          'session_groups g LEFT JOIN ' +
          prefix +
          'session_group_members m ON g.group_id=m.group_id GROUP BY g.group_id HAVING COUNT(m.session_id)<2 OR SUM(CASE WHEN m.session_id=g.active_session_id THEN 1 ELSE 0 END)<>1 UNION ALL SELECT session_id FROM ' +
          prefix +
          'session_group_members GROUP BY session_id HAVING COUNT(*)<>1';
        if (l.db) assert.deepEqual((await l.db.query(sql)).rows, []);
        else {
          const db = new DatabaseSync(join(l.stateDir, 'session-groups.sqlite'), {
            readOnly: true,
          });
          try {
            assert.deepEqual(db.prepare(sql).all(), []);
          } finally {
            db.close();
          }
        }
        if (active)
          assert.deepEqual(
            (await h.matters.getMatter(matter)).members
              .filter((m) => m.role === 'coordinator')
              .map((m) => m.sessionId),
            [active],
          );
      }
      const group = (
        await h.client.createSessionGroup({ mode: 'link', sourceSessionId: A, targetSessionId: B })
      ).group;
      const g = group.groupId;
      await invariant(A);
      const v = (await h.client.addSessionGroupMember(g, { mode: 'link', sessionId: C })).group
        .revision;
      await invariant(A);
      const other = new PierClient({ baseUrl: h.baseUrl, token: h.token });
      const change = async (toSessionId: string, expectedRevision: number) => {
        const r = await other.switchSessionGroup(g, { toSessionId, expectedRevision });
        await invariant(toSessionId);
        return r.group.revision;
      };
      const v2 = await change(B, v);
      const v3 = await change(A, v2);
      assert.equal(v3, v + 2);
      await rejects(
        h.client.switchSessionGroup(g, {
          toSessionId: C,
          expectedActiveSessionId: A,
          expectedRevision: v,
        }),
        409,
        'session_group_conflict',
      );
      await invariant(A);
      await rejects(
        h.client.detachSessionGroupMember(g, C, { expectedRevision: v }),
        409,
        'session_group_conflict',
      );
      await invariant(A);
      const race = await Promise.allSettled([
        h.client.switchSessionGroup(g, { toSessionId: B, expectedRevision: v3 }),
        other.switchSessionGroup(g, { toSessionId: C, expectedRevision: v3 }),
      ]);
      assert.deepEqual(race.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
      const failure = race.find((r) => r.status === 'rejected')!.reason;
      assert.ok(
        failure instanceof PierClientError &&
          failure.status === 409 &&
          failure.code === 'session_group_conflict',
        String(failure) + ' ' + JSON.stringify(failure),
      );
      const winner = (await other.getSessionGroup(g)).activeSessionId;
      await invariant(winner);
      if (winner !== B) await change(B, v3 + 1);
      for (const force of [false, true]) {
        for (const target of ['group:' + g, 'matter:' + matter, B, A]) {
          if (force) {
            assert.ok(h.daemon.child.kill('SIGKILL'));
            assert.equal((await h.daemon.stopGracefully()).signal, 'SIGKILL');
          }
          h = await l.spawnDaemon();
          const before = l.requests.length;
          const send = h.client.send(target, '冷启动 ' + randomUUID(), randomUUID());
          if (target === A) {
            await rejects(send, 409, 'session_group_inactive_member');
            for (const options of [
              { queueIfBusy: true },
              { sendNowIfBusy: true },
              { delivery: { mode: 'queue' } },
              { delivery: { mode: 'steer', turnId: randomUUID() } },
            ] as const) {
              await rejects(
                h.client.send(A, '非活跃防穿透', randomUUID(), options),
                409,
                'session_group_inactive_member',
              );
            }
            assert.deepEqual((await h.client.sessionQueue(A)).items, []);
            await assert.rejects(
              h.cli('send', A, '--text', '禁止向非活跃投递', '--request-id', randomUUID()),
              (error: unknown) => {
                assert.ok(error instanceof Error && 'stderr' in error);
                const details = JSON.parse(String(error.stderr).trim().split('\n').at(-1)!);
                assert.equal(details.status, 409);
                assert.equal(details.code, 'session_group_inactive_member');
                return true;
              },
            );
            const tools = await h.tools(C);
            try {
              const r = CallToolResultSchema.parse(
                await tools.callTool({
                  name: 'session_send',
                  arguments: {
                    sessionId: A,
                    fromSessionId: C,
                    replyMode: 'none',
                    requestId: randomUUID(),
                    text: '禁止向旧主投递',
                  },
                }),
              );
              assert.ok(r.isError, JSON.stringify(r.structuredContent));
              assert.partialDeepStrictEqual(r.structuredContent, {
                error: { httpStatus: 409, code: 'session_group_inactive_member' },
              });
            } finally {
              await tools.close();
            }
            assert.equal(l.requests.length, before);
          } else {
            const receipt = await send;
            assert.equal(receipt.nativeId, b);
            if (target !== B) {
              assert.equal(receipt.resolvedSessionId, B);
              assert.equal(receipt.groupId, g);
            }
            assert.equal(l.requests.length, before + 1);
          }
          await invariant(B);
        }
      }
      h = await l.spawnDaemon();
      assert.deepEqual(
        (await h.client.read(A)).messages.filter((m) => m.role === 'user').map((m) => m.text),
        ['甲会话'],
      );
      await invariant(B);
      const history = (await h.client.read(C)).messages;
      await h.client.detachSessionGroupMember(g, C);
      await invariant(B);
      assert.deepEqual((await h.client.read(C)).messages, history);
      await h.client.addSessionGroupMember(g, { mode: 'link', sessionId: C });
      await invariant(B);
      const next = await h.client.detachSessionGroupMember(g, B, { promoteSessionId: A });
      assert.equal(next.group?.activeSessionId, A);
      await invariant(A);
      await h.client.setSessionArchived(A, true);
      await invariant(C);
      assert.deepEqual((await h.client.listSessionGroups()).groups, []);
      assert.equal((await h.client.send(C, '独立', randomUUID())).nativeId, c);
    },
  );

for (const driver of drivers)
  test(
    'QA-4.13/14 ' + driver + ' reject unavailable promotion before archive and detach',
    async (t) => {
      const l = await lab(t, driver);
      const a = await l.seed('当前主控'),
        b = await l.seed('故障会话'),
        c = await l.seed('健康会话');
      const h = await l.boot([createMattersPlugin()]);
      const id = await h.ids();
      const A = id(a),
        B = id(b),
        C = id(c);
      const matter = await h.lead('保护主控', A);
      const marker = l.fail(503);
      await assert.rejects(h.client.send(B, marker, randomUUID()));
      assert.equal(l.requests.at(-1), marker);
      assert.equal((await h.client.read(B)).session.activity.state, 'failed');
      const { group } = await h.client.createSessionGroup({
        mode: 'link',
        sourceSessionId: A,
        targetSessionId: B,
      });
      const g = group.groupId;
      await rejects(h.client.detachSessionGroupMember(g, A), 409, 'session_group_promote_required');
      await rejects(h.client.setSessionArchived(A, true), 409, 'session_group_promote_required');
      assert.deepEqual(await h.client.getSessionGroup(g), group);
      assert.ok(!(await h.client.read(A)).session.archived);
      const added = (await h.client.addSessionGroupMember(g, { mode: 'link', sessionId: C })).group;
      await rejects(
        h.client.detachSessionGroupMember(g, A, { promoteSessionId: B }),
        409,
        'session_group_promote_required',
      );
      assert.deepEqual(await h.client.getSessionGroup(g), added);
      await h.client.setSessionArchived(A, true);
      assert.equal((await h.client.getSessionGroup(g)).activeSessionId, C);
      assert.deepEqual(
        (await h.matters.getMatter(matter)).members
          .filter((m) => m.role === 'coordinator')
          .map((m) => m.sessionId),
        [C],
      );
    },
  );

for (const driver of drivers)
  test('QA-4.7/9 ' + driver + ' restart with pending queue, old member locked', async (t) => {
    const l = await lab(t, driver);
    const a = await l.seed('旧主控'),
      b = await l.seed('新主控');
    const h = await l.boot([createMattersPlugin()]);
    const id = await h.ids();
    const A = id(a),
      B = id(b);
    const matter = await h.lead('重启排队', A);
    const { group } = await h.client.createSessionGroup({
      mode: 'link',
      sourceSessionId: A,
      targetSessionId: B,
    });
    const gate = l.hold();
    try {
      await h.client.send(A, gate.marker, randomUUID());
      await until(() => l.requests.some((t) => t.includes(gate.marker)), 'busy');
      const queued = await h.client.send('matter:' + matter, 'after-restart', randomUUID(), {
        queueIfBusy: true,
      });
      const direct = await h.client.send(A, 'old-target', randomUUID(), { queueIfBusy: true });
      assert.ok(queued.queuedId && direct.queuedId);
      const { client } = await l.spawnDaemon(['matters']);
      await client.switchSessionGroup(group.groupId, {
        expectedRevision: group.revision,
        toSessionId: B,
      });
      await rejects(
        client.sendQueuedMessageNow(A, direct.queuedId),
        409,
        'session_group_inactive_member',
      );
      await until(
        async () => (await inputs(l, b)).some((x) => x.startsWith('after-restart')),
        'post-restart delivery',
      );
      gate.release();
      await until(
        async () => !(await client.sessionQueue(A)).items.length,
        'post-restart queue complete',
      );
      assert.equal((await inputs(l, b)).filter((x) => x.startsWith('after-restart')).length, 1);
      assert.equal((await inputs(l, a)).length, 2);
      assert.ok(!l.requests.some((x) => x.startsWith('old-target')));
    } finally {
      gate.release();
    }
  });
