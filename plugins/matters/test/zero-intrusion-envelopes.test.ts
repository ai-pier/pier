import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { parseSystemEnvelopes, PierError, type Session } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import {
  callbackEnvelopeLimits,
  formatMatterCallbackEnvelope,
  formatMatterEnvelope,
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  type MatterCallbackEventItem,
} from '../src/model.ts';
import { collaborationPrompt } from '../src/prompts.ts';
import { contextPackLimits, prependDispatchContextPreamble } from '../src/context-pack.ts';
import { MattersStore } from '../src/store.ts';
import { RecursiveDelegationEngine } from '../src/engine.ts';
import { createMatterRouteContext } from '../src/routes/context.ts';
import { registerDispatchRoute } from '../src/routes/dispatch.ts';

function makeCallbackItem(
  idx: number,
  overrides: Partial<MatterCallbackEventItem> = {},
): MatterCallbackEventItem {
  return {
    delegationId: `del-${idx}`,
    childSessionId: `codex.0123456789abcdef01234567.child${idx}`,
    childTitle: `Worker ${idx}`,
    matterId: 'm-root',
    matterTitle: 'AI Pier',
    goal: `完成零入侵治理分片 ${idx}`,
    status: 'reviewing',
    autoRounds: 1,
    maxAutoRounds: 20,
    digest: `分片 ${idx} 已完成核心改造并通过回归测试`,
    finalReply: '详细执行报告正文：'.repeat(3000),
    receipt: {
      outcome: 'ready',
      commitSha: 'abcdef1234567890',
      changedFilesCount: 5,
      testStatus: 'passed',
      testSummary: '42 passed',
      findings: { p0: 0, p1: 0, p2: 0 },
      artifacts: [{ path: 'plugins/matters/src/callback-envelope.ts' }],
      nextAction: 'Ready to accept',
    },
    ...overrides,
  };
}

test('P0-1: MCP supervisor callbacks stay pull-first (no inlined finalReply, <= 4000 chars batch, <= 100 chars single-line footer)', () => {
  // Single item with huge 27,000-char finalReply -> MCP default omits finalReply entirely
  const single = formatMatterCallbackEnvelope([makeCallbackItem(1)], {
    requestId: 'req-mcp-1',
    supervisorHasMcp: true,
  });
  assert.doesNotMatch(single, /子会话终稿/);
  assert.ok(single.length <= callbackEnvelopeLimits.mcpMaxTotalChars);
  assert.ok(single.length < 1_000, `expected compact MCP single callback, got ${single.length}`);
  assert.match(single, /outcome=ready/);
  assert.match(single, /commit=abcdef123456/);
  const parsedSingle = parseMatterCallbackEnvelope(single);
  assert.equal(parsedSingle.isCallback, true);
  assert.equal(parsedSingle.body.includes('\n'), false);
  assert.ok(parsedSingle.body.length <= callbackEnvelopeLimits.maxFooterLineChars);

  // Parsed cleanly by core system-envelope parser with guidance section
  const sys = parseSystemEnvelopes(single);
  assert.equal(sys.isStandalone, true);
  assert.equal(sys.envelopes[0]?.kind, 'events');
  assert.equal(
    sys.envelopes[0]?.sections.some((s) => s.kind === 'guidance'),
    true,
  );

  // Default (omitted supervisorHasMcp) uses MCP pull-first compact policy
  const omittedDefault = formatMatterCallbackEnvelope([makeCallbackItem(1)]);
  assert.doesNotMatch(omittedDefault, /子会话终稿/);
  assert.ok(omittedDefault.length <= callbackEnvelopeLimits.mcpMaxTotalChars);

  // 32-item max batch stays strictly <= 4,000 chars
  const bigBatch = Array.from({ length: 32 }, (_, i) =>
    makeCallbackItem(i + 1, {
      doneWhen: [{ id: 'dw-1', text: '验收测试全绿', status: 'pending' }],
      escalationReason: i % 5 === 0 ? '需要确认发布窗口' : undefined,
    }),
  );
  const batchText = formatMatterCallbackEnvelope(bigBatch, {
    requestId: 'req-mcp-32',
    supervisorHasMcp: true,
  });
  assert.doesNotMatch(batchText, /子会话终稿/);
  assert.ok(
    batchText.length <= callbackEnvelopeLimits.mcpMaxTotalChars,
    `MCP 32-item batch exceeded 4000 chars: ${batchText.length}`,
  );
  const batchFooter = parseMatterCallbackEnvelope(batchText).body;
  assert.equal(batchFooter.includes('\n'), false);
  assert.ok(batchFooter.length <= callbackEnvelopeLimits.maxFooterLineChars);
});

