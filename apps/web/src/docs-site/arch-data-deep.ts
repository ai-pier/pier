import type { IntrusionModeSpec, InvariantItem } from './arch-types.ts';

export const intrusionModes: readonly IntrusionModeSpec[] = [
  {
    id: 'standalone',
    label: { zh: '普通独立会话（默认）', en: 'Standalone Session (Default)' },
    badge: { zh: '0 字节系统注入 · 原汁原味', en: '0 B Prompt Injection · Native Fidelity' },
    summary: {
      zh: '开箱默认模式：不往原生会话塞任何系统提示词或框架样板指令，不修改原生目录与会话文件，不稀释上下文窗口，不干扰模型原生推理效果。',
      en: 'Default out-of-the-box mode: zero hidden system prompts or framework boilerplate, zero mutation of native directories or transcript files, and untouched native model reasoning.',
    },
    tone: 'running',
    metrics: [
      {
        label: { zh: '额外系统提示词注入', en: 'Extra System Prompt' },
        value: { zh: '0 字节 / 每轮', en: '0 Bytes / Turn' },
        tone: 'running',
      },
      {
        label: { zh: '原生目录与会话文件', en: 'Native Files & History' },
        value: { zh: '零篡改 · 原样透传', en: 'Zero Mutation · Passthrough' },
        tone: 'running',
      },
      {
        label: { zh: '切回原生 CLI / App', en: 'Switch Back to Native' },
        value: { zh: '随时无感无缝续聊', en: 'Instant & Frictionless' },
        tone: 'mesh',
      },
    ],
    stages: [
      {
        id: 'prompt',
        icon: 'code',
        tone: 'running',
        title: { zh: '1. 提示词原样透传', en: '1. Verbatim Prompt Passthrough' },
        badge: { zh: '0 B 额外注入', en: '0 B Added' },
        summary: {
          zh: '你输入的文本与图片原封不动投递给 Codex / Claude Code / Agy，不劫持 System Prompt，不每轮追加框架规则。',
          en: 'Your text and images pass verbatim to Codex, Claude Code, or Agy — never hijacking system prompts or appending boilerplate on each turn.',
        },
        wireSampleLabel: {
          zh: '投递至原生运行时的真实载荷',
          en: 'Actual Payload Delivered to Native Runtime',
        },
        wireSample: {
          zh: `user_prompt: "帮我定位支付回调超时根因并补回归单测"
injected_system_prompt: (none · 0 bytes)
per_turn_wrapper:       (none · 0 bytes)`,
          en: `user_prompt: "Trace the webhook timeout root cause and add a regression test"
injected_system_prompt: (none · 0 bytes)
per_turn_wrapper:       (none · 0 bytes)`,
        },
        bullets: {
          zh: [
            '上下文窗口 100% 留给你的代码、日志与推理过程，不被冗长编排提示词稀释。',
            '保留各原生运行时调优好的默认提示词与工具调用节奏，不损伤模型原生效果。',
            '即便在事项插件启用后，未入事项的独立会话与纯归档（organize）会话同样保持严格 0 字节注入。',
          ],
          en: [
            '100% of the context window stays dedicated to your code, logs, and reasoning instead of orchestration boilerplate.',
            'Preserves each native runtime’s tuned prompts and tool cadence without degrading model performance.',
            'Even when Matters is installed, standalone sessions and organize-only members remain strictly 0 B injected.',
          ],
        },
        primitives: ['passthrough()', 'Zero Hidden Prompt', 'organize = 0 B'],
      },
      {
        id: 'storage',
        icon: 'folder',
        tone: 'running',
        title: { zh: '2. 原生目录零篡改', en: '2. Zero Mutation of Native Files' },
        badge: { zh: '原生为唯一事实源', en: 'Native SSoT' },
        summary: {
          zh: '不改写 ~/.codex/config.toml 或 ~/.claude/settings.json，也不把原生对话转存成私有格式。',
          en: 'Never rewrites ~/.codex/config.toml or ~/.claude/settings.json and never converts transcripts into a proprietary format.',
        },
        wireSampleLabel: {
          zh: '磁盘边界对比',
          en: 'Filesystem Boundary',
        },
        wireSample: {
          zh: `~/.codex / ~/.claude / Agy 原生存储  ← 仅由原生运行时读写
<stateDir>/pier.sqlite               ← 仅存路由、幂等回执与设备元数据`,
          en: `~/.codex / ~/.claude / Agy native dirs ← Owned exclusively by native runtime
<stateDir>/pier.sqlite                 ← Routes, send journal & device metadata only`,
        },
        bullets: {
          zh: [
            '切换自定义代理网关或模型通道时，仅在本次进程会话态生效，绝不污染全局原生 CLI 配置。',
            'AI Pier 仅记录发送幂等账本、会话标题覆盖与权限上限锁，不与原生历史分叉。',
          ],
          en: [
            'Switching to a proxy gateway applies per session without polluting global native CLI config files.',
            'Pier stores only send-journal receipts, optional title overrides, and permission locks — never forking history.',
          ],
        },
        primitives: ['pier.sqlite', 'Native Directory Untouched', 'Per-Session Provider'],
      },
      {
        id: 'retrieval',
        icon: 'atSign',
        tone: 'mesh',
        title: { zh: '3. 跨会话上下文按需引用', en: '3. Opt-In Cross-Session Context' },
        badge: { zh: '仅在你显式 @ 时触发', en: 'Explicit @ Only' },
        summary: {
          zh: '日常单会话完全安静；只有在你主动敲 @ 提及另一台设备会话或显式指定 mode（auto / reference / summary）时，才按最小 Token 开销传递引用。',
          en: 'Silent by default; only when you explicitly type @session or set mode (auto / reference / summary) does Pier attach minimal cross-session references.',
        },
        wireSampleLabel: {
          zh: '按场景自动省 Token 策略',
          en: 'Smart Token-Saving Handoff',
        },
        wireSample: {
          zh: `mode=auto（默认）: 同机或已开 MCP → 仅传轻量 reference；跨机无 MCP → 精炼摘要
mode=reference / summary → 由调用方显式锁定引用或摘要范围`,
          en: `mode=auto (default): same-device or MCP → lightweight ref; cross-device non-MCP → digest
mode=reference / summary → caller explicitly controls reference vs. digest scope`,
        },
        bullets: {
          zh: [
            '不在后台偷偷给无关会话注入全量目录或邻居会话摘要。',
            '单会话访客分享（Share Guest）严格禁止 @ 引用，服务端返回 403 share_scope_denied。',
          ],
          en: [
            'Never silently injects workspace directories or sibling transcripts into unrelated sessions.',
            'Guest share tokens are blocked from @mentions with server-enforced 403 share_scope_denied.',
          ],
        },
        primitives: ['SessionMention', 'resolveMentionSummaryNeed()', 'session_read'],
      },
      {
        id: 'native-switch',
        icon: 'refresh',
        tone: 'running',
        title: { zh: '4. 随时无感切回原生', en: '4. Seamless Return to Native' },
        badge: { zh: '双向实时同步', en: 'Live Bidirectional' },
        summary: {
          zh: '在手机浏览器通过 AI Pier 发完一条指令，回到电脑直接打开原生终端或桌面 App 即可无缝接着聊，反之亦然。',
          en: 'Send a prompt from your phone via AI Pier, walk back to your desk, and continue in your native CLI or desktop app with zero handoff friction.',
        },
        wireSampleLabel: {
          zh: '零锁定退出体验',
          en: 'Zero Lock-In Exit',
        },
        wireSample: {
          zh: `在原生终端打开同一会话 → 历史完整、无冗余系统垃圾、上下文零污染
停止 AI Pier 守护进程  → 所有原生会话与代码库 100% 照常可用`,
          en: `Reopen same thread in native CLI → Clean transcript, zero injected noise
Stop AI Pier daemon              → All native sessions & repos keep working 100%`,
        },
        bullets: {
          zh: [
            'NativeObserver 持续观测原生运行时变更，原生端的新回复自动同步回 AI Pier 时间线。',
            '原生写锁检查确保不会与另一活跃原生客户端发生并发写冲突。',
          ],
          en: [
            'NativeObserver watches native changes so turns made directly in native tools appear live in Pier.',
            'Origin write-lock verification prevents clobbering sessions held open by another live client.',
          ],
        },
        primitives: ['NativeObserver', 'Origin Write Lock', 'Zero Lock-In'],
      },
    ],
    docSlug: 'zero-intrusion',
    docLabel: {
      zh: '阅读零入侵理念与控制面协作原理 →',
      en: 'Read Zero-Intrusion Philosophy & Mechanics →',
    },
  },
  {
    id: 'matters',
    label: { zh: '事项协作（按需开启 matters）', en: 'Matters Collaboration (Opt-In)' },
    badge: {
      zh: '独立库隔离 · 拉取优先 · 卸载零痕',
      en: 'Isolated DB · Pull-First · Clean Uninstall',
    },
    summary: {
      zh: '需要多会话分工、共享记忆与主控协调时再按需安装 matters 插件：仅首轮或原地升格主控给一次极简角色指针，共享记忆与花名册全程按需拉取，拒绝每轮灌水。',
      en: 'Install the optional matters plugin only when you want multi-session coordination: injects only a one-time compact role pointer (or 56-char coordinatorHint), keeps shared memory strictly pull-based, and uninstalls with zero trace.',
    },
    tone: 'mesh',
    metrics: [
      {
        label: { zh: '角色指针开销', en: 'Role Pointer Overhead' },
        value: { zh: '一次性极简指针 / 56 字 Hint', en: 'One-Time Pointer / 56-Char Hint' },
        tone: 'attention',
      },
      {
        label: { zh: '数据存储边界', en: 'Storage Boundary' },
        value: { zh: '独立 matters.sqlite', en: 'Isolated matters.sqlite' },
        tone: 'mesh',
      },
      {
        label: { zh: '卸载插件后痕迹', en: 'After Plugin Removal' },
        value: { zh: '零残留 · 立即还原', en: 'Zero Trace · Instant Revert' },
        tone: 'running',
      },
    ],
    stages: [
      {
        id: 'prompt',
        icon: 'sparkles',
        tone: 'attention',
        title: {
          zh: '1. 一次性极简指针，拒绝每轮灌水',
          en: '1. One-Time Compact Pointer, No Turn Bloat',
        },
        badge: { zh: '56 字 coordinatorHint', en: '56-Char coordinatorHint' },
        summary: {
          zh: '普通归档（organize）仍为 0 注入；仅协作（collaborate）首轮附一次性轻量 <pier-matter> 指针，原地升格主控时只在回执返回一句 56 字 coordinatorHint。',
          en: 'Organize members stay 0 B injected. Collaborate sessions receive only a one-time <pier-matter> pointer on turn 1, or a single-line 56-char coordinatorHint in the promotion receipt.',
        },
        wireSampleLabel: {
          zh: '真实代码中的 formatCompactCoordinatorHint() 样例',
          en: 'Actual formatCompactCoordinatorHint() Output in Codebase',
        },
        wireSample: {
          zh: `coordinatorHint:
"已设为「发布准备」主控（Coordinator）：统筹与验收为主、重活优先派发子会话，按需拉取记忆与花名册并沉淀关键决策。"
// 后续第 2..N 轮：0 字节重复注入`,
          en: `coordinatorHint (returned in bootstrap/assign receipt):
Compact one-line role pointer (~56 CJK chars): coordinate & review, dispatch heavy work to child sessions, pull memory/roster on demand.
// Subsequent turns 2..N: 0 bytes repeated injection`,
        },
        bullets: {
          zh: [
            '前端气泡将首轮 <pier-matter> 自动折叠为清爽胶囊标签，不污染对话阅读体验。',
            '后续每轮续聊不再重复塞入事项背景或记忆全文，上下文窗口保持紧凑高效。',
          ],
          en: [
            'The UI collapses the one-time <pier-matter> header into a clean pill so conversation transcripts stay readable.',
            'Turns 2..N receive zero repeated background dumps, keeping context tight across long sessions.',
          ],
        },
        primitives: ['formatCompactCoordinatorHint()', '<pier-matter>', 'collaborate vs organize'],
      },
      {
        id: 'storage',
        icon: 'lock',
        tone: 'mesh',
        title: { zh: '2. 独立 matters.sqlite 彻底隔离', en: '2. Isolated matters.sqlite Storage' },
        badge: { zh: '绝不修改 pier.sqlite', en: 'pier.sqlite Untouched' },
        summary: {
          zh: '多级事项树、继承共享记忆、会话花名册与托管验收单全部落在独立数据库，与核心底座与原生 Agent 文件完全解耦。',
          en: 'Recursive matter trees, inherited memory, session rosters, and delegations live inside an isolated database, decoupled from pier.sqlite and native agent files.',
        },
        wireSampleLabel: {
          zh: '插件隔离存储结构',
          en: 'Isolated Plugin Storage Layout',
        },
        wireSample: {
          zh: `<stateDir>/matters.sqlite  ← 事项树 / 继承记忆 / 花名册 / 托管单
<stateDir>/pier.sqlite     ← 保持原样，零事项表结构侵入
Host Web / Core / SDK      ← 经通用 slot 渲染，零事项硬编码`,
          en: `<stateDir>/matters.sqlite ← Matter trees, memory, rosters & delegations
<stateDir>/pier.sqlite    ← Untouched, zero matter tables
Host Web / Core / SDK     ← Rendered via generic slots, zero hardcoded terms`,
        },
        bullets: {
          zh: [
            '支持云原生多副本部署时通过 PierPluginServerHost.database 自动迁移至带前缀的 PostgreSQL 表。',
            '未创建任何事项时，左侧导航栏不增加额外视觉 chrome，保持与纯底座一致的克制观感。',
          ],
          en: [
            'Supports multi-replica PostgreSQL deployments via prefixed migrations on PierPluginServerHost.database.',
            'Adds zero extra sidebar chrome when no Matters exist, preserving a clean workspace.',
          ],
        },
        primitives: ['matters.sqlite', 'PierPluginServerHost.database', 'PierPlugin v1'],
      },
      {
        id: 'retrieval',
        icon: 'network',
        tone: 'mesh',
        title: {
          zh: '3. 事件驱动回调 + 记忆按需拉取',
          en: '3. Event-Driven Callbacks & Pull-First Memory',
        },
        badge: { zh: '状态机回调 · 按需读取', en: 'State Machine · Pull-First' },
        summary: {
          zh: '自动回调由守护进程监听底层原生状态与 stallTimeoutMs 看门狗驱动，按 callbackBatchWindowMs 合并回执唤醒主控；共享记忆与花名册全程按需调用 matter_context / session_read 拉取。',
          en: 'Callbacks run on daemon runtime-event listeners, stallTimeoutMs watchdogs, and callbackBatchWindowMs batching — zero prompt coaching; shared memory and rosters stay strictly pull-based via matter_context / session_read.',
        },
        wireSampleLabel: {
          zh: '控制面回调与按需拉取链路',
          en: 'Control-Plane Callback & Pull-First Flow',
        },
        wireSample: {
          zh: `子会话 native idle → matters.sqlite(active→reviewing) → callbackBatchWindowMs 合批 → <pier-matter-events>
主控按需拉取 → matter_context({ onlyActive: true }) / session_read(childId) → matter_session_note(...)`,
          en: `Child native idle → matters.sqlite (active→reviewing) → callbackBatchWindowMs batch → <pier-matter-events>
Coordinator pulls on demand → matter_context({ onlyActive: true }) / session_read(childId) → matter_session_note(...)`,
        },
        bullets: {
          zh: [
            '子会话无需在 Prompt 里背诵回调指令，主控无需轮询；紧急审批与最后一个并行子任务零等待直达。',
            '支持 onlyActive / query / includeDescendants 过滤大事项花名册，避免无关已完成会话占满上下文。',
            '共享记忆支持自定义 MatterMemoryStore 适配器无缝替换后端，无需耦合运行时。',
          ],
          en: [
            'Children need zero callback prompt coaching and coordinators never poll; urgent approvals and final siblings flush immediately.',
            'Filters large rosters with onlyActive, query, and includeDescendants so finished sessions never waste tokens.',
            'Pluggable MatterMemoryStore lets teams swap memory backends without touching any runtime adapter.',
          ],
        },
        primitives: ['callbackBatchWindowMs', 'stallTimeoutMs', 'matter_context', 'session_read'],
      },
      {
        id: 'native-switch',
        icon: 'check',
        tone: 'running',
        title: { zh: '4. 卸载插件立刻恢复零痕迹', en: '4. Clean Uninstall Restores Zero Trace' },
        badge: { zh: 'pier plugin remove matters', en: 'pier plugin remove matters' },
        summary: {
          zh: '不绑架任何已有原生会话：随时可停用或卸载 matters 插件，所有历史会话立刻回归独立形态且原生端照常打开。',
          en: 'Never traps existing threads: uninstalling matters immediately reverts all sessions to standalone mode with every native transcript intact.',
        },
        wireSampleLabel: {
          zh: '一键无痕退出命令',
          en: 'Zero-Trace Removal',
        },
        wireSample: {
          zh: `pier plugin remove matters
pier connect --restart
# → 核心 MCP 自动回归 7 只读 / 16 读写工具，原生会话零损`,
          en: `pier plugin remove matters
pier connect --restart
# → Core MCP returns cleanly to 7 read / 16 read-write tools; zero native loss`,
        },
        bullets: {
          zh: [
            '默认安装 --minimal 或未装插件时，Hub 仅加载 0 个插件，连 matters.sqlite 都不会创建。',
            '普通独立会话与事项内协作会话可在同一工作台平级并存，无需强迫所有对话进入事项。',
          ],
          en: [
            'With zero plugins loaded (default Hub or --minimal setup), matters.sqlite is never even created.',
            'Standalone chats and Matter threads live side-by-side — you never have to force every session into a Matter.',
          ],
        },
        primitives: ['pier plugin add/remove', 'Default 0 Plugins', 'Native SSoT'],
      },
    ],
    docSlug: 'matters',
    docLabel: { zh: '阅读主控与事项最佳实践 →', en: 'Read Matters & Coordinator Playbook →' },
  },
];

