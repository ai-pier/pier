import type { UiLocale } from '../i18n.tsx';

export type BuiltinDocSlug =
  | 'quick-start'
  | 'workspace'
  | 'plugins'
  | 'matters'
  | 'multi-device'
  | 'zero-server-tailscale'
  | 'api'
  | 'architecture'
  | 'runtime-extensions'
  | 'extensions'
  | 'hub-platform'
  | 'development';

export type DocSlug = string;

export type BuiltinDocGroupId = 'start' | 'multidevice' | 'customize' | 'platform';
export type DocGroupId = string;
export type OverlayPosition = 'start' | 'end';

export interface DocGroup {
  id: DocGroupId;
  label: Record<UiLocale, string>;
}

export interface DocNavItem {
  slug: DocSlug;
  group: DocGroupId;
  title: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  githubPath?: Record<UiLocale, string>;
  sourceUrl?: Record<UiLocale, string>;
}

export interface OverlayDocGroup extends DocGroup {
  position?: OverlayPosition;
}

export interface OverlayDocItem {
  slug: DocSlug;
  group: DocGroupId;
  title: Record<UiLocale, string>;
  summary: Record<UiLocale, string>;
  sourceUrl?: Record<UiLocale, string>;
}

export interface OverlayQuickStartTab extends QuickStartTab {
  position?: OverlayPosition;
}

export interface DocsOverlayManifest {
  siteBadge?: Record<UiLocale, string>;
  extraGroups?: OverlayDocGroup[];
  extraDocs?: OverlayDocItem[];
  extraQuickStartTabs?: OverlayQuickStartTab[];
  hiddenQuickStartTabIds?: string[];
  replaceQuickStartTabs?: boolean;
}

export const docGroups: readonly DocGroup[] = [
  { id: 'start', label: { zh: '快速上手', en: 'Getting Started' } },
  { id: 'multidevice', label: { zh: '多设备集中与组网', en: 'Multi-Device & Networking' } },
  { id: 'customize', label: { zh: '自主定制与扩展', en: 'Customization & Extensions' } },
  { id: 'platform', label: { zh: '平台化集中与工程', en: 'Platform & Engineering' } },
];

