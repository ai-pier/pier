/** High-level work phase inferred from a sanitized tool name or activity focus text. */
export type PierWorkPhase = 'research' | 'build' | 'verify';

const VERIFY_TOOL_EXACT = new Set([
  'run_tests',
  'test',
  'vitest',
  'jest',
  'playwright',
  'typecheck',
  'lint',
  'eslint',
  'tsc',
  'build',
  'verify',
  'check',
  'browser_verify',
  'browser_snapshot',
  'screenshot',
]);

const BUILD_TOOL_EXACT = new Set([
  'edit_file',
  'write_file',
  'multi_edit',
  'apply_patch',
  'patch_file',
  'create_file',
  'delete_file',
  'remove_file',
  'rename_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'notebook_edit',
  'format',
  'refactor',
]);

const RESEARCH_TOOL_EXACT = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'find',
  'find_by_name',
  'glob',
  'list_dir',
  'list_files',
  'ls',
  'search',
  'search_web',
  'web_search',
  'web_fetch',
  'fetch',
  'read_url_content',
  'inspect',
  'cat',
  'git_status',
  'git_log',
  'git_diff',
  'files_read',
  'files_search',
  'files_tree',
  'sessions_find',
  'session_read',
]);

const SHELL_TOOL_PATTERN =
  /^(?:run_command|shell|bash|zsh|sh|terminal|exec|execute|command|cmd|powershell)$/i;

const VERIFY_TEXT_PATTERN =
  /(?:\b(?:test|tests|testing|spec|e2e|vitest|jest|playwright|pytest|mocha|typecheck|tsc|lint|eslint|prettier|format:check|build|compile|verify|verifying|verification|validate|validation|assert|audit|coverage|check|checks)\b|测试|单测|回归|验证|校验|验收|检查|构建|编译|类型检查|门禁|断言)/i;

const BUILD_TEXT_PATTERN =
  /(?:\b(?:edit|editing|write|writing|implement|implementing|create|creating|patch|patching|refactor|refactoring|fix|fixing|modify|modifying|update|updating|apply|applying|migrate|migrating|install|installing|scaffold|scaffolding|format|formatting)\b|编写|修改|编辑|实现|创建|重构|修复|落地|补齐|新增|删除|更新|写入|迁移|改造)/i;

const RESEARCH_TEXT_PATTERN =
  /(?:\b(?:read|reading|search|searching|grep|inspect|inspecting|explore|exploring|investigate|investigating|analyze|analyzing|analyse|review|reviewing|scan|scanning|lookup|find|finding|list|listing|browse|browsing|survey|diff|log|status)\b|阅读|读取|查看|搜索|检索|排查|调研|分析|审查|检查结构|定位|浏览|梳理)/i;

function normalizeToken(value?: string | null): string {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function classifyByToolName(tool: string): PierWorkPhase | undefined {
  if (!tool) return undefined;
  // Strip optional namespace prefix such as `mcp:read_file` or `default_api:edit_file`.
  const base = tool.includes(':') ? tool.slice(tool.lastIndexOf(':') + 1) : tool;
  const normalized = base.replace(/-/g, '_');

  if (VERIFY_TOOL_EXACT.has(normalized)) return 'verify';
  if (BUILD_TOOL_EXACT.has(normalized)) return 'build';
  if (RESEARCH_TOOL_EXACT.has(normalized)) return 'research';

  if (SHELL_TOOL_PATTERN.test(normalized)) {
    // Shell commands are ambiguous without focus text; let focus text disambiguate first.
    return undefined;
  }

  if (/(?:test|verify|check|lint|typecheck|build|playwright|vitest|jest)/.test(normalized)) {
    return 'verify';
  }
  if (
    /(?:edit|write|patch|replace|create|delete|remove|rename|upsert|set|put|post|apply)/.test(
      normalized,
    )
  ) {
    return 'build';
  }
  if (
    /(?:read|view|list|find|search|grep|glob|get|fetch|inspect|log|diff|status|query)/.test(
      normalized,
    )
  ) {
    return 'research';
  }
  return undefined;
}

function classifyByFocusText(focus: string): PierWorkPhase | undefined {
  if (!focus) return undefined;
  if (VERIFY_TEXT_PATTERN.test(focus)) return 'verify';
  if (BUILD_TEXT_PATTERN.test(focus)) return 'build';
  if (RESEARCH_TEXT_PATTERN.test(focus)) return 'research';
  return undefined;
}

/**
 * Pure zero-token work-phase classifier for HUD / visualization layers.
 * Maps a sanitized `Session.activity.activeTool` and/or `Session.activity.focus.text`
 * into one of three canonical phases: `'research'`, `'build'`, or `'verify'`.
 */
export function classifyWorkPhase(
  activeTool?: string | null,
  focusText?: string | null,
): PierWorkPhase {
  const tool = normalizeToken(activeTool);
  const focus = normalizeToken(focusText);

  const byTool = classifyByToolName(tool);
  if (byTool) return byTool;

  const byFocus = classifyByFocusText(focus);
  if (byFocus) return byFocus;

  if (tool && SHELL_TOOL_PATTERN.test(tool.replace(/-/g, '_'))) {
    return 'verify';
  }

  return 'research';
}
