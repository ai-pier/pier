import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Receipt } from '../packages/core/src/index.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import {
  drivers,
  lab,
  worker,
  inputs,
  rejects,
  until,
  type Hub,
  type Lab,
} from './helpers/v5-lab.ts';

async function pair(l: Lab, h: Hub, label: string, parentId?: string) {
  const old = await l.seed(label + ' 甲'),
    next = await l.seed(label + ' 乙');
  const id = await h.ids();
  const A = id(old),
    B = id(next);
  const matter = await h.lead(label, A, parentId);
  const group = (
    await h.client.createSessionGroup({ mode: 'link', sourceSessionId: A, targetSessionId: B })
  ).group;
  return {
    A,
    B,
    old,
    next,
    matter,
    g: group.groupId,
    change: () =>
      h.client.switchSessionGroup(group.groupId, {
        toSessionId: B,
        expectedRevision: group.revision,
      }),
  };
}

test('QA-1.3/4/18 logical HTTP, stdio, CLI, mentions and closed invalid targets', async (t) => {
  const l = await lab(t);
  const memberToken = randomUUID();
  const h = await l.boot([createMattersPlugin()], Date.now, {
    resolvePrincipal(req) {
      if (req.headers.authorization === 'Bearer ' + memberToken)
        return { id: 'visitor', role: 'user' };
      return undefined;
    },
  });
  const g = await pair(l, h, '值班');
  const sender = await l.seed('发送方');
  const from = (await h.ids())(sender);
  const { client } = h;
  await g.change();
  const tools = await h.tools(from);
  try {
    for (const target of ['matter:' + g.matter, 'group:' + g.g]) {
      function check(r: Receipt) {
        assert.equal(r.resolvedSessionId, g.B);
        assert.equal(r.groupId, g.g);
        assert.equal(r.logicalTarget, target);
      }
      check(await client.send(target, 'HTTP ' + target, randomUUID()));
      const requestId = randomUUID();
      const result = CallToolResultSchema.parse(
        await tools.callTool({
          name: 'session_send',
          arguments: {
            sessionId: target,
            fromSessionId: from,
            replyMode: 'none',
            requestId,
            text: 'stdio ' + requestId,
          },
        }),
      );
      assert.ok(!result.isError, JSON.stringify(result.structuredContent));
      check(result.structuredContent!.receipt as Receipt);
      const cli = await h.cli(
        'send',
        target,
        '--text',
        'CLI ' + target,
        '--request-id',
        randomUUID(),
      );
      check(JSON.parse(cli.stdout));
      const mentioned = await h.cli(
        'send',
        from,
        '--mention',
        target + (target.startsWith('matter:') ? ':summary' : ':reference'),
        '--text',
        '@值班 请核对',
        '--request-id',
        randomUUID(),
      );
      assert.equal(JSON.parse(mentioned.stdout).nativeId, sender);
      assert.ok((await inputs(l, sender)).at(-1)?.includes(g.B));
    }
    const recipient = await l.seed('正文接收者');
    const receiver = (await h.ids())(recipient);
    const text = '@值班 请复核 12:30，保留普通冒号 group:正文';
    const withRefs = CallToolResultSchema.parse(
      await tools.callTool({
        name: 'session_send',
        arguments: {
          sessionId: receiver,
          fromSessionId: from,
          text,
          replyMode: 'none',
          requestId: randomUUID(),
          mentions: [
            { sessionId: 'matter:' + g.matter, mode: 'summary' },
            { sessionId: 'group:' + g.g, mode: 'reference' },
            { sessionId: g.B, mode: 'reference' },
            { sessionId: receiver, mode: 'reference' },
          ],
        },
      }),
    );
    assert.ok(!withRefs.isError, JSON.stringify(withRefs.structuredContent));
    assert.equal((withRefs.structuredContent!.receipt as Receipt).nativeId, recipient);
    const received = (await inputs(l, recipient)).at(-1)!;
    assert.ok(received.includes(text));
    const references = received.split('\n').filter((line) => line.startsWith('- @'));
    assert.equal(references.length, 1);
    assert.ok(references[0]!.includes('id=' + g.B) && references[0]!.includes('summary='));
    assert.ok(!received.includes(g.A));
    assert.equal((await inputs(l, g.next)).length, 7);
    assert.equal((await inputs(l, g.old)).length, 1);
    const archived = await h.matters.createMatter({ title: '归档' });
    await h.matters.updateMatter(archived.id, { status: 'archived' });
    const before = l.requests.length;
    await rejects(
      client.send('matter:' + archived.id, '拒收', randomUUID()),
      404,
      'matter_not_found',
    );
    await rejects(
      client.send('group:missing', '拒收', randomUUID()),
      404,
      'session_group_not_found',
    );
    await rejects(
      client.send('unknown:target', '拒收', randomUUID()),
      404,
      'logical_target_not_found',
    );
    for (const invalid of ['group:', 'matter::bad', 'Group::wrong'])
      await assert.rejects(client.send(invalid, '拒收', randomUUID()), { status: 400 });
    const res = await fetch(
      h.baseUrl + '/api/sessions/' + encodeURIComponent('group:' + g.g) + '/messages',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '无权', requestId: randomUUID() }),
      },
    );
    assert.equal(res.status, 401);
    const outsider = new PierClient({ baseUrl: h.baseUrl, token: memberToken });
    for (const target of ['group:' + g.g, 'matter:' + g.matter]) {
      await rejects(outsider.send(target, '无授权', randomUUID()), 403, 'session_access_denied');
    }
    await h.matters.assignSessionMatter(g.matter, {
      sessionId: from,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await rejects(
      client.send('matter:' + g.matter, '拒收', randomUUID()),
      409,
      'ambiguous_coordinator',
    );
    assert.equal(l.requests.length, before);
  } finally {
    await tools.close();
  }
});