export const engineeringInvariants: readonly InvariantItem[] = [
  {
    id: 'native-ssot-idempotent',
    num: '01',
    icon: 'check',
    tone: 'running',
    badge: { zh: '唯一事实源 · 幂等账本', en: 'Native SSoT · Idempotent' },
    title: {
      zh: '原生终态是唯一事实源（requestId 幂等受理，结果模糊返回 delivery_unknown 绝不盲目重发）',
      en: 'Native Terminal State as Single Source of Truth (Idempotent requestId & delivery_unknown)',
    },
    summary: {
      zh: '每次 send / create / fork / interrupt / approval 均携带调用方生成的 UUID requestId，由源设备写锁与 SendJournal 持久登记；网络超时或断连导致结果不确定时，显式返回 delivery_unknown 引导查询原回执，绝不换 ID 盲目重试。',
      en: 'Every write carries a caller UUID requestId serialized by origin write locks and SendJournal. When a timeout or disconnect leaves delivery uncertain, Pier explicitly surfaces delivery_unknown so callers inspect the original receipt instead of blindly double-sending.',
    },
    layers: ['presentation', 'orchestration', 'core'],
    mechanism: {
      zh: [
        '写前持久化安全意图与权限修订（savePendingOperationSecurity），按会话串行化写入。',
        '重放相同 requestId 返回既有回执；载荷篡改或设置冲突时返回 409 request_conflict。',
        '前端 Composer 在收到 delivery_unknown 时进入核对恢复态，阻断重复点击造成双发。',
      ],
      en: [
        'Persists security intent and permission revisions before dispatch and serializes writes per session.',
        'Replaying the same requestId returns the durable receipt; altered payloads reject with 409 request_conflict.',
        'Web composers enter recovery verification on delivery_unknown rather than allowing duplicate sends.',
      ],
    },
    codeAnchors: [
      'apps/daemon/src/journal.ts',
      'apps/daemon/src/storage/journal-logic.ts',
      'apps/web/src/composer-recovery.ts',
    ],
    prevents: {
      zh: '彻底杜绝超时重发导致的重复改代码、重复执行命令，以及 Hub 伪造成功状态与源设备真实历史漂移。',
      en: 'Prevents duplicate prompt execution after network blips and eliminates divergence between Hub status and true native session state.',
    },
    docSlug: 'architecture',
    docLabel: { zh: '查看幂等投递与运行时保证 →', en: 'Read Idempotent Delivery Guarantees →' },
  },
  {
    id: 'zero-reverse-coupling',
    num: '02',
    icon: 'plugins',
    tone: 'mesh',
    badge: { zh: 'CI 静态门禁强制守卫', en: 'Static CI Guarded' },
    title: {
      zh: '宿主与官方插件零反向耦合（静态测试门禁强制守卫）',
      en: 'Zero Reverse Coupling Between Host and Official Plugins (CI Guarded)',
    },
    summary: {
      zh: 'apps/web、@ai-pier/core、@ai-pier/sdk、@ai-pier/react、@ai-pier/vue 只能通过通用插件槽位与元数据协议渲染插件，严禁硬编码官方插件 ID、专属 CSS 类前缀或业务领域词。',
      en: 'Host packages (apps/web, core, sdk, react, vue) render extensions strictly through generic slot contracts — zero hardcoded official plugin IDs, plugin CSS prefixes, or domain terms.',
    },
    layers: ['presentation', 'extensions', 'core'],
    mechanism: {
      zh: [
        'tests/plugin-isolation-guard.test.ts 全量扫描宿主源码与样式，发现具体插件 ID 判断、pluginIds.includes、专属类前缀或业务词直接失败。',
        'tests/plugins.test.ts 验证 0 插件启动时 MCP 精确保持 7 只读 / 16 读写工具、不请求 /api/plugins/* 资源且不生成插件数据库文件。',
        '同时对关键工作台组件施加 600 行以内文件预算守卫，防止宿主膨胀。',
      ],
      en: [
        'tests/plugin-isolation-guard.test.ts scans all host sources and CSS, failing immediately on concrete plugin ID checks, plugin CSS prefixes, or plugin terms.',
        'tests/plugins.test.ts asserts zero-plugin Hubs expose exactly 7 read / 16 read-write MCP tools, load zero plugin assets, and create zero plugin DB files.',
        'Enforces production line-count budgets on core workbench files to keep host boundaries lean.',
      ],
    },
    codeAnchors: [
      'tests/plugin-isolation-guard.test.ts',
      'tests/plugins.test.ts',
      'packages/sdk/src/web-plugin-host.ts',
    ],
    prevents: {
      zh: '防止核心底座逐步退化为绑定特定插件的单体应用，确保外部自建宿主与第三方插件拥有与官方插件完全平等的扩展能力。',
      en: 'Prevents the open substrate from decaying into a plugin-entangled monolith and keeps third-party plugins first-class citizens.',
    },
    docSlug: 'plugins',
    docLabel: { zh: '查看插件架构与宿主隔离 →', en: 'Read Plugin Host Isolation →' },
  },
  {
    id: 'runtime-broker-isolation',
    num: '03',
    icon: 'shield',
    tone: 'attention',
    badge: { zh: '进程边界 · 故障隔离', en: 'Process Boundary' },
    title: {
      zh: '单运行时故障隔离 + runtime-broker 独立进程边界',
      en: 'Single-Runtime Fault Isolation & Detached runtime-broker Boundary',
    },
    summary: {
      zh: '所有原生运行时适配器运行在脱离守护进程树的 runtime-broker 中（0600 Unix Socket 通信）；单个坏运行时崩溃或卡死绝不阻断其余健康运行时，守护重启升级可平滑重连与排水替换。',
      en: 'Native runtime adapters execute inside a detached runtime-broker over a 0600 Unix socket: one broken runtime never blocks healthy runtimes, and daemon reloads reconnect or drain-replace smoothly.',
    },
    layers: ['orchestration', 'extensions'],
    mechanism: {
      zh: [
        'launchBroker 通过双管道交接在独立进程树拉起 broker，openBrokerSocket 严格校验套接字归属 UID 与 0600 权限。',
        '单运行时加载或列表超时独立降级上报源级告警，健康运行时读写照常服务。',
        'BrokerReconnect + BrokerReplacement 自动比对 brokerVersion 与配置指纹，在活跃回合排水后无缝切换新版本。',
      ],
      en: [
        'launchBroker spawns the resident executor detached via handoff pipes; openBrokerSocket validates UID ownership and 0600 socket permissions.',
        'A broken or slow adapter reports scoped diagnostics while healthy runtimes remain fully responsive.',
        'BrokerReconnect and BrokerReplacement compare brokerVersion/fingerprints to drain and swap stale brokers without killing live work.',
      ],
    },
    codeAnchors: [
      'apps/daemon/src/runtime-broker-process.ts',
      'apps/daemon/src/runtime-broker-reconnect.ts',
      'tests/runtime-fault-isolation.test.ts',
    ],
    prevents: {
      zh: '避免一个实验性或挂死的本地 CLI 拖垮整台开发机的所有 Agent 会话，也避免重启守护进程时误杀正在跑的长时间任务。',
      en: 'Prevents a single wedged CLI from taking down every agent on a devbox and prevents daemon restarts from killing active long-running turns.',
    },
    docSlug: 'runtime-extensions',
    docLabel: { zh: '查看运行时隔离与适配规范 →', en: 'Read Runtime Isolation Guide →' },
  },
  {
    id: 'permission-ceiling-fail-closed',
    num: '04',
    icon: 'lock',
    tone: 'danger',
    badge: { zh: '不可突破上限 · Fail-Closed', en: 'Immutable Ceiling · Fail-Closed' },
    title: {
      zh: '全链路 maxPermissionMode 权限天花板与 Fail-Closed 凭据边界',
      en: 'End-to-End maxPermissionMode Ceiling & Fail-Closed Credential Boundaries',
    },
    summary: {
      zh: '创建或 Read-Only Fork 会话时持久化的 maxPermissionMode 在服务端与源设备双端强制生效，任何越权发送、子 Fork 或审批均被 403 permission_locked 拒绝；分享访客令牌、Webhook 鉴权与显式数据库配置均严格 Fail-Closed。',
      en: 'Immutable maxPermissionMode locks persisted on create or read-only fork reject any elevated send, child fork, or approval with 403 permission_locked. Share guest scopes, Webhook ACLs, and explicit Postgres configs all fail closed.',
    },
    layers: ['presentation', 'orchestration', 'core'],
    mechanism: {
      zh: [
        'evaluatePermissionLockTransition 禁止放宽已有权限上限锁，只允许保持或进一步收紧。',
        '单会话分享访客令牌受 /api onRequest 默认拒绝白名单拦截（403 share_scope_denied），自动脱敏 cwd 为 basename，剥离 device 与 pierMcp。',
        '显式配置 PIER_DATABASE_URL 不可达或迁移失败时直接报错退出，绝不静默降级至本地 SQLite。',
      ],
      en: [
        'evaluatePermissionLockTransition forbids widening an existing permission lock — locks can only stay equal or tighten.',
        'Guest share tokens pass through a default-deny /api route whitelist (403 share_scope_denied), sanitize cwd to basename, and strip device/pierMcp metadata.',
        'Explicit PostgreSQL configuration fails fast on unreachable hosts, invalid schemas, or auth errors instead of falling back to SQLite.',
      ],
    },
    codeAnchors: [
      'apps/daemon/src/storage/journal-logic.ts',
      'apps/daemon/src/hub-policy.ts',
      'tests/session-share.test.ts',
    ],
    prevents: {
      zh: '阻断通过 UI 绕过、API 伪造或二次 Fork 提权突破只读沙箱，防止访客越权窥探其他会话或云端配置误降级丢数据。',
      en: 'Blocks privilege escalation via API tampering or child forks, prevents guest cross-session leaks, and stops misconfigured cloud hubs from silently writing to ephemeral local disks.',
    },
    docSlug: 'hub-platform',
    docLabel: { zh: '查看多租户安全与权限锁文档 →', en: 'Read Security & Permission Locks →' },
  },
  {
    id: 'cross-device-mentions',
    num: '05',
    icon: 'atSign',
    tone: 'mesh',
    badge: { zh: '智能省 Token · 跨设备直供', en: 'Token-Smart Cross-Device' },
    title: {
      zh: '跨设备 @session 上下文直供（同机/MCP 轻量引用，跨机无 MCP 自动摘要）',
      en: 'Cross-Device @session Context Handoff (Lightweight Ref vs Auto-Digest)',
    },
    summary: {
      zh: '将 @session 抽象为贯穿 Core、Daemon、HTTP、SDK、MCP 与 UI 的公共原语：先逐条鉴权再按目标设备与接收方 MCP 能力动态决策，兼顾低 Token 开销与跨机零复制开箱体验。',
      en: 'First-class SessionMention primitive across Core, Daemon, HTTP, SDK, MCP, and UI: authorizes every mentioned session first, then sends a lightweight ref on same-device/MCP targets or a concise auto-digest across devices without MCP.',
    },
    layers: ['presentation', 'orchestration', 'core'],
    mechanism: {
      zh: [
        'resolveAndFormatMentions 在拉取任何元数据或摘要前对每条被提及会话执行 authorizeMention 鉴权。',
        'resolveMentionSummaryNeed 自动判断：同机或接收会话具备 MCP 时零摘要冗余；跨机且无 MCP 时带 4.5s 超时保护拉取最近一轮精炼结论。',
        '发出后在 React/Vue 时间线渲染为可点击 @标题 芯片，点开即穿透预览源设备原位对话。',
      ],
      en: [
        'resolveAndFormatMentions runs authorizeMention on every referenced session before reading metadata or digests.',
        'resolveMentionSummaryNeed skips summary bloat on same-device or MCP-enabled receivers, and pulls a timeout-bounded digest for cross-device non-MCP targets.',
        'Rendered as clickable @Title chips in React/Vue timelines that open a live slide-over preview of the originating session.',
      ],
    },
    codeAnchors: [
      'apps/daemon/src/mentions.ts',
      'packages/core/src/mentions.ts',
      'examples/cross-device-context/handoff-context.ts',
    ],
    prevents: {
      zh: '告别在 Mac 与 Linux 开发机之间手动复制粘贴大段日志，同时避免向具备 MCP 的 Agent 灌入冗余长文浪费上下文。',
      en: 'Eliminates manual log copy-pasting between Macs and Linux devboxes while avoiding wasteful context dumps into MCP-capable agents.',
    },
    docSlug: 'workspace',
    docLabel: { zh: '查看跨设备 @session 指南 →', en: 'Read Cross-Device @session Guide →' },
  },
];
