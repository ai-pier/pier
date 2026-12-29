import {
  buildDefaultBriefingPrompt,
  formatCoordinatorScopeLabel,
  triageBatchPayloadSchema,
  type BriefingCoordinator,
  type BriefingItem,
  type BriefingMemoryEntry,
  type TriageBatchPayload,
} from './model.ts';

export function readStoredAncestors(item: BriefingItem): readonly string[] | undefined {
  const raw = item.metadata?.ancestorGroupIds;
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((v): v is string => typeof v === 'string');
}

/**
 * Extracts and validates the last ```json ... ``` fenced block (or raw JSON object)
 * matching TriageBatchPayload from a coordinator reply.
 */
export function parseTriageBatchPayload(rawText: string): TriageBatchPayload | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  const candidates: string[] = [];
  const closedRanges: Array<{ start: number; end: number }> = [];
  const closedFencePattern = /```([a-zA-Z0-9_-]*)(?:[ \t]*\r?\n|[ \t]+)([\s\S]*?)```/g;
  for (const match of trimmed.matchAll(closedFencePattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    closedRanges.push({ start, end });
    const lang = (match[1] ?? '').trim().toLowerCase();
    const body = (match[2] ?? '').trim();
    if (!body) continue;
    if (lang === 'json' || (lang === '' && body.startsWith('{'))) {
      candidates.push(body);
    }
  }

  // Capture a truncated (unclosed) ```json fence (or unclosed bare fence starting with '{')
  // strictly after the last closed fence so closed fences are never double-counted.
  const searchFrom = closedRanges.length > 0 ? closedRanges[closedRanges.length - 1]!.end : 0;
  const tail = trimmed.slice(searchFrom);
  const unclosedFenceMatch = /```([a-zA-Z0-9_-]*)(?:[ \t]*\r?\n|[ \t]+)([\s\S]+)$/.exec(tail);
  if (unclosedFenceMatch) {
    const lang = (unclosedFenceMatch[1] ?? '').trim().toLowerCase();
    const body = (unclosedFenceMatch[2] ?? '').trim();
    if (body && (lang === 'json' || (lang === '' && body.startsWith('{')))) {
      candidates.push(body);
    }
  }

  candidates.reverse();
  if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  }

  let lastErrorName: string | undefined;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const validated = triageBatchPayloadSchema.safeParse(parsed);
      if (validated.success) return validated.data;
      lastErrorName = lastErrorName ?? 'SchemaValidationError';
    } catch (err) {
      lastErrorName = err instanceof Error ? err.name : 'SyntaxError';
      continue;
    }
  }
  if (candidates.length > 0) {
    console.warn(
      `[pier.briefing] Failed to parse triage JSON payload (candidatesTried=${candidates.length}, errorName=${lastErrorName ?? 'ParseError'})`,
    );
  }
  return undefined;
}

export function buildTriageBatchPrompt(input: {
  coordinator: Pick<
    BriefingCoordinator,
    'id' | 'name' | 'scope' | 'defaultPrompt' | 'allowAutoReply'
  >;
  batchId: string;
  memories: readonly BriefingMemoryEntry[];
  items: readonly BriefingItem[];
}): string {
  const scopeLabel = formatCoordinatorScopeLabel(input.coordinator.scope, false);
  const allowAutoReply = Boolean(input.coordinator.allowAutoReply);
  const rawSystemPrompt = input.coordinator.defaultPrompt.trim();
  const systemPrompt =
    !allowAutoReply &&
    (!rawSystemPrompt ||
      rawSystemPrompt.includes('auto_handled') ||
      rawSystemPrompt.includes('autoHandled'))
      ? buildDefaultBriefingPrompt(false)
      : rawSystemPrompt || buildDefaultBriefingPrompt(allowAutoReply);

  const autoReplyNote = allowAutoReply
    ? 'allowAutoReply=true（仅当策略记忆明确授权某类低风险例行回复时，方可代回原主控并归入 auto_handled）'
    : 'allowAutoReply=false（严格只分类，严禁自动代回原会话！所有消息只能分为 action_needed / review / filtered）';

  const sections: string[] = [
    systemPrompt,
    '',
    `## 当前分拣目标：${input.coordinator.name}（id=${input.coordinator.id}，作用域=${scopeLabel}）`,
    `## 分拣批次：${input.batchId}（共 ${input.items.length} 条来源会话新回复）`,
    `## 自动代回权限：${autoReplyNote}`,
  ];

  if (input.memories.length > 0) {
    sections.push('', '## 总控策略记忆（请严格遵守）');
    for (const mem of input.memories) {
      sections.push(`- [${mem.key}] ${mem.title}: ${mem.content}`);
    }
  } else {
    sections.push('', '## 总控策略记忆', '（暂无自定义策略，请严格按默认保守策略分拣）');
  }

  sections.push('', '## 待分拣来源会话消息列表（请务必覆盖每一条 messageId）');
  for (const item of input.items) {
    const groupTag = item.groupTitle ? ` | 分组=${item.groupTitle}` : '';
    const body = (item.rawText || item.summary || '').replace(/\n/g, '\n  ');
    sections.push(
      `### messageId=${item.id}${groupTag} | 来源会话=${item.sessionTitle} (${item.sessionId}) | 时间=${item.createdAt}`,
      `  ${body}`,
    );
  }

  const bucketEnum = input.coordinator.allowAutoReply
    ? 'action_needed|review|filtered|auto_handled'
    : 'action_needed|review|filtered';
  sections.push(
    '',
    '## 输出契约',
    `请优先调用 MCP 工具 \`briefing_triage_apply\`（传入 batchId="${input.batchId}" 与 decisions 数组），或在回复末尾输出一个 \`\`\`json 代码块：`,
    '```json',
    `{"batchId":"${input.batchId}","decisions":[{"messageId":"<id>","bucket":"${bucketEnum}","title":"简短标题(<=80字)","summary":"一句话背景提炼(<=240字)","reason":"分类依据","suggestedOptions":["建议回复1","建议回复2"]}]}`,
    '```',
  );

  return sections.join('\n');
}
