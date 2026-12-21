import {
  extractMentionDigest,
  formatMentionEnvelope,
  resolveMentionSummaryNeed,
  type Activity,
  type Agent,
  type Detail,
  type PierEvent,
  type PierMcpAccess,
  type EventKind,
  type Message,
  type Operation,
  type ProviderDefaults,
  type ProviderProfile,
  type ProviderWireApi,
  type ReplyImage,
  type ReplySettings,
  type RuntimeSource,
  type SessionMention,
  type StepStatus,
  type UpsertProviderInput,
} from '@ai-pier/core';
import { selectConversation } from '@ai-pier/core/agent-view';
import { PierClient, PierClientError, type PierSubscriptionOptions } from '@ai-pier/sdk';
import { getDemoScenario, type DemoScenarioId } from './demo-scenarios.ts';
import type { UiLocale } from './i18n.tsx';
import { createShowcasePlugins } from './docs-site/showcase/showcase-plugins.tsx';
import {
  createShowcaseLeadMessages,
  createShowcaseLeadSessionMeta,
  createShowcasePluginsInventory,
  isShowcaseGitSession,
  SHOWCASE_NON_GIT_SESSION_ID,
  SHOWCASE_PRIMARY_SESSION_ID,
} from './docs-site/showcase/showcase-scenarios.ts';

const previewHtmlZh = `<style>
  body{margin:0;padding:16px;font:14px/1.5 Inter,system-ui,sans-serif;color:#0f172a;background:#f8fafc}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:12px}
  .kpi{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px}
  .kpi strong{display:block;font-size:22px;color:#4338ca}
  .kpi span{font-size:12px;color:#64748b}
  button{padding:7px 12px;border-radius:8px;border:1px solid #c7d2fe;background:#eef2ff;color:#3730a3;font-weight:600;cursor:pointer}
</style>
<div class="grid">
  <div class="kpi"><strong id="latency">42 ms</strong><span id="label">当前版本 · P99 路由延迟</span></div>
  <div class="kpi"><strong id="throughput">1,280 /s</strong><span>并发会话吞吐</span></div>
</div>
<button onclick="document.getElementById('latency').textContent='74 ms';document.getElementById('throughput').textContent='640 /s';document.getElementById('label').textContent='优化前基线 · P99 路由延迟'">对比优化前基线</button>`;

const previewHtmlEn = `<style>
  body{margin:0;padding:16px;font:14px/1.5 Inter,system-ui,sans-serif;color:#0f172a;background:#f8fafc}
  .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:12px}
  .kpi{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px}
  .kpi strong{display:block;font-size:22px;color:#4338ca}
  .kpi span{font-size:12px;color:#64748b}
  button{padding:7px 12px;border-radius:8px;border:1px solid #c7d2fe;background:#eef2ff;color:#3730a3;font-weight:600;cursor:pointer}
</style>
<div class="grid">
  <div class="kpi"><strong id="latency">42 ms</strong><span id="label">Current Fix · P99 Routing Latency</span></div>
  <div class="kpi"><strong id="throughput">1,280 /s</strong><span>Concurrent Session Throughput</span></div>
</div>
<button onclick="document.getElementById('latency').textContent='74 ms';document.getElementById('throughput').textContent='640 /s';document.getElementById('label').textContent='Pre-Fix Baseline · P99 Routing Latency'">Compare Baseline</button>`;

const actionCardZh =
  '```persona-view\n' +
  JSON.stringify({
    title: '通过互动卡片触发下一步编排',
    fallback: '将决策直接发回主控会话。',
    sections: [
      {
        items: [
          {
            type: 'button',
            title: '补充跨设备压测对比说明',
            action: {
              id: 'benchmark-note',
              reply: '请补充跨设备压测的 P99 延迟和内存对比说明。',
              confirm: '将这次指令发送到示例主控会话？',
            },
          },
        ],
      },
    ],
  }) +
  '\n```';

const actionCardEn =
  '```persona-view\n' +
  JSON.stringify({
    title: 'Trigger Next Step via Interactive Card',
    fallback: 'Send the action back to the active session.',
    sections: [
      {
        items: [
          {
            type: 'button',
            title: 'Add Cross-Device Benchmark Notes',
            action: {
              id: 'benchmark-note',
              reply: 'Please add a P99 latency and memory comparison across devices.',
              confirm: 'Send this action to the showcase session?',
            },
          },
        ],
      },
    ],
  }) +
  '\n```';

function showcaseDevices(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    center: { id: 'demo-center', name: isEn ? 'Center Hub' : '本机中控', online: true },
    mac: { id: 'demo-mac', name: isEn ? 'Mac Workstation' : 'Mac 工作站', online: true },
    linux: { id: 'demo-linux', name: isEn ? 'Linux Devbox' : 'Linux 开发机', online: true },
    bench: { id: 'demo-bench', name: isEn ? 'Load-Test Node' : '压测节点', online: true },
  };
}

const exampleRuntimes = [
  {
    id: 'codex',
    label: 'Codex',
    canCreate: true,
    canFork: true,
    supportedWireApis: ['openai-responses'],
  },
  {
    id: 'claude',
    label: 'Claude Code',
    canCreate: true,
    canFork: true,
    supportedWireApis: ['anthropic-messages'],
  },
  { id: 'agy-app', label: 'Agy App', canCreate: true },
  { id: 'agy', label: 'Agy CLI', canCreate: true },
  { id: 'workflow', label: 'Workflow', canCreate: true },
] as const satisfies readonly RuntimeSource[];

type ExampleAgent = (typeof exampleRuntimes)[number]['id'];

function exampleRuntime(agent: Agent) {
  const runtime = exampleRuntimes.find(({ id }) => id === agent);
  if (!runtime) throw new PierClientError('agent_not_found', '示例运行时不存在。', 404);
  return runtime;
}

const at = (offset = 0) => new Date(Date.now() + offset).toISOString();

interface DemoSessionSeed {
  id: string;
  agent: ExampleAgent;
  title: string;
  cwd: string;
  device?: { id: string; name: string; online: boolean };
  pierMcp?: PierMcpAccess;
  activity?: Activity;
  rich?: boolean;
  multiSegment?: boolean;
  updatedOffsetMs?: number;
  intro: string;
  userAsk?: string;
}

