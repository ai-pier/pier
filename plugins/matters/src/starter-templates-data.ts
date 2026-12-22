import type { MatterStarterTemplate } from './starter-templates.ts';

/**
 * Four built-in open-source neutral bilingual starter templates for Matters.
 * Non-engineering templates (templates 2, 3, 4) intentionally avoid any code/VCS jargon.
 */
export const BUILTIN_STARTER_TEMPLATES: readonly MatterStarterTemplate[] = [
  {
    id: 'parallel_engineering',
    category: 'engineering',
    order: 10,
    audience: {
      zh: '工程师 / Tech Lead',
      en: 'Engineers / Tech Leads',
    },
    title: {
      zh: '多线并行研发与复核',
      en: 'Parallel Engineering & Review',
    },
    subtitle: {
      zh: '独立工作树并行开发、结构化回执验收与跨模型交叉复核',
      en: 'Isolated worktrees, receipt-driven review, and cross-model checks',
    },
    defaultPolicy: {
      defaultMaxAutoRounds: 20,
      autoWakeSupervisors: true,
      defaultPermissionMode: 'auto',
      callbackBatchWindowMs: 1500,
    },
    recommendedPlugins: ['git', 'terminal', 'files'],
    coordinatorHintAddon: {
      zh: '并行开发优先独立 worktree 与显式写边界，验收优先看回执并按需跨模型复核。',
      en: 'Use separate worktrees per track; review via receipts & cross-checks.',
    },
    memorySkeletons: [
      {
        key: 'workspace-boundaries',
        title: {
          zh: '仓库边界与并行隔离',
          en: 'Repo Boundaries & Isolation',
        },
        content: {
          zh: '主仓库路径：<填写本地路径>；集成分支：<如 next/main>。每条并行任务使用独立 git worktree 与明确文件写边界；子会话仅做本地 commit，禁止擅自 git push 或改动他人目录。',
          en: 'Primary repo: <local-path>; integration branch: <e.g. next/main>. Give each parallel track its own git worktree and explicit file scope; child sessions commit locally only and never git push.',
        },
      },
      {
        key: 'verification-and-review',
        title: {
          zh: '验收门禁与跨模型复核',
          en: 'Verification & Cross-Model Review',
        },
        content: {
          zh: '交付前须串行跑绿格式化、类型检查、构建与定向单测；高风险逻辑、权限或架构改动，由主控派发异构模型只读交叉复核；收尾统一写结构化 receipt（outcome/commitSha/testStatus/findings）。',
          en: 'Run format, typecheck, build, and targeted tests serially before handoff. Route high-risk logic, auth, or architecture changes to a different model family for read-only review; report via structured receipts.',
        },
      },
      {
        key: 'escalation-rules',
        title: {
          zh: '人工拍板红线',
          en: 'Human Decision Boundary',
        },
        content: {
          zh: '以下动作须先发起待拍板确认：破坏性接口变更、数据库迁移、版本发布/push/publish、删除既有能力，或出现两种架构方案明显权衡时。',
          en: 'Escalate for human approval before breaking API changes, schema migrations, releases/push/publish, feature removals, or major architectural trade-offs.',
        },
      },
    ],
    starterPrompt: {
      zh: '请先只读摸底当前仓库状态（分支、目录结构与近期提交）并读取本事项共享记忆。随后将我接下来给出的研发目标拆解为可并行的独立子任务清单（标明各自 worktree、文件写边界与验收标准），确认无异议后再并行派发执行。',
      en: "Start with a read-only check of the repository (branch, layout, recent commits) and this matter's shared memory. Then break my upcoming engineering goal into parallel tracks with explicit worktrees, file scopes, and acceptance criteria, and wait for my go-ahead before dispatching.",
    },
  },
  {
    id: 'deep_research_and_docs',
    category: 'research_writing',
    order: 20,
    audience: {
      zh: '产品 / 研究 / 策略 / 运营',
      en: 'Product / Research / Strategy',
    },
    title: {
      zh: '深度调研与方案撰写',
      en: 'Deep Research & Writing',
    },
    subtitle: {
      zh: '一手信源核验、分章节并行起草与反方挑刺，产出可读文档',
      en: 'Primary-source research, parallel drafting, and red-team review',
    },
    defaultPolicy: {
      defaultMaxAutoRounds: 12,
      autoWakeSupervisors: true,
      defaultPermissionMode: 'auto',
      callbackBatchWindowMs: 2000,
    },
    recommendedPlugins: ['files', 'preview'],
    coordinatorHintAddon: {
      zh: '调研先核一手信源与口径，并行拆章节产出文档产物，定稿前做反方挑刺复核。',
      en: 'Verify primary sources first, split sections in parallel, run critique pass.',
    },
    memorySkeletons: [
      {
        key: 'audience-and-goal',
        title: {
          zh: '读者对象、核心问题与语气',
          en: 'Audience, Core Question & Tone',
        },
        content: {
          zh: '目标读者：<如管理层 / 客户 / 外部读者>；核心要回答的问题：<填写 1–3 个决策问题>；输出物形态：<如 Markdown 报告 / 一页纸方案 / 对比矩阵>；写作风格：结论先行、克制客观、少空话。',
          en: 'Target readers: <e.g. execs / customers / public>. Key questions to answer: <1–3 decisions>. Deliverable format: <Markdown brief / one-pager / comparison matrix>. Tone: conclusion-first, evidence-led, concise.',
        },
      },
      {
        key: 'evidence-and-facts',
        title: {
          zh: '信源分级与事实口径',
          en: 'Source Standards & Fact Hygiene',
        },
        content: {
          zh: '所有数字、引用与竞品能力须注明一手来源与采集日期；严禁编造未验证数据；无法核实的二手传闻须显式标注「待核实」，并区分已落地事实与路线规划。',
          en: 'Cite primary sources and dates for every metric or competitor claim. Never invent figures; explicitly flag unverified claims and separate shipped facts from roadmap plans.',
        },
      },
      {
        key: 'deliverable-spec',
        title: {
          zh: '产物目录与终审清单',
          en: 'Deliverable Directory & Review Checklist',
        },
        content: {
          zh: '文档统一落盘至：<填写本地目录，如 ~/docs/research/>，采用清晰编号命名。定稿前由独立子会话做一轮反方挑刺（查逻辑漏洞、口径冲突与受众盲区），确认无误后汇总路径交付。',
          en: 'Save drafts under <local-folder, e.g. ~/docs/research/> with numbered filenames. Run one independent red-team pass for logic gaps, conflicting numbers, and blind spots before final handoff.',
        },
      },
    ],
    starterPrompt: {
      zh: '围绕本事项主题，请先读取共享记忆并检查工作目录已有资料（只读不改文件）。随后给我一份 1 页以内的调研提纲、核心待核实问题清单和章节分工建议；我确认后，再并行派发资料核验与章节起草任务，最终汇总为可直接审阅的文档。',
      en: 'Read the shared memory and scan existing notes in the working directory (read-only). Reply with a concise one-page research outline, key facts to verify, and a parallel section split. Once I confirm, dispatch the research and drafting tracks and assemble a review-ready document.',
    },
  },
  {
    id: 'inbox_triage_and_ops',
    category: 'channel_ops',
    order: 30,
    audience: {
      zh: '值班支持 / 社区与业务运营',
      en: 'Support / Community & Ops',
    },
    title: {
      zh: '消息静默分诊与答疑',
      en: 'Silent Inbox Triage & Q&A',
    },
    subtitle: {
      zh: '聚合入站提问、自动检索知识库并起草回复，关键外发先确认',
      en: 'Aggregate inbound questions, search knowledge, draft vetted replies',
    },
    defaultPolicy: {
      defaultMaxAutoRounds: 8,
      autoWakeSupervisors: true,
      defaultPermissionMode: 'ask',
      callbackBatchWindowMs: 3000,
    },
    recommendedPlugins: ['notify', 'files'],
    coordinatorHintAddon: {
      zh: '入站消息先静默聚合分诊并沉淀 FAQ，对外回复或高风险动作须先经人工确认。',
      en: 'Triage inbound messages quietly; require human approval before replying.',
    },
    memorySkeletons: [
      {
        key: 'triage-policy',
        title: {
          zh: '监听范围与分级分诊规则',
          en: 'Monitored Channels & Triage Rules',
        },
        content: {
          zh: '关注来源：<填写渠道/收件箱/Webhook 范围>；聚合原则：同一发问人的连续多条消息合并处理，不逐条刷屏。分级：P0 故障立刻提醒人工；常见咨询自动查资料起草答复；纯闲聊静默忽略。',
          en: 'Monitored sources: <channels / inbox / webhook scope>. Batch consecutive messages from the same sender to avoid noise. Triage: alert human immediately on P0 incidents; draft answers for routine Q&A; silently ignore chitchat.',
        },
      },
      {
        key: 'reply-guardrails',
        title: {
          zh: '外发确认与隐私边界',
          en: 'Reply Approval & Privacy Guardrails',
        },
        content: {
          zh: '默认只起草答复与排查依据，对外发送消息、创建外部工单或变更配置前须经人工明确确认。严禁在外部回复中泄露内部凭证、个人敏感信息或未经核实的时间承诺。',
          en: 'Draft replies with supporting evidence by default; require explicit human approval before sending external messages, filing external tickets, or changing configs. Never leak credentials, personal data, or unverified ETAs.',
        },
      },
      {
        key: 'faq-knowledge',
        title: {
          zh: '高频问答沉淀',
          en: 'Living FAQ & Known Answers',
        },
        content: {
          zh: '沉淀已确认的高频问题标准答复与参考链接（格式：问题现象 / 标准解法 / 核实日期）。每次人工确认的新答复，若具备复用价值，及时提炼回写到本记忆中。',
          en: 'Store vetted answers and reference links (format: Symptom / Verified Answer / Date). Whenever a human-approved answer is reusable, distill and save it back here.',
        },
      },
    ],
    starterPrompt: {
      zh: '请先读取本事项共享记忆中的分诊规则与外发红线。接下来我会提供监听来源与常见问题资料，请你先整理一份初始分诊与静默聚合清单供我确认；运行期间保持只起草、不擅自对外发言，遇到紧急问题立刻汇总要点提请我拍板。',
      en: 'Read the triage rules and reply guardrails in shared memory first. I will share the monitored channels and reference docs next; propose an initial triage and quiet-batching checklist for my confirmation. Keep all external replies in draft until I approve, and escalate urgent issues immediately.',
    },
  },
  {
    id: 'personal_digest_and_cron',
    category: 'personal_ops',
    order: 40,
    audience: {
      zh: '管理者 / Tech Lead / 效率控',
      en: 'Managers / Leads / Power Users',
    },
    title: {
      zh: '周报汇总与定时巡检',
      en: 'Personal Digest & Scheduled Checks',
    },
    subtitle: {
      zh: '定时只读扫描多事项进展、卡点与待拍板项，静默沉淀周报',
      en: 'Scheduled read-only rollups of progress, blockers, and decisions',
    },
    defaultPolicy: {
      defaultMaxAutoRounds: 6,
      autoWakeSupervisors: true,
      defaultPermissionMode: 'read-only',
      callbackBatchWindowMs: 2000,
    },
    recommendedPlugins: ['cron', 'notify'],
    coordinatorHintAddon: {
      zh: '定时巡检只读汇总进展、卡点与待拍板项，按固定模板输出周报，无异常不打扰。',
      en: 'Run read-only progress & blocker digests; stay quiet unless action needed.',
    },
    memorySkeletons: [
      {
        key: 'digest-scope-and-cadence',
        title: {
          zh: '巡检范围、频率与静默原则',
          en: 'Digest Scope, Cadence & Quiet Rules',
        },
        content: {
          zh: '纳入汇总的事项/主题：<填写关注事项列表或“全部活跃事项”>；巡检节奏：<如工作日 18:00 轻汇总 / 每周五 16:00 周报>；静默原则：一切正常时仅落盘更新摘要不弹强打扰，仅在存在超时卡点或待拍板项时主动提醒。',
          en: 'Included matters/topics: <list or "all active matters">. Cadence: <e.g. weekdays 18:00 brief / Friday 16:00 weekly digest>. Quiet rule: save summaries silently when healthy; notify only on overdue blockers or pending decisions.',
        },
      },
      {
        key: 'report-format',
        title: {
          zh: '周报与驾驶舱固定格式',
          en: 'Digest & Weekly Report Format',
        },
        content: {
          zh: '按四段输出且总长控制在一屏内：1）本周核心成果（≤ 5 条，附产物路径）；2）进行中关键线与预计节点；3）卡点与待我拍板事项（给出建议选项）；4）下周期重点。全程只读巡检，不修改被扫描事项的内容。',
          en: 'Keep every digest to one screen in 4 sections: 1) Key outcomes (<= 5 bullets with artifact paths); 2) Active tracks & next milestones; 3) Blockers & decisions needed (with options); 4) Next-period priorities. Strictly read-only across scanned matters.',
        },
      },
    ],
    starterPrompt: {
      zh: '请先读取共享记忆并做一次只读全局盘点（查看当前活跃事项、近期进展与待介入项，不修改任何外部内容）。按固定四段格式先输出一份试跑摘要给我看口径，并顺便给出一套可落地的定时巡检频率建议，确认后再开启周期巡检。',
      en: 'Read shared memory and run a strictly read-only rollup of my active matters, recent progress, and pending attention items. Output a sample digest in the 4-section format plus a proposed recurring schedule; wait for my confirmation before enabling scheduled runs.',
    },
  },
];
