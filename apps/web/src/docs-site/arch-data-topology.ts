import type { TopologyHop, TopologyNode } from './arch-types.ts';

export const topologyNodes: readonly TopologyNode[] = [
  {
    id: 'clients',
    step: '01',
    icon: 'device',
    tone: 'neutral',
    title: { zh: '多端客户端', en: 'Clients (Web / CLI / MCP)' },
    subtitle: {
      zh: 'PC / 移动浏览器 · pier CLI · Stdio MCP 客户端',
      en: 'PC & Mobile Browser · pier CLI · Stdio MCP Clients',
    },
    protocolTags: ['HTTP / ETag 304', 'SSE Cursor', 'Stdio MCP'],
    owns: {
      zh: '生成幂等 requestId（UUID）、呈现统一时间线与待介入队列、发起跨设备 @session 提及与单会话分享访问。',
      en: 'Generates caller UUID requestIds, renders unified timelines and attention queues, and invokes cross-device @session handoffs or scoped guest shares.',
    },
    stores: {
      zh: '仅保留浏览器会话态、UI 偏好与 TanStack 短期读缓存；离线或 401/403/404 时由 visiblePierData 立即隐藏陈旧快照。',
      en: 'Holds only ephemeral UI state and short-lived TanStack caches; visiblePierData hides stale snapshots immediately on 401/403/404.',
    },
    onFailure: {
      zh: '页面刷新或网络闪断后凭 SSE 游标（after）自动重放追平；未决发送凭同一 requestId 查询 GET /api/operations/:id 核对回执，绝不重复发送。',
      en: 'Reconnects and replays missed SSE events via cursor (after); uncertain writes poll GET /api/operations/:id using the same requestId instead of double-sending.',
    },
    highlights: {
      zh: [
        '桌面与移动端共享同一套 HTTP/SSE/SDK 契约',
        '支持按需分页加载历史与工具载荷懒加载（recentTurns + toolBodies）',
      ],
      en: [
        'Desktop web, mobile web, CLI & MCP all consume the same open protocol',
        'Windowed history paging and on-demand tool body hydration for 1,000-turn sessions',
      ],
    },
    docSlug: 'workspace',
    docLabel: { zh: '查看多端工作台与分享指南 →', en: 'Read Workspace & Sharing Guide →' },
  },
  {
    id: 'hub',
    step: '02',
    icon: 'gateway',
    tone: 'mesh',
    title: { zh: '主控 Hub', en: 'Master Hub' },
    subtitle: {
      zh: 'HTTP / SSE / WebSocket 聚合中心 + 密码分享硬隔离',
      en: 'HTTP / SSE / WebSocket Aggregator + Share Scope Isolation',
    },
    protocolTags: ['Fastify HTTP/SSE', 'SendJournal', 'HubEventBus'],
    owns: {
      zh: '多设备会话目录聚合、身份与单会话分享白名单鉴权（403 share_scope_denied）、跨设备路由分发、权限上限锁校验（maxPermissionMode）与实时事件广播。',
      en: 'Federates session catalogs across paired devices, enforces auth & default-deny share whitelists (403 share_scope_denied), checks maxPermissionMode locks, and fans out SSE events.',
    },
    stores: {
      zh: '在 SQLite 或 PostgreSQL 中持久化配对设备凭据、发送幂等账本、权限上限锁、分享哈希（scrypt）与可重放事件流；绝不持久化拷贝源设备原生对话全文。',
      en: 'Persists paired device credentials, send idempotency journal, permission locks, scrypt share hashes, and replayable event logs in SQLite or PostgreSQL — never copies full native transcripts.',
    },
    onFailure: {
      zh: 'Hub 重启后从 SQLite/PostgreSQL 恢复设备清单、权限锁与账本状态；所有配对节点指数退避自动重连并重新发布目录，正在源设备运行的原生 Agent 丝毫不受中断。',
      en: 'Restores device registry, permission locks, and journal state on restart; paired nodes reconnect with backoff and republish catalogs while native agents keep running undisturbed.',
    },
    highlights: {
      zh: [
        '单机 CLI 模式与多租户 @ai-pier/hub 共享同一路由与安全内核',
        '密码旋转或撤销分享后 100ms 内踢断访客实时 SSE 流',
      ],
      en: [
        'Standalone CLI daemon and multi-tenant @ai-pier/hub share the same core router',
        'Share password rotation or revocation terminates guest SSE streams within 100ms',
      ],
    },
    docSlug: 'hub-platform',
    docLabel: { zh: '查看 Hub 架构与安全隔离 →', en: 'Read Hub & Isolation Docs →' },
  },
  {
    id: 'wss-tunnel',
    step: '03',
    icon: 'lock',
    tone: 'running',
    title: { zh: '证书指纹校验 WSS 通道', en: 'Certificate-Pinned WSS Tunnel' },
    subtitle: {
      zh: 'Pinned-Cert WSS + JSON-RPC · 支持 Zero-Server Tailscale 或局域网/公网配对',
      en: 'Pinned-Cert WSS + JSON-RPC · Zero-Server Tailscale or LAN / Public HTTPS',
    },
    protocolTags: ['Pinned TLS Pin', 'JSON-RPC', 'Tailscale Serve', 'Outbound Only'],
    owns: {
      zh: '由远端设备主动出站建立长连接，双向承载 JSON-RPC 控制调用、会话增量流以及插件双向二进制数据流（openDeviceStream，如 PTY 终端与 VNC 画面）。',
      en: 'Device-initiated outbound WSS channel carrying JSON-RPC control calls, live stream updates, and bidirectional plugin streams (openDeviceStream for PTY & VNC).',
    },
    stores: {
      zh: '无业务状态存储；仅在配对阶段交换短时配对码，并在节点端锁定 Hub 证书指纹（certificatePin）与设备独立密钥。',
      en: 'Stateless transport; exchanges a short-lived pair code during enrollment and pins the Hub TLS certificate fingerprint plus per-device token on the node.',
    },
    onFailure: {
      zh: '断网或抖动期间在途写操作显式返回 delivery_unknown（绝不猜测成功或盲目重发），节点自动重连并同步最新目录；源设备本地原生会话不受影响。',
      en: 'In-flight writes over a dropped link surface delivery_unknown (never guessed or blindly retried); the node reconnects and reconciles while native sessions continue locally.',
    },
    highlights: {
      zh: [
        '节点无需公网 IP 或入站开端口，纯出站连接即可接入主控 Hub',
        '个人多机可用 pier expose tailscale 零服务器开启受信任 HTTPS 直连手机',
      ],
      en: [
        'Nodes require zero public IP or inbound ports — strictly outbound connection to the Hub',
        'pier expose tailscale enables zero-server personal HTTPS access straight from your phone',
      ],
    },
    docSlug: 'zero-server-tailscale',
    docLabel: {
      zh: '查看多设备配对与 Tailscale 指南 →',
      en: 'Read Multi-Device & Tailscale Guide →',
    },
  },
  {
    id: 'device-nodes',
    step: '04',
    icon: 'terminal',
    tone: 'neutral',
    title: { zh: '多台配对设备 DeviceNode', en: 'Paired DeviceNodes (Mac / Linux)' },
    subtitle: {
      zh: 'Mac 工作站 · Linux 开发机 · 所有历史与写锁归属原设备，绝不拷贝分叉',
      en: 'Mac Workstations & Linux Devboxes · Origin Owns All History & Write Locks',
    },
    protocolTags: ['DeviceNode', 'Per-Session Lock', 'Origin Ownership'],
    owns: {
      zh: '在本机发现原生会话、维护按会话粒度的写锁与幂等投递账本、执行跨设备插件 node() RPC（文件沙箱、Git Diff、PTY、Preview），并向 Hub 上报目录与实时增量。',
      en: 'Discovers local native sessions, enforces per-session write locks and idempotency receipts, executes plugin node() RPCs (files/git/PTY/preview), and streams live updates to the Hub.',
    },
    stores: {
      zh: '仅在本机维护节点状态目录（配对凭据、写锁与本机发送账本）；全部代码仓库与原生会话日志仍原封不动留在原设备磁盘。',
      en: 'Stores only local node metadata, credentials, and write-lock/journal records; repositories and native session files stay untouched on the originating machine.',
    },
    onFailure: {
      zh: '某台开发机离线或休眠时，仅该设备下的会话标记为离线只读/不可投递，其余在线设备与主控 Hub 照常工作；恢复联网后自动重新上线。',
      en: 'If one devbox sleeps or disconnects, only its sessions become offline while every other paired machine and the Hub stay fully operational; it rejoins automatically upon wake.',
    },
    highlights: {
      zh: [
        '跨设备 @session 与传图由 Hub 协同两台 DeviceNode 点对点拉取与落盘',
        '支持在单机/桌面/IDE 进程内通过 createPierNode 轻量嵌入',
      ],
      en: [
        'Cross-device @session digests and image handoffs coordinate cleanly across paired DeviceNodes',
        'Embeddable inside desktop apps or IDEs via createPierNode()',
      ],
    },
    docSlug: 'multi-device',
    docLabel: { zh: '查看多设备汇总与配对文档 →', en: 'Read Multi-Device Federation Docs →' },
  },
  {
    id: 'runtime-broker',
    step: '05',
    icon: 'shield',
    tone: 'attention',
    title: { zh: '独立 runtime-broker 子进程', en: 'Detached runtime-broker Process' },
    subtitle: {
      zh: '按运行时故障隔离 · 0600 Unix Socket · 守护重载断连自愈',
      en: 'Per-Runtime Fault Isolation · 0600 Unix Socket · Survives Daemon Reloads',
    },
    protocolTags: ['0600 Unix Socket', 'BrokerReconnect', 'BrokerReplacement'],
    owns: {
      zh: '脱离守护进程树独立常驻，托管全部 RuntimeExtension 适配器实例，隔离单个运行时超时/崩溃，并在守护进程重启或升级期间保持正在执行的原生回合不断流。',
      en: 'Runs detached outside the daemon process tree, hosts all RuntimeExtension adapters, isolates per-runtime crashes/timeouts, and keeps active native turns alive across daemon restarts.',
    },
    stores: {
      zh: '在状态目录维护 runtime-broker.sock（0600 权限校验）、runtime-broker.json 元数据、版本指纹与短期事件缓冲，无长期业务库。',
      en: 'Maintains a 0600-checked runtime-broker.sock, runtime-broker.json metadata, build/config fingerprint, and short in-flight event buffers with no business database.',
    },
    onFailure: {
      zh: '单个运行时异常只熔断该运行时并上报诊断告警，不影响同机其他运行时；若 broker 自身退出或版本陈旧，BrokerReconnect / BrokerReplacement 自动排水替换，在途请求显式标记 delivery_unknown。',
      en: 'A failing runtime trips only its own adapter diagnostics without blocking healthy runtimes; if the broker exits or goes stale, BrokerReconnect/BrokerReplacement drains and replaces it cleanly.',
    },
    highlights: {
      zh: [
        'daemon 升级重启时自动比对 brokerVersion，平滑排水替换不误杀活跃会话',
        '环境变量白名单隔离（brokerRuntimeEnvKeys），不泄露守护侧私有配置',
      ],
      en: [
        'Compares brokerVersion on daemon upgrades to drain and replace stale brokers safely',
        'Allowlisted runtime environment variables prevent leaking daemon-only settings',
      ],
    },
    docSlug: 'runtime-extensions',
    docLabel: { zh: '查看运行时扩展与隔离机制 →', en: 'Read Runtime Extensions Docs →' },
  },
  {
    id: 'native-agents',
    step: '06',
    icon: 'sparkles',
    tone: 'running',
    title: { zh: '原生 Agent 进程', en: 'Native Agent Processes' },
    subtitle: {
      zh: 'Codex CLI · Claude Code · Agy CLI & App · Gemini / OpenCode (ACP)',
      en: 'Codex CLI · Claude Code · Agy CLI & App · Gemini / OpenCode (ACP)',
    },
    protocolTags: ['Native CLI / App', 'Sidecar agentapi', 'ACP v1', 'Origin SSoT'],
    owns: {
      zh: '真正的模型推理、工具执行、工作目录文件修改、原生权限模式（read-only / plan / ask / auto 等）、原生审批以及会话历史最终事实源。',
      en: 'Owns actual model reasoning, tool execution, workspace edits, native permission modes (read-only / plan / ask / auto), native approvals, and canonical transcript history.',
    },
    stores: {
      zh: '继续使用各自原生目录与历史格式（如 ~/.codex、~/.claude、Agy 原生存储），AI Pier 绝不篡改原生目录结构，随时可直接回到原生终端或桌面端继续对话。',
      en: 'Keeps native directories and transcript formats intact (~/.codex, ~/.claude, Agy native storage) — never rewritten by Pier, so you can return to the native CLI/app anytime.',
    },
    onFailure: {
      zh: '若原生进程退出、被另一原生客户端占用写锁或返回错误，适配器如实上报原生终态与错误码，由「待介入」队列精准 surfacing，绝不伪造成功状态。',
      en: 'If a native process exits, hits a write lock held by another native client, or errors out, adapters surface the true native terminal state into Needs Attention — never faking success.',
    },
    highlights: {
      zh: [
        '实时声明各会话能力（模型目录、思考深度、传图、中断、审批与原生 Fork）',
        '统一时间线语义：过程说明 commentary 与正式回复 final_answer 精准分层',
      ],
      en: [
        'Dynamically advertises capabilities per session (models, effort, images, interrupt, approvals, native fork)',
        'Unified timeline semantics separate commentary progress updates from top-level final_answer replies',
      ],
    },
    docSlug: 'runtime-extensions',
    docLabel: { zh: '查看已验证原生运行时矩阵 →', en: 'Read Verified Runtimes Matrix →' },
  },
];

