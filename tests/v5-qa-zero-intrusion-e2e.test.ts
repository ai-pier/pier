import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { lstat, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { createStandbyPlugin } from '../plugins/standby/src/index.ts';
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { inputs, lab, until, worker } from './helpers/v5-lab.ts';

async function tree(root: string) {
  const result = [];
  for (const path of (await readdir(root, { recursive: true })).sort()) {
    const file = join(root, path);
    const st = await lstat(file, { bigint: true });
    const digest = st.isSymbolicLink()
      ? await readlink(file)
      : st.isFile()
        ? createHash('sha256')
            .update(await readFile(file))
            .digest('hex')
        : null;
    result.push([path, st.mode, st.size, st.mtimeNs, digest]);
  }
  return result;
}

test('QA-2.1/2/3/4/7/8 native UTF-8 bytes, compact stdio tools and profile preservation', async (t) => {
  const l = await lab(t);
  const a = await l.seed('文档会话'),
    b = await l.seed('初始会话'),
    c = await l.seed('备用会话');
  let h = await l.spawnDaemon([]);
  const id = await h.ids();
  const A = id(a),
    B = id(b),
    C = id(c);
  async function send() {
    for (const text of ['多轮复核 🧭 e\u0301\n第二行', '<code>原文</code>\t核对']) {
      const before = l.requests.length;
      await h.client.send(A, text, randomUUID());
      assert.equal(l.requests.length, before + 1);
      assert.deepEqual(Buffer.from((await inputs(l, a)).at(-1)!), Buffer.from(text));
      assert.deepEqual(Buffer.from(l.requests.at(-1)!), Buffer.from(text));
    }
  }
  await send();
  h = await l.spawnDaemon(['matters', 'standby', 'captain']);
  await send();
  const matter = await h.lead('目录', B);
  for (const [sessionId, limit] of [
    [B, 15360],
    [A, 8192],
  ] as const) {
    const tool = await h.tools(sessionId);
    try {
      const { tools } = await tool.listTools();
      if (sessionId === B) assert.equal(tools.length, 20);
      else assert.ok(tools.length > 0 && !tools.some((x) => x.name === 'matter_dispatch'));
      const bytes = Buffer.byteLength(JSON.stringify(tools));
      t.diagnostic(tools.length + ' tools, ' + bytes + ' B');
      assert.ok(bytes <= limit);
    } finally {
      await tool.close();
    }
  }
  await h.matters.assignSessionMatter(matter, {
    sessionId: A,
    role: 'member',
    contextMode: 'organize',
  });
  await send();
  const roots = ['.codex', '.claude', '.gemini', '../records'].map((d) => join(l.homeDir, d));
  for (const root of roots.slice(1, 3)) {
    await writeFile(join(root, 'settings.json'), '{}');
    await writeFile(join(root, 'history.jsonl'), '{"text":"独立会话"}\n');
  }
  const events: string[] = [];
  const watchers = roots.map((root) =>
    watch(root, { recursive: true }, (type, name) => events.push(type + ' ' + name)),
  );
  try {
    const original = await Promise.all(roots.map(tree));
    const g = (
      await h.client.createSessionGroup({ mode: 'link', sourceSessionId: B, targetSessionId: C })
    ).group;
    await h.client.read(C);
    await h.client.switchSessionGroup(g.groupId, {
      toSessionId: C,
      injectHandoffContext: false,
      expectedRevision: g.revision,
    });
    await h.client.detachSessionGroupMember(g.groupId, B);
    await h.client.setSessionArchived(B, true);
    h = await l.spawnDaemon([]);
    assert.equal((await h.client.read(C)).session.id, C);
    assert.deepEqual(await Promise.all(roots.map(tree)), original);
    assert.deepEqual(events, []);
  } finally {
    watchers.forEach((w) => w.close());
  }
});

for (const mcp of [true, false])
  test('QA-2.5/6/13 live child callback budgets mcp=' + mcp, async (t) => {
    const l = await lab(t, 'sqlite', mcp);
    const a = await l.seed('监督者');
    const h = await l.boot([createMattersPlugin({ coalesceMs: 50 })]);
    const A = (await h.ids())(a);
    const matter = await h.lead('回调', A);
    await h.matters.updateMatter(matter, { policy: { callbackBatchWindowMs: 5000 } });
    const gates = [l.hold(), l.hold(), l.hold()];
    const children = [];
    for (const gate of gates) children.push(await worker(h, matter, A, gate.marker));
    await until(
      () => gates.every((g) => l.requests.some((p) => p.includes(g.marker))),
      'three children running',
    );
    l.reply('导'.repeat(1200) + '终稿标记' + '内容🧭'.repeat(3000));
    for (const gate of gates) gate.release();
    await until(
      async () => (await inputs(l, a)).some((s) => s.includes('<pier-matter-events')),
      'callback',
    );
    const received = (await inputs(l, a)).filter((s) => s.includes('<pier-matter-events'));
    assert.equal(received.length, 1);
    const text = received[0]!;
    assert.ok(text.length <= (mcp ? 4000 : 8000), String(text.length));
    assert.ok(text.trim().split('\n').at(-1)!.length <= 100);
    assert.equal(text.includes('子会话终稿（'), !mcp);
    assert.equal(text.includes('终稿标记'), !mcp);
    if (!mcp) {
      const snippets = text.split('子会话终稿（').slice(1);
      assert.equal(snippets.length, children.length);
      for (const snippet of snippets) assert.ok(snippet.split('\n')[1]!.length <= 3000);
      assert.match(text, /终稿已截断/);
    }
    for (const child of children) {
      assert.ok((await h.client.read(child)).messages.some((m) => m.text.length > 10000));
      assert.equal(text.split(child).length, 2);
    }
    assert.doesNotMatch(text, /[\ud800-\udfff]/u);
    t.diagnostic('callback ' + text.length + ' characters');
    await until(
      async () => (await l.adapter.lookup(a)).activity?.state === 'idle',
      'callback completion',
    );
  });

test('QA-2.10/12/13 handover and native title boundaries over HTTP', async (t) => {
  const l = await lab(t);
  const a = await l.seed('<pier-matter-context>协作</pier-matter-context> 正常标题'),
    b = await l.seed('接任者');
  const h = await l.boot([createMattersPlugin(), createStandbyPlugin(), createCaptainPlugin()]);
  const id = await h.ids();
  assert.equal((await h.client.read(id(a))).session.title, '正常标题');
  let from = a,
    to = b;
  const matter = await h.lead('交接卡', id(a));
  for (const invalid of [
    { maxCardChars: 799 },
    { maxCardChars: 12001 },
    { note: 'x'.repeat(2001) },
  ]) {
    await assert.rejects(
      h.matters.handoverCoordinator(matter, {
        fromSessionId: id(a),
        toSessionId: id(b),
        ...invalid,
      }),
      { status: 400 },
    );
    assert.equal((await h.matters.sessionMatterRole(id(a))).role, 'coordinator');
  }
  for (const budget of [undefined, 800, 1000, 1001, 12000]) {
    const result = await h.matters.handoverCoordinator(matter, {
      fromSessionId: id(from),
      toSessionId: id(to),
      maxCardChars: budget,
      notify: true,
      note: '🧭'.repeat(1000),
      openDecisions: Array.from({ length: 10 }, () => '决定'.repeat(120)),
      activeArtifacts: Array.from({ length: 12 }, () => 'a'.repeat(200)),
    });
    assert.ok(
      result.notifications.every((n) => n.status === 'sent'),
      JSON.stringify(result.notifications),
    );
    const text = (await inputs(l, to)).at(-1)!;
    assert.match(text, /<pier-matter-handover>[\s\S]*<\/pier-matter-handover>/);
    assert.ok(text.length <= (budget ?? 4800), String(text.length));
    assert.doesNotMatch(text, /\uFFFD|[\ud800-\udfff]/u);
    [from, to] = [to, from];
  }
});
