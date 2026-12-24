import type { UiLocale } from '../i18n.tsx';
import type { DocSlug, OverlayExternalLink } from './catalog.ts';

export interface QuickStartTab {
  id: string;
  label: Record<UiLocale, string>;
  note?: Record<UiLocale, string>;
  code: Record<UiLocale, string>;
  kind?: 'command' | 'prompt';
  docSlug?: DocSlug;
  externalLink?: OverlayExternalLink;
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
      zh: '按环境二选一：局域网/自托管一键 HTTPS 配对（pier expose lan），或个人免配置 Tailscale Serve（pier expose tailscale）。',
      en: 'Pick LAN/self-hosted one-command HTTPS pairing (pier expose lan) or zero-config personal Tailscale Serve (pier expose tailscale).',
    },
    code: {
      zh: `# 方案 A：局域网 / 自托管一键 HTTPS 配对（中心机自动签发带指纹校验的 1 行接入命令）
pier expose lan
npx -y @ai-pier/setup --hub https://<your-lan-ip>:4477 --pair <CODE> --pin <PIN>

# 方案 B：个人免配置 Tailscale Serve（零公网服务器，手机浏览器随时直开）
pier expose tailscale
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
pier open --tailscale --print`,
      en: `# Option A — LAN / self-hosted one-command HTTPS pairing (prints a fingerprint-verified 1-line join command)
pier expose lan
npx -y @ai-pier/setup --hub https://<your-lan-ip>:4477 --pair <CODE> --pin <PIN>

# Option B — Zero-config personal Hub via Tailscale Serve (phone-ready anywhere)
pier expose tailscale
npx -y @ai-pier/setup --hub https://<your-node>.tailnet.ts.net --pair <CODE>
pier open --tailscale --print`,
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
    slug: 'plugins',
    tag: { zh: '11 大官方插件', en: '11 Official Plugins' },
    title: {
      zh: '11 大官方跨设备插件与「工具 ⌄」统一工作台',
      en: '11 Official Cross-Device Plugins & Unified Workbench',
    },
    desc: {
      zh: '一行装齐 matters、terminal、preview、files、git、screen、cron、usage、notify、sync、briefing，同屏搞定跨设备事项、终端、预览、文件、Diff、远控、定时任务、用量、通知、同步与总览。',
      en: 'Install matters, terminal, preview, files, git, screen, cron, usage, notify, sync & briefing in one line — unified cross-device matters, terminal, preview, files, Git diff, VNC, Cron, usage, notifications, sync & Overview.',
    },
    bullets: {
      zh: [
        '同构 node() RPC + 出站 WSS openDeviceStream 跨设备穿透',
        '顶栏多插件自动收拢「工具 ⌄」，各工作区工具按需呈现',
        '单插件启动故障完全隔离，/api/plugins/diagnostics 一目了然',
      ],
      en: [
        'Isomorphic node() RPC + outbound WSS openDeviceStream tunnels',
        'Collapsible "Tools ⌄" menu; workspace tools appear on demand',
        'Single-plugin startup fault isolation & /api/plugins/diagnostics',
      ],
    },
  },
  {
    num: '03',
    slug: 'multi-device',
    tag: { zh: '多设备集中', en: 'Multi-Device' },
    title: { zh: '局域网 HTTPS 配对与多机联邦汇总', en: 'LAN HTTPS Pairing & Multi-Device Hub' },
    desc: {
      zh: '原生运行时始终保留历史与写入所有权，支持 pier expose lan 局域网/自托管一键 HTTPS 配对，跨设备 @session 提及与同域子路径反代。',
      en: 'Origin devices keep native ownership with one-command LAN/self-hosted HTTPS pairing (pier expose lan), cross-device @session mentions & subpath proxies.',
    },
    bullets: {
      zh: [
        'pier expose lan 自动签发带证书指纹校验的 1 行接入命令',
        '跨设备传图（imagePaths）与远端新建会话',
        '断线游标重放、幂等投递账本与子路径 Cookie 自动适配',
      ],
      en: [
        'pier expose lan prints a fingerprint-verified 1-line join command',
        'Cross-device screenshots & remote session creation',
        'SSE cursor replay, idempotent delivery & subpath cookie adaptation',
      ],
    },
  },
  {
    num: '04',
    slug: 'zero-server-tailscale',
    tag: { zh: '零服务器', en: 'Tailscale Serve' },
    title: { zh: '个人免配置 Tailscale 多机方案', en: 'Zero-Config Personal Hub (Tailscale)' },
    desc: {
      zh: '借助 Tailscale Serve 自动签发受信任私有 HTTPS，免买云服务器、免配 Nginx 与自签证书，手机扫码或点链接随时直连续聊。',
      en: 'Expose a private trusted HTTPS hub via Tailscale Serve — no cloud server, reverse proxy, or self-signed certs; resume from your phone anywhere.',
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
    num: '05',
    slug: 'architecture',
    tag: { zh: '自主定制开发', en: 'Build Your Own' },
    title: { zh: '拆解复用或完全丢弃自带 UI', en: 'Remix Components or Build Custom UI' },
    desc: {
      zh: '用 @ai-pier/sdk、16 个核心 MCP 工具与 React 19 / Vue 3 嵌入式组件组装自己的工作台，支持额度耗尽一键换通道续聊与零 Fork 扩展。',
      en: 'Compose with @ai-pier/sdk, 16 core MCP tools, React 19 / Vue 3 embeddable primitives, seamless provider/model switching & zero-fork ESM extensions.',
    },
    bullets: {
      zh: [
        'PierSessionEmbed（onOpenFile / steer-queue / PierQuestionCard）',
        '按 wireApi 默认网关 + 额度耗尽/限流带上下文一键切通道',
        'RuntimeExtension（Codex read-only / Agy fork）与 ProviderExtension',
      ],
      en: [
        'PierSessionEmbed (onOpenFile, steer/queue & PierQuestionCard)',
        'Per-wireApi defaults + 1-click context-preserving provider/model switch',
        'RuntimeExtension (Codex read-only / Agy fork) & ProviderExtension',
      ],
    },
  },
  {
    num: '06',
    slug: 'hub-platform',
    tag: { zh: '平台化集中', en: 'Team & Enterprise' },
    title: { zh: '团队/企业级多租户平台化托管', en: 'Centralized Team & Platform Hub' },
    desc: {
      zh: '支持 Node 24 进程内嵌 @ai-pier/hub，或用 Dockerfile.hub 启动零代码 Webhook Hub，无缝接入企业 SSO、权限锁与子路径反代。',
      en: 'Embed @ai-pier/hub in Node 24 or deploy the zero-code Webhook Hub with SSO, permission ceiling locks & subpath reverse proxies.',
    },
    bullets: {
      zh: [
        'HMAC-SHA256 委托鉴权、ACL 与 fork-readonly 不可突破权限锁',
        '临时/隐藏会话隔离（visibility / ephemeral / includeHidden）',
        'PIER_PUBLIC_BASE_PATH 同域子路径反代与免密单会话能力凭证',
      ],
      en: [
        'HMAC-SHA256 delegated auth, ACL & immutable fork-readonly locks',
        'Hidden/ephemeral session isolation (visibility / includeHidden)',
        'PIER_PUBLIC_BASE_PATH subpath reverse proxy & capability grants',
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
      zh: '可嵌入企业后端的多租户 Hub（HubAuthPolicy、fork-readonly 权限锁、隐藏会话与 publicBasePath 子路径反代）',
      en: 'Embeddable multi-user Hub with pluggable auth policy, fork-readonly locks, hidden sessions & publicBasePath subpath proxies',
    },
    slug: 'hub-platform',
  },
  {
    pkg: '@ai-pier/react',
    role: {
      zh: 'React 19 开箱组件（PierSessionPicker / PierSessionEmbed 含 onOpenFile、steer/queue、PierQuestionCard）与 MessageFlow',
      en: 'React 19 presets (PierSessionPicker / PierSessionEmbed with onOpenFile, steer/queue & PierQuestionCard) & MessageFlow',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/vue',
    role: {
      zh: 'Vue 3 对等组件（PierSessionEmbed 全能力对齐、PierQuestionCard、作用域插槽与向上滚动零跳动历史）',
      en: 'Vue 3 parity components (PierSessionEmbed, PierQuestionCard, scoped slots & zero-jump auto-history)',
    },
    slug: 'architecture',
  },
  {
    pkg: '@ai-pier/plugin-matters',
    role: {
      zh: '长期事项工作空间、隔离共享记忆、多主控并挂、原地升级（pier matter start）与一键主控交接',
      en: 'Long-lived Matters, isolated shared memory, multi-coordinator support, in-place promotion (pier matter start) & one-click handover',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-terminal',
    role: {
      zh: '基于 node() + openDeviceStream 与 xterm.js 的本地与跨设备交互式 PTY 终端',
      en: 'Local & cross-device interactive PTY terminal (node() + openDeviceStream + xterm.js) in workbench.sidePane',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-preview',
    role: {
      zh: '本地与跨设备 Dev Server 无头 Chromium 预览（回环防 SSRF + 选元素/截图回填 Composer）',
      en: 'Local & cross-device Dev Server headless Chromium preview (loopback anti-SSRF + Pick Element / Screenshot to Composer)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-files',
    role: {
      zh: '跨设备工作区文件浏览、检索与安全文本编辑（realpath 沙箱、乐观锁、pier files 与 ai-pier-files Skill）',
      en: 'Cross-device sandboxed workspace file tree, search & editor (realpath sandbox, optimistic locking, pier files & ai-pier-files Skill)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-git',
    role: {
      zh: '跨设备 Git Diff 评审、行级批注回传草稿与本地提交（pier git、pier-git Skill）',
      en: 'Cross-device Git diff review, line comments to Composer & local commit (pier git, pier-git Skill)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-screen',
    role: {
      zh: '跨设备远程桌面观测与控制（VNC over 出站 WSS、RFB 3.3/3.7/3.8、loopback-only 防 SSRF、pier screen 与 pier-screen Skill）',
      en: 'Cross-device remote desktop (VNC over outbound WSS, RFB 3.3/3.7/3.8, loopback-only anti-SSRF, pier screen & pier-screen Skill)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-cron',
    role: {
      zh: '5 字段 Cron（时区/DST）与一次性自动化任务（唤醒已有或新建会话、pier cron 与 pier-cron Skill）',
      en: '5-field Cron (timezone/DST) & one-shot scheduler (wake existing or spawn new sessions, pier cron & pier-cron Skill)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-usage',
    role: {
      zh: '多通道 & 跨设备联邦 Token 用量统计（归入左栏「更多」与 ⌘K、pier usage、React /ui 与 Vue /vue 看板）',
      en: 'Multi-channel & cross-device federated Token analytics (left-rail More & ⌘K, pier usage, React /ui & Vue /vue dashboards)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-notify',
    role: {
      zh: '防打扰主动触达与移动闭环（PWA 推送与飞书长连接交互卡片）',
      en: 'Proactive notifications & mobile decision loop (Web Push & Feishu interactive cards)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-sync',
    role: {
      zh: '跨设备双向同步记忆、技能、规则与 MCP 配置，零污染局部写入并支持一键回滚',
      en: 'Bidirectional cross-device sync for memories, skills, rules & MCP configs with lossless rollback',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-briefing',
    role: {
      zh: '总览：多个事项同时有待拍板时才按需浮现，在一处一键或一句话拍板并同步回各自主控（默认零存在感）',
      en: 'Overview: appears only when several Matters have pending decisions; decide them in one place with a tap or one line, synced back to each lead (invisible by default)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/runtime-*',
    role: {
      zh: '独立原生运行时适配器（Codex 含 read-only / Claude Code / Agy 含 ACP session/fork / Agy App）',
      en: 'Pluggable native runtime adapters (Codex with read-only, Claude Code, Agy with ACP session/fork, Agy App)',
    },
    slug: 'runtime-extensions',
  },
];