export const docCatalog: readonly DocNavItem[] = [
  {
    slug: 'quick-start',
    group: 'start',
    title: { zh: '从零安装与代码示例', en: 'Quick Start & Examples' },
    summary: {
      zh: '发给 Agent 自动装或 1 行 npx 开箱（本机与 SSH 开发机自动适配）、样板间与可运行 SDK 示例。',
      en: 'Paste-to-Agent or one-command npx setup (auto-adapts to local & SSH devboxes), browser showcase, and SDK scripts.',
    },
    githubPath: { zh: 'examples/README.zh-CN.md', en: 'examples/README.md' },
  },
  {
    slug: 'workspace',
    group: 'start',
    title: {
      zh: '工作台、@ 提及、通道与单会话分享',
      en: 'Workspace, @Mentions, Providers & Sharing',
    },
    summary: {
      zh: '跨设备 @session 传递上下文、原生 ↔ 代理网关无损 Fork 切换与密码隔离分享。',
      en: 'Cross-device @session handoff, proxy gateway fork switching, and isolated sharing.',
    },
    githubPath: { zh: 'docs/workspace.md', en: 'docs/workspace.en.md' },
  },
  {
    slug: 'plugins',
    group: 'customize',
    title: {
      zh: 'PierPlugin v1 全栈插件与 8 大官方插件',
      en: 'PierPlugin v1 & 8 Official Plugins',
    },
    summary: {
      zh: '一行装齐 matters/terminal/preview/usage/files/git/screen/cron，基于 node()、openDeviceStream、registerWorkspaceView、appendComposerContext 与渐进式 skills 构建跨设备插件。',
      en: 'Install matters/terminal/preview/usage/files/git/screen/cron in one command, or build cross-device plugins with node(), openDeviceStream, registerWorkspaceView, appendComposerContext & skills.',
    },
    githubPath: { zh: 'docs/plugins.md', en: 'docs/plugins.en.md' },
  },
  {
    slug: 'matters',
    group: 'start',
    title: {
      zh: '事项、共享记忆与主控最佳实践',
      en: 'Matters, Memory & Coordinator Playbook',
    },
    summary: {
      zh: '只跟主控说需求：继承共享记忆模板、多 worktree 零冲突并行派发、侧栏速切与自动回调验收。',
      en: 'Just tell the Coordinator: inherited memory templates, zero-conflict parallel worktrees, quick switcher & auto-callback review.',
    },
    githubPath: { zh: 'docs/matters.md', en: 'docs/matters.en.md' },
  },
  {
    slug: 'multi-device',
    group: 'multidevice',
    title: { zh: '多设备集中聚合与配对', en: 'Multi-Device Hub & Pairing' },
    summary: {
      zh: '把 Mac、Linux 开发机通过证书指纹固定 WSS 汇总到同一中心，支持短配对码一条命令入网。',
      en: 'Pair laptops and Linux devboxes over pinned WSS with one-command short pair codes.',
    },
    githubPath: { zh: 'docs/multi-device.md', en: 'docs/multi-device.en.md' },
  },
  {
    slug: 'zero-server-tailscale',
    group: 'multidevice',
    title: {
      zh: '零服务器多机方案（Tailscale Serve）',
      en: 'Zero-Server Personal Hub (Tailscale)',
    },
    summary: {
      zh: '无需云服务器、公网域名或反代，一条 pier expose tailscale 即可让电脑与手机随时 HTTPS 访问。',
      en: 'Expose a private trusted HTTPS hub with one command — no cloud server or reverse proxy.',
    },
    githubPath: { zh: 'docs/zero-server-tailscale.md', en: 'docs/zero-server-tailscale.en.md' },
  },
  {
    slug: 'api',
    group: 'customize',
    title: { zh: 'CLI、MCP（25 工具）与 HTTP/SSE 参考', en: 'CLI, MCP (25 Tools) & HTTP/SSE API' },
    summary: {
      zh: '完整的命令行参数、Agent Skill、16 个核心 MCP 工具、插件工具与 REST/SSE 协议契约。',
      en: 'Complete CLI reference, Agent Skill, 16 core MCP tools, plugin discovery, and HTTP/SSE contracts.',
    },
    githubPath: { zh: 'docs/api.md', en: 'docs/api.en.md' },
  },
  {
    slug: 'architecture',
    group: 'customize',
    title: { zh: '架构设计、SDK 与 React/Vue 嵌入', en: 'Architecture, SDK & UI Embedding' },
    summary: {
      zh: '原生归属边界、事件流重放模型，以及如何把会话流嵌入自有 React/Vue 平台。',
      en: 'Origin ownership, durable SSE replay, and embedding React 19 / Vue 3 components.',
    },
    githubPath: { zh: 'docs/integration.md', en: 'docs/architecture.md' },
  },
  {
    slug: 'runtime-extensions',
    group: 'customize',
    title: { zh: '运行时扩展（RuntimeExtension v1）', en: 'Runtime Extensions (Protocol v1)' },
    summary: {
      zh: '接入 Codex CLI、Claude Code、Agy CLI/App，或为自有 Agent 编写独立 ESM 适配器。',
      en: 'Connect Codex, Claude Code, Agy, or write your own ESM runtime adapter without forking.',
    },
    githubPath: { zh: 'docs/runtime-extensions.md', en: 'docs/runtime-extensions.en.md' },
  },
  {
    slug: 'extensions',
    group: 'customize',
    title: { zh: '代理网关插件与 CLI 扩展指南', en: 'Provider Gateways & CLI Extensions' },
    summary: {
      zh: '通过 ProviderExtension v1 隔离私有 API 网关，通过 CliExtension v1 扩展自定义 pier 子命令。',
      en: 'Mount private proxy API gateways and custom pier subcommands via zero-fork ESM plugins.',
    },
    githubPath: { zh: 'docs/extensions.md', en: 'docs/extensions.en.md' },
  },
  {
    slug: 'hub-platform',
    group: 'platform',
    title: {
      zh: '团队与企业平台化集中接入（@ai-pier/hub）',
      en: 'Platform & Enterprise Hub (@ai-pier/hub)',
    },
    summary: {
      zh: '嵌入式 Node 24 Hub、零代码 Webhook 托管 Hub（Dockerfile.hub）与 SSO 免密入网集成。',
      en: 'Embed createPierHub in Node 24 or deploy the zero-code Webhook Hub for Go/Python/Java BFFs.',
    },
    githubPath: { zh: 'packages/hub/README.md', en: 'packages/hub/README.md' },
  },
  {
    slug: 'development',
    group: 'platform',
    title: { zh: '源码开发、测试与离线打包', en: 'Development, Testing & Distribution' },
    summary: {
      zh: '本地源码构建、Playwright 端到端测试、双仓联调与跨平台离线安装包构建。',
      en: 'Local source builds, Playwright E2E verification, and portable tarball packaging.',
    },
    githubPath: { zh: 'docs/development.md', en: 'docs/development.en.md' },
  },
];