export const topologyFlowHops: readonly TopologyHop[] = [
  {
    id: 'hop-1',
    index: '1',
    label: { zh: '客户端发起请求', en: 'Client Request' },
    nodeId: 'clients',
    edgeNote: {
      zh: '携带幂等 UUID requestId 与鉴权令牌发起 HTTP/SSE 请求',
      en: 'Sends HTTP/SSE request carrying idempotent UUID requestId + auth token',
    },
  },
  {
    id: 'hop-2',
    index: '2',
    label: { zh: 'Hub 鉴权与账本登记', en: 'Hub Auth & Journal' },
    nodeId: 'hub',
    edgeNote: {
      zh: '校验租户/分享白名单与 maxPermissionMode，登记路由后转发目标设备',
      en: 'Validates auth, share scope & maxPermissionMode ceiling, then routes to target device',
    },
  },
  {
    id: 'hop-3',
    index: '3',
    label: { zh: 'WSS 证书固定透传', en: 'Pinned WSS RPC' },
    nodeId: 'wss-tunnel',
    edgeNote: {
      zh: '经出站证书固定 WSS + JSON-RPC 穿透内网或 Tailscale 直达原设备',
      en: 'Traverses outbound certificate-pinned WSS + JSON-RPC (LAN / HTTPS / Tailscale)',
    },
  },
  {
    id: 'hop-4',
    index: '4',
    label: { zh: '源设备写锁受理', en: 'Origin Device Lock' },
    nodeId: 'device-nodes',
    edgeNote: {
      zh: '在原设备加按会话写锁、登记 SendJournal 幂等回执，绝不拷贝历史',
      en: 'Acquires per-session write lock & records durable SendJournal claim on origin machine',
    },
  },
  {
    id: 'hop-5',
    index: '5',
    label: { zh: 'Broker 进程隔离投递', en: 'Broker Dispatch' },
    nodeId: 'runtime-broker',
    edgeNote: {
      zh: '经 0600 Unix Socket 交由常驻 runtime-broker 按运行时隔离执行',
      en: 'Dispatches over 0600 Unix socket to detached runtime-broker with per-runtime fault isolation',
    },
  },
  {
    id: 'hop-6',
    index: '6',
    label: { zh: '原生 Agent 落盘终态', en: 'Native Execution' },
    nodeId: 'native-agents',
    edgeNote: {
      zh: '原生 CLI/App 确认所有权并产出终态，流式增量原路 SSE 实时回传',
      en: 'Native CLI/App executes turn, persists canonical history & streams deltas back via SSE',
    },
  },
];
