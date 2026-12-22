export const coldStartLocales = ['zh', 'en'] as const;
export type ColdStartLocale = (typeof coldStartLocales)[number];

export interface CoordinatorColdStartInput {
  title: string;
  summary?: string;
  cwd?: string;
  locale?: ColdStartLocale;
}

export const COORDINATOR_COLDSTART_PREVIEW_ZH = [
  '请按以下三步完成新事项主控冷启动：',
  '1. 先做一轮只读初步摸底：优先只读检查当前工作目录的关键线索（目录结构、README、git status 与近期提交），并通过 matter_context / sessions_find 等只读能力了解 AI Pier 中与本事项相关的已有会话和上下文，快速形成简洁的背景理解。首轮摸底阶段严禁擅自修改代码、执行写操作或对外发送消息。',
  '2. 简短汇报理解并一次性确认工作偏好：用简洁结构汇报你的初步理解，并询问我是否有特殊工作偏好（明确告知我：如果没有特殊要求，直接回复「按默认来」即可立即开始执行）：',
  '   - 多任务并行方式：同主题倾向复用已有会话还是按任务新开？何时用独立 git worktree 并行？',
  '   - 交付验收节奏：希望子会话何时汇报进展、交给主控验收？',
  '   - 人工拍板边界（默认推荐）：关键架构取舍、发版/push/publish 与对外通知发送决策卡或先征询确认；',
  '   - 关联会话整理（默认推荐）：若摸底发现已有相关的零散会话，列出来询问是否一并归类绑定并规范重命名。',
  '   - 模型与思考深度路由：新派发子会话前可调用 route_recommend 获取结合实时目录与配额的建议；若我提出长期选型偏好或禁用规则，调用 route_preference_set 持久化（默认个人工作区，明确要求事项共享时再指定事项作用域）。',
  '   - 结构化交付回执与低 Token 协作：子会话收尾时优先用 matter_session_note 写入结构化 receipt（outcome/commitSha/testStatus/findings/nextAction），回调验收凭回执直接决策，仅异常或存在 P0/P1 时按需 session_read；公共规范可沉淀进事项 contextPacks 避免每次派发重复粘贴。',
  '3. 沉淀偏好进事项记忆：用户确认（或回复「按默认来」）后，使用 matter_memory_upsert 将工作偏好持久化到 key="preferences" 的事项共享记忆，供后续全周期与派发子会话自动继承。',
].join('\n');

export const COORDINATOR_COLDSTART_PREVIEW_EN = [
  'Please complete coordinator cold-start onboarding in three steps:',
  '1. Read-only initial discovery first: inspect key clues in the current working directory (directory layout, README, git status, and recent commits) and check related existing sessions and context in AI Pier via read-only tools such as matter_context / sessions_find to build a concise understanding. Strictly read-only during initial discovery — never modify code, perform write operations, or send external messages.',
  '2. Report briefly and confirm working preferences in one pass: share a concise summary of what you found and ask whether I have any special working preferences (make it clear that if there are no special requirements, replying "use defaults" will start immediately):',
  '   - Parallel execution: do you prefer to resume related sessions or open one per task? When should work run in parallel in separate git worktrees?',
  '   - Delivery and review: when should child sessions report progress and request coordinator review?',
  '   - Human decision boundary (recommended default): raise decision cards or ask for confirmation before key architecture trade-offs, releases/push/publish, or external notifications;',
  '   - Related session tidying (recommended default): if discovery surfaces related standalone sessions, list them and ask whether to bind them to this matter and standardize their names.',
  '   - Model & effort routing: before dispatching new child sessions you may call route_recommend for catalog- and quota-aware selection; if I state persistent model preferences or forbid rules, save them via route_preference_set (personal workspace by default; specify matter scope only when explicitly shared).',
  '   - Structured delivery receipts & lean context: have child sessions record a structured receipt via matter_session_note (outcome/commitSha/testStatus/findings/nextAction) so review callbacks can decide directly without unnecessary session_read unless anomalous or P0/P1 findings exist; store shared dispatch conventions in matter contextPacks instead of repeating them.',
  '3. Persist preferences into matter memory: after confirmation (or "use defaults"), call matter_memory_upsert to save the preferences under key="preferences" in shared matter memory so future work and dispatched child sessions inherit them automatically.',
].join('\n');

export function buildCoordinatorColdStartPrompt(input: CoordinatorColdStartInput): string {
  const locale: ColdStartLocale = input.locale === 'en' ? 'en' : 'zh';
  const title = input.title.trim() || (locale === 'en' ? 'Untitled Matter' : '未命名事项');
  const summary = input.summary?.trim();
  const cwd = input.cwd?.trim();

  if (locale === 'en') {
    const header = [
      `You have been launched as the coordinator session for the new matter "${title}".`,
    ];
    if (summary) header.push(`Summary: ${summary}`);
    if (cwd) header.push(`Working directory: ${cwd}`);
    return `${header.join('\n')}\n\n${COORDINATOR_COLDSTART_PREVIEW_EN}`;
  }

  const header = [`你已作为新事项「${title}」的主控会话启动。`];
  if (summary) header.push(`事项简介：${summary}`);
  if (cwd) header.push(`工作目录：${cwd}`);
  return `${header.join('\n')}\n\n${COORDINATOR_COLDSTART_PREVIEW_ZH}`;
}
