import type { ArchLayerItem, ArchViewMeta, OfficialPluginBrief } from './arch-types.ts';

export const archViews: readonly ArchViewMeta[] = [
  {
    id: 'layers',
    index: '01',
    icon: 'layers',
    label: { zh: '四层开放底座', en: 'Open Substrate Layers' },
    shortLabel: { zh: '01 · 四层底座', en: '01 · Layers' },
    headline: {
      zh: '四层开放底座 — 依赖严格向下，样板间随时可丢弃',
      en: 'Four-Layer Open Substrate — Downward-Only Dependencies',
    },
    subtitle: {
      zh: '点击任意分层查看真实包边界、导出入口与职责红线。内置 Web 工作台只是参考样板间，任何一层都可按需拆解组合。',
      en: 'Select any layer to inspect real workspace packages, entry points, and boundary rules. The built-in web app is an optional showcase you can remix or replace.',
    },
  },
  {
    id: 'topology',
    index: '02',
    icon: 'network',
    label: { zh: '多设备联邦与运行时隔离', en: 'Multi-Device & Runtime Isolation' },
    shortLabel: { zh: '02 · 多机拓扑', en: '02 · Topology' },
    headline: {
      zh: '多设备联邦拓扑 — 历史留在原设备，单运行时故障隔离',
      en: 'Multi-Device Federation & Runtime Isolation Topology',
    },
    subtitle: {
      zh: '点击拓扑节点或按请求链路逐步演进，查看每一跳「管什么、存什么、挂了会怎样」。',
      en: 'Click any node or step through a live request path to inspect what each hop owns, stores, and how it recovers on failure.',
    },
  },
  {
    id: 'intrusion',
    index: '03',
    icon: 'sparkles',
    label: { zh: '极低侵入与无感切回原生', en: 'Minimal Intrusion & Native Fidelity' },
    shortLabel: { zh: '03 · 极低侵入', en: '03 · Minimal Intrusion' },
    headline: {
      zh: '极低侵入设计 — 不稀释上下文，随时无感切回原生',
      en: 'Minimal Intrusion — Untouched Model Quality & Seamless Native Switch',
    },
    subtitle: {
      zh: '切换「普通独立会话（默认）」与「事项协作（按需开启）」实时对比上下文注入、存储隔离与原生保真度。',
      en: 'Toggle between Standalone (default) and Matters Collaboration (opt-in) to compare prompt overhead, state isolation, and native fidelity.',
    },
  },
  {
    id: 'invariants',
    index: '04',
    icon: 'shield',
    label: { zh: '关键工程不变量', en: 'Engineering Invariants' },
    shortLabel: { zh: '04 · 工程不变量', en: '04 · Invariants' },
    headline: {
      zh: '关键工程不变量 — 由静态门禁与持久账本强制守卫',
      en: 'Engineering Invariants — Enforced by Tests & Durable Ledgers',
    },
    subtitle: {
      zh: '点击任意工程不变量，联动高亮负责守卫该底线的架构层，并定位真实代码与自动化测试锚点。',
      en: 'Select any invariant to cross-highlight the exact architecture layers enforcing it, along with real code and test anchors.',
    },
  },
];

