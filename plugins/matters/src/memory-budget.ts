export type MemoryBudgetScope = 'matter' | 'global';

export type MemoryBudgetLevel = 'ok' | 'warn' | 'high';

export interface MemoryBudgetThreshold {
  readonly softMaxCount: number;
  readonly softMaxChars: number;
  readonly warnRatio: number;
}

export interface MemoryBudgetSummary {
  count: number;
  totalChars: number;
  softMaxCount: number;
  softMaxChars: number;
  level: MemoryBudgetLevel;
}

export interface MemoryBudgetEntryLike {
  title: string;
  content: string;
  deletedAt?: string;
}

export interface MatterMemoryCompactPromptInput {
  matterId: string;
  matterTitle: string;
  budget: MemoryBudgetSummary;
  ownCount?: number;
  inheritedCount?: number;
  locale?: 'zh' | 'en';
}

export interface GlobalMemoryCompactPromptInput {
  budget: MemoryBudgetSummary;
  locale?: 'zh' | 'en';
}

export const MEMORY_BUDGET_THRESHOLDS: Readonly<Record<MemoryBudgetScope, MemoryBudgetThreshold>> =
  {
    matter: {
      softMaxCount: 15,
      softMaxChars: 8_000,
      warnRatio: 0.75,
    },
    global: {
      softMaxCount: 12,
      softMaxChars: 6_000,
      warnRatio: 0.75,
    },
  } as const;

export function computeMemoryEntryChars(
  entry: Pick<MemoryBudgetEntryLike, 'title' | 'content'>,
): number {
  const titleLen = typeof entry.title === 'string' ? entry.title.length : 0;
  const contentLen = typeof entry.content === 'string' ? entry.content.length : 0;
  return titleLen + contentLen;
}

export function resolveMemoryBudgetLevel(
  count: number,
  totalChars: number,
  threshold: MemoryBudgetThreshold,
): MemoryBudgetLevel {
  if (count >= threshold.softMaxCount || totalChars >= threshold.softMaxChars) {
    return 'high';
  }
  const countRatio = threshold.softMaxCount > 0 ? count / threshold.softMaxCount : 0;
  const charsRatio = threshold.softMaxChars > 0 ? totalChars / threshold.softMaxChars : 0;
  if (countRatio >= threshold.warnRatio || charsRatio >= threshold.warnRatio) {
    return 'warn';
  }
  return 'ok';
}

export function computeMemoryBudget(
  entries: readonly MemoryBudgetEntryLike[],
  scope: MemoryBudgetScope,
  threshold: MemoryBudgetThreshold = MEMORY_BUDGET_THRESHOLDS[scope],
): MemoryBudgetSummary {
  let count = 0;
  let totalChars = 0;
  for (const entry of entries) {
    if (entry.deletedAt) continue;
    count += 1;
    totalChars += computeMemoryEntryChars(entry);
  }
  return {
    count,
    totalChars,
    softMaxCount: threshold.softMaxCount,
    softMaxChars: threshold.softMaxChars,
    level: resolveMemoryBudgetLevel(count, totalChars, threshold),
  };
}

export function computeMatterMemoryBudget(
  memory: {
    own: readonly MemoryBudgetEntryLike[];
    ancestors?: readonly { entries: readonly MemoryBudgetEntryLike[] }[];
  },
  threshold: MemoryBudgetThreshold = MEMORY_BUDGET_THRESHOLDS.matter,
): MemoryBudgetSummary {
  const combined: MemoryBudgetEntryLike[] = [];
  for (const group of memory.ancestors ?? []) {
    for (const entry of group.entries) combined.push(entry);
  }
  for (const entry of memory.own) combined.push(entry);
  return computeMemoryBudget(combined, 'matter', threshold);
}

export function computeGlobalMemoryBudget(
  entries: readonly MemoryBudgetEntryLike[],
  threshold: MemoryBudgetThreshold = MEMORY_BUDGET_THRESHOLDS.global,
): MemoryBudgetSummary {
  return computeMemoryBudget(entries, 'global', threshold);
}

