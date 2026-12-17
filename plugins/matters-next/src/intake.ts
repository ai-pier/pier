// These local runtimes pass MCP configuration via RPC. An argv-based transport
// would expose the session credential in the native process command line.
export function supportsIntake(agent?: string) {
  return agent === 'codex' || agent === 'agy';
}

export const legacyIntakePrompts = [
  '\n\n<pier-intake>\n纯问答和调研直接回答，不调归组工具。首轮实干先查 matter_intake_candidates，再用 matter_route 决定本对话归属一次。拿不准或后续调研转需求只建议 suggest_only。成为主控后查 matter_context，独立交付用 matter_dispatch 派发并独立验收。被托管则直接执行。\n</pier-intake>',
] as const;

export const intakePrompt =
  '\n\n<pier-intake>\n纯问答和调研直接回答，不调归组工具。首次明确转入实干时（无论首轮或调研后），先查 matter_intake_candidates，再按粒度用 matter_route 归组：project 粒度新建事项时 title 用项目/仓库名（优先 projectName）、当前需求放 goal，requirement 粒度 title 用需求名；无歧义直接落定，多仓库或非 Git 父目录可传 projectPaths 绑定多个关联目录或先 suggest_only 确认。提交 suggest_only 或 duplicate_in_progress 后必须停手不改代码、不派子会话，向用户简述建议，等待其点输入框上方卡片（自动唤醒）或在对话回复后再调 matter_route（含 standalone）落定。成为主控后查 matter_context，独立交付用 matter_dispatch 派发并独立验收；被托管则直接执行。\n</pier-intake>';