export const docBySlug = new Map<DocSlug, DocNavItem>(docCatalog.map((item) => [item.slug, item]));

/** Map repository markdown filenames to internal docs portal slugs. */
export const mdFilenameToSlug: Record<string, DocSlug> = {
  'workspace.md': 'workspace',
  'workspace.en.md': 'workspace',
  'plugins.md': 'plugins',
  'plugins.en.md': 'plugins',
  'matters.md': 'matters',
  'matters.en.md': 'matters',
  'multi-device.md': 'multi-device',
  'multi-device.en.md': 'multi-device',
  'zero-server-tailscale.md': 'zero-server-tailscale',
  'zero-server-tailscale.en.md': 'zero-server-tailscale',
  'api.md': 'api',
  'api.en.md': 'api',
  'architecture.md': 'architecture',
  'integration.md': 'architecture',
  'runtime-extensions.md': 'runtime-extensions',
  'runtime-extensions.en.md': 'runtime-extensions',
  'extensions.md': 'extensions',
  'extensions.en.md': 'extensions',
  'development.md': 'development',
  'development.en.md': 'development',
};

export interface QuickStartTab {
  id: string;
  label: Record<UiLocale, string>;
  note?: Record<UiLocale, string>;
  code: Record<UiLocale, string>;
  kind?: 'command' | 'prompt';
  docSlug?: DocSlug;
}

