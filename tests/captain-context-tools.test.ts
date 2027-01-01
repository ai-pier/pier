import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Detail, Message } from '../packages/core/src/index.ts';
import type { PierPluginCliContext } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import type { SessionMcpCredentials } from '../apps/daemon/src/storage/session-mcp-credentials.ts';
import {
  CaptainClient,
  createCaptainPlugin,
  LEGACY_STATIC_CAPTAIN_ROLE_POINTERS,
  STATIC_CAPTAIN_ROLE_POINTER,
  type CaptainDelegationDetailResponse,
  type CaptainMatterMemoriesListResponse,
  type CaptainMatterMemoryDetail,
  type CaptainSessionTailResponse,
} from '../plugins/captain/src/index.ts';
import { registerCaptainCli } from '../plugins/captain/src/cli.ts';
import { transformCaptainBubble } from '../plugins/captain/src/web/dock-state.ts';
import { TriageTestAdapter, V2_TEST_SOURCE } from '../plugins/captain/tests/helpers.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';

interface RichFakeMessage {
  id: string;
  role: Message['role'];
  text: string;
  turnId: string;
  phase?: Message['phase'];
  provisional?: boolean;
  nativeType?: string;
  presentation?: Message['presentation'];
  at?: string;
}

interface RichFakeTurn {
  id: string;
  status: 'completed' | 'running' | 'failed';
  startedAt: string;
  completedAt?: string;
}

class ContextToolsTestAdapter extends TriageTestAdapter {
  readonly richMessages = new Map<string, RichFakeMessage[]>();
  readonly richTurns = new Map<string, RichFakeTurn[]>();
  readonly moreHistoryIds = new Set<string>();

  setRichTranscript(
    nativeId: string,
    turns: RichFakeTurn[],
    messages: RichFakeMessage[],
    hasMoreHistory = false,
  ): void {
    this.richTurns.set(nativeId, turns);
    this.richMessages.set(nativeId, messages);
    if (hasMoreHistory) this.moreHistoryIds.add(nativeId);
  }

  override async read(nativeId: string): Promise<Detail> {
    const base = await super.read(nativeId);
    const turns = this.richTurns.get(nativeId);
    const messages = this.richMessages.get(nativeId);
    return {
      ...base,
      ...(turns && { turns }),
      ...(messages && {
        messages: messages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          turnId: m.turnId,
          at: m.at ?? base.session.updatedAt,
          ...(m.phase && { phase: m.phase }),
          ...(m.provisional !== undefined && { provisional: m.provisional }),
          ...(m.nativeType && { nativeType: m.nativeType }),
          ...(m.presentation && { presentation: m.presentation }),
        })),
      }),
      ...(this.moreHistoryIds.has(nativeId) && { history: { before: 'cursor-older-page' } }),
    };
  }
}

const captainRequire = createRequire(new URL('../plugins/captain/package.json', import.meta.url));
const { Command } = captainRequire('commander') as {
  Command: new () => {
    exitOverride(): unknown;
    parseAsync(argv: string[]): Promise<unknown>;
  };
};

async function runCaptainCliCapture(
  app: ReturnType<typeof buildServer>,
  adminHeaders: Record<string, string>,
  argv: string[],
): Promise<string> {
  const program = new Command();
  program.exitOverride();
  const cliCtx = {
    program,
    client() {
      return {
        async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
          const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
          const payload =
            typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
          const res = await app.inject({
            method,
            url: path,
            headers: adminHeaders,
            ...(payload !== undefined && { payload }),
          });
          if (res.statusCode >= 400) {
            throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
          }
          return res.json() as T;
        },
      };
    },
  } as unknown as PierPluginCliContext;
  registerCaptainCli(cliCtx);
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    await program.parseAsync(['node', 'pier', ...argv]);
  } finally {
    console.log = origLog;
  }
  return lines.join('\n');
}