test('QA-1.12/13 pending callback follows handover while old supervisor is busy', async (t) => {
  const l = await lab(t);
  const h = await l.boot([createMattersPlugin({ coalesceMs: 20 })]);
  const s = await pair(l, h, '调度');
  const work = l.hold(),
    busy = l.hold();
  const child = await worker(h, s.matter, s.A, work.marker);
  await h.client.send(s.A, busy.marker, randomUUID(), { actor: 'agent' });
  await until(() => l.requests.some((p) => p.includes(busy.marker)), 'busy supervisor');
  work.release();
  await until(
    async () =>
      (await h.matters.listDelegations({ childSessionId: child }))[0]?.status === 'reviewing',
    'pending callback',
  );
  await s.change();
  busy.release();
  await until(
    async () =>
      (await l.adapter.lookup(s.next)).activity?.state === 'idle' &&
      (await inputs(l, s.next)).some((x) => x.includes(child)),
    'callback after pending handover',
  );
  await until(
    async () => (await l.adapter.lookup(s.old)).activity?.state === 'idle',
    'retiring lead idle',
  );
  assert.equal((await inputs(l, s.next)).filter((x) => x.includes(child)).length, 1);
  assert.equal((await inputs(l, s.old)).filter((x) => x.includes(child)).length, 0);
});