export const quickStartTabs: readonly QuickStartTab[] = [
  {
    id: 'agent',
    label: { zh: '1. 发给 Agent（推荐）', en: '1. Paste to Your Agent (Recommended)' },
    kind: 'prompt',
    note: {
      zh: '复制发给 Claude Code / Codex / Antigravity，自动装齐环境并适配本机与 SSH 开发机。',
      en: 'Paste to Claude Code, Codex, or Antigravity — installs everything and auto-adapts to SSH devboxes.',
    },
    code: {
      zh: `请在本机运行 \`npx -y @ai-pier/setup --json\` 安装并启动 AI Pier（自动准备 Node 24、探测本机 Agent 运行时、装齐推荐官方插件与 Skill 并启动后台服务）。
读取输出的 JSON 后回复我：
1. 如果 \`isSsh\` 为 true，请直接把 \`access.sshForwardCommand\`、\`access.ideAutoForwardHint\` 和 \`access.loginUrl\` 发给我（提醒我：若在 VS Code / Cursor / Antigravity Remote-SSH 中，4477 通常会自动转发，直接点开登录链接即可）；
2. 如果 \`isSsh\` 为 false，请直接把 \`access.loginUrl\` 发给我打开工作台；
3. 如果 \`warnings\` 非空，简短列出需要我关注的项目。`,
      en: `Run \`npx -y @ai-pier/setup --json\` on this machine to install and start AI Pier (automatically prepares Node 24, detects local Agent runtimes, installs recommended official plugins & Skill, and starts the background daemon).
Read the JSON output and reply with:
1. If \`isSsh\` is true, send me the exact \`access.sshForwardCommand\`, \`access.ideAutoForwardHint\`, and \`access.loginUrl\` (noting that VS Code / Cursor / Antigravity Remote-SSH usually auto-forwards port 4477 so I can open the login URL directly);
2. If \`isSsh\` is false, send me \`access.loginUrl\` to open the workspace;
3. Any brief items from \`warnings\` if non-empty.`,
    },
    docSlug: 'quick-start',
  },
  {
    id: 'single',
    label: { zh: '2. 终端 1 行开箱', en: '2. One-Command CLI' },
    note: {
      zh: '兼容 Node 18+，免手切 nvm：自动处理 Node 24、本机 Agent、官方插件与 SSH 转发提示。',
      en: 'Works on Node 18+ with zero nvm juggling: prepares Node 24, runtimes, plugins & SSH forward hints.',
    },
    code: {
      zh: `# 1 行开箱（自动适配本机与 SSH 开发机；只要精简核心可加 --minimal）
npx -y @ai-pier/setup`,
      en: `# One-line setup (auto-adapts to local Mac/Linux and SSH devboxes; add --minimal for core only)
npx -y @ai-pier/setup`,
    },
    docSlug: 'quick-start',
  },
  {
    id: 'multidevice',
    label: { zh: '3. 多机与手机直连', en: '3. Multi-Device & Mobile' },
    note: {
      zh: '个人多机用 Tailscale 零服务器直连手机；已有 HTTPS 入口用短码 1 行入网。',
      en: 'Personal zero-server Hub via Tailscale (phone-ready), or enroll into an existing HTTPS Hub in one line.',
    },
    code: {
      zh: `# 个人零服务器（Tailscale）— 在常开中心机一键开启私有 HTTPS 并拿到配对码
pier expose tailscale
# 在第二台机器粘贴输出的 1 行命令（新机器用 npx 一步装好并入网）
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
# 手机或另一台电脑浏览器直开（无需端口转发）
pier open --tailscale --print

# 已有 HTTPS 入口 — 中心机签发短码，节点机同样 1 行入网
pier pair-code --origin https://pier.example
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>`,
      en: `# Personal zero-server Hub (Tailscale) — run on your always-on Hub
pier expose tailscale
# On your second machine (works on a fresh box with zero preinstalled Node 24 or Pier):
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
# Open on your phone or browser with zero port forwarding:
pier open --tailscale --print

# Existing HTTPS Hub — mint a short pair code, then enroll in one line
pier pair-code --origin https://pier.example
npx -y @ai-pier/setup --hub https://pier.example --pair <CODE>`,
    },
    docSlug: 'multi-device',
  },
  {
    id: 'platform',
    label: { zh: '4. 团队与平台嵌入', en: '4. Team & Platform Embed' },
    note: {
      zh: '所有能力均有开放接口：零代码 Webhook Hub、标准 stdio MCP 或直接嵌入 React 19 / Vue 3 组件。',
      en: 'Every capability is open and composable: zero-code Webhook Hub, stdio MCP tools, or drop-in React 19 / Vue 3 components.',
    },
    code: {
      zh: `# 1. 零代码 Webhook 托管 Hub（对接 Go / Python / Java BFF）
docker run -p 4477:4477 -e PIER_WEBHOOK_AUTH_URL=https://bff.example.com/pier/auth -e PIER_WEBHOOK_SECRET=your-secret ai-pier-hub
# 2. Agent 通过标准 stdio MCP 跨设备协同
pier mcp --access read-write
# 3. 嵌入自有 React / Vue 平台：<PierSessionPicker /> + <PierSessionEmbed />
npm install @ai-pier/react @ai-pier/sdk`,
      en: `# 1. Zero-code Webhook Managed Hub (for Go / Python / Java / Serverless BFFs)
docker run -p 4477:4477 -e PIER_WEBHOOK_AUTH_URL=https://bff.example.com/pier/auth -e PIER_WEBHOOK_SECRET=your-secret ai-pier-hub
# 2. Standard stdio MCP server for agent-to-agent orchestration
pier mcp --access read-write
# 3. Drop into React 19 / Vue 3: <PierSessionPicker /> + <PierSessionEmbed />
npm install @ai-pier/react @ai-pier/sdk`,
    },
    docSlug: 'hub-platform',
  },
];

export interface JourneyCard {
  num: string;
  slug: DocSlug;
  tag: Record<UiLocale, string>;
  title: Record<UiLocale, string>;
  desc: Record<UiLocale, string>;
  bullets: Record<UiLocale, string[]>;
}

