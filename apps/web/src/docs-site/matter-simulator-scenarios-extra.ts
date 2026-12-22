import type { SimulatorActiveNode, SimulatorScenario } from './matter-simulator-data.ts';

function simNode(
  id: string,
  zh: string,
  en: string,
  badgeZh: string,
  badgeEn: string,
  status: SimulatorActiveNode['status'],
): SimulatorActiveNode {
  return { id, title: { zh, en }, badge: { zh: badgeZh, en: badgeEn }, status };
}

export const MOBILE_PARALLEL_DEV_SCENARIO: SimulatorScenario = {
  id: 'mobile_parallel_dev',
  tabLabel: { zh: '2. 手机 4 线研发 + 省额', en: '2. Mobile 4-Track Dev + Routing' },
  title: {
    zh: '手机视口：2 KB 秒开 + 4 线并发 + 智能路由省额 + 跨模型把关',
    en: 'Mobile View: 2 KB Shell + 4 Parallel Tracks + Quota-Aware Routing',
  },
  subtitle: {
    zh: '默认自动切至 390px 手机视口；实证阻断子任务隐式继承主控 xhigh，异构模型交叉 Review 后在手机端一键拍板。',
    en: 'Switches to mobile viewport automatically; blocks implicit xhigh child inheritance and surfaces cross-model review sign-off.',
  },
  badge: { zh: '首屏同步 JS -54.5% · 2 KB 骨架', en: 'Mobile JS -54.5% · 2 KB Shell' },
  defaultViewport: 'mobile',
  steps: [
    {
      id: 'mp-shell',
      label: { zh: '2 KB 骨架秒开', en: '2 KB Fast Open' },
      headline: {
        zh: '手机打开零闪白秒开，一句话派发 4 条并发研发线',
        en: 'Zero-flash 2 KB shell opens instantly — dispatch 4 parallel tracks',
      },
      detail: {
        zh: '移动端冷启动同步 JS 从 1,278.3 KB 压至 581.9 KB（-54.5%）配 2 KB 亮暗零闪白骨架。通勤路上直接一句话派发 API 修复、单测、文档与压测 4 条线。',
        en: 'Sync JS trimmed from 1,278.3 KB to 581.9 KB (-54.5%) with a 2 KB zero-flash shell. Fan out API fix, tests, docs, and load checks from your phone.',
      },
      activeNodes: [
        simNode(
          'mp-lead',
          '研发主控（高思考 xhigh）',
          'Dev Coordinator (xhigh)',
          '派发 4 线',
          '4 Tracks',
          'running',
        ),
        simNode(
          'mp-api',
          '流式 Flush 修复 · Codex',
          'Stream Flush Fix · Codex',
          'Mac 工作站',
          'Mac',
          'running',
        ),
        simNode(
          'mp-test',
          '回归单测 · Claude Code',
          'Regression Tests · Claude',
          'Linux 开发机',
          'Linux',
          'running',
        ),
        simNode(
          'mp-review',
          '跨家族只读复核 · Agy',
          'Cross-Family Review · Agy',
          '待接力',
          'Queued',
          'idle',
        ),
      ],
      cta: {
        kind: 'next',
        label: { zh: '下一步：查看智能路由护盘拦截 →', en: 'Next: Inspect Smart Routing Guard →' },
        feedback: {
          zh: '4 条并发线已创建，进入派发前配额与思考深度路由评估。',
          en: '4 parallel tracks queued; evaluating quota-aware effort routing before dispatch.',
        },
      },
      metrics: { manualSwitches: 4, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 0 },
    },
    {
      id: 'mp-routing',
      label: { zh: '拦截隐式 xhigh', en: 'Block xhigh Leak' },
      headline: {
        zh: '智能路由拦截：阻断 3 条常规子任务隐式继承主控 xhigh',
        en: 'Smart Routing Guard: blocked 3 routine sub-tasks from inheriting xhigh',
      },
      detail: {
        zh: '主控处于 xhigh 深度思考，若不加拦截常规子任务会静默继承烧额。route_recommend 自动将 3 条常规子线按复杂度降档至 medium / high，同账号多端共享额度池同步护盘。',
        en: 'Parent coordinator runs at xhigh; route_recommend blocks 3 routine children from silently inheriting xhigh and assigns medium/high by complexity (66,364 Codex runs: xhigh is 2.83× slower & 6.4× reasoning tokens).',
      },
      activeNodes: [
        simNode(
          'mp-lead',
          '研发主控（高思考 xhigh）',
          'Dev Coordinator (xhigh)',
          '主控保留 xhigh',
          'xhigh Kept',
          'running',
        ),
        simNode(
          'mp-api',
          '流式 Flush 修复 · Codex',
          'Stream Flush Fix · Codex',
          '拦截→high',
          'Guarded→high',
          'blocked_guard',
        ),
        simNode(
          'mp-test',
          '回归单测 · Claude Code',
          'Regression Tests · Claude',
          '拦截→medium',
          'Guarded→med',
          'blocked_guard',
        ),
        simNode(
          'mp-review',
          '文档与压测校验 · Agy',
          'Docs & Load Check · Agy',
          '拦截→medium',
          'Guarded→med',
          'blocked_guard',
        ),
      ],
      cta: {
        kind: 'next',
        label: { zh: '下一步：异构模型交叉 Review →', en: 'Next: Cross-Family Review →' },
        feedback: {
          zh: '已阻断 3 次隐式 xhigh 继承，按 66,364 条 Codex 实测数据避免 2.83× 耗时与 6.4× 推理开销。',
          en: 'Blocked 3 implicit xhigh inherits (benchmark: 2.83× turn duration & 6.4× reasoning output avoided).',
        },
      },
      metrics: { manualSwitches: 8, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 3 },
    },
    {
      id: 'mp-decision',
      label: { zh: '跨家族 Review 拍板', en: 'One-Tap Decision' },
      headline: {
        zh: '异构模型交叉复核发现 1 处背压边界风险，弹出「待介入拍板卡」',
        en: 'Cross-family review caught 1 backpressure edge case — Decision Card ready',
      },
      detail: {
        zh: 'Claude / Agy 只读复核 Codex 改动时发现慢消费者背压边界风险；仅这一次关键分歧冒泡到手机顶部，其余 3 线安静推进不弹窗打扰。',
        en: 'Read-only cross-family review spotted one slow-consumer backpressure edge case. Only this single decision surfaces to your phone while other tracks run silently.',
      },
      activeNodes: [
        simNode(
          'mp-lead',
          '研发主控（等待拍板）',
          'Dev Coordinator (Awaiting)',
          '待介入 1 项',
          '1 Decision',
          'needs_decision',
        ),
        simNode(
          'mp-api',
          '流式 Flush 修复 · Codex',
          'Stream Flush Fix · Codex',
          '待补背压',
          'Needs Fix',
          'needs_decision',
        ),
        simNode(
          'mp-test',
          '回归单测 · Claude Code',
          'Regression Tests · Claude',
          '18/18 通过',
          '18/18 Pass',
          'done',
        ),
        simNode(
          'mp-review',
          '跨家族只读复核 · Agy',
          'Cross-Family Review · Agy',
          '发现 1 风险',
          '1 Finding',
          'done',
        ),
      ],
      cta: {
        kind: 'approve_decision',
        label: {
          zh: '一键采纳并继续（补背压后合并）',
          en: 'Approve & Continue (Fix Backpressure)',
        },
        feedback: {
          zh: '已采纳跨家族复核建议并自动唤醒 Codex 补齐背压保护，手机全程单手 1 次点击。',
          en: 'Approved cross-family review finding; Codex automatically resumed to patch backpressure guard.',
        },
      },
      metrics: { manualSwitches: 11, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 3 },
    },
    {
      id: 'mp-done',
      label: { zh: '合批收口 · 实测徽章', en: 'Done · Verified' },
      headline: {
        zh: '4 条线合批收口全绿：手机 JS -54.5%，原生缓存命中 95.1%–96.7%',
        en: 'All 4 tracks merged green — Mobile JS -54.5%, Cache Hit 95.1%–96.7%',
      },
      detail: {
        zh: '背压修复回归通过，4 条线精简 receipt 一次性汇总。零入侵不破坏模型原生缓存（182,196 条实测 95.1%–96.7% 缓存读命中），采集节点空载稳态 CPU 个位数、丢事件 0。',
        en: 'Backpressure patch passed; all 4 receipts arrived in one batch. Zero-hijack preserves 95.1%–96.7% prompt-cache hits (182,196 calls) with single-digit idle broker CPU and 0 dropped events.',
      },
      activeNodes: [
        simNode(
          'mp-lead',
          '研发主控 · 已收口',
          'Dev Coordinator · Done',
          '全绿交付',
          'Delivered',
          'done',
        ),
        simNode(
          'mp-api',
          '流式 Flush 修复 · Codex',
          'Stream Flush Fix · Codex',
          '已补背压',
          'Patched',
          'done',
        ),
        simNode(
          'mp-test',
          '回归单测 · Claude Code',
          'Regression Tests · Claude',
          '全绿',
          'Green',
          'done',
        ),
        simNode(
          'mp-review',
          '跨家族只读复核 · Agy',
          'Cross-Family Review · Agy',
          '复检通过',
          'Approved',
          'done',
        ),
      ],
      metrics: { manualSwitches: 14, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 3 },
    },
  ],
};

