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
import type { DocsOverlayManifest } from './docs-site/docs-overlay-sanitize.ts';
import { createShowcasePlugins } from './docs-site/showcase/showcase-plugins.tsx';
import {
  createShowcaseDemoSeeds,
  createShowcasePrimaryTurns,
  drawShowcaseProgressChart,
  SHOWCASE_PREVIEW_HTML,
  type ShowcaseExampleAgent,
  type ShowcaseSessionSeed,
} from './docs-site/showcase/showcase-demo-seeds.ts';
import {
  createShowcaseLeadMessages,
  createShowcasePluginsInventory,
  isShowcaseGitSession,
  SHOWCASE_PRIMARY_SESSION_ID,
} from './docs-site/showcase/showcase-scenarios.ts';

function showcaseDevices(locale: UiLocale) {
  const isEn = locale === 'en';
  return {
    center: { id: 'demo-center', name: isEn ? 'Center Hub' : '本机中控', online: true },
    mac: { id: 'demo-mac', name: isEn ? 'Mac Workstation' : 'Mac 工作站', online: true },
    linux: { id: 'demo-linux', name: isEn ? 'Linux Devbox' : 'Linux 开发机', online: true },
    bench: { id: 'demo-bench', name: isEn ? 'QA Node' : '压测节点', online: true },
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

type ExampleAgent = ShowcaseExampleAgent;

function exampleRuntime(agent: Agent) {
  const runtime = exampleRuntimes.find(({ id }) => id === agent);
  if (!runtime) throw new PierClientError('agent_not_found', '示例运行时不存在。', 404);
  return runtime;
}

const at = (offset = 0) => new Date(Date.now() + offset).toISOString();

function makeDetail(seed: ShowcaseSessionSeed, locale: UiLocale): Detail {
  const isEn = locale === 'en';
  const stamp = at(seed.updatedOffsetMs ?? -120_000);
  const turnId = seed.id + '-turn-0';
  const richBundle = seed.rich ? createShowcasePrimaryTurns(seed, locale, at) : null;
  const messages: Message[] = seed.multiSegment
    ? createShowcaseLeadMessages(seed.id, locale, at).map((m) => ({ ...m, turnId }))
    : richBundle
      ? richBundle.messages
      : [
          {
            id: seed.id + '-ask',
            turnId,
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
            turnId,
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
    canReview: seed.activity?.state === 'waiting-approval',
    canConfigureReply: true,
    canFork: seed.agent === 'codex' || seed.agent === 'claude',
    forkRequiresPrompt: seed.agent === 'claude',
    turns: richBundle
      ? richBundle.turns
      : [
          {
            id: turnId,
            status: 'completed',
            startedAt: stamp,
            completedAt: at(-107_000),
            durationMs: 13_000,
          },
        ],
    messages,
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
  overlay: DocsOverlayManifest | null = null,
) {
  const isEn = locale === 'en';
  const scenario = getDemoScenario(scenarioId, locale);
  const { center, mac, linux, bench } = showcaseDevices(locale);
  const previewHtml = SHOWCASE_PREVIEW_HTML[locale];
  const seeds = createShowcaseDemoSeeds(locale, { mac, linux, bench }, at);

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
        canReview: approval || detail.canReview,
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
            /根因|压测|验证|修复|延迟|收尾|对齐|root cause|benchmark|verify|fix|latency|sign-off/i.test(
              text,
            )
          ) {
            answer = scenario.report;
          } else if (/记住|规矩|Remember|rule/i.test(text)) {
            answer = isEn
              ? 'Saved exclusively to this group’s shared memory (other groups remain untouched). Click "Run next round" above to watch it take effect.'
              : '已写入当前分组的专属共享记忆（其他分组保持独立隔离）。点击上方「发下一轮验证新记忆生效 →」即可观察执行变化。';
          } else if (/按刚定好的规矩|following the new rule|模拟|Simulate/i.test(text)) {
            answer = isEn
              ? '✓ Executed strictly per the newly saved memory: 3 bullet takeaways ready, cross-family review passed with 0 blockers.'
              : '✓ 已严格遵守刚刚写入的专属记忆：去除冗余格式并完成跨家族只读复核，输出 3 条核心结论且 0 阻塞缺陷。';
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
      drawShowcaseProgressChart(ctx, isEn);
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

  function injectInboundContext(sessionId: string, contextText: string) {
    const detail = records.get(sessionId);
    if (!detail) return;
    const turnId = 'channel-inbound-' + (cursor + 1);
    const stamp = at();
    const updated: Detail = {
      ...detail,
      session: { ...detail.session, updatedAt: stamp },
      turns: [
        ...(detail.turns ?? []),
        { id: turnId, status: 'completed', startedAt: stamp, completedAt: stamp, durationMs: 420 },
      ],
      messages: [
        ...detail.messages,
        {
          id: turnId + '-msg',
          turnId,
          role: 'assistant',
          phase: 'final_answer',
          at: stamp,
          text: contextText,
        },
      ],
    };
    update(updated, 'turn.completed', turnId);
  }

  let retroController:
    | import('./docs-site/showcase/ShowcaseRetroWallPlugin.tsx').ShowcaseRetroHotSwapController
    | null = null;
  let overviewController:
    | import('./docs-site/showcase/ShowcaseOverviewPlugin.tsx').ShowcaseOverviewController
    | null = null;

  return {
    client,
    scenarioId,
    scenario,
    primarySessionId,
    builtinPlugins: createShowcasePlugins(locale, {
      overlay,
      onInjectInboundContext: injectInboundContext,
      onRetroControllerReady: (ctrl) => {
        retroController = ctrl;
      },
      onOverviewControllerReady: (ctrl) => {
        overviewController = ctrl;
      },
    }),
    onSelectShowcaseStep: (stepId: string) => {
      if (stepId === 'custom-plugin') retroController?.activateStep();
      else retroController?.deactivateStep();
      if (stepId === 'overview') overviewController?.activateStep();
      else overviewController?.deactivateStep();
    },
    disconnect: source.disconnect,
    reconnect: source.reconnect,
    close: () => {
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
}