export const journeyCards: readonly JourneyCard[] = [
  {
    num: '01',
    slug: 'quick-start',
    tag: { zh: '开箱即用', en: 'Out of the Box' },
    title: {
      zh: '本机与 SSH 开发机自动适配，1 行就绪',
      en: 'One Prompt or One Command — Local & SSH Ready',
    },
    desc: {
      zh: '把一句话发给 Agent，或终端执行 1 行 npx -y @ai-pier/setup：自动准备 Node 24、探测本机运行时与推荐插件，SSH 开发机自动给出真实转发命令与登录链接。',
      en: 'Paste one prompt to your Agent or run npx -y @ai-pier/setup: prepares Node 24, local runtimes & plugins, and prints exact SSH forward instructions automatically on devboxes.',
    },
    bullets: {
      zh: [
        '复制一段 Prompt 给 Agent，全自动完成安装与校验',
        '1 行 npx -y @ai-pier/setup 兼容 Node 18+，免手切 nvm',
        '本机与 SSH 开发机自动适配，IDE Remote-SSH 自动转发',
      ],
      en: [
        'Paste one prompt to your Agent for hands-free setup',
        'One-line npx -y @ai-pier/setup works on Node 18+ (no nvm juggling)',
        'Auto-adapts to local machines & SSH devboxes (IDE Remote-SSH ready)',
      ],
    },
  },
  {
    num: '02',
    slug: 'multi-device',
    tag: { zh: '多设备集中', en: 'Multi-Device' },
    title: { zh: 'Mac + 多台 Linux 开发机联邦汇总', en: 'Federate Macs & Linux Devboxes' },
    desc: {
      zh: '原生运行时始终保留历史与写入所有权，通过证书指纹固定 WSS 汇总到中心，支持跨设备 @session 提及直供上下文。',
      en: 'Origin devices keep native ownership while federating over certificate-pinned WSS with cross-device @session mentions.',
    },
    bullets: {
      zh: [
        '短配对码一条命令入网',
        '跨设备传图（imagePaths）与远端新建会话',
        '断线游标重放与幂等投递账本',
      ],
      en: [
        'One-command short pair-code enrollment',
        'Cross-device screenshots & remote session creation',
        'SSE cursor replay & idempotent delivery',
      ],
    },
  },
  {
    num: '03',
    slug: 'zero-server-tailscale',
    tag: { zh: '零服务器', en: 'Tailscale Serve' },
    title: { zh: '零公网服务器个人多机方案', en: 'Zero-Server Personal Multi-Device' },
    desc: {
      zh: '借助 Tailscale Serve 自动签发受信任私有 HTTPS，免买云服务器、免配 Nginx 与自签证书，手机扫码/点链接直连。',
      en: 'Expose a private trusted HTTPS hub via Tailscale Serve — no cloud server, reverse proxy, or self-signed certs.',
    },
    bullets: {
      zh: [
        'pier expose tailscale 一键暴露并拼好配对命令',
        'pier open --tailscale --print 手机免转发直开',
        'pier expose off 随时精准关闭单一端口',
      ],
      en: [
        'One-command pier expose tailscale + pair code',
        'Direct phone login via pier open --tailscale',
        'Safe single-port teardown via pier expose off',
      ],
    },
  },
  {
    num: '04',
    slug: 'architecture',
    tag: { zh: '自主定制开发', en: 'Build Your Own' },
    title: { zh: '拆解复用或完全丢弃自带 UI', en: 'Remix Components or Build Custom UI' },
    desc: {
      zh: '用 @ai-pier/sdk、16 个 MCP 工具与 @ai-pier/react / @ai-pier/vue 组装自己的指挥台，通过三类 ESM 插件零 Fork 扩展。',
      en: 'Compose with @ai-pier/sdk, 16 MCP tools, React 19 / Vue 3 components, and three zero-fork ESM plugin contracts.',
    },
    bullets: {
      zh: [
        'PierPlugin v1：node() 跨设备 RPC、openDeviceStream、工作区视图、Composer 上下文与渐进式 skills（含 8 大官方插件）',
        'RuntimeExtension v1 接入任意自定义 Agent',
        'ProviderExtension v1 与 CliExtension v1 扩展私有网关与子命令',
      ],
      en: [
        'PierPlugin v1: node() RPC, openDeviceStream, WorkspaceView, Composer context & progressive skills (8 official plugins)',
        'RuntimeExtension v1 for custom Agent runtimes',
        'ProviderExtension v1 & CliExtension v1 for private gateways & subcommands',
      ],
    },
  },
  {
    num: '05',
    slug: 'hub-platform',
    tag: { zh: '平台化集中', en: 'Team & Enterprise' },
    title: { zh: '团队/企业级多租户平台化托管', en: 'Centralized Team & Platform Hub' },
    desc: {
      zh: '支持 Node 24 进程内嵌 @ai-pier/hub，或用 Dockerfile.hub 启动零代码 Webhook Hub，无缝接入企业 SSO 与权限系统。',
      en: 'Embed @ai-pier/hub in Node 24 or deploy the zero-code Webhook Managed Hub with your existing SSO & ACL backend.',
    },
    bullets: {
      zh: [
        'HMAC-SHA256 委托鉴权、ACL 与实时事件推送',
        '批量状态查询与免密单会话能力凭证（pier grant）',
        '单会话密码隔离分享与桌面端内嵌采集（createPierNode）',
      ],
      en: [
        'HMAC-SHA256 delegated auth, ACL & webhooks',
        'Batch status API & scoped capability grants',
        'Password-protected sharing & in-process createPierNode',
      ],
    },
  },
];