test('P0-1: non-MCP supervisor callbacks bound inlined finalReply to <= 3000 chars/item and <= 8000 chars total', () => {
  const single = formatMatterCallbackEnvelope([makeCallbackItem(1)], {
    requestId: 'req-nomcp-1',
    supervisorHasMcp: false,
  });
  assert.match(single, /子会话终稿（del-1）/);
  assert.match(single, /（终稿已截断）/);
  assert.ok(
    single.length <= callbackEnvelopeLimits.noMcpMaxTotalChars,
    `non-MCP single exceeded 8000 chars: ${single.length}`,
  );
  const replyPart = single.split('子会话终稿（del-1）\n')[1]!.split('\n\n')[0]!;
  // Body + truncation suffix must stay tightly bounded near 3,000 chars
  assert.ok(
    replyPart.length <= callbackEnvelopeLimits.noMcpMaxReplyChars + 16,
    `single finalReply exceeded 3000 cap: ${replyPart.length}`,
  );

  // Multi-item batch with 5 huge finalReplies stays strictly <= 8,000 chars total
  const multi = formatMatterCallbackEnvelope(
    Array.from({ length: 5 }, (_, i) => makeCallbackItem(i + 1)),
    { requestId: 'req-nomcp-5', supervisorHasMcp: false },
  );
  assert.ok(
    multi.length <= callbackEnvelopeLimits.noMcpMaxTotalChars,
    `non-MCP 5-item batch exceeded 8000 chars: ${multi.length}`,
  );
});

test('P0-1 E2E: RecursiveDelegationEngine uses pull-first for MCP lead and bounded excerpt for explicit non-MCP lead (e.g. agy-app)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-zi-cb-e2e-'));
  const store = new MattersStore(dir);
  try {
    const matter = store.createMatter({ title: 'Zero Intrusion E2E' });
    const mcpDel = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-mcp',
      childSessionId: 'worker-1',
      goal: 'MCP child task',
    });
    const noMcpDel = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-agy-app',
      childSessionId: 'worker-2',
      goal: 'Non-MCP child task',
    });
    for (const del of [mcpDel, noMcpDel]) {
      store.transitionDelegation(del.id, {
        status: 'reviewing',
        pendingCallback: true,
        lastChildActivity: 'idle',
        autoRounds: 1,
      });
    }

    const hugeReply = '这是极长的子会话终稿内容，包含大量排查日志与表格。'.repeat(500);
    const sessions: Session[] = [
      {
        id: 'lead-mcp',
        nativeId: 'lead-mcp',
        cwd: dir,
        agent: 'codex',
        pierMcp: 'read-write',
        updatedAt: '2027-01-01T10:00:00.000Z',
        activity: { state: 'idle' },
        title: 'MCP Lead',
      },
      {
        id: 'lead-agy-app',
        nativeId: 'lead-agy-app',
        cwd: dir,
        agent: 'agy-app',
        updatedAt: '2027-01-01T10:00:00.000Z',
        activity: { state: 'idle' },
        title: 'Agy App Lead',
      },
      {
        id: 'worker-1',
        nativeId: 'worker-1',
        cwd: dir,
        agent: 'codex',
        updatedAt: '2027-01-01T10:00:00.000Z',
        activity: { state: 'idle' },
        title: 'Worker 1',
      },
      {
        id: 'worker-2',
        nativeId: 'worker-2',
        cwd: dir,
        agent: 'codex',
        updatedAt: '2027-01-01T10:00:00.000Z',
        activity: { state: 'idle' },
        title: 'Worker 2',
      },
    ];
    const sent = new Map<string, string[]>();
    const host: Partial<PierPluginServerHost> = {
      async listSessions() {
        return { sessions, issues: [] };
      },
      async creationCapabilities(agent) {
        return { pierMcp: agent !== 'agy-app' };
      },
      async readSession(id) {
        const s = sessions.find((item) => item.id === id)!;
        return {
          session: s,
          acceptsImages: false,
          access: { mode: 'reply' },
          messages: [{ id: `m-${id}`, role: 'assistant', text: hugeReply }],
        };
      },
      async sendSystemMessage(sessionId, text) {
        const arr = sent.get(sessionId) ?? [];
        arr.push(text);
        sent.set(sessionId, arr);
        return { nativeId: sessionId };
      },
      emitPluginEvent() {},
      notifyWorkspaceChange() {},
      log() {},
    };

    const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
      coalesceMs: 10,
    });
    try {
      await engine.flushSupervisor('lead-mcp');
      await engine.flushSupervisor('lead-agy-app');

      const mcpMsg = sent.get('lead-mcp')?.[0] ?? '';
      assert.ok(mcpMsg.length > 0);
      assert.doesNotMatch(mcpMsg, /子会话终稿（/);
      assert.ok(mcpMsg.length <= callbackEnvelopeLimits.mcpMaxTotalChars);

      const noMcpMsg = sent.get('lead-agy-app')?.[0] ?? '';
      assert.ok(noMcpMsg.length > 0);
      assert.match(noMcpMsg, /子会话终稿（/);
      assert.match(noMcpMsg, /（终稿已截断）/);
      assert.ok(noMcpMsg.length <= callbackEnvelopeLimits.noMcpMaxTotalChars);
    } finally {
      engine.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P1-2: initial <pier-matter> coordinator pointer stays <= 1400 chars and parses cleanly', () => {
  const fullInfo = {
    matterId: 'eec22970-bf2b-4b48-815f-1ae204eb7cd6',
    matterTitle: 'AI Pier',
    ancestorTitles: ['Root Workspace'],
    role: 'coordinator' as const,
    goal: '推进零入侵专项并完成本机验收发布',
    acceptanceCriteria: 'P0-1/P1-2/P2 全部达标且门禁全绿',
    doneWhen: [
      { id: 'dw-1', text: '回调回归 Pull-First', status: 'pending' as const },
      { id: 'dw-2', text: '首轮指针与标题防污染', status: 'pending' as const },
    ],
    memoryKeys: Array.from({ length: 12 }, (_, i) => `memory-key-${i + 1}`),
    globalMemoryKeys: ['global-rule-1', 'global-rule-2'],
    hasMcp: true,
  };

  const direct = formatMatterEnvelope('开始本波次推进', fullInfo);
  const directBlock = direct.slice(direct.indexOf('<pier-matter>'));
  assert.ok(
    directBlock.length <= 1_400,
    `direct <pier-matter> exceeded 1400 chars: ${directBlock.length}`,
  );
  assert.equal(parseMatterEnvelope(direct).matter?.matterId, fullInfo.matterId);

  const collab = collaborationPrompt(
    '开始本波次推进',
    fullInfo,
    {
      matterSettings: {
        autoGroupEnabled: false,
        rolePrompts: {},
        dispatchProfiles: {},
        autoWorktreeEnabled: false,
      },
      mode: 'work',
    },
    false,
  );
  const collabBlock = collab.slice(collab.indexOf('<pier-matter>'));
  assert.ok(
    collabBlock.length <= 1_400,
    `collaborationPrompt <pier-matter> exceeded 1400 chars: ${collabBlock.length}`,
  );
  assert.equal(parseMatterEnvelope(collab).matter?.role, 'coordinator');
});