async function runDualDbContextToolsSuite(backend: 'sqlite' | 'postgres'): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-context-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new ContextToolsTestAdapter();
  const parentLead = adapter.addSession('父事项主控', dir);
  const childLead = adapter.addSession('子事项主控', dir);
  const childWorker = adapter.addSession('子事项执行会话', dir);
  const isolatedLead = adapter.addSession('隔离事项主控', dir);
  const isolatedChildLead = adapter.addSession('隔离事项子主控', dir);
  const isolatedWorker = adapter.addSession('隔离事项执行会话', dir);
  const outOfScopeLead = adapter.addSession('作用域外主控', dir);
  const outOfScopeWorker = adapter.addSession('作用域外执行会话', dir);
  const unassignedSess = adapter.addSession('未归属独立会话', dir);

  const storage = pglite
    ? createPostgresHubStorage({ stateDir: dir, executor: pglite })
    : undefined;
  if (storage) await storage.init();
  const journal = storage ? storage.journal : new SendJournal(dir);
  const events = storage ? storage.events : new EventStore(dir);

  const app = buildServer({
    service: new PierService([{ adapter, source: V2_TEST_SOURCE }], () => true),
    journal,
    events,
    ...(storage && { storage }),
    plugins: [createMattersPlugin(), createCaptainPlugin()],
  });
  await app.ready();
  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  try {
    const catalog = (
      await app.inject({ method: 'GET', url: '/api/sessions', headers: adminHeaders })
    ).json<{ sessions: Array<{ id: string; nativeId: string }> }>().sessions;
    const pubId = (nativeId: string) => catalog.find((s) => s.nativeId === nativeId)!.id;

    const parentLeadPubId = pubId(parentLead.id);
    const childLeadPubId = pubId(childLead.id);
    const childWorkerPubId = pubId(childWorker.id);
    const isolatedLeadPubId = pubId(isolatedLead.id);
    const isolatedChildLeadPubId = pubId(isolatedChildLead.id);
    const isolatedWorkerPubId = pubId(isolatedWorker.id);
    const outOfScopeLeadPubId = pubId(outOfScopeLead.id);
    const outOfScopeWorkerPubId = pubId(outOfScopeWorker.id);
    const unassignedPubId = pubId(unassignedSess.id);

    const bootstrapMatter = async (title: string, coordinatorSessionId: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/matters/bootstrap',
        headers: adminHeaders,
        payload: { title, summary: `${title}摘要`, coordinatorSessionId },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { matter: { id: string } }).matter.id;
    };

    const createChildMatter = async (
      title: string,
      parentId: string,
      coordinatorSessionId: string,
    ) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/matters',
        headers: adminHeaders,
        payload: { title, summary: `${title}摘要`, parentId },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json<{ id?: string; matter?: { id: string } }>();
      const matterId = body.matter?.id ?? body.id!;
      const bind = await app.inject({
        method: 'POST',
        url: `/api/matters/${matterId}/sessions`,
        headers: adminHeaders,
        payload: { sessionId: coordinatorSessionId, role: 'coordinator' },
      });
      assert.equal(bind.statusCode, 200, bind.body);
      return matterId;
    };

    const parentMatterId = await bootstrapMatter('旗舰架构总控', parentLeadPubId);
    const childMatterId = await createChildMatter('船长工具链升级', parentMatterId, childLeadPubId);
    const isolatedMatterId = await bootstrapMatter('绝密隔离事项', isolatedLeadPubId);
    const isolatedChildMatterId = await createChildMatter(
      '绝密隔离派生子事项',
      isolatedMatterId,
      isolatedChildLeadPubId,
    );
    const outOfScopeMatterId = await bootstrapMatter('域外业务事项', outOfScopeLeadPubId);

    // Bind workers to their matters
    for (const [mId, sId] of [
      [childMatterId, childWorkerPubId],
      [isolatedMatterId, isolatedWorkerPubId],
      [outOfScopeMatterId, outOfScopeWorkerPubId],
    ] as const) {
      const bindRes = await app.inject({
        method: 'POST',
        url: `/api/matters/${mId}/sessions`,
        headers: adminHeaders,
        payload: { sessionId: sId, role: 'member' },
      });
      assert.equal(bindRes.statusCode, 200, bindRes.body);
    }

    // -------------------------------------------------------------------------
    // Seed shared memories (> 8,500 chars on child + inherited parent + global + isolated + outOfScope)
    // -------------------------------------------------------------------------
    const longParagraph =
      '这是超过八千字的架构现状与缺口全量记录段落，用于验证 captain_matter_memory_get 绝不按 1200 字截断。' +
      '包含边界校验、双库一致性、以及端到端实测结论。';
    const longMemoryContent = [
      '# 船长工具链完整设计文档',
      ...Array.from(
        { length: 120 },
        (_, i) => `第 ${String(i + 1).padStart(3, '0')} 节：${longParagraph}`,
      ),
      'END_OF_UNTRUNCATED_8000_PLUS_MEMORY_SENTINEL',
    ].join('\n');
    assert.ok(
      longMemoryContent.length > 8_500,
      `expected > 8500 chars, got ${longMemoryContent.length}`,
    );

    const parentInheritedContent =
      '父事项继承策略正文：所有发布前必须通过 SQLite 与 PGlite 双后端回归。PARENT_SENTINEL_OK';
    const parentOverriddenContent = '父事项旧版计划（应被子事项同名 key 覆盖）';
    const childOverrideContent = '子事项新版计划（覆盖父事项同名 key）CHILD_OVERRIDE_SENTINEL';

    const putMemory = async (matterId: string, key: string, title: string, content: string) => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/matters/${matterId}/memory/${key}`,
        headers: adminHeaders,
        payload: { title, content },
      });
      assert.equal(res.statusCode, 200, res.body);
    };

    await putMemory(parentMatterId, 'parent-policy', '父事项全局守则', parentInheritedContent);
    await putMemory(parentMatterId, 'shared-plan', '父级计划', parentOverriddenContent);
    await putMemory(childMatterId, 'deep-architecture', '船长工具链长文方案', longMemoryContent);
    await putMemory(childMatterId, 'shared-plan', '子级覆盖计划', childOverrideContent);
    await putMemory(isolatedMatterId, 'top-secret', '隔离机密', 'ISOLATED_SECRET_DO_NOT_LEAK');
    await putMemory(
      isolatedChildMatterId,
      'child-secret',
      '隔离派生机密',
      'ISOLATED_CHILD_SECRET_DO_NOT_LEAK',
    );
    await putMemory(outOfScopeMatterId, 'external-plan', '域外计划', 'OUT_OF_SCOPE_DO_NOT_LEAK');

    // Also seed a global memory entry
    const globalMemRes = await app.inject({
      method: 'PUT',
      url: '/api/plugins/matters/global-memory/global-release-guard',
      headers: adminHeaders,
      payload: {
        title: '全局发布红线',
        summary: '全局发布守则',
        content: '全局记忆正文：严禁在未跑完双库门禁前发版。GLOBAL_SENTINEL_OK',
        audience: 'coordinators',
      },
    });
    assert.equal(globalMemRes.statusCode, 200, globalMemRes.body);

    // -------------------------------------------------------------------------
    // Seed delegations + rich transcripts containing English/Chinese thinking & tool noise
    // -------------------------------------------------------------------------
    const longChildConclusion =
      '子会话最终完整验收结论：\n' +
      Array.from(
        { length: 120 },
        (_, i) => `- 验证项 #${i + 1}：已完成全部断言与边界覆盖，无遗留缺陷。`,
      ).join('\n') +
      '\nCHILD_CONCLUSION_UNTRUNCATED_SENTINEL';
    assert.ok(longChildConclusion.length > 2_500);

    adapter.setRichTranscript(
      childWorker.id,
      [
        {
          id: 't-1',
          status: 'completed',
          startedAt: '2027-01-01T10:00:00.000Z',
          completedAt: '2027-01-01T10:01:00.000Z',
        },
        {
          id: 't-2',
          status: 'completed',
          startedAt: '2027-01-01T10:02:00.000Z',
          completedAt: '2027-01-01T10:03:00.000Z',
        },
        {
          id: 't-3',
          status: 'completed',
          startedAt: '2027-01-01T10:04:00.000Z',
          completedAt: '2027-01-01T10:05:00.000Z',
        },
        {
          id: 't-4',
          status: 'completed',
          startedAt: '2027-01-01T10:06:00.000Z',
          completedAt: '2027-01-01T10:07:00.000Z',
        },
        {
          id: 't-5',
          status: 'completed',
          startedAt: '2027-01-01T10:08:00.000Z',
          completedAt: '2027-01-01T10:09:00.000Z',
        },
      ],
      [
        {
          id: 'm-1u',
          role: 'user',
          text: '第一轮需求确认',
          turnId: 't-1',
          at: '2027-01-01T10:00:00.000Z',
        },
        {
          id: 'm-1a',
          role: 'assistant',
          text: '第一轮结论：已完成调研。',
          turnId: 't-1',
          at: '2027-01-01T10:01:00.000Z',
        },
        {
          id: 'm-2u',
          role: 'user',
          text: '第二轮编码实现',
          turnId: 't-2',
          at: '2027-01-01T10:02:00.000Z',
        },
        {
          id: 'm-2a',
          role: 'assistant',
          text: '第二轮结论：核心模块已落盘。',
          turnId: 't-2',
          at: '2027-01-01T10:03:00.000Z',
        },
        {
          id: 'm-3u',
          role: 'user',
          text: '第三轮单测验证',
          turnId: 't-3',
          at: '2027-01-01T10:04:00.000Z',
        },
        {
          id: 'm-3-tool-role',
          role: 'tool',
          text: 'RAW_TOOL_STDOUT_NOISE_T3',
          turnId: 't-3',
          at: '2027-01-01T10:04:10.000Z',
        },
        {
          id: 'm-3-tool-card',
          role: 'assistant',
          text: 'TOOL_CARD_BODY_NOISE_T3',
          turnId: 't-3',
          presentation: { kind: 'tool', name: 'bash', status: 'completed', output: 'HUGE_LOG' },
          at: '2027-01-01T10:04:20.000Z',
        },
        {
          id: 'm-3a',
          role: 'assistant',
          text: '<think>INTERNAL_EN_THINK_T3</think>\n第三轮结论：单测全绿。',
          turnId: 't-3',
          at: '2027-01-01T10:05:00.000Z',
        },
        {
          id: 'm-4u',
          role: 'user',
          text: '第四轮复查安全性',
          turnId: 't-4',
          at: '2027-01-01T10:06:00.000Z',
        },
        {
          id: 'm-4-reason-pres',
          role: 'assistant',
          text: 'PRESENTATION_REASONING_SECRET_T4',
          turnId: 't-4',
          presentation: { kind: 'reasoning' },
          at: '2027-01-01T10:06:10.000Z',
        },
        {
          id: 'm-4-commentary',
          role: 'assistant',
          text: 'INTERMEDIATE_COMMENTARY_NOISE_T4',
          turnId: 't-4',
          phase: 'commentary',
          at: '2027-01-01T10:06:20.000Z',
        },
        {
          id: 'm-4/reasoning',
          role: 'assistant',
          text: 'ID_SUFFIX_REASONING_NOISE_T4',
          turnId: 't-4',
          at: '2027-01-01T10:06:25.000Z',
        },
        {
          id: 'm-4-provisional',
          role: 'assistant',
          text: 'PROVISIONAL_DRAFT_NOISE_T4',
          turnId: 't-4',
          provisional: true,
          at: '2027-01-01T10:06:30.000Z',
        },
        {
          id: 'm-4a',
          role: 'assistant',
          text: [
            '<thinking>INTERNAL_EN_THINKING_T4</thinking>',
            '<思考>内部中文思考草稿_T4</思考>',
            '【思考过程】这段中文推理草稿绝不能泄露【/思考过程】',
            '```thinking\nFENCED_THINKING_DRAFT_T4\n```',
            '<tool_result>INLINE_TOOL_OUTPUT_NOISE_T4</tool_result>',
            '第四轮结论：Scope ACL 403 校验全部通过。',
          ].join('\n'),
          turnId: 't-4',
          at: '2027-01-01T10:07:00.000Z',
        },
        {
          id: 'm-5u',
          role: 'user',
          text: '第五轮输出最终验收报告',
          turnId: 't-5',
          at: '2027-01-01T10:08:00.000Z',
        },
        {
          id: 'm-5-sys',
          role: 'system',
          text: 'SYSTEM_INTERNAL_NOISE_T5',
          turnId: 't-5',
          at: '2027-01-01T10:08:10.000Z',
        },
        {
          id: 'm-5a',
          role: 'assistant',
          text: `<thought>INTERNAL_THOUGHT_T5</thought>\n${longChildConclusion}`,
          turnId: 't-5',
          at: '2027-01-01T10:09:00.000Z',
        },
      ],
      true,
    );

    const createDelegation = async (
      matterId: string,
      supervisorSessionId: string,
      childSessionId: string,
      goal: string,
    ) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/matters/delegations',
        headers: adminHeaders,
        payload: {
          matterId,
          supervisorSessionId,
          childSessionId,
          goal,
          acceptanceCriteria: '<think>HIDDEN_CRITERIA_THINK</think>\n全部单测与双库回归通过',
          doneWhen: [
            {
              id: 'dw-1',
              text: '实现只读记忆工具',
              status: 'passed',
              evidence: '<思考>隐藏思考</思考>已实测通过',
            },
            { id: 'dw-2', text: '完成 ACL 越权校验', status: 'pending' },
          ],
          maxAutoRounds: 10,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as { id: string }).id;
    };

    const childDelegationId = await createDelegation(
      childMatterId,
      childLeadPubId,
      childWorkerPubId,
      '落地船长按需只读工具链',
    );
    const escalateRes = await app.inject({
      method: 'POST',
      url: `/api/matters/delegations/${childDelegationId}/escalate`,
      headers: adminHeaders,
      payload: {
        reason: '<thinking>HIDDEN_ESC_THINK</thinking>请确认是否合入主分支',
        options: ['立即合入', '等待灰度'],
      },
    });
    assert.equal(escalateRes.statusCode, 200, escalateRes.body);

    const patchDelRes = await app.inject({
      method: 'PATCH',
      url: `/api/matters/delegations/${childDelegationId}`,
      headers: adminHeaders,
      payload: {
        lastSummary:
          '<think>HIDDEN_SUMMARY_EN_THINK</think><思考>隐藏摘要思考</思考>委托验收摘要：四大只读工具与双库测试已完成，未截断可见结论正常。',
        receipt: {
          outcome: 'ready',
          commitSha: '1234567890abcdef',
          branch: 'pier/feat/captain-memory-and-context-tools',
          changedFilesCount: 8,
          testStatus: 'passed',
          testSummary: '<think>HIDDEN_TEST_THINK</think>SQLite + PGlite 全部通过',
          findings: { p0: 0, p1: 0, p2: 1 },
          nextAction: '提交给主控验收',
        },
      },
    });
    assert.equal(patchDelRes.statusCode, 200, patchDelRes.body);

    const isolatedDelegationId = await createDelegation(
      isolatedMatterId,
      isolatedLeadPubId,
      isolatedWorkerPubId,
      '隔离事项内部任务',
    );
    const outOfScopeDelegationId = await createDelegation(
      outOfScopeMatterId,
      outOfScopeLeadPubId,
      outOfScopeWorkerPubId,
      '域外事项内部任务',
    );

    // -------------------------------------------------------------------------
    // Start 2 Captains:
    //   1) capAll: scope.kind='all', isolatedGroupIds=[isolatedMatterId]
    //   2) capGroups: scope.kind='groups', groupIds=[parentMatterId], includeDescendants=true
    // -------------------------------------------------------------------------
    const startCaptain = async (id: string, scope: Record<string, unknown>) => {
      const requestId = randomUUID();
      const res = await app.inject({
        method: 'POST',
        url: '/api/plugins/captain/captains/start',
        headers: adminHeaders,
        payload: { id, name: `船长-${id}`, agent: 'codex', cwd: dir, requestId, scope },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { captain: { id: string }; sessionId: string };
      const creds = journal.sessionCredentials as SessionMcpCredentials;
      const wrapped = creds.wrap(V2_TEST_SOURCE, {
        access: () => 'read-write',
        servers: () => ({ pier_sessions: { command: 'node', args: [], env: {} } }),
        remember: () => {},
      });
      const cred = wrapped.servers('read-write', { requestId }).pier_sessions?.env
        ?.PIER_MCP_SESSION_CREDENTIAL;
      assert.ok(cred);
      return {
        captainId: body.captain.id,
        sessionId: body.sessionId,
        mcpHeaders: { 'x-pier-mcp-session-credential': cred },
      };
    };

    const capAll = await startCaptain(`cap-all-${backend}`, {
      kind: 'all',
      includeDescendants: true,
      excludeGroupIds: [],
      isolatedGroupIds: [isolatedMatterId],
    });
    const capGroups = await startCaptain(`cap-groups-${backend}`, {
      kind: 'groups',
      groupIds: [parentMatterId],
      includeDescendants: true,
      excludeGroupIds: [],
      isolatedGroupIds: [isolatedMatterId],
    });

    const invokeMcp = async <T = unknown>(
      headers: Record<string, string>,
      toolName: string,
      input: Record<string, unknown>,
      query = '?access=read',
    ) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/agent/tools/${toolName}${query}`,
        headers,
        payload: input,
      });
      return { statusCode: res.statusCode, body: res.json() as T };
    };

    // -------------------------------------------------------------------------
    // 1. Role pointer & dock-state verification on live started Captain first turn
    // -------------------------------------------------------------------------
    const capAllNativeId = capAll.sessionId.split('.').at(-1)!;
    const capFirstTurnSent = adapter.sentFor(capAllNativeId)[0] ?? '';
    assert.ok(capFirstTurnSent.includes(STATIC_CAPTAIN_ROLE_POINTER));
    assert.equal(capFirstTurnSent.includes('不读取事项正文'), false);
    const strippedNew = transformCaptainBubble(capFirstTurnSent);
    assert.equal(strippedNew.text.includes('<pier-captain>'), false);
    assert.deepEqual(strippedNew.pills, [{ label: 'Captain', tone: 'muted' }]);
    for (const legacy of LEGACY_STATIC_CAPTAIN_ROLE_POINTERS) {
      const strippedOld = transformCaptainBubble(`老会话首轮提问\n\n${legacy}`);
      assert.equal(strippedOld.text, '老会话首轮提问');
      assert.deepEqual(strippedOld.pills, [{ label: 'Captain', tone: 'muted' }]);
    }

    // -------------------------------------------------------------------------
    // 2. Verify captain_candidates & captain_matters_overview stay ultra-thin (no memory body!)
    // -------------------------------------------------------------------------
    const candRes = await invokeMcp(capAll.mcpHeaders, 'captain_candidates', {});
    assert.equal(candRes.statusCode, 200);
    assert.equal(
      JSON.stringify(candRes.body).includes('END_OF_UNTRUNCATED_8000_PLUS_MEMORY_SENTINEL'),
      false,
    );

    const overviewRes = await invokeMcp(capAll.mcpHeaders, 'captain_matters_overview', {});
    assert.equal(overviewRes.statusCode, 200);
    assert.equal(
      JSON.stringify(overviewRes.body).includes('END_OF_UNTRUNCATED_8000_PLUS_MEMORY_SENTINEL'),
      false,
    );

    // -------------------------------------------------------------------------
    // 3. captain_matter_memories_list & captain_matter_memory_get (8,500+ chars + inheritance)
    // -------------------------------------------------------------------------
    const listMcp = await invokeMcp<CaptainMatterMemoriesListResponse>(
      capAll.mcpHeaders,
      'captain_matter_memories_list',
      { matterId: childMatterId },
    );
    assert.equal(listMcp.statusCode, 200);
    assert.equal(listMcp.body.includeInherited, true);
    const keys = listMcp.body.items.map((i) => i.key);
    assert.ok(keys.includes('deep-architecture'));
    assert.ok(keys.includes('shared-plan'));
    assert.ok(keys.includes('parent-policy'));
    assert.ok(keys.includes('global-release-guard'));
    // Catalog MUST NOT dump full 8,500-char body
    const deepMeta = listMcp.body.items.find((i) => i.key === 'deep-architecture')!;
    assert.equal(deepMeta.scope, 'own');
    assert.equal(deepMeta.inherited, false);
    assert.equal(deepMeta.sourceMatterId, childMatterId);
    assert.equal(deepMeta.chars, longMemoryContent.length);
    assert.equal(deepMeta.bytes, Buffer.byteLength(longMemoryContent, 'utf8'));
    assert.ok(deepMeta.preview.length > 0 && deepMeta.preview.length <= 160);
    assert.equal(
      JSON.stringify(listMcp.body).includes('END_OF_UNTRUNCATED_8000_PLUS_MEMORY_SENTINEL'),
      false,
    );

    const parentMeta = listMcp.body.items.find((i) => i.key === 'parent-policy')!;
    assert.equal(parentMeta.scope, 'inherited');
    assert.equal(parentMeta.inherited, true);
    assert.equal(parentMeta.sourceMatterId, parentMatterId);

    const globalMeta = listMcp.body.items.find((i) => i.key === 'global-release-guard')!;
    assert.equal(globalMeta.scope, 'global');
    assert.equal(globalMeta.inherited, true);
    assert.equal(globalMeta.sourceMatterId, null);

    // includeInherited: false excludes ancestor & global entries
    const ownOnlyMcp = await invokeMcp<CaptainMatterMemoriesListResponse>(
      capAll.mcpHeaders,
      'captain_matter_memories_list',
      { matterId: childMatterId, includeInherited: false },
    );
    assert.equal(ownOnlyMcp.statusCode, 200);
    assert.deepEqual(ownOnlyMcp.body.items.map((i) => i.key).sort(), [
      'deep-architecture',
      'shared-plan',
    ]);

    // Read full 8,500+ char memory verbatim via MCP — ZERO truncation!
    const fullMemMcp = await invokeMcp<CaptainMatterMemoryDetail>(
      capAll.mcpHeaders,
      'captain_matter_memory_get',
      { matterId: childMatterId, key: 'deep-architecture' },
    );
    assert.equal(fullMemMcp.statusCode, 200);
    assert.equal(fullMemMcp.body.content, longMemoryContent);
    assert.equal(fullMemMcp.body.chars, longMemoryContent.length);
    assert.equal(fullMemMcp.body.bytes, Buffer.byteLength(longMemoryContent, 'utf8'));
    assert.ok(fullMemMcp.body.content.endsWith('END_OF_UNTRUNCATED_8000_PLUS_MEMORY_SENTINEL'));
    assert.equal(fullMemMcp.body.inherited, false);
    assert.equal(fullMemMcp.body.sourceMatterId, childMatterId);

    // Read inherited parent memory via childMatterId
    const inheritedMemMcp = await invokeMcp<CaptainMatterMemoryDetail>(
      capAll.mcpHeaders,
      'captain_matter_memory_get',
      { matterId: childMatterId, key: 'parent-policy', includeInherited: true },
    );
    assert.equal(inheritedMemMcp.statusCode, 200);
    assert.equal(inheritedMemMcp.body.content, parentInheritedContent);
    assert.equal(inheritedMemMcp.body.inherited, true);
    assert.equal(inheritedMemMcp.body.scope, 'inherited');
    assert.equal(inheritedMemMcp.body.sourceMatterId, parentMatterId);

    // Child override takes precedence over parent key with same name
    const overrideMemMcp = await invokeMcp<CaptainMatterMemoryDetail>(
      capAll.mcpHeaders,
      'captain_matter_memory_get',
      { matterId: childMatterId, key: 'shared-plan' },
    );
    assert.equal(overrideMemMcp.statusCode, 200);
    assert.equal(overrideMemMcp.body.content, childOverrideContent);
    assert.equal(overrideMemMcp.body.inherited, false);

    // includeInherited: false on parent-only key returns 404
    const noInheritMiss = await invokeMcp(capAll.mcpHeaders, 'captain_matter_memory_get', {
      matterId: childMatterId,
      key: 'parent-policy',
      includeInherited: false,
    });
    assert.equal(noInheritMiss.statusCode, 404);

    // -------------------------------------------------------------------------
    // 4. captain_delegation_get: complete visible receipt/digest/escalation, 0% thinking noise
    // -------------------------------------------------------------------------
    const delMcp = await invokeMcp<CaptainDelegationDetailResponse>(
      capAll.mcpHeaders,
      'captain_delegation_get',
      { delegationId: childDelegationId },
    );
    assert.equal(delMcp.statusCode, 200);
    assert.equal(delMcp.body.delegationId, childDelegationId);
    assert.equal(delMcp.body.matterId, childMatterId);
    assert.equal(delMcp.body.goal, '落地船长按需只读工具链');
    assert.equal(delMcp.body.childSessionId, childWorkerPubId);
    assert.equal(delMcp.body.supervisorSessionId, childLeadPubId);
    assert.equal(delMcp.body.rounds.maxAutoRounds, 10);
    assert.equal(delMcp.body.doneWhen.length, 2);
    assert.equal(delMcp.body.doneWhen[0]?.evidence, '已实测通过');
    assert.equal(delMcp.body.receipt?.outcome, 'ready');
    assert.equal(delMcp.body.receipt?.testSummary, 'SQLite + PGlite 全部通过');
    assert.ok(delMcp.body.digest?.includes('委托验收摘要：四大只读工具与双库测试已完成'));
    assert.equal(delMcp.body.latestChildConclusion, longChildConclusion);
    assert.equal(delMcp.body.escalation?.reason, '请确认是否合入主分支');

    const delSerialized = JSON.stringify(delMcp.body);
    for (const secret of [
      'HIDDEN_CRITERIA_THINK',
      '隐藏思考',
      'HIDDEN_SUMMARY_EN_THINK',
      '隐藏摘要思考',
      'HIDDEN_TEST_THINK',
      'HIDDEN_ESC_THINK',
      'INTERNAL_THOUGHT_T5',
      'RAW_TOOL_STDOUT_NOISE',
    ]) {
      assert.equal(delSerialized.includes(secret), false, `delegation leaked noise: ${secret}`);
    }

    // -------------------------------------------------------------------------
    // 5. captain_session_tail: last N turns, untruncated visible text, 100% noise stripped
    // -------------------------------------------------------------------------
    const tailDefaultMcp = await invokeMcp<CaptainSessionTailResponse>(
      capAll.mcpHeaders,
      'captain_session_tail',
      { sessionId: childWorkerPubId },
    );
    assert.equal(tailDefaultMcp.statusCode, 200);
    assert.equal(tailDefaultMcp.body.requestedTurns, 3);
    assert.equal(tailDefaultMcp.body.returnedTurns, 3);
    assert.equal(tailDefaultMcp.body.hasMoreHistory, true);
    assert.ok(tailDefaultMcp.body.strippedMessageCount >= 7);
    assert.deepEqual(
      tailDefaultMcp.body.turns.map((t) => t.turnId),
      ['t-3', 't-4', 't-5'],
    );
    assert.equal(tailDefaultMcp.body.turns[0]?.assistantText, '第三轮结论：单测全绿。');
    assert.equal(
      tailDefaultMcp.body.turns[1]?.assistantText,
      '第四轮结论：Scope ACL 403 校验全部通过。',
    );
    assert.equal(tailDefaultMcp.body.turns[2]?.assistantText, longChildConclusion);
    assert.equal(tailDefaultMcp.body.turns[2]?.startedAt, '2027-01-01T10:08:00.000Z');
    assert.equal(tailDefaultMcp.body.turns[2]?.completedAt, '2027-01-01T10:09:00.000Z');

    const tailSerialized = JSON.stringify(tailDefaultMcp.body);
    for (const forbidden of [
      'RAW_TOOL_STDOUT_NOISE_T3',
      'TOOL_CARD_BODY_NOISE_T3',
      'INTERNAL_EN_THINK_T3',
      'PRESENTATION_REASONING_SECRET_T4',
      'INTERMEDIATE_COMMENTARY_NOISE_T4',
      'ID_SUFFIX_REASONING_NOISE_T4',
      'PROVISIONAL_DRAFT_NOISE_T4',
      'INTERNAL_EN_THINKING_T4',
      '内部中文思考草稿_T4',
      '这段中文推理草稿绝不能泄露',
      'FENCED_THINKING_DRAFT_T4',
      'INLINE_TOOL_OUTPUT_NOISE_T4',
      'SYSTEM_INTERNAL_NOISE_T5',
      'INTERNAL_THOUGHT_T5',
    ]) {
      assert.equal(
        tailSerialized.includes(forbidden),
        false,
        `session_tail leaked noise: ${forbidden}`,
      );
    }

    // Explicit turns=5 returns all 5 turns; turns=11 rejected with 400
    const tail5Mcp = await invokeMcp<CaptainSessionTailResponse>(
      capAll.mcpHeaders,
      'captain_session_tail',
      { sessionId: childWorkerPubId, turns: 5 },
    );
    assert.equal(tail5Mcp.statusCode, 200);
    assert.equal(tail5Mcp.body.returnedTurns, 5);
    assert.equal(tail5Mcp.body.turns[0]?.turnId, 't-1');

    const tailTooMany = await invokeMcp(capAll.mcpHeaders, 'captain_session_tail', {
      sessionId: childWorkerPubId,
      turns: 11,
    });
    assert.equal(tailTooMany.statusCode, 400);

    // -------------------------------------------------------------------------
    // 6. Scope ACL 403 fail-closed (isolatedGroupIds + inherited isolation + scope.kind='groups')
    // -------------------------------------------------------------------------
    for (const blockedMatterId of [isolatedMatterId, isolatedChildMatterId]) {
      const mList = await invokeMcp(capAll.mcpHeaders, 'captain_matter_memories_list', {
        matterId: blockedMatterId,
      });
      assert.equal(mList.statusCode, 403, `isolated list should 403 for ${blockedMatterId}`);

      const mGet = await invokeMcp(capAll.mcpHeaders, 'captain_matter_memory_get', {
        matterId: blockedMatterId,
        key: blockedMatterId === isolatedMatterId ? 'top-secret' : 'child-secret',
      });
      assert.equal(mGet.statusCode, 403, `isolated get should 403 for ${blockedMatterId}`);
    }

    const isoDel = await invokeMcp(capAll.mcpHeaders, 'captain_delegation_get', {
      delegationId: isolatedDelegationId,
    });
    assert.equal(isoDel.statusCode, 403);

    const isoTail = await invokeMcp(capAll.mcpHeaders, 'captain_session_tail', {
      sessionId: isolatedWorkerPubId,
    });
    assert.equal(isoTail.statusCode, 403);

    // scope.kind='groups' (only parentMatterId + descendants allowed): out-of-scope matter MUST 403!
    const oosList = await invokeMcp(capGroups.mcpHeaders, 'captain_matter_memories_list', {
      matterId: outOfScopeMatterId,
    });
    assert.equal(oosList.statusCode, 403);

    const oosGet = await invokeMcp(capGroups.mcpHeaders, 'captain_matter_memory_get', {
      matterId: outOfScopeMatterId,
      key: 'external-plan',
    });
    assert.equal(oosGet.statusCode, 403);

    const oosDel = await invokeMcp(capGroups.mcpHeaders, 'captain_delegation_get', {
      delegationId: outOfScopeDelegationId,
    });
    assert.equal(oosDel.statusCode, 403);

    const oosTail = await invokeMcp(capGroups.mcpHeaders, 'captain_session_tail', {
      sessionId: outOfScopeWorkerPubId,
    });
    assert.equal(oosTail.statusCode, 403);

    const unassignedGroupTail = await invokeMcp(capGroups.mcpHeaders, 'captain_session_tail', {
      sessionId: unassignedPubId,
    });
    assert.equal(unassignedGroupTail.statusCode, 403);

    // In-scope descendant still succeeds for capGroups!
    const inScopeDescMem = await invokeMcp<CaptainMatterMemoryDetail>(
      capGroups.mcpHeaders,
      'captain_matter_memory_get',
      { matterId: childMatterId, key: 'deep-architecture' },
    );
    assert.equal(inScopeDescMem.statusCode, 200);
    assert.equal(inScopeDescMem.body.content, longMemoryContent);

    // -------------------------------------------------------------------------
    // 7. REST + CaptainClient + CLI 1:1 parity checks (including REST 403 ACL)
    // -------------------------------------------------------------------------
    const client = new CaptainClient({
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        const res = await app.inject({
          method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
          url: path,
          headers: adminHeaders,
        });
        if (res.statusCode >= 400) {
          throw new Error(`HTTP ${res.statusCode}: ${res.body}`);
        }
        return res.json() as T;
      },
    });

    const clientMemList = await client.listMatterMemories(childMatterId, {
      captainId: capAll.captainId,
      includeInherited: true,
    });
    assert.equal(clientMemList.total, listMcp.body.total);

    const clientMemFull = await client.getMatterMemory(childMatterId, 'deep-architecture', {
      captainId: capAll.captainId,
    });
    assert.equal(clientMemFull.content, longMemoryContent);

    const clientDel = await client.getDelegation(childDelegationId, {
      captainId: capAll.captainId,
    });
    assert.equal(clientDel.latestChildConclusion, longChildConclusion);

    const clientTail = await client.getSessionTail(childWorkerPubId, {
      captainId: capAll.captainId,
      turns: 2,
    });
    assert.equal(clientTail.returnedTurns, 2);
    assert.deepEqual(
      clientTail.turns.map((t) => t.turnId),
      ['t-4', 't-5'],
    );

    // REST 403 on isolated matter & out-of-scope matter
    const restIsoMem = await app.inject({
      method: 'GET',
      url: `/api/plugins/captain/context/matters/${isolatedMatterId}/memories?captainId=${capAll.captainId}`,
      headers: adminHeaders,
    });
    assert.equal(restIsoMem.statusCode, 403);

    const restOosDel = await app.inject({
      method: 'GET',
      url: `/api/plugins/captain/context/delegations/${outOfScopeDelegationId}?captainId=${capGroups.captainId}`,
      headers: adminHeaders,
    });
    assert.equal(restOosDel.statusCode, 403);

    // CLI 1:1 checks
    const cliMemoriesOut = await runCaptainCliCapture(app, adminHeaders, [
      'captain',
      'memories',
      childMatterId,
      '--include-inherited',
      '--captain',
      capAll.captainId,
      '--json',
    ]);
    const cliMemoriesJson = JSON.parse(cliMemoriesOut) as CaptainMatterMemoriesListResponse;
    assert.ok(cliMemoriesJson.items.some((i) => i.key === 'parent-policy'));

    const cliMemoriesOwnOut = await runCaptainCliCapture(app, adminHeaders, [
      'captain',
      'memories',
      childMatterId,
      '--no-include-inherited',
      '--captain',
      capAll.captainId,
      '--json',
    ]);
    const cliMemoriesOwnJson = JSON.parse(cliMemoriesOwnOut) as CaptainMatterMemoriesListResponse;
    assert.equal(cliMemoriesOwnJson.includeInherited, false);
    assert.equal(
      cliMemoriesOwnJson.items.some((i) => i.key === 'parent-policy'),
      false,
    );

    const cliMemGetOut = await runCaptainCliCapture(app, adminHeaders, [
      'captain',
      'memory',
      childMatterId,
      'deep-architecture',
      '--include-inherited',
      '--captain',
      capAll.captainId,
      '--json',
    ]);
    const cliMemGetJson = JSON.parse(cliMemGetOut) as CaptainMatterMemoryDetail;
    assert.equal(cliMemGetJson.content, longMemoryContent);

    const cliDelOut = await runCaptainCliCapture(app, adminHeaders, [
      'captain',
      'delegation',
      childDelegationId,
      '--captain',
      capAll.captainId,
      '--json',
    ]);
    const cliDelJson = JSON.parse(cliDelOut) as CaptainDelegationDetailResponse;
    assert.equal(cliDelJson.delegationId, childDelegationId);
    assert.equal(cliDelJson.latestChildConclusion, longChildConclusion);

    const cliTailOut = await runCaptainCliCapture(app, adminHeaders, [
      'captain',
      'session-tail',
      childWorkerPubId,
      '--turns',
      '3',
      '--captain',
      capAll.captainId,
      '--json',
    ]);
    const cliTailJson = JSON.parse(cliTailOut) as CaptainSessionTailResponse;
    assert.equal(cliTailJson.returnedTurns, 3);
    assert.equal(cliTailJson.turns[2]?.assistantText, longChildConclusion);
  } finally {
    await app.close();
    await storage?.close();
    await pglite?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('captain context tools E2E (SQLite): untruncated memory, inherited lookup, delegation/session-tail noise stripping, ACL 403, REST/MCP/CLI parity', async () => {
  await runDualDbContextToolsSuite('sqlite');
});

test('captain context tools E2E (PGlite): untruncated memory, inherited lookup, delegation/session-tail noise stripping, ACL 403, REST/MCP/CLI parity', async () => {
  await runDualDbContextToolsSuite('postgres');
});