export function computeMemoryBudgetRatio(budget: MemoryBudgetSummary): number {
  const countRatio = budget.softMaxCount > 0 ? budget.count / budget.softMaxCount : 0;
  const charsRatio = budget.softMaxChars > 0 ? budget.totalChars / budget.softMaxChars : 0;
  return Math.max(countRatio, charsRatio);
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

function formatBudgetStatus(budget: MemoryBudgetSummary, locale: 'zh' | 'en'): string {
  const exceeded: string[] = [];
  if (budget.count >= budget.softMaxCount) {
    exceeded.push(locale === 'en' ? 'entry count' : '条目数');
  }
  if (budget.totalChars >= budget.softMaxChars) {
    exceeded.push(locale === 'en' ? 'total characters' : '总字符数');
  }
  if (locale === 'en') {
    if (budget.level === 'high') {
      return `above soft budget (${exceeded.join(' & ') || 'limit reached'})`;
    }
    if (budget.level === 'warn') {
      return 'approaching soft budget (>= 75%)';
    }
    return 'within soft budget (routine cleanup)';
  }
  if (budget.level === 'high') {
    return `已超建议软上限（${exceeded.join('、') || '达到建议水位'}）`;
  }
  if (budget.level === 'warn') {
    return '接近建议软上限（>= 75%）';
  }
  return '当前处于正常水位（常规巡检整理）';
}

export function buildMatterMemoryCompactPrompt(input: MatterMemoryCompactPromptInput): string {
  const locale = input.locale ?? 'zh';
  const { matterId, matterTitle, budget, ownCount, inheritedCount } = input;
  const title = matterTitle.trim() || matterId;
  const statusText = formatBudgetStatus(budget, locale);
  const breakdownZh =
    ownCount !== undefined && inheritedCount !== undefined && inheritedCount > 0
      ? `（本事项自有 ${ownCount} 条 + 继承上级 ${inheritedCount} 条）`
      : '';
  const breakdownEn =
    ownCount !== undefined && inheritedCount !== undefined && inheritedCount > 0
      ? ` (${ownCount} own + ${inheritedCount} inherited)`
      : '';

  if (locale === 'en') {
    return [
      `Please review and compact the shared memory for matter "${title}" (matterId=${matterId}).`,
      `- Current footprint: ${budget.count}/${budget.softMaxCount} entries${breakdownEn}, ${formatNumber(budget.totalChars)}/${formatNumber(budget.softMaxChars)} chars — ${statusText}.`,
      '',
      'Please follow these steps:',
      `1. Read the full shared memory list first via \`matter_context\` (matterId="${matterId}") or \`pier matter memory ${matterId}\`. Note that inherited ancestor memories are read-only here; focus edits on this matter's own entries.`,
      '2. Identify duplicate, superseded, outdated, or low-signal entries, then deduplicate, merge, and rewrite them concisely while preserving high-signal decisions, architectural boundaries, and hard constraints.',
      '3. Never silently drop important historical conclusions or guardrails. Clearly list every proposed merge, rewrite, or deletion (confirm with me first if any removal might discard valuable context), then apply clean updates via `matter_memory_upsert` / `matter_memory_delete`.',
      '4. Report the before/after entry count and character count once done.',
    ].join('\n');
  }

  return [
    `请帮我整理并压缩事项「${title}」（matterId=${matterId}）的共享记忆：`,
    `- 当前规模：共 ${budget.count}/${budget.softMaxCount} 条${breakdownZh}，总字符 ${formatNumber(budget.totalChars)}/${formatNumber(budget.softMaxChars)}，状态：${statusText}。`,
    '',
    '请按以下步骤执行：',
    `1. 先调用 \`matter_context\`（matterId="${matterId}"）或运行 \`pier matter memory ${matterId}\` 读取当前事项完整共享记忆列表（继承自上级事项的记忆为只读，仅聚焦整理本事项自有条目）。`,
    '2. 排查重复、过期、已被新方案替代或低价值的条目，进行去重、合并与精炼重写，重点保留高信号决策、架构边界与红线约束。',
    '3. 切勿擅自静默丢失重要历史结论或关键约定：先清晰列出拟合并、重写与删除的条目清单（如某条删除存在疑义请先向我确认），再通过 `matter_memory_upsert` / `matter_memory_delete` 执行规范更新。',
    '4. 整理完成后汇报整理前后的条目数与总字符数对比。',
  ].join('\n');
}

export function buildGlobalMemoryCompactPrompt(input: GlobalMemoryCompactPromptInput): string {
  const locale = input.locale ?? 'zh';
  const { budget } = input;
  const statusText = formatBudgetStatus(budget, locale);

  if (locale === 'en') {
    return [
      'Please review and compact the workspace Global Shared Memory.',
      `- Current footprint: ${budget.count}/${budget.softMaxCount} active entries, ${formatNumber(budget.totalChars)}/${formatNumber(budget.softMaxChars)} chars — ${statusText}.`,
      '',
      'Please follow these steps:',
      '1. Call `matter_global_memory_list` (or run `pier matter global-memory list`) to inspect all active workspace global shared memories.',
      '2. Identify redundant, overlapping, outdated rules, or entries that actually belong to a specific matter (or are already captured in that matter) rather than workspace-wide conventions.',
      '3. Merge and tighten summaries and bodies so only genuinely cross-matter workspace rules and guardrails remain.',
      '4. Never silently discard important rules: list your proposed merge, rewrite, or retire plan clearly (confirm with me first if any retirement is uncertain), then update via `matter_global_memory_upsert` / `matter_global_memory_delete`.',
      '5. Report the before/after entry count and character count once done.',
    ].join('\n');
  }

  return [
    '请帮我整理并压缩工作区「全局公共记忆」：',
    `- 当前规模：共 ${budget.count}/${budget.softMaxCount} 条生效记忆，总字符 ${formatNumber(budget.totalChars)}/${formatNumber(budget.softMaxChars)}，状态：${statusText}。`,
    '',
    '请按以下步骤执行：',
    '1. 先调用 `matter_global_memory_list`（或运行 `pier matter global-memory list`）列出当前所有生效的工作区全局公共记忆。',
    '2. 识别重复、过期、可合并的条目，以及仅属于某个具体事项（或已沉淀到对应事项共享记忆中）的局部内容。',
    '3. 对保留条目进行精炼压缩（优化一句话摘要与正文），只保留真正跨事项通用的全局规则、协作规范与红线约定。',
    '4. 切勿擅自静默丢失重要约定：先清晰列出拟合并、精炼与废止的条目清单（如有不确定项先向我确认），再通过 `matter_global_memory_upsert` / `matter_global_memory_delete` 执行规范更新。',
    '5. 整理完成后汇报整理前后的条目数与总字符数对比。',
  ].join('\n');
}
