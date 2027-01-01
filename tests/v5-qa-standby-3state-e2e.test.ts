import assert from 'node:assert/strict';
import test from 'node:test';
import { drivers, inputs, lab, rejects, until } from './helpers/v5-lab.ts';
import { createStandbyPlugin } from '../plugins/standby/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { configureChannel, duty } from './helpers/v5-duty.ts';

for (const driver of drivers) {
  for (const path of ['standby', 'matters'] as const) {
    test('QA-5.9 first handoff history ' + driver + ' ' + path, async (t) => {
      const l = await lab(t, driver);
      const boot = () =>
        l.boot(path === 'standby' ? [createStandbyPlugin()] : [createMattersPlugin()]);
      const a = await l.seed('初始会话', 'lead-a', 'lead-model');
      let h = await boot();
      const A = (await h.ids())(a);
      assert.deepEqual((await h.client.listSessionGroups()).groups, []);
      let B: string;
      let back: () => Promise<void>;
      if (path === 'standby') {
        await configureChannel(h, l, 'lead-a');
        await configureChannel(h, l, 'lead-b');
        const first = await h.standby.switchChannel({
          sessionId: A,
          agent: 'codex',
          provider: 'lead-b',
          model: 'lead-backup',
        });
        assert.equal(first.duty.originSessionId, A);
        assert.equal(first.duty.targetKind, 'session');
        B = first.newSessionId;
        back = async () => {
          const result = await h.standby.returnToOrigin({ dutyId: first.duty.id });
          assert.equal(result.newSessionId, A);
          assert.deepEqual((await h.standby.getStatus()).activeDuties, []);
        };
      } else {
        const matter = await h.lead('交接历史', A);
        const b = await l.seed('接任会话');
        B = (await h.ids())(b);
        const transfer = async (fromSessionId: string, toSessionId: string) => {
          await h.matters.handoverCoordinator(matter, {
            fromSessionId,
            toSessionId,
            notify: false,
          });
          assert.equal(
            (await h.client.send('matter:' + matter, '核验主管', crypto.randomUUID()))
              .resolvedSessionId,
            toSessionId,
          );
        };
        await transfer(A, B);
        back = () => transfer(B, A);
      }
      assert.notEqual(A, B);
      const { groups } = await h.client.listSessionGroups();
      assert.equal(groups.length, 1);
      const first = groups[0]!;
      assert.equal(first.activeSessionId, B);
      assert.equal(first.revision, 1);
      const history = (g: typeof first) =>
        g.handoffHistory.map(({ fromSessionId, toSessionId }) => [fromSessionId, toSessionId]);
      assert.deepEqual(history(first), [[A, B]]);
      assert.deepEqual(first.memberSessionIds, [A, B]);
      h = await boot();
      assert.deepEqual(await h.client.getSessionGroup(first.groupId), first);
      await back();
      const returned = await h.client.getSessionGroup(first.groupId);
      assert.equal(returned.activeSessionId, A);
      assert.equal(returned.revision, 2);
      assert.deepEqual(history(returned), [
        [A, B],
        [B, A],
      ]);
      assert.equal(returned.handoffHistory[0]!.id, first.handoffHistory[0]!.id);
      assert.deepEqual(returned.memberSessionIds, [A, B]);
      h = await boot();
      assert.deepEqual(await h.client.getSessionGroup(first.groupId), returned);
      assert.equal(
        (await h.client.send('group:' + first.groupId, '回切核验', crypto.randomUUID())).nativeId,
        a,
      );
      assert.equal((await h.client.list()).sessions.length, 2);
    });
  }
  test(
    'QA-5.9 first handoff history on automatic succession and recipe return ' + driver,
    async (t) => {
      const l = await lab(t, driver);
      const d = await duty(l);
      const { h, A } = d;
      await h.client.detachSessionGroupMember(d.group, d.B);
      assert.deepEqual((await h.client.listSessionGroups()).groups, []);
      d.exhaust('lead');
      const active = async () => (await h.standby.getStatus()).activeDuties[0];
      await until(async () => (await active())?.status === 'on_duty', 'automatic successor');
      const current = await active();
      assert.ok(current?.groupId);
      assert.equal(current.originSessionId, A);
      const B = current.standbySessionId;
      assert.notEqual(B, d.B);
      const g = await h.client.getSessionGroup(current.groupId);
      assert.deepEqual(g.memberSessionIds, [A, B]);
      assert.equal(g.activeSessionId, B);
      const history = (group: typeof g) =>
        group.handoffHistory.map((r) => [r.fromSessionId, r.toSessionId]);
      assert.deepEqual(history(g), [[A, B]]);
      d.advance(1800000);
      d.recover('lead', { kind: 'amount', unit: 'currency', limit: '0.35', used: '0.28' });
      await until(
        async () => (await active())?.status === 'origin_recovered',
        'fractional amount hits 20%',
      );
      assert.deepEqual((await h.standby.returnRecipe()).newSessionIds, [A]);
      const next = await l.boot(d.plugins(), d.clock);
      const restored = await next.client.getSessionGroup(g.groupId);
      assert.deepEqual(history(restored), [
        [A, B],
        [B, A],
      ]);
      assert.equal(restored.activeSessionId, A);
      assert.deepEqual((await next.standby.getStatus()).activeDuties, []);
      for (const target of ['matter:' + d.matter, 'group:' + g.groupId]) {
        const receipt = await next.client.send(target, '确认交接', crypto.randomUUID());
        assert.equal(receipt.resolvedSessionId, A);
        assert.equal(receipt.groupId, g.groupId);
      }
      await d.dispatch(next, A, d.primaryWorker);
    },
  );

  for (const role of ['lead', 'work'] as const) {
    test('QA-5.7/8 amount quota recovery ' + driver + ' ' + role, async (t) => {
      const l = await lab(t, driver);
      const d = await duty(l);
      d.exhaust(role);
      await d.scope(role === 'lead' ? 'lead_only' : 'worker_only');
      d.advance(1800000);
      const read = async () => {
        const state = await d.h.standby.getStatus();
        return role === 'lead' ? state.activeDuties[0] : state.activeWorkerStandby;
      };
      const threshold =
        role === 'lead'
          ? { limit: '250.00', remaining: '50.00' }
          : { limit: '250.00', used: '200.00' };
      for (const [index, amount] of [
        { remaining: '250' },
        { limit: '0', remaining: '250' },
        { limit: '-1', used: '0' },
        { limit: '250' },
        role === 'lead'
          ? { limit: '250.00', remaining: '47.50' }
          : { limit: '250.00', used: '202.50' },
        threshold,
      ].entries()) {
        d.advance(1);
        if (index > 0) d.exhaust(role);
        const count = d.source.reads();
        d.recover(role, { kind: 'amount', unit: 'currency', currency: 'USD', ...amount });
        await until(
          async () =>
            d.source.reads() > count &&
            (await read())?.updatedAt === new Date(d.clock()).toISOString(),
          'amount evaluation ' + index,
        );
        const current = await read();
        assert.equal(
          current?.status,
          amount === threshold ? 'origin_recovered' : 'on_duty',
          JSON.stringify(amount),
        );
      }
      const returned = await d.h.standby.returnRecipe();
      if (role === 'lead') assert.deepEqual(returned.newSessionIds, [d.A]);
      else assert.equal(returned.returnedWorker, true);
      assert.equal((await d.h.client.getSessionGroup(d.group)).activeSessionId, d.A);
    });
  }

  test(
    'QA-5.3/14 ' + driver + ' live switch recheck and explicit failed worker handover',
    async (t) => {
      const l = await lab(t, driver);
      const d = await duty(l);
      const { h, A, group } = d;
      const initial = await h.client.getSessionGroup(group);
      const { candidates } = await h.standby.listCandidates();
      const target = candidates.find((c) => c.provider === d.standbyLead.provider);
      assert.ok(target && target.trustDomain === 'internal');
      await d.provider(target.provider, 'external');
      const before = l.requests.length;
      await rejects(
        h.standby.switchChannel({ sessionId: A, candidateId: target.id }),
        403,
        'trust_domain_blocked',
      );
      assert.equal(l.requests.length, before);
      assert.deepEqual(await h.client.getSessionGroup(group), initial);
      assert.deepEqual((await h.standby.getStatus()).activeDuties, []);
      await d.provider(target.provider);

      const worker = await d.dispatch(h, A, d.primaryWorker);
      const previous = (await h.ids())(worker);
      const summary = '已完成校对批次 ' + crypto.randomUUID();
      await h.matters.updateMatterSessionIndex(previous, { summary });
      const marker = l.fail(429);
      await assert.rejects(h.client.send(previous, marker, crypto.randomUUID()));
      assert.ok(l.requests.some((input) => input.includes(marker)));
      const failed = await l.adapter.read(worker);
      assert.ok(failed.session.activity);
      assert.equal(failed.session.activity.state, 'failed');
      assert.equal((await h.standby.getStatus()).activeWorkerStandby, null);
      d.exhaust('work');
      await d.scope('worker_only', initial.handoffHistory);
      const { receipt } = await h.matters.dispatchMatterSession({
        matterId: d.matter,
        supervisorSessionId: A,
        mode: 'work',
        goal: '接续未完工作',
        text: '沿用已完成的校对进度',
        delegate: true,
        worktree: 'none',
        contextRefs: { sessionIds: [previous] },
      });
      assert.notEqual(receipt.nativeId, worker);
      const replacement = await l.adapter.read(receipt.nativeId);
      assert.equal(replacement.provider, d.standbyWorker.provider);
      assert.equal(replacement.replySelection?.model, d.standbyWorker.model);
      const ref = (await inputs(l, receipt.nativeId))[0]!
        .split('\n')
        .find((line) => line.startsWith('- sessionId=' + previous + ' | '));
      assert.ok(ref && ref.includes(' | note="'));
      const available = 160 - ref.indexOf(' | note="') - ' | note=""'.length;
      const note = summary.length > available ? summary.slice(0, available - 1) + '…' : summary;
      assert.ok(available >= 10 && ref.endsWith(' | note="' + note + '"'));
      assert.equal(
        (await h.matters.getMatter(d.matter)).members.find((m) => m.sessionId === previous)
          ?.summary,
        summary,
      );
      assert.deepEqual(await l.adapter.read(worker), failed);
      assert.deepEqual(await h.client.getSessionGroup(group), initial);
    },
  );

  for (const order of ['lead', 'work', 'simultaneous', 'pool'] as const) {
    test('QA-5.1–5/9/10 ' + driver + ' ' + order + ' exhaustion and live dispatch', async (t) => {
      const l = await lab(t, driver);
      const d = await duty(l, order === 'pool');
      const { h, A, B, dispatch, exhaust, scope } = d;
      const gate = l.hold();
      const old = await dispatch(h, A, d.primaryWorker, gate.marker);
      await until(() => l.requests.some((s) => s.includes(gate.marker)), 'initial native turn');
      if (order === 'simultaneous') {
        exhaust('lead');
        exhaust('work');
      } else if (order === 'pool') exhaust('pool');
      else {
        exhaust(order);
        const lead = order === 'lead';
        await scope(lead ? 'lead_only' : 'worker_only');
        await dispatch(h, lead ? B : A, lead ? d.primaryWorker : d.standbyWorker);
        exhaust(lead ? 'work' : 'lead');
      }
      await scope('both');
      assert.equal((await l.adapter.lookup(old)).activity?.state, 'running');
      await dispatch(h, B, d.standbyWorker);
      if (order === 'lead') {
        d.advance(1800000);
        d.recover('lead', 20);
        await until(
          async () => (await h.standby.getStatus()).activeDuties[0]?.status === 'origin_recovered',
          'lead recovered',
        );
        const back = await h.standby.returnRecipe();
        assert.deepEqual(back.newSessionIds, [A]);
        assert.equal(back.remainingWorkerActive, true);
        assert.equal((await h.client.getSessionGroup(d.group)).activeSessionId, A);
        await dispatch(h, A, d.standbyWorker);
      }
      if (order === 'work') {
        d.advance(1800000);
        d.recover('work', 20);
        await until(
          async () =>
            (await h.standby.getStatus()).activeWorkerStandby?.status === 'origin_recovered',
          'worker recovered',
        );
        const back = await h.standby.returnRecipe();
        assert.equal(back.returnedWorker, true);
        assert.deepEqual(back.returnedLeadDutyIds, []);
        await scope('lead_only');
        await dispatch(h, B, d.primaryWorker);
      }
      gate.release();
      const expected = order === 'lead' ? d.a : d.b;
      await until(
        async () => (await inputs(l, expected)).some((s) => s.includes(old)),
        'old worker callback',
      );
      for (const name of [d.a, d.b])
        assert.equal(
          (await inputs(l, name)).filter((s) => s.includes(old)).length,
          name === expected ? 1 : 0,
        );
    });
  }
  test(
    'QA-5.5/7/8/12/14/15 ' + driver + ' model scope, exact hysteresis and live trust',
    async (t) => {
      const l = await lab(t, driver);
      const d = await duty(l, true);
      const { h } = d;
      for (const status of ['disconnect', 429, 503] as const) {
        const marker = l.fail(status);
        await assert.rejects(h.client.send(d.A, marker, crypto.randomUUID()));
        assert.ok(l.requests.at(-1)?.includes(marker));
        assert.equal((await h.client.read(d.A)).session.activity.state, 'failed');
        assert.equal(h.quota.getActive('codex', d.primaryLead.provider), undefined);
        assert.deepEqual((await h.standby.getStatus()).activeDuties, []);
        assert.equal((await h.client.getSessionGroup(d.group)).activeSessionId, d.A);
      }
      await h.client.send(d.A, '正常响应', crypto.randomUUID());
      const expectedRevision = (await h.standby.getPolicy()).policy.revision;
      await rejects(
        h.standby.updatePolicy({
          expectedRevision,
          linkedRecipe: { primaryRecipeId: 'one', standbyRecipeId: 'one' },
        }),
        400,
        'standby_recipe_self_link',
      );
      for (const recipeLinks of [
        { a: 'b', b: 'a' },
        { a: 'b', b: 'c', c: 'a' },
      ] as Record<string, string>[])
        await rejects(
          h.standby.updatePolicy({ expectedRevision, recipeLinks }),
          409,
          'standby_recipe_cycle',
        );
      d.exhaust('lead');
      await d.scope('lead_only');
      await d.dispatch(h, d.B, d.primaryWorker);
      const status = async () => (await h.standby.getStatus()).activeDuties[0]!;
      d.advance(1800000 - 1);
      d.recover('lead', 20);
      await until(
        async () => Date.parse((await status()).updatedAt) === d.clock(),
        'hysteresis persisted',
      );
      assert.equal((await status()).status, 'on_duty');
      d.advance(1);
      for (const pct of [undefined, 19, 20]) {
        const count = d.source.reads();
        d.exhaust('lead');
        d.recover('lead', pct);
        await until(() => d.source.reads() > count, 'quota read at ' + pct);
        const expected = pct === 20 ? 'origin_recovered' : 'on_duty';
        await until(
          async () =>
            (await status()).status === expected &&
            Date.parse((await status()).updatedAt) === d.clock(),
          expected,
        );
      }
      assert.deepEqual((await h.standby.returnRecipe()).newSessionIds, [d.A]);
      d.advance(10000);
      const history = (await h.client.getSessionGroup(d.group)).handoffHistory;
      d.exhaust('work');
      await d.scope('worker_only', history);
      await d.provider('work-b', 'external');
      const before = l.requests.length;
      await rejects(d.dispatch(h, d.A, d.standbyWorker), 403, 'trust_domain_blocked');
      assert.equal(l.requests.length, before);
    },
  );
}
