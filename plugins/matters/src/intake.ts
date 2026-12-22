export function formatIntakePrompt(text: string, intakeId: string, options: { hasMcp: boolean }) {
  const mcp = `matter_intake_candidates({ intakeId: "${intakeId}" }) 和 matter_route({ intakeId: "${intakeId}", decision, ... })`;
  const channel = options.hasMcp
    ? `调用 Pier MCP 工具 ${mcp}`
    : `执行本机命令 pier matter intake candidates ${intakeId} 和 pier matter intake route ${intakeId} --decision ...（可传 --title、--matter-id、--duplicate-session-id、--goal、--reason、--project-paths）。已配置全局 Pier MCP 时也可用同一 intakeId 调用 ${mcp}`;
  return `${text}\n\n<pier-intake intakeId="${intakeId}">
纯问答或调研直接回答。首次转入实际工作时，先查候选再决定归属，${channel}。
一需求一事项。新需求用 create_matter，title 写需求名，goal 写目标。唯一手动绑定的项目会自动成为父事项；在非 Git 父目录或跨仓工作时，传目标仓库的 projectPaths（或参考候选中的 candidateParentMatters 传 parentId）即可自动挂到对应父项目。补充已有需求用 join_as_coordinator 和 matterId。独立工作用 standalone。
已有会话在做同一任务用 duplicate_in_progress 和 duplicateSessionId，拿不准用 suggest_only 和候选 matterIds。两者都须立即停手，不改代码、不派任务，简述原因并等待用户点击卡片或回复。用户回复后再提交决定。成为主控后严格遵循返回的主控协议与角色要求：先查询事项上下文，按分工原则统筹派发与独立验收。
</pier-intake>`;
}

export function parseIntakeEnvelope(text: string) {
  const match = /<pier-intake\b(?!-)[^>]*>[\s\S]*?<\/pier-intake>/.exec(text);
  if (!match) return { text };
  return {
    text: text.replace(match[0], '').trimEnd(),
    intakeId: /\bintakeId="([^"]+)"/.exec(match[0])?.[1],
  };
}

export function parseIntakeWakeupEnvelope(text: string) {
  const match = /<pier-intake-wakeup\b([^>]*)>([\s\S]*?)<\/pier-intake-wakeup>/.exec(text);
  if (!match) return { text, isWakeup: false };
  return {
    text: text.replace(match[0], '').trimEnd(),
    isWakeup: true,
    kind: /\bkind="([^"]+)"/.exec(match[1])?.[1],
    body: match[2].trim(),
  };
}
