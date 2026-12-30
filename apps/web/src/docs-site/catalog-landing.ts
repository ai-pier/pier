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
      zh: '支持团队/部门级中心化部署（零代码 Webhook Hub、stdio MCP 或 React/Vue 嵌入），结合事项共享记忆、cron 与 usage 自动汇总团队提效周报与交付进展。',
      en: 'Deploy a centralized team/org Hub (zero-code Webhook Hub, stdio MCP, or React 19 / Vue 3 embed), and combine Matter memory, cron & usage analytics to auto-generate team efficiency weeklies and delivery progress.',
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
  id?: string;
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
    tag: { zh: '1 分钟开箱', en: '1-Minute Setup' },
    title: {
      zh: '本机与 SSH 开发机自动适配，1 行就绪',
      en: 'One Prompt or One Command — Local & SSH Ready',
    },
    desc: {
      zh: '把一句话发给 Agent，或终端执行 1 行 npx -y @ai-pier/setup：自动准备 Node 24、探测本机运行时与推荐插件，SSH 开发机自动给出转发命令与登录链接。',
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
    slug: 'matters',
    tag: { zh: '并行事项', en: 'Parallel Matters' },
    title: {
      zh: '多 Agent 事项并行、共享记忆与顶部拍板',
      en: 'Parallel Agent Matters, Shared Memory & Approvals',
    },
    desc: {
      zh: '任意普通会话随时原地升级为事项与主控，派发多路子 Agent 并行推进，按事项严格隔离共享记忆，待确认项汇聚为顶部拍板卡一站定夺。',
      en: 'Promote any live thread into a Matter coordinator, dispatch parallel child Agents with strict per-Matter memory isolation, and resolve decisions from top-of-thread action cards.',
    },
    bullets: {
      zh: [
        'pier matter start 原地升级，不打断原会话与原生客户端',
        '零字节隐式提示词注入，保持 95.1%–96.7% 缓存读命中',
        '多主控并挂、一键交接与跨模型交叉评审',
      ],
      en: [
        'In-place promotion via pier matter start with native compatibility',
        'Zero-byte prompt injection keeps 95.1%–96.7% prompt-cache reads',
        'Multi-coordinator support, one-click handover & cross-model review',
      ],
    },
  },
  {
    num: '03',
    slug: 'plugins',
    tag: { zh: '插件底座', en: 'Plugin Substrate' },
    title: {
      zh: '10 大官方插件与 2 步造纯前端插件',
      en: '10 Official Plugins & 2-Step Frontend Plugins',
    },
    desc: {
      zh: '一行装齐 matters、terminal、preview、files、git、screen、cron、usage、notify、sync；开放 PierPlugin v1 契约，2 步即可写出纯前端侧栏插件。',
      en: 'Install matters, terminal, preview, files, git, screen, cron, usage, notify & sync in one line, or ship a custom pure-frontend sidebar plugin in 2 steps via PierPlugin v1.',
    },
    bullets: {
      zh: [
        '同构 node() RPC + 出站 WSS openDeviceStream 跨设备穿透',
        '2 步新增纯前端面板，热挂侧栏与顶部工具菜单',
        '单插件启动故障完全隔离，/api/plugins/diagnostics 一目了然',
      ],
      en: [
        'Isomorphic node() RPC + outbound WSS openDeviceStream tunnels',
        'Ship a pure-frontend plugin in 2 steps into sidePane & Tools menu',
        'Single-plugin startup fault isolation & /api/plugins/diagnostics',
      ],
    },
  },
  {
    id: 'pier-world',
    num: '04',
    slug: 'plugins',
    tag: { zh: '2.5D 游戏化', en: '2.5D Gamified' },
    title: {
      zh: 'Pier World 可选 2.5D 游戏化工作台',
      en: 'Pier World — Optional 2.5D Gamified Workbench',
    },
    desc: {
      zh: '内置离线包、默认未安装，按需一行秒装（pier plugin add world）或对主控说一句「帮我打开 Pier World」即刻切换等距 2.5D 视界：多事项化作建筑、子 Agent 实时巡逻，点击建筑原地审阅拍板。',
      en: 'Bundled offline package, not installed by default — install in 1 second on demand (pier plugin add world) or say "Turn on Pier World" to any coordinator for a live isometric 2.5D view where Matters are buildings and clicking one opens approvals in place.',
    },
    bullets: {
      zh: [
        '内置离线包、默认未安装，按需一行秒装或一句话开启、无损切回标准列表',
        '内置赛博工坊、晴日农场、海上方舟三套 2.5D 主题皮肤',
        '建筑冒泡即时提醒待拍板事项，桌面与手机双端自适应',
      ],
      en: [
        'Bundled offline package, not installed by default; install on demand or toggle in one sentence',
        'Three built-in 2.5D skins: Cyber Foundry, Sunny Farm & Ocean Ark',
        'Live decision bubbles on buildings with desktop & mobile layouts',
      ],
    },
  },
  {
    num: '05',
    slug: 'multi-device',
    tag: { zh: '多机与手机', en: 'Multi-Device' },
    title: {
      zh: '多机联邦、@session 直供与 Tailscale 手机直连',
      en: 'Multi-Device Hub, @session & Tailscale Mobile',
    },
    desc: {
      zh: '通过局域网 HTTPS 配对或免配置 Tailscale Serve 汇总多台 Mac 与 Linux 开发机，支持跨机 @session 上下文直供、传图与手机浏览器随时续聊。',
      en: 'Federate Macs and Linux devboxes over LAN HTTPS or zero-config Tailscale Serve with cross-machine @session context handoff, screenshot sharing & mobile browser continuity.',
    },
    bullets: {
      zh: [
        'pier expose lan / tailscale 一键签发配对命令，零公网服务器',
        '输入 @ 跨机引用任意会话上下文，点击蓝芯片穿透预览',
        '断线游标重放、幂等投递账本与子路径反代自适应',
      ],
      en: [
        'One-command pier expose lan or tailscale — no cloud server required',
        'Type @ to reference any remote session with inline slide-over peek',
        'SSE cursor replay, idempotent delivery & subpath proxy support',
      ],
    },
  },
  {
    num: '06',
    slug: 'hub-platform',
    tag: { zh: '中心化部署与周报', en: 'Centralized Hub & Weeklies' },
    title: {
      zh: '中心化团队托管、开放 SDK 与自动提效周报',
      en: 'Centralized Team Hub, Open SDK & Auto Efficiency Weeklies',
    },
    desc: {
      zh: '支持团队/部门级中心化部署 @ai-pier/hub（或零代码 Webhook Hub）接入 SSO 与权限锁，结合事项共享记忆、cron 定时与 usage 用量自动汇总团队提效周报与交付进展。',
      en: 'Run a centralized team or department @ai-pier/hub (or zero-code Webhook Hub) with SSO & permission locks, pairing Matter memory, cron & usage metrics to auto-compile team efficiency weeklies and delivery progress.',
    },
    bullets: {
      zh: [
        '中心化部署 + HMAC-SHA256 SSO、ACL 与 fork-readonly 权限锁',
        '联动事项共享记忆、cron 定时与 usage 用量，自动沉淀团队提效周报',
        '开放 @ai-pier/sdk、16 个 MCP 工具与 React/Vue 嵌入组件',
      ],
      en: [
        'Centralized Hub with HMAC-SHA256 SSO, ACL & immutable fork-readonly locks',
        'Combine Matter memory, cron & usage to auto-generate team efficiency weeklies',
        'Open @ai-pier/sdk, 16 MCP tools & React 19 / Vue 3 embeddable components',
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
      zh: '防打扰主动触达与移动闭环（PWA 推送与即时通讯交互卡片）',
      en: 'Proactive notifications & mobile decision loop (Web Push & chat bot interactive cards)',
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
    pkg: '@ai-pier/plugin-world',
    role: {
      zh: '官方可选 2.5D 模拟经营游戏化工作台（内置离线包、默认未安装，按需一行秒装 pier plugin add world；支持赛博工坊 / 晴日农场 / 海上方舟多皮肤与点建筑审批）',
      en: 'Official optional 2.5D simulation workbench (bundled offline package, not installed by default — install in 1 second on demand via pier plugin add world; Cyber Foundry, Sunny Farm & Ocean Ark skins with click-to-approve buildings)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-succession',
    role: {
      zh: '官方可选超长会话自动换代插件（默认关闭，上下文接近上限时自动提炼交接并无缝续跑）',
      en: 'Official optional long-session auto-succession plugin (off by default; distills handoff context near window limits and resumes seamlessly)',
    },
    slug: 'plugins',
  },
  {
    pkg: '@ai-pier/plugin-briefing',
    role: {
      zh: '官方可选总览收件箱插件（内置离线包、默认不开启，按需 pier plugin add briefing 安装；支持主控回复防抖分诊队列、优先级规则、AI 统筹与双向同步）',
      en: 'Official optional Coordinator Inbox plugin (bundled offline, off by default — install on demand via pier plugin add briefing; debounced triage queue, priority rules, AI sorting & bidirectional sync)',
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

export interface ShowcaseFeature {
  id: string;
  reversed?: boolean;
  tag: Record<UiLocale, string>;
  title: Record<UiLocale, string>;
  desc: Record<UiLocale, string>;
  imageName: string;
  imageAlt: Record<UiLocale, string>;
  shotTarget: { kind: 'demo'; view: 'console' | 'mesh' } | { kind: 'doc'; slug: DocSlug };
  primaryCta: { label: Record<UiLocale, string>; slug: DocSlug };
  secondaryCta:
    | { kind: 'demo'; view: 'console' | 'mesh'; label: Record<UiLocale, string> }
    | { kind: 'doc'; slug: DocSlug; label: Record<UiLocale, string> };
}

export const showcaseFeatures: readonly ShowcaseFeature[] = [
  {
    id: 'parallel-matters',
    tag: {
      zh: '01 · 多 Agent 事项并行 · 节省精力',
      en: '01 · Parallel Matters · Save Mental Energy',
    },
    title: {
      zh: '告别切窗与死盯终端：异步派活、自动合批验收、只在卡点拍板',
      en: 'Stop Juggling Windows & Terminals — Delegate Async, Approve Only at Checkpoints',
    },
    desc: {
      zh: '把人从反复切换窗口、手动粘贴上下文与盯屏等待中解放出来：左栏按「事项 → 主控 → 子会话」归组并行，多路子 Agent 异步推进并自动合批验收，只在关键卡点弹出顶部拍板卡，桌面与手机随时推进。',
      en: 'Free yourself from window switching, manual context copy-paste, and babysitting terminals. Group work by Matter → Coordinator → Child Sessions so parallel Agents run async, batch-verify results, and surface top action cards only at decision checkpoints — desktop or mobile.',
    },
    imageName: 'matters-workspace-sidebar',
    imageAlt: {
      zh: '多 Agent 事项并行侧栏与顶部拍板卡实拍',
      en: 'Parallel Matters workspace sidebar and top decision card',
    },
    shotTarget: { kind: 'demo', view: 'console' },
    primaryCta: {
      label: { zh: '查看并行事项指南 →', en: 'Read Matters Guide →' },
      slug: 'matters',
    },
    secondaryCta: {
      kind: 'demo',
      view: 'console',
      label: { zh: '在线 Demo 体验', en: 'Try in Live Demo' },
    },
  },
  {
    id: 'zero-intrusion-plugins',
    reversed: true,
    tag: { zh: '02 · 零入侵与纯前端插件底座', en: '02 · Zero-Intrusion & Plugin Substrate' },
    title: {
      zh: '0 字节 Prompt 注入 · 10 大官方插件 + 2 步造纯前端插件',
      en: '0-Byte Prompt Injection · 10 Official Plugins + 2-Step Frontend Plugins',
    },
    desc: {
      zh: '不劫持系统提示词，实测保持 95.1%–96.7% 缓存读命中；一行装齐终端、预览、文件、Git Diff、远控、定时、用量等 10 大跨设备插件，还能用 2 步写纯前端插件定制专属侧栏。',
      en: 'Zero hidden system-prompt injection keeps 95.1%–96.7% prompt-cache reads intact. Install 10 official cross-device plugins (terminal, preview, files, Git, screen, cron, usage & more) in one command, or ship a pure-frontend plugin in 2 steps.',
    },
    imageName: 'zero-intrusion-compare',
    imageAlt: {
      zh: '零入侵控制面架构对比与缓存读实测',
      en: 'Zero-intrusion architecture comparison and 95.1%-96.7% cache reads',
    },
    shotTarget: { kind: 'doc', slug: 'zero-intrusion' },
    primaryCta: {
      label: { zh: '查看插件生态与造插件 →', en: 'Explore 10 Plugins & SDK →' },
      slug: 'plugins',
    },
    secondaryCta: {
      kind: 'doc',
      slug: 'zero-intrusion',
      label: { zh: '零入侵原理解析', en: 'Zero-Intrusion Proof' },
    },
  },
  {
    id: 'pier-world-25d',
    tag: { zh: '03 · 可选 2.5D 游戏化工作台', en: '03 · Optional 2.5D Gamified Workbench' },
    title: {
      zh: '内置离线包默认未安装，一行秒装或一句话开启 Pier World 2.5D 赛博工坊 / 海上方舟',
      en: 'Bundled Offline Package, Not Installed by Default — Install in 1s or Say One Sentence to Open Pier World',
    },
    desc: {
      zh: '按需一行秒装（pier plugin add world）或对主控说一句「帮我打开 Pier World」即刻点亮 2.5D 等距视界：每个事项化身建筑、每个子 Agent 化作实时巡逻角色，支持赛博工坊 / 晴日农场 / 海上方舟多皮肤，点击建筑原地审阅与拍板。',
      en: 'Install in 1 second on demand (pier plugin add world) or say "Turn on Pier World" to any coordinator to activate an isometric 2.5D view: Matters become live buildings, child agents patrol in real time across Cyber Foundry, Sunny Farm & Ocean Ark skins, and clicking any building opens approvals in place.',
    },
    imageName: 'plugins-matters-vs-world',
    imageAlt: {
      zh: 'Pier World 2.5D 赛博工坊与海上方舟实拍对比',
      en: 'Pier World 2.5D Cyber Foundry and Ocean Ark comparison',
    },
    shotTarget: { kind: 'doc', slug: 'plugins' },
    primaryCta: {
      label: { zh: '查看 Pier World 插件说明 →', en: 'Pier World Plugin Guide →' },
      slug: 'plugins',
    },
    secondaryCta: {
      kind: 'doc',
      slug: 'quick-start',
      label: { zh: '1 分钟开箱体验', en: '1-Minute Install' },
    },
  },
  {
    id: 'multi-device-context',
    reversed: true,
    tag: { zh: '04 · 多机联邦与 @session 直供', en: '04 · Multi-Device & @session Handoff' },
    title: {
      zh: '跨机 @session 零复制粘贴，Tailscale 手机随时直连',
      en: 'Cross-Machine @session Handoff & Zero-Server Tailscale Mobile Access',
    },
    desc: {
      zh: '在 Mac 的 Codex 中输入 @ 即可直接引用 Linux 开发机的 Agy 会话上下文，点击蓝芯片右侧穿透预览；配合 pier expose tailscale / lan，手机浏览器随时直连审批与续聊。',
      en: 'Type @ inside Mac Codex to pull live context from a Linux devbox Agy session — click the inline chip for a slide-over preview with zero copy-paste. Pair with pier expose tailscale or lan for direct mobile continuity.',
    },
    imageName: 'showcase-context-handoff',
    imageAlt: {
      zh: '跨设备 @session 上下文直供示例',
      en: 'Cross-device @session context handoff showcase',
    },
    shotTarget: { kind: 'demo', view: 'console' },
    primaryCta: {
      label: { zh: '查看多机互联指南 →', en: 'Multi-Device Guide →' },
      slug: 'multi-device',
    },
    secondaryCta: {
      kind: 'demo',
      view: 'console',
      label: { zh: '在 Demo 中体验 @ 提及', en: 'Try @Mention in Demo' },
    },
  },
];