function makeDetail(seed: DemoSessionSeed, locale: UiLocale): Detail {
  const isEn = locale === 'en';
  const stamp = at(seed.updatedOffsetMs ?? -120_000);
  const turnId = seed.id + '-turn-0';
  const messages: Message[] = seed.multiSegment
    ? createShowcaseLeadMessages(seed.id, locale, at)
    : seed.rich
      ? [
          {
            id: seed.id + '-ask',
            role: 'user',
            at: stamp,
            text:
              seed.userAsk ??
              (isEn
                ? 'Summarize cross-device collaboration status and performance baseline with an interactive dashboard.'
                : '整理当前多设备协作状态与性能基线，并输出可交互验收看板。'),
          },
          {
            id: seed.id + '-reason',
            role: 'assistant',
            text: isEn
              ? 'Pulled root-cause context from Linux Devbox Agy App (stream buffer waited for 64KB before flush). Reproducing and fixing locally on Mac.'
              : '已读取开发机 Agy App 会话上下文（流式帧缓冲未按 chunk flush），开始在 Mac 本地复现并修复。',
            presentation: { kind: 'reasoning' },
          },
          {
            id: seed.id + '-plan',
            role: 'assistant',
            text: isEn ? 'Cross-Device Context Handoff Fix Plan' : '跨设备上下文接力修复计划',
            presentation: {
              kind: 'plan',
              steps: isEn
                ? [
                    {
                      text: 'Adopt root cause & stack trace from Linux Devbox Agy App session',
                      status: 'completed',
                    },
                    {
                      text: 'Flush chunks immediately and verify P99 latency on the load-test node',
                      status: 'completed',
                    },
                  ]
                : [
                    { text: '承接 Linux 开发机 Agy App 定位的根因与堆栈', status: 'completed' },
                    { text: '修复流式 flush 并在压测节点回归 P99 延迟指标', status: 'completed' },
                  ],
            },
          },
          {
            id: seed.id + '-read',
            role: 'tool',
            text: '',
            presentation: {
              kind: 'tool',
              name: 'session_read',
              actionKind: 'read',
              readPath: 'benchmarks/p99-summary.json',
              status: 'completed',
            },
          },
          {
            id: seed.id + '-cmd',
            role: 'tool',
            text: '',
            presentation: {
              kind: 'tool',
              name: 'shell',
              callId: 'verify-suite',
              actionKind: 'command',
              command: { text: 'pnpm verify:mesh && pnpm build' },
              status: 'completed',
              input: { concurrency: 1 },
              output: 'All 18 checks passed · P99=42ms',
              durationMs: 620,
              exitCode: 0,
            },
          },
          {
            id: seed.id + '-diff',
            role: 'tool',
            text: '',
            presentation: {
              kind: 'tool',
              name: isEn ? 'Update streaming flush contract' : '拆分 Stack PR 契约',
              status: 'completed',
              changes: [
                {
                  path: 'packages/core/src/route.ts',
                  kind: 'update',
                  diff: '@@ -12,2 +12,3 @@\n- batchSize: 100\n+ batchSize: 256\n+ stackPrBoundary: true',
                },
              ],
            },
          },
          {
            id: seed.id + '-chart',
            role: 'assistant',
            text: '',
            presentation: {
              kind: 'attachment',
              imageSource: 'generated',
              imageKey: 'chart',
              mediaType: 'image/png',
              name: isEn ? 'Multi-Node Throughput & Latency' : '多节点吞吐与延迟对比',
            },
          },
          {
            id: seed.id + '-result',
            sourceMessageId: seed.id + '-summary',
            role: 'assistant',
            phase: 'final_answer',
            text:
              seed.intro +
              (isEn
                ? '\n\n| Device | Runtime | Session Role | Metric |\n| --- | --- | --- | ---: |\n| Mac Workstation | Codex | Streaming flush fix & local verification | 60 fps |\n| Linux Devbox | Agy App | Production stack trace & root cause | P99 42ms |\n| Linux Devbox | Claude Code | Gateway idempotency & chunked uploads | 100% pass |\n| Load-Test Node | Agy CLI | 1,000+ session load test & SSE resync | 1,280 req/s |'
                : '\n\n| 设备 | 运行时 | 会话职责 | 指标 |\n| --- | --- | --- | ---: |\n| Mac 工作站 | Codex | 流式输出修复与本地联调 | 60 fps |\n| Linux 开发机 | Agy App | 线上堆栈与根因定位 | P99 42ms |\n| Linux 开发机 | Claude Code | 网关幂等键与大附件分片 | 100% pass |\n| 压测节点 | Agy CLI | 千级会话压测与断线补读 | 1,280 req/s |'),
          },
          {
            id: seed.id + '-viz',
            sourceMessageId: seed.id + '-summary',
            role: 'assistant',
            phase: 'final_answer',
            text: '',
            presentation: {
              kind: 'visualization',
              htmlKey: 'report',
              mode: 'regular',
              title: isEn
                ? 'Multi-Device Verification · Interactive HTML Dashboard'
                : '多端交付验收 · HTML 交互看板',
            },
          },
          {
            id: seed.id + '-card',
            role: 'assistant',
            text: '',
            presentation: {
              kind: 'card',
              card: {
                type: 'pier.mission',
                version: 1,
                summary: isEn ? 'Open Substrate Verification Passed' : '开放底座能力验证通过',
                data: { protocol: 'HTTP + SSE + MCP', ownership: 'native-first' },
              },
            },
          },
          {
            id: seed.id + '-action',
            sourceMessageId: seed.id + '-summary',
            role: 'assistant',
            phase: 'final_answer',
            text: isEn ? actionCardEn : actionCardZh,
          },
        ]
      : [
          {
            id: seed.id + '-ask',
            role: 'user',
            at: stamp,
            text:
              seed.userAsk ??
              (isEn
                ? `Own context and delivery for "${seed.title}".`
                : `负责「${seed.title}」的上下文沉淀与执行交付。`),
          },
          {
            id: seed.id + '-ans',
            role: 'assistant',
            phase: 'final_answer',
            text: seed.intro,
          },
        ];

  return {
    session: {
      id: seed.id,
      nativeId: seed.id,
      agent: seed.agent,
      agentLabel: exampleRuntime(seed.agent).label,
      cwd: seed.cwd,
      title: seed.title,
      updatedAt: stamp,
      activity: seed.activity ?? { state: 'idle' },
      ...(seed.pierMcp && { pierMcp: seed.pierMcp }),
      ...(seed.device && { device: seed.device }),
    },
    access: { mode: 'reply' },
    acceptsImages: true,
    canReview: true,
    canConfigureReply: true,
    canFork: seed.agent === 'codex' || seed.agent === 'claude',
    forkRequiresPrompt: seed.agent === 'claude',
    turns: [
      {
        id: turnId,
        status: 'completed',
        startedAt: stamp,
        completedAt: at(-107_000),
        durationMs: 13_000,
      },
    ],
    messages: messages.map((m) => ({ ...m, turnId })),
  };
}

