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
  '   - 多任务并行方式（默认推荐）：互不冲突的子任务使用独立 git worktree + 独立分支并行派发子会话，不污染主目录；',
  '   - 交付验收节奏（默认推荐）：子会话跑通单测/构建/实测门禁并提交本地 commit 后自动回调主控独立复核；',
  '   - 人工拍板边界（默认推荐）：关键架构取舍、发版/push/publish 与对外通知发送决策卡或先征询确认；',
  '   - 关联会话整理（默认推荐）：若摸底发现已有相关的零散会话，列出来询问是否一并归类绑定并规范重命名。',
  '3. 沉淀偏好进事项记忆：用户确认（或回复「按默认来」）后，使用 matter_memory_upsert 将工作偏好持久化到 key="preferences" 的事项共享记忆，供后续全周期与派发子会话自动继承。',
].join('\n');

export const COORDINATOR_COLDSTART_PREVIEW_EN = [
  'Please complete coordinator cold-start onboarding in three steps:',
  '1. Read-only initial discovery first: inspect key clues in the current working directory (directory layout, README, git status, and recent commits) and check related existing sessions and context in AI Pier via read-only tools such as matter_context / sessions_find to build a concise understanding. Strictly read-only during initial discovery — never modify code, perform write operations, or send external messages.',
  '2. Report briefly and confirm working preferences in one pass: share a concise summary of what you found and ask whether I have any special working preferences (make it clear that if there are no special requirements, replying "use defaults" will start immediately):',
  '   - Parallel execution (recommended default): dispatch non-conflicting sub-tasks to parallel child sessions in isolated git worktrees + branches without polluting the main working directory;',
  '   - Delivery & review cadence (recommended default): child sessions pass unit tests/builds/verification gates and make a local commit before calling back for independent coordinator review;',
  '   - Human decision boundary (recommended default): raise decision cards or ask for confirmation before key architecture trade-offs, releases/push/publish, or external notifications;',
  '   - Related session tidying (recommended default): if discovery surfaces related standalone sessions, list them and ask whether to bind them to this matter and standardize their names.',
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