export const AI_NATIVE_OBSERVE_SCENARIO: SimulatorScenario = {
  id: 'ai_native_observe',
  tabLabel: { zh: '3. AI 原生代配 + 静默聚合', en: '3. AI-Native Assist + Silent Observe' },
  title: {
    zh: '低心智闭环：一句话代配规则 + 30s 静默聚合，绝不群内刷屏',
    en: 'Low-Cognitive Loop: Plain-Language Setup + 30s Silent Aggregation',
  },
  subtitle: {
    zh: '在 <PierAssistBar /> 用大白话配置监听与通知规则，告别复杂表单墙；敏感密钥仍严格本地 0600 隔离。',
    en: 'Configure observation and routing rules in plain language via <PierAssistBar /> — zero form walls while credentials stay isolated in 0600 local storage.',
  },
  badge: { zh: '零表单墙 · 静默聚合不打扰', en: 'Zero Form Wall · Silent Aggregation' },
  defaultViewport: 'desktop',
  assistPrompt: {
    zh: '给「线上答疑 Webhook / IM 通道」开 30s 静默聚合监听，只把报错与卡点定向派给主控，绝不自动回群刷屏。',
    en: 'Enable 30s silent aggregation on the Support IM/Webhook channel: forward only errors and blockers to my coordinator, never auto-spam the group.',
  },
  observeNote: {
    zh: '开源默认模式：通用 IM / Webhook 静默聚合回执（通过 --docs-overlay 可按组织环境扩展专属闭环）。',
    en: 'Open-source default: generic IM / Webhook silent aggregation ack (extensible per environment via --docs-overlay).',
  },
  steps: [
    {
      id: 'ao-assist',
      label: { zh: '一句话代配规则', en: '1-Line Assist' },
      headline: {
        zh: '在模拟 <PierAssistBar /> 点选一句话，主控自动落盘监听规则',
        en: 'Pick one plain-language prompt in <PierAssistBar /> — coordinator configures it',
      },
      detail: {
        zh: '告别 20 个开关和正则表单墙：说出你的目标，主控自动核查现状并生成静默聚合规则（敏感凭据硬拦截在本地 0600 表单，绝不进入聊天上下文）。',
        en: 'Skip complex regex forms: state your intent and the coordinator writes the silent observation rule while secrets stay isolated in local 0600 storage.',
      },
      activeNodes: [
        simNode(
          'ao-bar',
          '<PierAssistBar /> 主控代配',
          '<PierAssistBar /> Assist',
          '规则已生成',
          'Configured',
          'done',
        ),
        simNode(
          'ao-channel',
          'IM / Webhook 静默通道',
          'IM / Webhook Channel',
          'observe_only',
          'observe_only',
          'running',
        ),
        simNode(
          'ao-lead',
          '值班排查事项 · 主控',
          'On-Call Matter · Lead',
          '静默待命',
          'Standby',
          'idle',
        ),
      ],
      cta: {
        kind: 'next',
        label: {
          zh: '下一步：模拟群聊连续发 2 条带图报错 →',
          en: 'Next: Simulate 2 Error Burst Messages →',
        },
        feedback: {
          zh: '规则已激活：observe_only + 30s 防抖聚合，不自动回群。',
          en: 'Rule active: observe_only + 30s debounce window, zero group auto-reply.',
        },
      },
      metrics: { manualSwitches: 3, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 0 },
    },
    {
      id: 'ao-aggregate',
      label: { zh: '30s 静默聚合', en: '30s Aggregation' },
      headline: {
        zh: '群聊连发 2 条带图报错 → 收件箱进入「30s 静默聚合等待中」',
        en: '2 burst error screenshots arrive → Inbox enters 30s silent aggregation',
      },
      detail: {
        zh: '同一位同事分两条消息发完堆栈截图与复现步骤。AI Pier 在防抖窗口内自动合并为一条完整上下文，不回群刷屏、不重复派发、不打断你当前专注。',
        en: 'A teammate sends stack trace and screenshot across two rapid messages. Pier merges them inside the 30s window without double-triggering or spamming the channel.',
      },
      activeNodes: [
        simNode(
          'ao-bar',
          '<PierAssistBar /> 主控代配',
          '<PierAssistBar /> Assist',
          '已启用',
          'Active',
          'done',
        ),
        simNode(
          'ao-channel',
          'IM / Webhook 收件箱',
          'IM / Webhook Inbox',
          '30s 聚合等待',
          'Aggregating',
          'running',
        ),
        simNode(
          'ao-lead',
          '值班排查事项 · 主控',
          'On-Call Matter · Lead',
          '等待聚合包',
          'Buffering',
          'idle',
        ),
      ],
      cta: {
        kind: 'next',
        label: {
          zh: '下一步：聚合完成派发并展示静默回执 →',
          en: 'Next: Dispatch & Show Silent Ack →',
        },
        feedback: {
          zh: '2 条消息与截图已合并为单一上下文包，即将派发主控。',
          en: 'Merged 2 messages + screenshots into one clean dispatch payload.',
        },
      },
      metrics: { manualSwitches: 6, pierSwitches: 0, humanDecisions: 0, blockedXhighInherits: 0 },
    },
    {
      id: 'ao-ack',
      label: { zh: '静默处理回执', en: 'Silent Ack Loop' },
      headline: {
        zh: '聚合完成派发主控：亮出「静默处理中回执」，查完自动撤回',
        en: 'Dispatched to coordinator: silent in-progress ack auto-clears on finish',
      },
      detail: {
        zh: '派发瞬间向源通道发送轻量「静默处理中」状态回执（不刷屏正文），主控在后台结合代码仓与日志定位根因。点击下方查看结论后，处理中回执自动撤回。',
        en: 'A quiet processing ack signals receipt without posting noisy replies. Click below to inspect the root-cause report and watch the ack auto-revoke.',
      },
      activeNodes: [
        simNode(
          'ao-bar',
          '<PierAssistBar /> 主控代配',
          '<PierAssistBar /> Assist',
          '规则护栏',
          'Guarded',
          'done',
        ),
        simNode(
          'ao-channel',
          'IM / Webhook 源消息',
          'IM / Webhook Source',
          '静默处理回执',
          'Silent Ack',
          'needs_decision',
        ),
        simNode(
          'ao-lead',
          '值班排查事项 · 主控',
          'On-Call Matter · Lead',
          '排查完成',
          'Analyzed',
          'done',
        ),
      ],
      cta: {
        kind: 'approve_decision',
        label: { zh: '查看排查结论（回执自动撤回）', en: 'Inspect Diagnosis (Auto-Revoke Ack)' },
        feedback: {
          zh: '排查结论已就绪（定位到上游超限重试配置），原消息处理中回执已自动撤回，全程零群刷屏。',
          en: 'Root-cause diagnosis ready; processing ack automatically revoked with zero group noise.',
        },
        postActionNodePatch: {
          nodeId: 'ao-channel',
          badge: { zh: '回执已撤回', en: 'Ack Revoked' },
          status: 'done',
        },
      },
      metrics: { manualSwitches: 9, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 0 },
    },
    {
      id: 'ao-install',
      label: { zh: '定制你的 1 行命令', en: '1-Line Setup' },
      headline: {
        zh: '体验闭环完成：下方 3 问秒配你的推荐模块与 1 行安装命令',
        en: 'Loop complete: answer 3 quick taps below for your 1-line setup command',
      },
      detail: {
        zh: '无论是个人单机写代码、跨多台机器推进通用事项，还是配置静默值班闭环，AI Pier 默认 0 侵入、不动原生目录，随时可装可卸。',
        en: 'Whether coding on one laptop, running cross-machine Matters, or automating quiet triage, AI Pier installs cleanly with zero native hijack.',
      },
      activeNodes: [
        simNode(
          'ao-bar',
          '<PierAssistBar /> 主控代配',
          '<PierAssistBar /> Assist',
          '零表单墙',
          'Zero Forms',
          'done',
        ),
        simNode(
          'ao-channel',
          'IM / Webhook 源消息',
          'IM / Webhook Source',
          '回执已撤回',
          'Ack Cleared',
          'done',
        ),
        simNode(
          'ao-lead',
          '值班排查事项 · 主控',
          'On-Call Matter · Lead',
          '闭环收口',
          'Closed',
          'done',
        ),
      ],
      metrics: { manualSwitches: 10, pierSwitches: 0, humanDecisions: 1, blockedXhighInherits: 0 },
    },
  ],
};
