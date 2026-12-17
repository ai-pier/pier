// These local runtimes pass MCP configuration via RPC. An argv-based transport
// would expose the session credential in the native process command line.
export function supportsIntake(agent?: string) {
  return agent === 'codex' || agent === 'agy';
}

export const intakePrompt =
  '\n\n<pier-intake>\n纯问答和调研直接回答，不调归组工具。首轮实干先查 matter_intake_candidates，再用 matter_route 决定本对话归属一次。拿不准或后续调研转需求只建议 suggest_only。成为主控后查 matter_context，独立交付用 matter_dispatch 派发并独立验收。被托管则直接执行。\n</pier-intake>';
