import {
  coordinatorDigestPayloadSchema,
  formatCoordinatorScopeLabel,
  type BriefingBufferEntry,
  type BriefingCoordinator,
  type BriefingDigestTrigger,
  type BriefingItem,
  type BriefingMemoryEntry,
  type CoordinatorDigestPayload,
} from './model.ts';

export function readStoredAncestors(item: BriefingItem): readonly string[] | undefined {
  const raw = item.metadata?.ancestorGroupIds;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === 'string');
}

/**
 * Extracts and validates the last ```json ... ``` fenced block (or raw JSON object)
 * matching CoordinatorDigestPayload from a coordinator reply.
 */
export function parseCoordinatorDigestPayload(
  rawText: string,
): CoordinatorDigestPayload | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  const candidates: string[] = [];
  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fencePattern)) {
    if (match[1]?.trim()) candidates.push(match[1].trim());
  }
  candidates.reverse();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const validated = coordinatorDigestPayloadSchema.safeParse(parsed);
      if (validated.success) return validated.data;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}

export function buildDigestPrompt(input: {
  coordinator: Pick<BriefingCoordinator, 'id' | 'name' | 'scope' | 'defaultPrompt'>;
  trigger: BriefingDigestTrigger;
  memories: readonly BriefingMemoryEntry[];
  openDeterministicItems: readonly BriefingItem[];
  bufferEntries: readonly BriefingBufferEntry[];
}): string {
  const scopeLabel = formatCoordinatorScopeLabel(input.coordinator.scope, false);
  const sections: string[] = [
    input.coordinator.defaultPrompt.trim(),
    '',
    `## 当前总控实例：${input.coordinator.name}（id=${input.coordinator.id}，作用域=${scopeLabel}）`,
    `## 本次整理触发来源：${input.trigger}`,
  ];

  if (input.memories.length > 0) {
    sections.push('', '## 总控策略记忆（请严格遵守）');
    for (const mem of input.memories) {
      sections.push(`- [${mem.key}] ${mem.title}: ${mem.content}`);
    }
  } else {
    sections.push('', '## 总控策略记忆', '（暂无自定义策略，请严格按默认保守策略执行）');
  }

  if (input.openDeterministicItems.length > 0) {
    sections.push('', '## 当前确定性事件队列（本作用域内实时捕获）');
    for (const item of input.openDeterministicItems) {
      const groupTag = item.groupTitle ? ` [${item.groupTitle}]` : '';
      const opts =
        item.suggestedOptions.length > 0 ? ` | 候选: ${item.suggestedOptions.join(' / ')}` : '';
      sections.push(
        `- (${item.priority}/${item.reason})${groupTag} session=${item.sessionId} (${item.sessionTitle}): ${item.title} — ${item.summary}${opts}`,
      );
    }
  }

  if (input.bufferEntries.length > 0) {
    sections.push('', '## 新增会话回合结论增量（每条已截断至 ≤2KB）');
    for (const entry of input.bufferEntries) {
      const groupTag = entry.groupTitle ? ` [${entry.groupTitle}]` : '';
      sections.push(
        `- session=${entry.sessionId}${groupTag} (${entry.sessionTitle}, turn=${entry.turnId}, at=${entry.eventAt}):\n  ${entry.excerpt.replace(/\n/g, '\n  ')}`,
      );
    }
  } else {
    sections.push('', '## 新增会话回合结论增量', '（本次无新增软事件结论，仅需复核确定性队列）');
  }

  sections.push(
    '',
    '## 输出契约',
    '请提炼精简结论，并在回复末尾输出一个 ```json 代码块（或直接调用 briefing_* MCP 工具）：',
    '```json',
    '{"items":[{"dedupeKey":"coord:<sessionId>:<topic>","sessionId":"<id>","priority":"urgent|review|failed|digest","reason":"coordinator_digest","title":"一句话标题","summary":"背景与建议","suggestedOptions":["方案 A","方案 B"],"recommendedAction":"推荐动作"}],"autoHandled":[{"sessionId":"<id>","action":"动作名","summary":"按哪条策略记忆自动推进的说明"}]}',
    '```',
  );

  return sections.join('\n');
}