test('QA-1.1/2/8/9/10/12/14 W → GS → GP → Captain decision and reverse dispatch', async (t) => {
  const l = await lab(t);
  const h = await l.boot([createMattersPlugin({ coalesceMs: 20 }), createCaptainPlugin()]);
  const p = await pair(l, h, '父事项');
  const s = await pair(l, h, '子事项', p.matter);
  const { client } = h;
  const post = <T>(path: string, body: unknown, sessionId?: string) =>
    client.requestJson<T>(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(sessionId ? { 'x-pier-mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  const { captain: k } = await post<{ captain: { id: string; sessionId: string } }>(
    '/api/plugins/captain/captains/start',
    { name: '值班船长', cwd: l.projectDir, agent: 'codex' },
  );
  const gate = l.hold();
  const child = await worker(h, s.matter, s.A, gate.marker);
  await until(() => l.requests.some((x) => x.includes(gate.marker)), 'W running');
  await post('/api/plugins/captain/captains/' + k.id + '/messages', {
    text: '分派核验任务',
    requestId: randomUUID(),
  });
  const evidence = await client.requestJson<{
    candidates: { activeCoordinatorSessionId: string }[];
  }>('/api/matters/routing-evidence?matterIds=' + p.matter);
  assert.equal(evidence.candidates[0]?.activeCoordinatorSessionId, p.A);
  await p.change();
  await s.change();
  const route = await post<{ state: string; receipt: { targetSessionId: string } }>(
    '/api/agent/tools/captain_route',
    { action: 'dispatch_existing', matterId: p.matter, itemKey: 'verify', intent: '分派核验任务' },
    k.sessionId,
  );
  assert.equal(route.state, 'delivered');
  assert.equal(route.receipt.targetSessionId, p.B);
  gate.release();
  await until(
    async () =>
      (await l.adapter.lookup(s.next)).activity?.state === 'idle' &&
      (await inputs(l, s.next)).some((x) => x.includes(child)),
    'W callback',
  );
  const delegation = (await h.matters.listDelegations({ childSessionId: child }))[0]!;
  assert.equal(delegation.supervisorSessionId, s.B);
  await h.matters.updateDelegation(delegation.id, { status: 'completed' });
  const send = (target: string, fromSessionId: string, text: string) =>
    client.send(target, text, randomUUID(), { actor: 'agent', fromSessionId, replyMode: 'none' });
  const down = await send('group:' + s.g, p.B, '转达核验');
  assert.equal(down.resolvedSessionId, s.B);
  assert.equal((await send(child, s.B, '回复确认')).nativeId, child.split('.').at(-1));
  assert.ok((await inputs(l, child.split('.').at(-1)!)).at(-1)?.includes('回复确认'));
  l.reply('请拍板是否立即切换晚间任务？\n- 方案 A：今晚切换\n- 方案 B：明天切换');
  const up = await send('matter:' + p.matter, s.B, '请示父事项');
  assert.equal(up.resolvedSessionId, p.B);
  const kNative = k.sessionId.split('.').at(-1)!;
  await until(
    async () =>
      (await inputs(l, kNative)).some(
        (x) => x.includes('<pier-captain-watch-events') && x.includes(p.B),
      ),
    'K watch wakeup',
  );
  const created = await post<{ item: { itemId: string; version: number } }>(
    '/api/agent/tools/captain_inbox_create',
    {
      question: '请拍板是否立即切换晚间任务？',
      sessionId: p.B,
      matterId: p.matter,
      whyNeedsUser: '父事项主控需要拍板切换时间窗口。',
      options: [
        { id: 'a', label: '方案 A：今晚切换', recommended: true },
        { id: 'b', label: '方案 B：明天切换' },
      ],
    },
    k.sessionId,
  );
  const path = '/api/plugins/captain/inbox';
  const list = async () =>
    (
      await client.requestJson<{ items: { id: string; version: number; sourceTurnId: string }[] }>(
        path + '?captainId=' + k.id + '&matterId=' + p.matter,
      )
    ).items;
  await until(async () => (await list()).some((x) => x.id === created.item.itemId), 'K decision');
  const cards = (await list()).filter((x) => x.id === created.item.itemId);
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  l.reply('已处理');
  const version = { itemId: card.id, expectedVersion: card.version };
  const handoff = () =>
    post(
      '/api/agent/tools/captain_inbox_handoff',
      {
        ...version,
        target: 'matter',
        targetMatterId: s.matter,
        requestId: randomUUID(),
        note: '按方案 A 核验',
      },
      k.sessionId,
    );
  const reply = () =>
    post(path + '/' + card.id + '/reply', {
      expectedVersion: card.version,
      requestId: randomUUID(),
      text: '执行方案 A',
    });
  const n = l.requests.length;
  const race = await Promise.allSettled([handoff(), reply()]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(race));
  const loser = race.find((r) => r.status === 'rejected')!.reason;
  assert.ok(loser instanceof PierClientError && loser.status === 409, JSON.stringify(loser));
  await until(() => l.requests.length > n, 'inbox native receipt ' + JSON.stringify(race));
  assert.equal(l.requests.length, n + 1);
  assert.equal(
    (await inputs(l, s.next)).filter((x) => x.includes('<pier-matter-events') && x.includes(child))
      .length,
    1,
  );
  for (const old of [s.old, p.old]) assert.equal((await inputs(l, old)).length, 1);
});

for (const driver of drivers)
  test(
    'QA-1.16 FIFO logical busy queue and physical send-now guard after switch ' + driver,
    async (t) => {
      const l = await lab(t, driver);
      const h = await l.boot([createMattersPlugin()]);
      const g = await pair(l, h, '排队');
      const { client } = h;
      const controller = new AbortController();
      const stream = await fetch(h.baseUrl + '/api/events', {
        headers: { authorization: 'Bearer ' + h.token, accept: 'text/event-stream' },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      });
      assert.equal(stream.status, 200);
      assert.match(stream.headers.get('content-type')!, /text\/event-stream/);
      const gate = l.hold();
      try {
        await client.send(g.A, gate.marker, randomUUID());
        await until(() => l.requests.some((x) => x.includes(gate.marker)), 'busy receiver');
        const ids: string[] = [];
        for (const [i, target] of ['group:' + g.g, 'matter:' + g.matter, g.A].entries()) {
          const requestId = randomUUID();
          const receipt = await client.send(target, 'fifo-' + i, requestId, { queueIfBusy: true });
          assert.ok(receipt.queued && receipt.queuedId);
          ids.push(receipt.queuedId);
        }
        await g.change();
        const reader = stream.body!.getReader();
        let events = '';
        while (!events.includes('session_group.updated')) {
          const chunk = await reader.read();
          assert.ok(!chunk.done);
          events += new TextDecoder().decode(chunk.value);
        }
        await rejects(
          client.sendQueuedMessageNow(g.A, ids[2]!),
          409,
          'session_group_inactive_member',
        );
        await until(
          async () => (await inputs(l, g.next)).some((x) => x.startsWith('fifo-1')),
          'FIFO while old member still running',
        );
        gate.release();
        await until(async () => !(await client.sessionQueue(g.A)).items.length, 'queue drained');
        const store = h.storage.journal.sessionQueue;
        assert.ok(store);
        for (const [index, id] of ids.entries()) {
          const row = await store.findById(g.A, id);
          assert.ok(row);
          if (index === 2) {
            assert.equal(row.status, 'failed');
            assert.equal(row.errorCode, 'session_group_inactive_member');
          } else {
            assert.equal(row.status, 'delivered');
            assert.equal(row.payload.receipt?.resolvedSessionId, g.B);
            assert.equal(row.payload.receipt?.groupId, g.g);
          }
        }
        assert.deepEqual(
          (await inputs(l, g.next))
            .filter((s) => s.startsWith('fifo-'))
            .map((s) => s.split('\n')[0]),
          ['fifo-0', 'fifo-1'],
        );
        assert.deepEqual(
          (await inputs(l, g.old)).filter((s) => s.startsWith('fifo-')),
          [],
        );
      } finally {
        gate.release();
        controller.abort();
      }
    },
  );

for (const driver of drivers)
  test(
    'QA-1.13 native supervisor accepted callback before handover, acknowledgement outstanding ' +
      driver,
    async (t) => {
      const l = await lab(t, driver);
      const h = await l.boot([createMattersPlugin({ coalesceMs: 20 })]);
      const s = await pair(l, h, '回执');
      const ack = l.hold('<pier-matter-events');
      const child = await worker(h, s.matter, s.A, '校对');
      const events = () =>
        l.requests.filter((x) => x.includes('<pier-matter-events') && x.includes(child));
      await until(() => events().length === 1, 'native acceptance before ACK');
      assert.equal((await l.adapter.lookup(s.old)).activity?.state, 'running');
      const current = async () => (await h.matters.listDelegations({ childSessionId: child }))[0]!;
      try {
        await s.change();
        const transferred = await current();
        assert.equal(transferred.supervisorSessionId, s.B);
        assert.equal(
          transferred.pendingCallback,
          false,
          'must not replay an already accepted callback',
        );
      } finally {
        ack.release();
      }
      await until(
        async () => (await l.adapter.lookup(s.old)).activity?.state === 'idle',
        'old supervisor finishes',
      );
      await h.matters.updateDelegation((await current()).id, { status: 'completed' });
      assert.equal(events().length, 1);
      assert.equal((await inputs(l, s.next)).length, 1);
    },
  );