test('P1-2: <pier-matter-context> uses pull-first index (<=160/item, <=1200 total) for MCP and <=2400 bounded trim for non-MCP', async () => {
  const longMemories = Array.from({ length: 6 }, (_, i) => ({
    key: `mem-key-${i + 1}`,
    title: `架构文档与交接台账第 ${i + 1} 节`,
    content: `第 ${i + 1} 份共享记忆正文，包含大量历史背景、命令记录与决策细节。\n第二行内容：${'详述内容'.repeat(250)}`,
    inherited: i >= 3,
  }));
  const longSessions = Array.from({ length: 6 }, (_, i) => ({
    sessionId: `codex.0123456789abcdef01234567.ref${i + 1}`,
    title: `历史子会话 ${i + 1}`,
    workState: 'done',
    summary: `历史会话 ${i + 1} 的长结论总结：${'细节说明'.repeat(120)}`,
    receipt: {
      outcome: 'ready' as const,
      commitSha: '1234567890abcdef',
      testStatus: 'passed' as const,
    },
  }));

  const taskPrompt = '请落地零入侵专项修复';
  const mcpText = prependDispatchContextPreamble(taskPrompt, {
    memoryRefs: longMemories,
    sessionRefs: longSessions,
    targetHasMcp: true,
  });
  const mcpInner = mcpText
    .split('<pier-matter-context>\n')[1]!
    .split('\n</pier-matter-context>')[0]!;
  assert.ok(
    mcpInner.length <= contextPackLimits.maxTotalContextRefsCharsMcp,
    `MCP refs exceeded 1200 chars: ${mcpInner.length}`,
  );
  assert.match(mcpInner, /matter_context \/ session_read/);
  for (const line of mcpInner.split('\n')) {
    if (line.startsWith('- ')) {
      assert.ok(
        line.length <= contextPackLimits.maxRefItemCharsMcp,
        `MCP ref item exceeded 160 chars (${line.length}): ${line}`,
      );
    }
  }

  const noMcpText = prependDispatchContextPreamble(taskPrompt, {
    memoryRefs: longMemories,
    sessionRefs: longSessions,
    targetHasMcp: false,
  });
  const noMcpInner = noMcpText
    .split('<pier-matter-context>\n')[1]!
    .split('\n</pier-matter-context>')[0]!;
  assert.ok(
    noMcpInner.length <= contextPackLimits.maxTotalContextRefsCharsNoMcp,
    `non-MCP refs exceeded 2400 chars: ${noMcpInner.length}`,
  );
  assert.ok(
    noMcpInner.length > mcpInner.length,
    'non-MCP bounded preview should allow more context than MCP index mode',
  );

  // E2E route verification: /matters/dispatch adapts contextRefs based on target runtime MCP support
  const dir = await mkdtemp(join(tmpdir(), 'pier-zi-dispatch-'));
  const store = new MattersStore(dir);
  const dispatched: Array<{ agent: string; text: string }> = [];
  const leadSession: Session = {
    id: 'lead-1',
    nativeId: 'lead-1',
    cwd: dir,
    agent: 'codex',
    pierMcp: 'read-write',
    updatedAt: '2027-01-01T10:00:00.000Z',
    activity: { state: 'idle' },
    title: 'Lead',
  };
  const host: Partial<PierPluginServerHost> = {
    getRequestPrincipal() {
      return undefined;
    },
    async authorizeResource() {
      return true;
    },
    async authorizeSession() {
      return true;
    },
    async listDevices() {
      return [];
    },
    async listSessions() {
      return { sessions: [leadSession], issues: [] };
    },
    async readSessionConfiguration() {
      return { session: leadSession, replySelection: { model: 'gpt-5' } };
    },
    async permissionModes() {
      return [];
    },
    async creationCapabilities(agent) {
      return { pierMcp: agent !== 'agy-app' };
    },
    async createSession(input) {
      dispatched.push({ agent: input.agent, text: input.text });
      return {
        nativeId: `c-${dispatched.length}`,
        sessionId: `${input.agent}.src.c-${dispatched.length}`,
      };
    },
    emitPluginEvent() {},
    notifyWorkspaceChange() {},
    log() {},
  };
  const engine = new RecursiveDelegationEngine(store, host as PierPluginServerHost, {
    coalesceMs: 10,
  });
  const ctx = createMatterRouteContext(host as PierPluginServerHost, store, engine);
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof PierError ? err.status : 500;
    const message = err instanceof Error ? err.message : String(err);
    return reply.status(status).send({ error: { message } });
  });
  registerDispatchRoute(app, ctx);
  await app.ready();
  try {
    const matter = store.createMatter({ title: 'Dispatch Pull-First' });
    store.assignSession(matter.id, {
      sessionId: 'lead-1',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    for (const key of ['m1', 'm2', 'm3', 'm4']) {
      store.upsertMemory(matter.id, {
        key,
        title: `Memory ${key}`,
        content: `记忆 ${key} 的详细正文：`.repeat(120),
      });
    }

    const rMcp = await app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'lead-1',
        agent: 'codex',
        goal: 'MCP child',
        text: '执行 MCP 任务',
        contextRefs: { memoryKeys: ['m1', 'm2', 'm3', 'm4'] },
      },
    });
    assert.equal(rMcp.statusCode, 200, rMcp.body);

    const rNoMcp = await app.inject({
      method: 'POST',
      url: '/matters/dispatch',
      payload: {
        matterId: matter.id,
        supervisorSessionId: 'lead-1',
        agent: 'agy-app',
        goal: 'No-MCP child',
        text: '执行无 MCP 任务',
        contextRefs: { memoryKeys: ['m1', 'm2', 'm3', 'm4'] },
      },
    });
    assert.equal(rNoMcp.statusCode, 200, rNoMcp.body);

    const mcpPayload = dispatched.find((d) => d.agent === 'codex')!.text;
    const noMcpPayload = dispatched.find((d) => d.agent === 'agy-app')!.text;
    assert.match(mcpPayload, /matter_context \/ session_read/);
    assert.ok(mcpPayload.length <= 1_300, `MCP dispatch payload too large: ${mcpPayload.length}`);
    assert.ok(
      noMcpPayload.length <= 2_500 && noMcpPayload.length > mcpPayload.length,
      `non-MCP dispatch payload unexpected length: ${noMcpPayload.length}`,
    );
  } finally {
    await app.close();
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