export const officialPlugins: readonly OfficialPluginBrief[] = [
  {
    id: 'matters',
    pkg: '@ai-pier/plugin-matters',
    icon: 'layers',
    summary: {
      zh: '递归多级事项、祖先继承共享记忆、主控调度与决策卡（独立 matters.sqlite）。',
      en: 'Recursive Matters, inherited shared memory, coordinators & decision cards (isolated matters.sqlite).',
    },
  },
  {
    id: 'matters-next',
    pkg: '@ai-pier/plugin-matters-next',
    icon: 'layers',
    summary: {
      zh: '新一代事项协作视图，按事项派发对话、共享记忆并逐轮验收成果。',
      en: 'Next-gen Matters view for dispatching sessions, sharing memory & reviewing rounds.',
    },
  },
  {
    id: 'terminal',
    pkg: '@ai-pier/plugin-terminal',
    icon: 'terminal',
    summary: {
      zh: '基于 node() 与出站 openDeviceStream 的本机/跨设备交互式 PTY 终端。',
      en: 'Local & cross-device interactive PTY terminal over node() and outbound openDeviceStream.',
    },
  },
  {
    id: 'preview',
    pkg: '@ai-pier/plugin-preview',
    icon: 'eye',
    summary: {
      zh: '回环防 SSRF 的跨设备 Dev Server 无头预览，支持选元素与截图回填输入框。',
      en: 'Loopback anti-SSRF cross-device Dev Server preview with element pick & screenshot capture.',
    },
  },
  {
    id: 'files',
    pkg: '@ai-pier/plugin-files',
    icon: 'folder',
    summary: {
      zh: '跨设备工作区文件树、检索与安全编辑（realpath 沙箱 + 乐观锁）。',
      en: 'Cross-device workspace file tree, search & safe text editor (realpath sandbox + optimistic lock).',
    },
  },
  {
    id: 'git',
    pkg: '@ai-pier/plugin-git',
    icon: 'gitBranch',
    summary: {
      zh: '跨设备 Git Diff 评审、行级批注进草稿与提交；非 Git 目录自动隐藏。',
      en: 'Cross-device Git diff review, line comments to composer & commit; auto-hides outside Git repos.',
    },
  },
  {
    id: 'screen',
    pkg: '@ai-pier/plugin-screen',
    icon: 'device',
    summary: {
      zh: '经出站 WSS 承载的跨设备远程桌面（VNC/RFB），服务端强制只读过滤与截屏。',
      en: 'Cross-device remote desktop (VNC/RFB over outbound WSS) with server-enforced View-Only filter.',
    },
  },
  {
    id: 'cron',
    pkg: '@ai-pier/plugin-cron',
    icon: 'sparkles',
    summary: {
      zh: '5 字段 Cron（时区/DST）与一次性定时调度，支持唤醒已有或新建会话。',
      en: '5-field Cron (IANA TZ/DST) & one-shot automation scheduler to wake or spawn sessions.',
    },
  },
  {
    id: 'usage',
    pkg: '@ai-pier/plugin-usage',
    icon: 'activity',
    summary: {
      zh: '多通道与跨设备联邦 Token 用量统计，提供可嵌入 React/Vue 看板。',
      en: 'Multi-channel & federated cross-device Token usage analytics with embeddable React/Vue views.',
    },
  },
  {
    id: 'notify',
    pkg: '@ai-pier/plugin-notify',
    icon: 'info',
    summary: {
      zh: '防打扰主动触达与移动闭环（PWA Web Push 与交互卡片通道，在看自动静默）。',
      en: 'Anti-disturbance proactive notifications & mobile decision loop (PWA Web Push & card channels).',
    },
  },
  {
    id: 'sync',
    pkg: '@ai-pier/plugin-sync',
    icon: 'refresh',
    summary: {
      zh: '跨设备记忆/技能/规则/MCP 双向同步（三方合并、局部无污染写入与无损回滚）。',
      en: 'Bidirectional cross-device sync for memories, skills, rules & MCP with 3-way merge & rollback.',
    },
  },
];