export const packageMatrix: Array<{
  pkg: string;
  role: Record<UiLocale, string>;
  slug: DocSlug;
}> = [
  {
    pkg: '@ai-pier/setup',
    role: {
      zh: '零依赖一键开箱引导器（兼容 Node 18+，自动准备 Node 24、本机运行时、推荐插件与 SSH 适配）',
      en: 'Zero-dependency one-command installer (Node 18+, auto Node 24, local runtimes, plugins & SSH detection)',
    },
    slug: 'quick-start',
  },
  {
    pkg: '@ai-pier/cli',
    role: {
      zh: '主 CLI、HTTP/SSE/WSS 服务、多设备路由、16 个 MCP 工具与自带样板间',
      en: 'CLI, Fastify HTTP/SSE/WSS daemon, multi-device router, 16 MCP tools & built-in showcase',
    },
    slug: 'api',
  },
  {
    pkg: '@ai-pier/core',
    role: {
      zh: '会话模型、时间线归并、@session 提及、单会话分享与 RuntimeExtension v1 契约',
      en: 'Session protocol, timeline projection, @mentions, sharing & RuntimeExtension v1 contracts',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/sdk',
    role: {
      zh: '类型安全 HTTP/SSE 客户端、TanStack Query 生命周期与本机凭证自动读取',
      en: 'Typed HTTP/SSE client, framework-agnostic lifecycle & local credential helper',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/hub',
    role: {
      zh: '可嵌入企业后端的多租户 Hub（HubAuthPolicy、Webhook 托管、Capability Grants）',
      en: 'Embeddable multi-user Hub with pluggable auth policy, webhooks & capability grants',
    },
    slug: 'hub-platform',
  },
  {
    pkg: '@ai-pier/react',
    role: {
      zh: 'React 19 开箱组件（PierSessionPicker / PierSessionEmbed）与底层消息流、QuickJS 看板',
      en: 'React 19 presets (PierSessionPicker / PierSessionEmbed), MessageFlow & QuickJS previews',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/vue',
    role: {
      zh: 'Vue 3 对等单文件组件（支持作用域插槽自定义与实时流恢复）',
      en: 'Vue 3 parity SFC components with scoped-slot customization & live SSE streaming',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/plugin-matters',
    role: {
      zh: '递归多级事项、祖先共享记忆、会话花名册索引与多主控非阻塞派发（pier plugin add matters）',
      en: 'Recursive Matters, ancestor-inherited shared memory, session roster index & multi-coordinator delegation',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-terminal',
    role: {
      zh: '基于 node() + openDeviceStream 与 xterm.js 的跨设备交互式远程 PTY 终端',
      en: 'Cross-device interactive remote PTY terminal (node() + openDeviceStream + xterm.js) in workbench.sidePane',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-preview',
    role: {
      zh: '无头 Chromium 与本地开发服务跨设备预览（防 SSRF 回环隔离 + 元素/截图回填 Composer）',
      en: 'Cross-device headless Chromium & local dev-server preview with loopback anti-SSRF & Composer capture',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-usage',
    role: {
      zh: '跨设备多渠道 Token 用量与成本联邦统计（工作区视图 + React/Vue 看板）',
      en: 'Cross-device federated token & cost analytics across Claude Code, Codex & Agy (workspace view + React/Vue)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-files',
    role: {
      zh: '跨设备工作区文件树、检索与安全文本编辑（realpath 沙箱与乐观锁）',
      en: 'Cross-device sandboxed workspace file tree, search & text editor with realpath containment & optimistic locking',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-git',
    role: {
      zh: '跨设备 Git 状态、统一 Diff 审查、暂存提交与审阅批注回填 Composer',
      en: 'Cross-device Git status, unified diff review with Composer draft comments, staging & local commits',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-screen',
    role: {
      zh: '零入站端口出站 WSS 隧道的跨设备回环 VNC/RFB 3.8 远控与一键截图进草稿',
      en: 'Cross-device loopback-only VNC/RFB 3.8 viewer & controller over outbound WSS tunnels with screenshot capture',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-cron',
    role: {
      zh: '零依赖 5 段式 Cron 与一次性定时任务引擎（SQLite 持久化、防重入锁与工作区管理视图）',
      en: 'Zero-dependency 5-field Cron & one-shot scheduler with SQLite persistence, reentrancy lock & workspace view',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/runtime-*',
    role: {
      zh: '独立原生运行时适配器（Codex CLI / Claude Code / Agy CLI / Agy App）',
      en: 'Pluggable native runtime adapters (Codex CLI, Claude Code, Agy CLI, Agy App)',
    },
    slug: 'runtime-extensions',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLocalizedText(
  value: unknown,
  allowEmpty = false,
): Record<UiLocale, string> | undefined {
  if (typeof value === 'string') {
    if (!allowEmpty && !value.trim()) return undefined;
    return { zh: value, en: value };
  }
  if (!isRecord(value)) return undefined;
  const rawZh = typeof value.zh === 'string' ? value.zh : undefined;
  const rawEn = typeof value.en === 'string' ? value.en : undefined;
  const zh = rawZh && rawZh.trim() ? rawZh : rawEn;
  const en = rawEn && rawEn.trim() ? rawEn : rawZh;
  if (!allowEmpty && (!zh?.trim() || !en?.trim())) return undefined;
  return { zh: zh ?? '', en: en ?? '' };
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

function readLocalizedUrl(value: unknown): Record<UiLocale, string> | undefined {
  if (isHttpUrl(value)) {
    const trimmed = value.trim();
    return { zh: trimmed, en: trimmed };
  }
  if (!isRecord(value)) return undefined;
  const zh = isHttpUrl(value.zh) ? value.zh.trim() : undefined;
  const en = isHttpUrl(value.en) ? value.en.trim() : undefined;
  if (!zh && !en) return undefined;
  return { zh: (zh ?? en)!, en: (en ?? zh)! };
}

function readPosition(value: unknown): OverlayPosition {
  return value === 'end' ? 'end' : 'start';
}

export function sanitizeDocsOverlay(input: unknown): DocsOverlayManifest | null {
  if (!isRecord(input)) return null;
  const siteBadge = readLocalizedText(input.siteBadge);

  const extraGroups: OverlayDocGroup[] = [];
  if (Array.isArray(input.extraGroups)) {
    for (const item of input.extraGroups) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
      const label = readLocalizedText(item.label);
      if (!label) continue;
      extraGroups.push({ id: item.id.trim(), label, position: readPosition(item.position) });
    }
  }

  const extraDocs: OverlayDocItem[] = [];
  if (Array.isArray(input.extraDocs)) {
    for (const item of input.extraDocs) {
      if (
        !isRecord(item) ||
        typeof item.slug !== 'string' ||
        !item.slug.trim() ||
        typeof item.group !== 'string' ||
        !item.group.trim()
      ) {
        continue;
      }
      const title = readLocalizedText(item.title);
      if (!title) continue;
      const summary = readLocalizedText(item.summary, true) ?? { zh: '', en: '' };
      const sourceUrl = readLocalizedUrl(item.sourceUrl);
      extraDocs.push({
        slug: item.slug.trim(),
        group: item.group.trim(),
        title,
        summary,
        ...(sourceUrl ? { sourceUrl } : {}),
      });
    }
  }

  const extraQuickStartTabs: OverlayQuickStartTab[] = [];
  if (Array.isArray(input.extraQuickStartTabs)) {
    for (const item of input.extraQuickStartTabs) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
      const label = readLocalizedText(item.label);
      const code = readLocalizedText(item.code);
      if (!label || !code) continue;
      const note = readLocalizedText(item.note, true);
      const kind = item.kind === 'prompt' || item.kind === 'command' ? item.kind : undefined;
      const docSlug =
        typeof item.docSlug === 'string' && item.docSlug.trim() ? item.docSlug.trim() : undefined;
      extraQuickStartTabs.push({
        id: item.id.trim(),
        label,
        code,
        ...(note ? { note } : {}),
        ...(kind ? { kind } : {}),
        ...(docSlug ? { docSlug } : {}),
        position: readPosition(item.position),
      });
    }
  }

  const hiddenQuickStartTabIds: string[] = [];
  if (Array.isArray(input.hiddenQuickStartTabIds)) {
    const seenHidden = new Set<string>();
    for (const rawId of input.hiddenQuickStartTabIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!trimmed || seenHidden.has(trimmed)) continue;
      seenHidden.add(trimmed);
      hiddenQuickStartTabIds.push(trimmed);
    }
  }
  const replaceQuickStartTabs = input.replaceQuickStartTabs === true;

  return {
    ...(siteBadge ? { siteBadge } : {}),
    extraGroups,
    extraDocs,
    extraQuickStartTabs,
    ...(hiddenQuickStartTabIds.length ? { hiddenQuickStartTabIds } : {}),
    ...(replaceQuickStartTabs ? { replaceQuickStartTabs: true } : {}),
  };
}

export function mergeDocGroups(overlay?: DocsOverlayManifest | null): readonly DocGroup[] {
  const extraGroups = overlay?.extraGroups ?? [];
  if (!extraGroups.length) return docGroups;
  const startGroups = extraGroups.filter((group) => (group.position ?? 'start') !== 'end');
  const endGroups = extraGroups.filter((group) => group.position === 'end');
  return [...startGroups, ...docGroups, ...endGroups];
}

export function mergeDocCatalog(overlay?: DocsOverlayManifest | null): readonly DocNavItem[] {
  const extraDocs = overlay?.extraDocs ?? [];
  if (!extraDocs.length) return docCatalog;
  const extraGroups = overlay?.extraGroups ?? [];
  const startGroupOrder = extraGroups
    .filter((group) => (group.position ?? 'start') !== 'end')
    .map((group) => group.id);
  const endGroupOrder = extraGroups
    .filter((group) => group.position === 'end')
    .map((group) => group.id);
  const startGroupSet = new Set(startGroupOrder);
  const endGroupSet = new Set(endGroupOrder);

  const startDocs = startGroupOrder.flatMap((groupId) =>
    extraDocs.filter((doc) => doc.group === groupId),
  );
  const builtinGroupExtraDocs = extraDocs.filter(
    (doc) => !startGroupSet.has(doc.group) && !endGroupSet.has(doc.group),
  );
  const endDocs = endGroupOrder.flatMap((groupId) =>
    extraDocs.filter((doc) => doc.group === groupId),
  );
  return [...startDocs, ...docCatalog, ...builtinGroupExtraDocs, ...endDocs];
}

export function mergeQuickStartTabs(
  overlay?: DocsOverlayManifest | null,
): readonly QuickStartTab[] {
  const extraTabs = overlay?.extraQuickStartTabs ?? [];
  const startTabs = extraTabs.filter((tab) => (tab.position ?? 'start') !== 'end');
  const endTabs = extraTabs.filter((tab) => tab.position === 'end');
  if (overlay?.replaceQuickStartTabs === true && extraTabs.length > 0) {
    return [...startTabs, ...endTabs];
  }
  const hiddenIds = new Set(overlay?.hiddenQuickStartTabIds ?? []);
  const visibleBuiltins = hiddenIds.size
    ? quickStartTabs.filter((tab) => !hiddenIds.has(tab.id))
    : quickStartTabs;
  const merged = [...startTabs, ...visibleBuiltins, ...endTabs];
  return merged.length > 0 ? merged : quickStartTabs;
}