type Subscription = {
  receive(event: PierEvent): void;
  options: PierSubscriptionOptions;
  cursor: number;
};

export function createExampleSource(
  scenarioId: DemoScenarioId = 'context',
  locale: UiLocale = 'zh',
) {
  const isEn = locale === 'en';
  const scenario = getDemoScenario(scenarioId, locale);
  const { center, mac, linux, bench } = showcaseDevices(locale);
  const previewHtml = isEn ? previewHtmlEn : previewHtmlZh;

  const crossDevicePrompt = formatMentionEnvelope(
    isEn
      ? 'Fix the payment callback streaming timeout here on Mac using the root cause found on the devbox, and add a latency comparison.'
      : '按开发机上刚定位的根因，在 Mac 这边直接修一下支付回调流式输出超时，并补充压测对比。',
    [
      {
        sessionId: 'demo-devbox-agy',
        title: isEn ? 'Investigate Payment Callback Timeout' : '排查支付回调超时与堆栈定位',
        agent: 'agy-app',
        deviceName: linux.name,
        cwd: '/workspace/payment-gateway',
        hasSummary: false,
      },
    ],
  );

  const leadMeta = createShowcaseLeadSessionMeta(locale);

  const seeds: DemoSessionSeed[] = isEn
    ? [
        {
          id: SHOWCASE_PRIMARY_SESSION_ID,
          agent: 'codex',
          title: 'Fix Payment Callback Streaming Timeout',
          cwd: '/Users/dev/payment-gateway',
          device: mac,
          pierMcp: 'read-write',
          rich: true,
          updatedOffsetMs: -10_000,
          intro:
            '**Fixed using live context from the Linux Devbox Agy App session.** Zero manual copy-paste — pulled the exact stack trace and root cause via cross-device `@mention`, switched to immediate per-chunk flush, and verified regressions across devices.',
          userAsk: crossDevicePrompt,
        },
        {
          id: leadMeta.id,
          agent: 'claude',
          title: leadMeta.title,
          cwd: '/workspace/ai-pier-gateway',
          device: linux,
          pierMcp: 'read-write',
          multiSegment: true,
          updatedOffsetMs: -15_000,
          intro: leadMeta.intro,
        },
        {
          id: 'demo-devbox-agy',
          agent: 'agy-app',
          title: 'Investigate Payment Callback Timeout',
          cwd: '/workspace/payment-gateway',
          device: linux,
          pierMcp: 'read-write',
          updatedOffsetMs: -35_000,
          intro:
            'Root cause isolated: `stream-writer.ts` buffered chunks up to 64KB before calling `flush()`, causing an 8.2s TTFB timeout on slow links. Flushing per chunk and disabling upstream proxy buffering resolves it.',
          userAsk:
            'Investigate intermittent first-byte timeouts on the payment callback streaming endpoint.',
        },
        {
          id: 'demo-devbox-claude',
          agent: 'claude',
          title: 'Gateway Idempotency & Chunked Uploads',
          cwd: '/workspace/ai-pier-gateway',
          device: linux,
          pierMcp: 'read-write',
          activity: { state: 'running', since: at(-45_000) },
          updatedOffsetMs: -45_000,
          intro:
            'Implementing idempotent WSS delivery and cross-device chunked attachment caching. 18 edge unit tests passing; running flaky-network retry regression.',
        },
        {
          id: 'demo-mac-agy',
          agent: 'agy-app',
          title: 'Mobile Triage & Filter UX Polish',
          cwd: '/Users/dev/ai-pier-web',
          device: mac,
          pierMcp: 'read-write',
          activity: { state: 'waiting-approval', since: at(-20_000) },
          updatedOffsetMs: -55_000,
          intro:
            'Completed 390px touch layout, attention triage sidebar, and cross-device `@mention` popover polish. Waiting for approval to merge.',
        },
        {
          id: SHOWCASE_NON_GIT_SESSION_ID,
          agent: 'codex',
          title: 'Scratch Release Notes (Non-Git Dir)',
          cwd: '/Users/dev/scratch-notes',
          device: mac,
          updatedOffsetMs: -65_000,
          intro:
            'This session runs in `/Users/dev/scratch-notes`, which is **not a Git repository**. Open **Tools ⌄** in the top bar: Files, Terminal, Preview, and Screen remain available while **Git automatically hides via `watchVisibility()`**.',
          userAsk: 'Draft local release checklist in a plain non-Git folder.',
        },
        {
          id: 'demo-bench-agy',
          agent: 'agy',
          title: '1,000+ Session Load Test & SSE Resync',
          cwd: '/workspace/ai-pier-bench',
          device: bench,
          pierMcp: 'read-write',
          updatedOffsetMs: -85_000,
          intro:
            '1,005 concurrent session filter average: 11 ms. P99 routing latency dropped from 74 ms to 42 ms, and Last-Event-ID disconnect resync passed.',
        },
      ]
    : [
        {
          id: SHOWCASE_PRIMARY_SESSION_ID,
          agent: 'codex',
          title: '支付回调流式输出超时修复',
          cwd: '/Users/dev/payment-gateway',
          device: mac,
          pierMcp: 'read-write',
          rich: true,
          updatedOffsetMs: -10_000,
          intro:
            '**已直接承接 Linux 开发机 Agy App 的排查上下文完成修复。** 未做任何手动复制粘贴，通过跨设备 `@` 引用直接拿到堆栈与根因，已改为按块即时 flush 并通过多端回归验收。',
          userAsk: crossDevicePrompt,
        },
        {
          id: leadMeta.id,
          agent: 'claude',
          title: leadMeta.title,
          cwd: '/workspace/ai-pier-gateway',
          device: linux,
          pierMcp: 'read-write',
          multiSegment: true,
          updatedOffsetMs: -15_000,
          intro: leadMeta.intro,
        },
        {
          id: 'demo-devbox-agy',
          agent: 'agy-app',
          title: '排查支付回调超时与堆栈定位',
          cwd: '/workspace/payment-gateway',
          device: linux,
          pierMcp: 'read-write',
          updatedOffsetMs: -35_000,
          intro:
            '根因已定位：`stream-writer.ts` 在缓冲阈值达到 64KB 前未触发 `flush()`，导致 SSE 首字节在弱网下超时 8.2s；改为按 chunk 立即 flush 并在响应头关闭代理缓冲即可消除。',
          userAsk: '在开发机排查线上支付回调流式接口偶尔首字节超时的根因和堆栈。',
        },
        {
          id: 'demo-devbox-claude',
          agent: 'claude',
          title: '网关幂等键与大附件分片改造',
          cwd: '/workspace/ai-pier-gateway',
          device: linux,
          pierMcp: 'read-write',
          activity: { state: 'running', since: at(-45_000) },
          updatedOffsetMs: -45_000,
          intro:
            '正在落地 WSS 幂等投递与跨设备大附件分片缓存，已通过 18 项边界单测，正在跑弱网重试回归。',
        },
        {
          id: 'demo-mac-agy',
          agent: 'agy-app',
          title: '移动端注意力分流与筛选交互调优',
          cwd: '/Users/dev/ai-pier-web',
          device: mac,
          pierMcp: 'read-write',
          activity: { state: 'waiting-approval', since: at(-20_000) },
          updatedOffsetMs: -55_000,
          intro:
            '已完成移动端 390px 触控布局、注意力分流侧栏与跨设备 `@` 提及弹窗交互优化，等待放行合并。',
        },
        {
          id: SHOWCASE_NON_GIT_SESSION_ID,
          agent: 'codex',
          title: '本地发布备忘（非 Git 目录）',
          cwd: '/Users/dev/scratch-notes',
          device: mac,
          updatedOffsetMs: -65_000,
          intro:
            '当前会话工作目录 `/Users/dev/scratch-notes` **不是 Git 仓库**。点开顶栏「**工具 ⌄**」可见：文件、终端、预览、屏幕正常显示，而 **Git 项已通过 `watchVisibility()` 自动隐藏**。',
          userAsk: '在非 Git 临时目录整理发版备忘清单。',
        },
        {
          id: 'demo-bench-agy',
          agent: 'agy',
          title: '千级会话筛选与 SSE 断线补读压测',
          cwd: '/workspace/ai-pier-bench',
          device: bench,
          pierMcp: 'read-write',
          updatedOffsetMs: -85_000,
          intro:
            '1,005 条并发会话检索均值 11ms，P99 路由延迟从 74ms 降至 42ms，断线后 Last-Event-ID 补读回归通过。',
        },
      ];

  const primarySessionId = SHOWCASE_PRIMARY_SESSION_ID;
  const records = new Map<string, Detail>(seeds.map((seed) => [seed.id, makeDetail(seed, locale)]));
  const revisions = new Map<string, number>();
  const images = new Map<string, Blob>();
  const operations = new Map<string, Operation>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const events: PierEvent[] = [];
  const subscriptions = new Set<Subscription>();
  let cursor = 0;
  let online = true;
  let demoPluginsInventory = createShowcasePluginsInventory(locale).map((entry) => ({
    ...entry,
    enabled: entry.installed,
    originKind: entry.official ? 'official' : 'local',
  }));
  let demoPluginRestartRequired = false;

  function record(id: string) {
    const detail = records.get(id);
    if (!detail) throw new PierClientError('session_not_found', '示例会话不存在。', 404);
    return detail;
  }

  function deliver(subscription: Subscription, event: PierEvent) {
    if (subscription.options.session && subscription.options.session !== event.sessionId) return;
    subscription.cursor = event.cursor;
    subscription.receive(event);
  }

  function emit(detail: Detail, type: EventKind, turnId?: string) {
    const event: PierEvent = {
      type,
      turnId,
      sessionId: detail.session.id,
      agent: detail.session.agent,
      source: 'native',
      cursor: ++cursor,
      observedAt: at(),
    };
    events.push(event);
    if (events.length > 80) events.shift();
    if (online) for (const subscription of subscriptions) deliver(subscription, event);
  }

  function update(detail: Detail, type: EventKind, turnId?: string) {
    const sessionId = detail.session.id;
    const changedActivity =
      record(sessionId).session.activity.state !== detail.session.activity.state;
    records.set(sessionId, detail);
    revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
    if (changedActivity) emit(detail, 'session.activity', turnId);
    emit(detail, type, turnId);
  }

  function ready(subscription: Subscription, reset: boolean) {
    if (reset) subscription.cursor = cursor;
    subscription.options.onReady?.(subscription.cursor, reset);
    for (const event of events)
      if (event.cursor > subscription.cursor) deliver(subscription, event);
  }

  function finish(
    id: string,
    status: Extract<StepStatus, 'completed' | 'interrupted'>,
    text: string,
  ) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    const detail = record(id);
    const turn = detail.turns!.at(-1)!;
    const session = {
      ...detail.session,
      activity: { state: status === 'completed' ? 'idle' : 'interrupted' } satisfies Activity,
      updatedAt: at(),
    };
    const messages = detail.messages.map((message) =>
      message.turnId === turn.id && message.presentation?.kind === 'tool'
        ? { ...message, presentation: { ...message.presentation, status, output: text } }
        : message,
    );
    messages.push({
      id: turn.id + '-answer',
      turnId: turn.id,
      role: 'assistant',
      text,
      phase: 'final_answer',
    });
    update(
      {
        ...detail,
        session,
        interruptibleTurnId: undefined,
        messages,
        turns: [...detail.turns!.slice(0, -1), { ...turn, status, completedAt: at() }],
      },
      status === 'completed' ? 'turn.completed' : 'turn.interrupted',
      turn.id,
    );
  }

  function start(sessionId: string, text: string, approval: boolean, files: readonly ReplyImage[]) {
    const detail = record(sessionId);
    if (detail.access.mode !== 'reply') return false;
    if (detail.session.activity.state === 'running') return false;
    const id = 'example-' + (cursor + 1);
    const activity = {
      state: approval ? 'waiting-approval' : 'running',
      since: at(),
    } satisfies Activity;
    const input: Message[] = [{ id: id + '-question', turnId: id, at: at(), role: 'user', text }];
    for (const [index, image] of files.entries()) {
      const imageKey = id + '-image-' + index;
      images.set(
        imageKey,
        new Blob([Uint8Array.from(atob(image.data), (byte) => byte.charCodeAt(0))], {
          type: image.mediaType,
        }),
      );
      input.push({
        id: imageKey,
        turnId: id,
        role: 'user',
        text: '',
        presentation: {
          kind: 'attachment',
          name: '示例图片 ' + (index + 1),
          imageKey,
          mediaType: image.mediaType,
          imageSource: 'input',
        },
      });
    }
    update(
      {
        ...detail,
        session: { ...detail.session, activity },
        interruptibleTurnId: id,
        turns: [...detail.turns!, { id, status: 'running', startedAt: activity.since }],
        messages: [
          ...detail.messages,
          ...input,
          {
            id: id + '-tool',
            turnId: id,
            role: 'tool',
            text: '',
            presentation: {
              kind: 'tool',
              name: approval
                ? isEn
                  ? 'High-Risk Release Approval'
                  : '高风险发布审批'
                : isEn
                  ? 'MCP Cross-Session Dispatch'
                  : 'MCP 跨会话协同调度',
              status: 'running',
              callId: id,
            },
          },
        ],
      },
      approval ? 'approval.requested' : 'turn.started',
      id,
    );
    if (!approval) {
      timers.set(
        sessionId,
        setTimeout(() => {
          let answer = isEn
            ? `Received and synced to peer node: ${text.slice(0, 60)}`
            : `已收到并同步至当前节点：${text.slice(0, 60)}`;
          if (
            sessionId === primarySessionId &&
            /根因|压测|验证|修复|root cause|benchmark|verify|fix/i.test(text)
          ) {
            answer = scenario.report;
          }
          finish(sessionId, 'completed', answer);
        }, 2400),
      );
    }
    return id;
  }

  const source = {
    subscribe(receive: Subscription['receive'], options: PierSubscriptionOptions = {}) {
      const subscription = { receive, options, cursor: options.after ?? cursor };
      subscriptions.add(subscription);
      queueMicrotask(() => {
        if (!subscriptions.has(subscription)) return;
        if (online) ready(subscription, false);
        else options.onError?.('示例连接已断开', false);
      });
      return () => subscriptions.delete(subscription);
    },
    disconnect() {
      online = false;
      for (const { options } of subscriptions) options.onError?.('示例连接已断开', false);
    },
    reconnect(reset = false) {
      online = true;
      for (const subscription of subscriptions) ready(subscription, reset);
    },
    async image(_id: string, key: string, options?: { size?: 'thumb' | 'full' }) {
      const uploaded = images.get(key);
      if (uploaded) return uploaded;
      if (key !== 'chart') throw new Error('未知示例图片');
      const canvas = document.createElement('canvas');
      const scale = options?.size === 'thumb' ? 1 : 2;
      canvas.width = 360 * scale;
      canvas.height = 196 * scale;
      const ctx = canvas.getContext('2d')!;
      ctx.scale(scale, scale);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, 360, 196);
      ctx.fillStyle = '#0f172a';
      ctx.font = '600 15px Inter, system-ui';
      ctx.fillText(
        isEn ? 'Multi-Node Throughput & P99 Latency' : '多节点吞吐与 P99 延迟对比',
        20,
        30,
      );
      ctx.font = '12px Inter, system-ui';
      const rows = isEn
        ? [
            { label: 'Pre-Fix Baseline', value: 74, text: '74 ms', color: '#94a3b8' },
            { label: 'Chunk Flush Fix', value: 42, text: '42 ms (-42%)', color: '#4338ca' },
          ]
        : [
            { label: '优化前基线', value: 74, text: '74 ms', color: '#94a3b8' },
            { label: 'v2.0 多端协同', value: 42, text: '42 ms (-42%)', color: '#4338ca' },
          ];
      rows.forEach((row, index) => {
        const y = 64 + 54 * index;
        ctx.fillStyle = '#334155';
        ctx.fillText(row.label, 20, y + 14);
        ctx.fillStyle = row.color;
        ctx.fillRect(118, y, row.value * 2.2, 20);
        ctx.fillStyle = '#0f172a';
        ctx.fillText(row.text, 126 + row.value * 2.2, y + 14);
      });
      return new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('无法生成示例图片')))),
      );
    },
  };

  const models = {
    current: { model: 'demo-flagship', effort: 'high' },
    controls: { model: true, effort: true },
    models: [
      {
        id: 'demo-flagship',
        name: isEn ? 'Flagship Reasoning' : '旗舰推理模型',
        isDefault: true,
        acceptsImages: true,
        defaultEffort: 'high',
        efforts: [
          { id: 'medium', description: isEn ? 'Balanced' : '均衡' },
          { id: 'high', description: isEn ? 'Deep' : '深入' },
        ],
      },
      {
        id: 'demo-fast',
        name: isEn ? 'Fast Execution' : '高速执行模型',
        acceptsImages: true,
        defaultEffort: 'medium',
        efforts: [{ id: 'medium', description: isEn ? 'Balanced' : '均衡' }],
      },
    ],
  };

  const permissionModes = [
    {
      id: 'default',
      label: isEn ? 'Ask Approval' : '请求批准',
      description: isEn
        ? 'Require confirmation before high-risk tool actions.'
        : '高风险工具执行前发起 Gate 确认。',
    },
    {
      id: 'full-access',
      label: isEn ? 'Full Access' : '完全访问',
      description: isEn
        ? 'Run tools autonomously inside trusted workspaces.'
        : '在可信工作区中无需逐项授权。',
      requiresConfirmation: true,
    },
  ];

  const creationSources = (agents: readonly ExampleAgent[]) => ({
    creationAgents: [...agents],
    creationAgentLabels: Object.fromEntries(
      agents.map((agent) => [agent, exampleRuntime(agent).label]),
    ),
  });

  const devices = [
    {
      ...center,
      role: 'center',
      ...creationSources(['codex', 'claude', 'workflow']),
      sessionCount: 2,
    },
    { ...mac, role: 'node', ...creationSources(['agy-app', 'claude', 'codex']), sessionCount: 3 },
    { ...linux, role: 'node', ...creationSources(['claude', 'codex', 'agy']), sessionCount: 3 },
    { ...bench, role: 'node', ...creationSources(['agy', 'codex']), sessionCount: 3 },
  ];

  const demoProviders = new Map<string, ProviderProfile>([
    [
      'magpie-openai',
      {
        id: 'magpie-openai',
        label: 'Magpie · OpenAI',
        mode: 'proxy',
        source: 'custom',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:3425/v1',
        defaultModel: 'gpt-5.4',
        models: ['gpt-5.4', 'gpt-5.3-codex'],
        hasCredentials: true,
      },
    ],
    [
      'cliproxyapi-anthropic',
      {
        id: 'cliproxyapi-anthropic',
        label: isEn ? 'CLIProxyAPI · Anthropic' : 'CLIProxyAPI · Anthropic',
        mode: 'proxy',
        source: 'custom',
        wireApi: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:8317',
        defaultModel: 'claude-sonnet-4-5',
        models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
        hasCredentials: true,
      },
    ],
    [
      'local-gateway',
      {
        id: 'local-gateway',
        label: 'Local Extension Gateway',
        mode: 'proxy',
        source: 'extension',
        extensionId: 'example-router',
        wireApi: 'openai-responses',
        baseUrl: 'http://127.0.0.1:4000/v1',
        defaultModel: 'gpt-5.4',
        models: ['gpt-5.4', 'gpt-5.3-codex'],
        hasCredentials: true,
      },
    ],
  ]);

  const demoProviderDefaults: ProviderDefaults = {
    'openai-responses': 'magpie-openai',
  };

  function listDemoProviders(wireApi?: string): ProviderProfile[] {
    const native: ProviderProfile = {
      id: 'native',
      label: isEn ? 'Native (Default)' : '原生（默认）',
      mode: 'native',
      source: 'native',
      hasCredentials: true,
    };
    const proxies = [...demoProviders.values()]
      .filter((p) => !wireApi || p.wireApi === wireApi)
      .map((p) => ({
        ...p,
        isDefault: Boolean(p.wireApi && demoProviderDefaults[p.wireApi] === p.id),
      }));
    return [native, ...proxies];
  }

  function create(input: {
    deviceId?: string;
    agent: Agent;
    cwd: string;
    text: string;
    pierMcp?: PierMcpAccess;
    settings?: ReplySettings;
    requestId: string;
    images?: ReplyImage[];
  }) {
    const prior = operations.get(input.requestId)?.receipt;
    if (prior) return prior;
    const runtime = exampleRuntime(input.agent);
    const device = input.deviceId
      ? devices.find(({ id }) => id === input.deviceId && id !== center.id)
      : undefined;
    const provider =
      input.settings?.provider && input.settings.provider !== 'native'
        ? input.settings.provider
        : undefined;
    const id = 'example-session-' + input.requestId.slice(0, 8);
    records.set(id, {
      session: {
        id,
        nativeId: input.requestId,
        cwd: input.cwd,
        agent: input.agent,
        agentLabel: runtime.label,
        title: input.text.trim().slice(0, 56) || '新建示例会话',
        updatedAt: at(),
        activity: { state: 'idle' },
        ...(device && { device: { id: device.id, name: device.name, online: device.online } }),
        ...(input.pierMcp && { pierMcp: input.pierMcp }),
        ...(provider && { provider }),
      },
      access: { mode: 'reply' },
      canConfigureReply: true,
      acceptsImages: true,
      canReview: true,
      canFork: runtime.id === 'codex' || runtime.id === 'claude',
      forkRequiresPrompt: runtime.id === 'claude',
      ...(provider && { provider }),
      turns: [],
      messages: [],
    });
    emit(record(id), 'session.discovered');
    for (const { options } of subscriptions) options.onCatalog?.(cursor);
    const turnId = start(id, input.text, false, input.images ?? []) || undefined;
    const receipt = { sessionId: id, nativeId: input.requestId, turnId };
    operations.set(input.requestId, {
      requestId: input.requestId,
      sessionId: id,
      cwd: input.cwd,
      kind: 'message',
      recordedAt: at(),
      state: 'completed',
      receipt,
    });
    return receipt;
  }

  function fork(
    sourceId: string,
    input: { text?: string; images?: ReplyImage[]; settings?: ReplySettings; requestId: string },
  ) {
    const prior = operations.get(input.requestId)?.receipt;
    if (prior) return prior;
    const original = record(sourceId);
    const provider =
      input.settings?.provider && input.settings.provider !== 'native'
        ? input.settings.provider
        : undefined;
    const id = 'example-fork-' + input.requestId.slice(0, 8);
    const clonedMessages = structuredClone(original.messages);
    const clonedTurns = structuredClone(original.turns ?? []);
    records.set(id, {
      ...original,
      session: {
        ...original.session,
        id,
        nativeId: input.requestId,
        title: `${original.session.title}（Fork）`,
        updatedAt: at(),
        activity: { state: 'idle' },
        provider,
      },
      provider,
      canFork: true,
      forkRequiresPrompt: original.session.agent === 'claude',
      messages: clonedMessages,
      turns: clonedTurns,
    });
    emit(record(id), 'session.discovered');
    for (const { options } of subscriptions) options.onCatalog?.(cursor);
    const turnId = input.text?.trim()
      ? start(id, input.text, false, input.images ?? []) || undefined
      : undefined;
    const receipt = { sessionId: id, nativeId: input.requestId, ...(turnId && { turnId }) };
    operations.set(input.requestId, {
      requestId: input.requestId,
      sessionId: id,
      cwd: original.session.cwd,
      kind: 'fork',
      recordedAt: at(),
      state: 'completed',
      receipt,
    });
    return receipt;
  }

  const demoDismissals: Record<string, string> = {};
  const demoFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), location.origin);
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    const data = () => JSON.parse(String(init?.body));
    const json = (value: unknown) => Response.json(value);
    try {
      if (path === '/api/plugins' && method === 'GET') return json([]);
      if (path === '/api/plugin-management' && method === 'GET') {
        return json({
          plugins: demoPluginsInventory,
          restartRequired: demoPluginRestartRequired,
        });
      }
      const pluginMgmtMatch =
        /^\/api\/plugin-management\/([^/]+)\/(install|remove|enable|disable)$/.exec(path);
      if (pluginMgmtMatch && method === 'POST') {
        const pluginId = decodeURIComponent(pluginMgmtMatch[1]);
        const action = pluginMgmtMatch[2];
        demoPluginsInventory = demoPluginsInventory.map((entry) =>
          entry.id === pluginId && entry.managed
            ? {
                ...entry,
                installed: action === 'install' || (entry.installed && action !== 'remove'),
                enabled: action === 'install' || action === 'enable',
              }
            : entry,
        );
        demoPluginRestartRequired = demoPluginsInventory.some(
          (entry) => entry.managed && entry.enabled !== entry.active,
        );
        return json({
          plugins: demoPluginsInventory,
          restartRequired: demoPluginRestartRequired,
        });
      }
      if (path === '/api/plugins/git/status' && method === 'GET') {
        const sid = url.searchParams.get('sessionId') ?? '';
        const detail = records.get(sid);
        return json({
          isGitRepo: isShowcaseGitSession(sid, detail?.session.cwd),
        });
      }
      if (path === '/api/runtimes') return json(exampleRuntimes);
      if (path === '/api/directories')
        return json({
          home: '/workspace',
          current: '/workspace',
          entries: [
            { path: '/workspace/checkout-api', name: 'checkout-api', isRepo: true },
            { path: '/workspace/web-console', name: 'web-console', isRepo: true },
            { path: '/workspace/infra-deploy', name: 'infra-deploy', isRepo: true },
          ],
          suggested: [
            { path: '/workspace/checkout-api', name: 'checkout-api', isRepo: true },
            { path: '/workspace/web-console', name: 'web-console', isRepo: true },
            { path: '/workspace/infra-deploy', name: 'infra-deploy', isRepo: true },
          ],
        });
      if (path === '/api/providers' && method === 'GET')
        return json(listDemoProviders(url.searchParams.get('wireApi') ?? undefined));
      if (path === '/api/providers/defaults' && method === 'GET')
        return json({ defaults: { ...demoProviderDefaults } });
      const defaultMatch = /^\/api\/providers\/defaults\/([^/]+)$/.exec(path);
      if (defaultMatch && method === 'PUT') {
        const wireApi = decodeURIComponent(defaultMatch[1]) as ProviderWireApi;
        const body = data() as { providerId: string | null };
        if (!body.providerId || body.providerId === 'native') {
          delete demoProviderDefaults[wireApi];
        } else {
          demoProviderDefaults[wireApi] = body.providerId;
        }
        return json({ defaults: { ...demoProviderDefaults } });
      }
      if (path === '/api/providers/probe' && method === 'POST') {
        const body = data() as { wireApi?: string; baseUrl?: string };
        return json({
          ok: true,
          status: 200,
          latencyMs: 14,
          models:
            body.wireApi === 'anthropic-messages'
              ? ['claude-sonnet-4-5', 'claude-opus-4-1']
              : ['gpt-5.4', 'gpt-5.3-codex'],
        });
      }
      const providerMatch = /^\/api\/providers\/([^/]+)(?:\/(probe|models))?$/.exec(path);
      if (providerMatch) {
        const providerId = decodeURIComponent(providerMatch[1]);
        const action = providerMatch[2];
        if (method === 'GET' && action === 'models') {
          const profile = demoProviders.get(providerId);
          const list = profile?.models ?? (profile?.defaultModel ? [profile.defaultModel] : []);
          return json({
            controls: { model: true, effort: false },
            ...(profile?.defaultModel && { current: { model: profile.defaultModel } }),
            models: list.map((id, index) => ({
              id,
              name: id,
              isDefault: index === 0,
              efforts: [],
              acceptsImages: true,
            })),
          });
        }
        if (method === 'PUT' && !action) {
          const body = data() as Omit<UpsertProviderInput, 'id'>;
          const profile: ProviderProfile = {
            id: providerId,
            label: body.label,
            mode: 'proxy',
            source: 'custom',
            wireApi: body.wireApi,
            baseUrl: body.baseUrl,
            ...(body.defaultModel && { defaultModel: body.defaultModel }),
            ...(body.models?.length && { models: body.models }),
            ...(body.apiKeyEnv && { apiKeyEnv: body.apiKeyEnv }),
            hasCredentials: !!(body.apiKey || body.apiKeyEnv),
          };
          demoProviders.set(providerId, profile);
          return json(profile);
        }
        if (method === 'DELETE' && !action) {
          demoProviders.delete(providerId);
          for (const key of Object.keys(demoProviderDefaults) as ProviderWireApi[]) {
            if (demoProviderDefaults[key] === providerId) delete demoProviderDefaults[key];
          }
          return json({ ok: true });
        }
        if (method === 'POST' && action === 'probe') {
          const profile = demoProviders.get(providerId);
          return json({
            ok: true,
            status: 200,
            latencyMs: 12,
            models: profile?.models ?? (profile?.defaultModel ? [profile.defaultModel] : []),
          });
        }
      }
      if (path === '/api/attention/dismissals' && method === 'GET') {
        return json({ dismissals: { ...demoDismissals } });
      }
      if (path === '/api/attention/dismiss' && method === 'POST') {
        const items = (data().items ?? []) as Array<{ sessionId: string; updatedAt: string }>;
        for (const item of items) {
          if (item.sessionId && item.updatedAt) demoDismissals[item.sessionId] = item.updatedAt;
        }
        return json({ dismissals: { ...demoDismissals } });
      }
      if (path === '/api/attention/restore' && method === 'POST') {
        const ids = data().sessionIds as string[] | undefined;
        if (!ids?.length) {
          for (const key of Object.keys(demoDismissals)) delete demoDismissals[key];
        } else {
          for (const id of ids) delete demoDismissals[id];
        }
        return json({ dismissals: { ...demoDismissals } });
      }
      if (path === '/healthz') return json({ ok: true, status: 'alive', version: 'showcase' });
      if (path === '/api/sessions' && method === 'POST') return json(create(data()));
      if (path === '/api/sessions' || path === '/api/sessions/refresh')
        return json({
          sessions: [...records.values()]
            .map(({ session }) => session)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
          issues: [],
        });
      if (path === '/api/devices')
        return json({
          id: center.id,
          name: center.name,
          role: 'hub',
          devices: [mac, linux, bench],
        });
      if (path === '/api/agent-tools') {
        const { tool, args } = data();
        if (tool === 'workspace_devices')
          return json({ changed: true, revision: '0'.repeat(64), workspaceId: center.id, devices });
        if (tool === 'workspace_session_create') return json(create(args));
        if (tool === 'sessions_find') {
          const needle = String(args.query ?? '').toLowerCase();
          const sessions = [...records.values()]
            .map(({ session }) => session)
            .filter(
              (s) =>
                !needle ||
                s.title.toLowerCase().includes(needle) ||
                s.cwd.toLowerCase().includes(needle) ||
                s.id.toLowerCase().includes(needle),
            );
          return json({
            changed: true,
            revision: '0'.repeat(64),
            workspaceId: center.id,
            totalMatches: sessions.length,
            sessions,
            issues: [],
          });
        }
        if (tool === 'session_read') {
          const detail = record(String(args.sessionId));
          const revision = (revisions.get(detail.session.id) ?? 0).toString(16).padStart(64, '0');
          return json({
            changed: true,
            revision,
            conversation: selectConversation(detail, Number(args.turns ?? 3)),
          });
        }
        if (tool === 'session_send') {
          const targetId = String(args.sessionId);
          const turnId = start(targetId, String(args.text ?? ''), false, args.images ?? []);
          if (!turnId) throw new PierClientError('session_in_use', '目标会话当前繁忙。', 409);
          return json({
            sessionId: targetId,
            requestId: args.requestId,
            receipt: { nativeId: record(targetId).session.nativeId, turnId },
          });
        }
      }
      if (path.endsWith('/creation-capabilities')) return json({ pierMcp: true });
      if (path.endsWith('/permission-modes')) return json(permissionModes);
      if (path.endsWith('/models') || path.endsWith('/create-models')) return json(models);
      if (path.startsWith('/api/operations/')) {
        const operation = operations.get(path.split('/').at(-1)!);
        if (operation) return json(operation);
        throw new PierClientError('operation_not_found', '未找到示例操作。', 404);
      }
      const match = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(path);
      if (match) {
        const id = decodeURIComponent(match[1]);
        const detail = record(id);
        const suffix = match[2];
        if (!suffix) return json(detail);
        if (suffix.startsWith('images/'))
          return new Response(
            await source.image(id, decodeURIComponent(suffix.slice(7)), {
              size: url.searchParams.get('size') === 'thumb' ? 'thumb' : 'full',
            }),
          );
        if (suffix === 'visualizations/report') return json({ html: previewHtml });
        if (suffix === 'conversation') {
          const revision = (revisions.get(id) ?? 0).toString(16).padStart(64, '0');
          const headers = { ETag: `"${revision}"` };
          return new Headers(init?.headers).get('if-none-match') === `"${revision}"`
            ? new Response(null, { status: 304, headers })
            : Response.json(
                selectConversation(detail, Number(url.searchParams.get('turns') ?? '2')),
                { headers },
              );
        }
        if (suffix === 'fork' && method === 'POST') {
          return json(fork(id, data()));
        }
        if (suffix === 'messages') {
          const {
            text: rawText,
            requestId,
            images: sentImages = [],
            mentions,
          } = data() as {
            text: string;
            requestId: string;
            images?: ReplyImage[];
            mentions?: SessionMention[];
          };
          const prior = operations.get(requestId)?.receipt;
          if (prior) return json(prior);
          let text = rawText;
          if (mentions?.length) {
            const receiver = detail.session;
            const resolved = mentions.map((m) => {
              const target = records.get(m.sessionId);
              const needSummary = resolveMentionSummaryNeed(m.mode, {
                receiverDeviceId: receiver.device?.id,
                receiverHasMcp: !!receiver.pierMcp,
                targetDeviceId: target?.session.device?.id,
              });
              return {
                sessionId: m.sessionId,
                title: target?.session.title || m.title || m.sessionId,
                agent: target?.session.agent ?? m.agent,
                deviceName: target?.session.device?.name ?? m.deviceName ?? '本机中控',
                cwd: target?.session.cwd ?? m.cwd,
                hasSummary: needSummary,
                ...(needSummary && target ? { summary: extractMentionDigest(target) } : {}),
              };
            });
            text = formatMentionEnvelope(rawText, resolved, {
              receiverHasMcp: !!receiver.pierMcp,
            });
          }
          const turnId = start(id, text, /触发审批/.test(text), sentImages);
          if (!turnId) throw new PierClientError('session_in_use', '示例会话当前不可写。', 409);
          const receipt = { nativeId: detail.session.nativeId, turnId };
          operations.set(requestId, {
            requestId,
            sessionId: id,
            cwd: detail.session.cwd,
            kind: 'message',
            recordedAt: at(),
            state: 'completed',
            receipt,
          });
          return json(receipt);
        }
        if (suffix === 'interrupt' && detail.interruptibleTurnId === data().turnId) {
          finish(id, 'interrupted', isEn ? 'Interrupted showcase turn.' : '已中断本次示例执行。');
          return json({ nativeId: detail.session.nativeId });
        }
        if (suffix === 'approvals/inspect')
          return json(
            detail.session.activity.state === 'waiting-approval'
              ? [
                  {
                    key: 'rollout-gate',
                    title: isEn ? 'Approve Progressive Rollout' : '放行灰度发布开关',
                    description: isEn
                      ? 'Confirm enabling cross-device chunked streaming and merging PR #184b?'
                      : '确认开启跨设备流式分片并放行 PR #184b 合并？',
                    choices: ['accept', 'decline'],
                  },
                ]
              : [],
          );
        if (suffix === 'approvals/decision') {
          const accepted = data().decision === 'accept';
          finish(
            id,
            accepted ? 'completed' : 'interrupted',
            accepted
              ? isEn
                ? 'Rollout approved; continuing execution.'
                : '已批准灰度放行，子任务继续推进。'
              : isEn
                ? 'Approval request declined.'
                : '已拒绝本次放行请求。',
          );
          return json({});
        }
      }
      throw new PierClientError('example_unavailable', '这项操作在示例中不可用。', 404);
    } catch (error) {
      if (!(error instanceof PierClientError)) throw error;
      return Response.json(
        { error: { code: error.code, message: error.message } },
        { status: error.status },
      );
    }
  };

  const client = new PierClient({ fetch: demoFetch });
  client.subscribe = source.subscribe;

  return {
    client,
    scenarioId,
    scenario,
    primarySessionId,
    builtinPlugins: createShowcasePlugins(locale),
    disconnect: source.disconnect,
    reconnect: source.reconnect,
    close: () => {
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
}