export const archLayers: readonly ArchLayerItem[] = [
  {
    id: 'presentation',
    tier: 'L4',
    icon: 'eye',
    tone: 'mesh',
    title: { zh: '展示与嵌入层', en: 'Presentation & Embed Layer' },
    tagline: {
      zh: '可丢弃的参考样板间 + 对等的 React 19 / Vue 3 可嵌入组件体系',
      en: 'Adopt-or-discard web showcase + symmetric React 19 & Vue 3 embeddable primitives',
    },
    packages: [
      {
        id: 'apps-web',
        name: 'apps/web',
        note: {
          zh: '可丢弃参考样板间（工作台 / 协作网 / 分享页）',
          en: 'Discardable showcase app',
        },
      },
      {
        id: 'pkg-react',
        name: '@ai-pier/react',
        note: { zh: 'React 19 嵌入预设与原子渲染组件', en: 'React 19 presets & flow primitives' },
      },
      {
        id: 'pkg-vue',
        name: '@ai-pier/vue',
        note: { zh: 'Vue 3 功能对等嵌入组件与插槽', en: 'Vue 3 parity embeds & slots' },
      },
    ],
    responsibilities: {
      zh: [
        'apps/web 组装多设备工作台、跨机 @session 预览、Mesh 协作网与隔离访客分享页，完全通过公开 SDK/插件宿主接入。',
        '@ai-pier/react 与 @ai-pier/vue 对等导出 <PierSessionEmbed />、<PierSessionPicker />、<PierSessionSidebar />、<PierPluginHost /> 及 Wave 3 工作区组件。',
        '提供 QuickJS 沙箱 <HtmlPreview />（配合 @ai-pier/sdk/vite）与自定义业务卡片注册表，宿主可按需只取最小颗粒。',
      ],
      en: [
        'apps/web assembles the multi-device Console, cross-device @session preview, Mesh view, and isolated share viewer strictly through public SDK & plugin-host contracts.',
        '@ai-pier/react and @ai-pier/vue symmetrically export <PierSessionEmbed />, <PierSessionPicker />, <PierSessionSidebar />, <PierPluginHost />, and Wave 3 workspace primitives.',
        'Ships QuickJS-sandboxed <HtmlPreview /> (via @ai-pier/sdk/vite) and custom card registries so hosts can adopt anything from one block to a full sidebar.',
      ],
    },
    exportsList: [
      '<PierSessionEmbed />',
      '<PierSessionPicker />',
      '<PierSessionSidebar />',
      '<PierPluginHost />',
      '<PierQuestionCard />',
      '<MessageFlow />',
      '<HtmlPreview />',
    ],
    boundaryRedline: {
      zh: '绝不直接读取原生运行时文件或耦合具体插件业务逻辑；任何对官方插件 ID、专属 CSS 类名或事项业务词的硬编码都会被静态守卫测试拦截。',
      en: 'Never reads native runtime files or couples to concrete plugin business logic; static guard tests block any hardcoded plugin IDs, CSS prefixes, or plugin terms in host code.',
    },
    docSlug: 'architecture',
    docLabel: {
      zh: '查看架构与 React/Vue 嵌入指南 →',
      en: 'Read Architecture & Embedding Guide →',
    },
  },
  {
    id: 'orchestration',
    tier: 'L3',
    icon: 'gateway',
    tone: 'neutral',
    title: { zh: '编排与联邦层', en: 'Orchestration & Federation Layer' },
    tagline: {
      zh: '单机守护、多设备路由、可嵌入多租户 Hub、事件总线与持久化账本',
      en: 'Local daemon, multi-device routing, embeddable multi-tenant Hub, EventBus & durable storage',
    },
    packages: [
      {
        id: 'apps-daemon',
        name: 'apps/daemon (@ai-pier/cli)',
        note: {
          zh: 'pier CLI、Fastify 服务、DeviceNode、runtime-broker、journal 与 observer',
          en: 'CLI, daemon, DeviceNode, runtime-broker, journal & observer',
        },
      },
      {
        id: 'pkg-hub',
        name: '@ai-pier/hub',
        note: {
          zh: '多租户嵌入式 Hub、HubEventBus 与 SQLite / PostgreSQL 存储',
          en: 'Embeddable Hub, HubEventBus & SQLite/PostgreSQL',
        },
      },
    ],
    responsibilities: {
      zh: [
        'apps/daemon 承载 Fastify HTTP/SSE/WSS 服务、DeviceHub / DeviceNode 证书固定配对路由、SQLite 幂等投递账本（SendJournal）、NativeObserver 与 stdio MCP 服务（默认 16 核心工具）。',
        '独立常驻 runtime-broker 子进程负责运行时执行隔离与守护重启自愈；providers 模块支持原生凭证与多协议网关无损切换。',
        '@ai-pier/hub 导出 createPierHub 与 createPierNode，支持 HubAuthPolicy / Webhook 鉴权、SQLite 零配置或 PostgreSQL + PG LISTEN/NOTIFY 跨副本 HubEventBus。',
      ],
      en: [
        'apps/daemon runs the Fastify HTTP/SSE/WSS server, pinned-cert DeviceHub/DeviceNode routing, idempotent SendJournal, NativeObserver, and stdio MCP server (16 core tools).',
        'A detached runtime-broker process isolates runtime execution and survives daemon reloads; provider routing switches between native auth and proxy gateways cleanly.',
        '@ai-pier/hub exports createPierHub & createPierNode with pluggable HubAuthPolicy/Webhook auth, zero-config SQLite or PostgreSQL + PG LISTEN/NOTIFY HubEventBus.',
      ],
    },
    exportsList: [
      'pier serve / connect / mcp',
      'createPierHub()',
      'createPierNode()',
      'HubEventBus',
      'SendJournal',
      'DeviceHub / DeviceNode',
      'runtime-broker',
    ],
    boundaryRedline: {
      zh: '只做会话发现聚合、权限校验、账本登记与路由转发——绝不复制或篡改源设备的原生会话历史；显式配置 PostgreSQL 失败即 Fail-Fast，不静默回退 SQLite。',
      en: 'Federates discovery, enforces auth/ceilings, journals delivery receipts, and routes writes back to origin devices — never copies native history. Explicit Postgres config fails fast without silent SQLite fallback.',
    },
    docSlug: 'hub-platform',
    docLabel: { zh: '查看多租户 Hub 与平台化指南 →', en: 'Read Hub & Platform Guide →' },
  },
  {
    id: 'extensions',
    tier: 'L2',
    icon: 'plugins',
    tone: 'attention',
    title: { zh: '插件与运行时扩展生态', en: 'Plugin & Runtime Extension Ecosystem' },
    tagline: {
      zh: '默认加载 0 个插件；全栈功能、原生运行时与模型网关均通过版本化 v1 契约热插拔',
      en: 'Zero plugins loaded by default; full-stack plugins, runtimes & gateways plug in via versioned v1 contracts',
    },
    packages: [
      {
        id: 'pier-plugin-v1',
        name: 'PierPlugin v1 (11)',
        note: {
          zh: '11 大官方插件按需加载（默认 0 插件）',
          en: '11 official opt-in plugins (0 by default)',
        },
      },
      {
        id: 'runtime-ext-v1',
        name: 'RuntimeExtension v1',
        note: {
          zh: 'Codex / Claude Code / Agy CLI & App / ACP 独立适配器',
          en: 'Codex / Claude Code / Agy / ACP adapters',
        },
      },
      {
        id: 'provider-ext-v1',
        name: 'ProviderExtension v1',
        note: {
          zh: '代理网关通道、按 wireApi 默认路由与无损 Fork 切换',
          en: 'Model gateway channels & lossless Fork switch',
        },
      },
    ],
    responsibilities: {
      zh: [
        'PierPlugin v1 覆盖 11 个官方插件（matters、matters-next、terminal、preview、files、git、screen、cron、usage、notify、sync），默认 0 插件，单个插件启动异常完全隔离并上报 /api/plugins/diagnostics。',
        'RuntimeExtension v1 将 Codex CLI、Claude Code、Agy CLI/App、Gemini CLI / OpenCode (ACP) 与私有运行时解耦在核心仓之外，声明各自能力矩阵。',
        'ProviderExtension v1 对接 openai-responses / anthropic-messages / openai-chat 代理网关，不修改原生 CLI 全局配置文件，支持按协议默认网关与无损 Fork 切换。',
      ],
      en: [
        'PierPlugin v1 powers 11 official opt-in plugins (matters, matters-next, terminal, preview, files, git, screen, cron, usage, notify, sync) with zero loaded by default and isolated startup diagnostics.',
        'RuntimeExtension v1 decouples Codex CLI, Claude Code, Agy CLI/App, Gemini CLI / OpenCode (ACP), and custom runtimes outside core with dynamic capability discovery.',
        'ProviderExtension v1 connects openai-responses, anthropic-messages, and openai-chat gateways without mutating native CLI configs, supporting per-wireApi defaults and Fork-on-Switch.',
      ],
    },
    exportsList: [
      'PierPlugin v1',
      'RuntimeExtension v1',
      'ProviderExtension v1',
      'CliExtension v1',
      'node() RPC',
      'openDeviceStream()',
      '/api/plugins/diagnostics',
    ],
    boundaryRedline: {
      zh: '扩展只能单向依赖 @ai-pier/core 与公开宿主槽位（slot），严禁宿主反向感知插件实现；卸载任意插件后核心工作台、账本与原生会话零残留。',
      en: 'Extensions depend strictly downward on @ai-pier/core and public host slots — hosts never know concrete plugin internals. Removing any plugin leaves core storage and native sessions spotless.',
    },
    docSlug: 'plugins',
    docLabel: { zh: '查看 PierPlugin v1 与扩展生态 →', en: 'Read PierPlugin v1 & Extensions →' },
  },
  {
    id: 'core',
    tier: 'L1',
    icon: 'code',
    tone: 'running',
    title: { zh: '协议与核心层', en: 'Protocol & Core Contracts Layer' },
    tagline: {
      zh: '强类型 HTTP/SSE SDK 与无框架依赖、浏览器安全的统一协议与时间线归约内核',
      en: 'Typed HTTP/SSE SDK + framework-free, browser-safe protocol contracts and timeline reducers',
    },
    packages: [
      {
        id: 'pkg-sdk',
        name: '@ai-pier/sdk',
        note: {
          zh: 'PierClient、单飞请求合并、SharedEventStream 与 TanStack 生命周期',
          en: 'HTTP/SSE client, single-flight cache & lifecycle',
        },
      },
      {
        id: 'pkg-core',
        name: '@ai-pier/core',
        note: {
          zh: '无 Node 专属依赖、浏览器安全；Session/Timeline/Live/Plugin 纯契约',
          en: 'Zero Node-only deps, browser-safe pure contracts',
        },
      },
    ],
    responsibilities: {
      zh: [
        '@ai-pier/sdk 封装版本化 HTTP/SSE 客户端（PierClient）、SharedEventStream 多组件共享订阅、ETag/revision 单飞缓存、浏览器插件运行时 createPierWebPluginHost 与 Vite 沙箱插件。',
        '@ai-pier/core 定义 Session、Detail、Message、Activity、SessionMention、SessionShare、PierEvent、PierPlugin 与 RuntimeExtension 纯契约。',
        '@ai-pier/core/timeline 与 @ai-pier/core/live 提供无 UI 归约器（selectExchanges、groupWorkSteps、applyLiveConversation），可直接在任意前端或无头编排器复用。',
      ],
      en: [
        '@ai-pier/sdk provides typed PierClient HTTP/SSE calls, SharedEventStream fan-out, ETag/revision single-flight caching, createPierWebPluginHost, and @ai-pier/sdk/vite.',
        '@ai-pier/core defines Session, Detail, Message, Activity, SessionMention, SessionShare, PierEvent, PierPlugin, and RuntimeExtension pure contracts.',
        '@ai-pier/core/timeline and @ai-pier/core/live supply headless reducers (selectExchanges, groupWorkSteps, applyLiveConversation) usable in any UI or headless orchestrator.',
      ],
    },
    exportsList: [
      'PierClient',
      'createSharedEventStream()',
      'createPierLifecycle()',
      'createPierWebPluginHost()',
      'selectExchanges()',
      'groupWorkSteps()',
      'applyLiveConversation()',
    ],
    boundaryRedline: {
      zh: '@ai-pier/core 零 Node 专属运行时依赖且零框架绑定，确保浏览器、Node 守护进程、React/Vue 宿主与第三方插件共享唯一契约事实源。',
      en: '@ai-pier/core carries zero Node-only runtime dependencies and zero UI framework coupling so browsers, daemons, React/Vue embeds, and plugins share one canonical contract.',
    },
    docSlug: 'api',
    docLabel: {
      zh: '查看 SDK、MCP 与 HTTP/SSE 参考 →',
      en: 'Read SDK, MCP & HTTP/SSE Reference →',
    },
  },
];
