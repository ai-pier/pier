import assert from 'node:assert/strict';
import test from 'node:test';
import { drivers, inputs, lab, rejects, until } from './helpers/v5-lab.ts';
import { duty } from './helpers/v5-duty.ts';

for (const driver of drivers) {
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
