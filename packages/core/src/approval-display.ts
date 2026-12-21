import type { Decision } from './replies.ts';

export const approvalOutcomes = ['approved', 'denied', 'timeout', 'interrupted'] as const;
export type ApprovalOutcome = (typeof approvalOutcomes)[number];
export type ApprovalDisplayLocale = 'zh' | 'en';

export interface ApprovalDisplayInput {
  kind?: string;
  title?: string;
  description?: string;
  command?: string;
  detail?: string;
  toolName?: string;
}

const MAX_TITLE_CHARS = 72;
const MAX_SUMMARY_CHARS = 52;

const outcomeLabels: Readonly<
  Record<ApprovalDisplayLocale, Readonly<Record<ApprovalOutcome, string>>>
> = {
  zh: {
    approved: '已允许',
    denied: '已拒绝',
    timeout: '超时未答',
    interrupted: '已中断',
  },
  en: {
    approved: 'Approved',
    denied: 'Denied',
    timeout: 'Timed out',
    interrupted: 'Interrupted',
  },
};

export function isApprovalOutcome(value: unknown): value is ApprovalOutcome {
  return typeof value === 'string' && (approvalOutcomes as readonly string[]).includes(value);
}

/**
 * Format a resolved approval outcome into a concise localized label while keeping
 * user decline (`denied`), unanswered expiry (`timeout`), and turn/session cancel
 * (`interrupted`) strictly distinct.
 */
export function formatApprovalOutcomeLabel(
  outcome: ApprovalOutcome,
  locale: ApprovalDisplayLocale = 'zh',
): string {
  return outcomeLabels[locale][outcome];
}

/**
 * Resolve a tri-state terminal approval outcome from explicit state or native signals
 * without ever misclassifying interruption or timeout as user denial.
 */
export function resolveApprovalOutcome(input: {
  outcome?: ApprovalOutcome;
  decision?: Decision;
  timedOut?: boolean;
  interrupted?: boolean;
}): ApprovalOutcome | undefined {
  if (isApprovalOutcome(input.outcome)) return input.outcome;
  if (input.interrupted) return 'interrupted';
  if (input.timedOut) return 'timeout';
  if (input.decision === 'accept' || input.decision === 'always') return 'approved';
  if (input.decision === 'decline') return 'denied';
  return undefined;
}

const shellTools = new Set([
  'bash',
  'sh',
  'zsh',
  'shell',
  'terminal',
  'exec',
  'exec_command',
  'execute_command',
  'run_command',
  'run_shell_command',
  'run_in_terminal',
  'local_shell',
  'command',
  'command_execution',
]);

const editTools = new Set([
  'edit',
  'edit_file',
  'write',
  'write_file',
  'create_file',
  'apply_patch',
  'patch',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'update_file',
  'file_edit',
  'file_write',
]);

const deleteTools = new Set(['delete', 'delete_file', 'remove_file', 'unlink_file']);

const readTools = new Set([
  'read',
  'read_file',
  'view_file',
  'list_dir',
  'grep_search',
  'find_by_name',
]);

const rawCommandPrefix =
  /^(?:sudo\s+|env\s+|set\s+-[a-zA-Z]|cd\s+|pushd\s+|export\s+|source\s+|(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-[a-zA-Z]*c\b|#!\/|rm\b|rmdir\b|unlink\b|git\b|pnpm\b|npm\b|npx\b|yarn\b|bun\b|pytest\b|vitest\b|jest\b|cargo\b|go\b|python3?\b|node\b|curl\b|wget\b|docker\b|kubectl\b|helm\b|chmod\b|chown\b|mv\b|cp\b|mkdir\b|touch\b|cat\b|sed\b|awk\b|find\b|ssh\b|scp\b|rsync\b|make\b|[A-Za-z_][A-Za-z0-9_]*=)/;

const shellSyntaxHint = /(?:&&|\|\||<<-?\s*['"]?[A-Za-z_]|;\s*\S|\|\s*\S|\$\()/;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
}

function normalizeToolId(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .replace(/^tool:/i, '')
    .toLowerCase();
}

function parseMcpTool(raw: string | undefined): { server?: string; tool: string } | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const doubleUnderscore = /^mcp__([A-Za-z0-9._-]+)__([A-Za-z0-9._-]+)$/i.exec(trimmed);
  if (doubleUnderscore) return { server: doubleUnderscore[1], tool: doubleUnderscore[2] };
  const singleMcp = /^mcp__([A-Za-z0-9._-]+)$/i.exec(trimmed);
  if (singleMcp) return { tool: singleMcp[1] };
  const colonOrDot = /^mcp[:.]([A-Za-z0-9._-]+)[:.]([A-Za-z0-9._-]+)$/i.exec(trimmed);
  if (colonOrDot) return { server: colonOrDot[1], tool: colonOrDot[2] };
  return undefined;
}

function isRawToolIdentifier(title: string): boolean {
  const normalized = normalizeToolId(title);
  if (!normalized) return false;
  if (
    shellTools.has(normalized) ||
    editTools.has(normalized) ||
    deleteTools.has(normalized) ||
    readTools.has(normalized) ||
    parseMcpTool(title) !== undefined
  ) {
    return true;
  }
  return /^[a-z][a-z0-9._:-]*_[a-z0-9._:-]+$/.test(normalized);
}

function looksLikeRawCommandOrScript(title: string): boolean {
  if (/[\r\n]/.test(title)) return true;
  const trimmed = title.trim();
  if (rawCommandPrefix.test(trimmed)) return true;
  if (trimmed.length > MAX_TITLE_CHARS) return true;
  if (shellSyntaxHint.test(trimmed) && !/[\u4e00-\u9fff]/.test(trimmed)) return true;
  return false;
}

const genericPlaceholderTitles = new Set([
  'run command',
  'execute command',
  'shell command',
  'run shell command',
  'tool approval',
  'permission request',
  'approval required',
  '执行命令',
  '运行命令',
  '权限请求',
  '待确认操作',
]);

function isGenericPlaceholderTitle(title: string): boolean {
  return genericPlaceholderTitles.has(collapseWhitespace(title).toLowerCase());
}

function isHumanReadableTitle(title: string | undefined, hasDetail: boolean): boolean {
  if (!title) return false;
  const trimmed = title.trim();
  if (!trimmed) return false;
  if (isRawToolIdentifier(trimmed)) return false;
  if (looksLikeRawCommandOrScript(trimmed)) return false;
  if (hasDetail && isGenericPlaceholderTitle(trimmed)) return false;
  return true;
}

function unwrapShellInvocation(raw: string): string {
  const match = /^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/.exec(
    raw.trim(),
  );
  if (!match) return raw;
  const inner = match[1].trim();
  if (
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    return inner.slice(1, -1);
  }
  return inner;
}

function stripHeredocs(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  let terminator: string | undefined;
  let stripTabs = false;

  for (const line of lines) {
    if (terminator !== undefined) {
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate.trim() === terminator) {
        terminator = undefined;
        stripTabs = false;
      }
      continue;
    }
    const heredoc = /<<(-)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(line);
    if (heredoc) {
      stripTabs = heredoc[1] === '-';
      terminator = heredoc[3];
      const cleanedHead = collapseWhitespace(line.replace(heredoc[0], ' '));
      if (cleanedHead) kept.push(cleanedHead);
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

function splitShellSegments(script: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | undefined;
  let escaped = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      if (script[i + 1] === '\n') {
        i += 1;
        continue;
      }
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      pushCurrent();
      continue;
    }
    if ((ch === '&' && script[i + 1] === '&') || (ch === '|' && script[i + 1] === '|')) {
      pushCurrent();
      i += 1;
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

const noiseSegmentPattern =
  /^(?:set\s+-[-+a-zA-Z0-9\s]+|shopt\s+.*|cd(?:\s+.*)?|pushd\s+.*|popd|export\s+.*|unset\s+.*|local\s+.*|umask\s+.*|ulimit\s+.*|source\s+.*|\.\s+\S+.*|true|:)$/;

function stripLeadingEnvAssignments(segment: string): string {
  let rest = segment.trim();
  if (/^env(?:\s+-[a-zA-Z]+)*\s+/.test(rest)) {
    rest = rest.replace(/^env(?:\s+-[a-zA-Z]+)*\s+/, '');
  }
  const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|\S*)\s+/;
  while (envAssign.test(rest)) {
    rest = rest.replace(envAssign, '');
  }
  return rest.trim();
}

function isHighPriorityCommand(cmd: string): boolean {
  return /^(?:sudo\s+)?(?:rm\b|rmdir\b|unlink\b|git\s+(?:push|reset|rebase|merge|checkout|clean|branch\s+-[dD])\b|chmod\b|chown\b|kubectl\b|docker\b)/.test(
    cmd,
  );
}

function extractMeaningfulCommand(raw: string): string | undefined {
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return undefined;

  const firstLines = text.split('\n');
  if (
    firstLines.length > 1 &&
    /^\/[^\s"'`]+$/.test(firstLines[0].trim()) &&
    firstLines.slice(1).some((line) => line.trim().length > 0)
  ) {
    text = firstLines.slice(1).join('\n').trim();
  }

  text = unwrapShellInvocation(text);
  text = stripHeredocs(text);

  const nonCommentLines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  if (!nonCommentLines.length) return undefined;

  const candidates: string[] = [];
  for (const segment of splitShellSegments(nonCommentLines.join('\n'))) {
    const cleaned = collapseWhitespace(stripLeadingEnvAssignments(segment));
    if (!cleaned || noiseSegmentPattern.test(cleaned)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^'])*'|\S*)$/.test(cleaned)) continue;
    candidates.push(cleaned);
  }
  if (!candidates.length) return undefined;

  const priority = candidates.find(isHighPriorityCommand);
  if (priority) return priority;
  const substantive = candidates.find((item) => !/^(?:echo|printf)\b/.test(item));
  return substantive ?? candidates[0];
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/\\/g, '/');
  const trimmed = normalized.replace(/\/+$/, '');
  const parts = trimmed.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : trimmed;
}

function extractFileTarget(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const jsonPath = /"(?:file_?path|target_?file|path|filename)"\s*:\s*"([^"\r\n]+)"/i.exec(trimmed);
  if (jsonPath) return basenameOfPath(jsonPath[1]);

  const labeledPath =
    /(?:^|\n)\s*(?:\*{3}\s*(?:Update|Add|Delete)\s+File|\+\+\+\s+[ab]\/|file(?:_?path)?|path)\s*:?\s*([^\s"'`\r\n]+)/i.exec(
      trimmed,
    );
  if (labeledPath) return basenameOfPath(labeledPath[1]);

  const firstLine = trimmed.split(/\r?\n/, 1)[0].trim();
  if (
    firstLine &&
    !firstLine.includes(' ') &&
    (/[\\/.]/.test(firstLine) || /\.[a-z0-9]{1,8}$/i.test(firstLine))
  ) {
    return basenameOfPath(firstLine);
  }
  return undefined;
}

function formatWithAction(
  zhAction: string,
  enAction: string,
  summary: string | undefined,
  locale: ApprovalDisplayLocale,
): string {
  const action = locale === 'en' ? enAction : zhAction;
  if (!summary) return action;
  const sep = locale === 'en' ? ': ' : '：';
  const budget = Math.max(16, MAX_TITLE_CHARS - action.length - sep.length);
  return `${action}${sep}${truncateText(summary, Math.min(MAX_SUMMARY_CHARS, budget))}`;
}

function classifyCommand(cmd: string, locale: ApprovalDisplayLocale): string {
  const bare = cmd.replace(/^sudo\s+/, '');

  if (/^(?:rm|rmdir|unlink)\b/.test(bare) || /^find\b.*\s-delete\b/.test(bare)) {
    return formatWithAction('删除文件', 'Delete files', cmd, locale);
  }
  if (/^git\b/.test(bare)) {
    return formatWithAction('执行 Git 操作', 'Run Git command', cmd, locale);
  }
  if (
    /^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test\b|(?:npx|pnpm\s+exec|pnpm\s+dlx)\s+(?:vitest|jest|playwright\s+test)\b|(?:vitest|jest|pytest|mocha|ava)\b|(?:go|cargo)\s+test\b|node\s+--test\b)/.test(
      bare,
    )
  ) {
    return formatWithAction('运行测试', 'Run tests', cmd, locale);
  }
  if (
    /^(?:(?:pnpm|npm|yarn|bun)\s+(?:install|i|ci|add)\b|(?:pip3?|uv\s+pip)\s+install\b|uv\s+add\b|cargo\s+add\b|(?:brew|apt|apt-get|yum|dnf)\s+install\b)/.test(
      bare,
    )
  ) {
    return formatWithAction('安装依赖', 'Install dependencies', cmd, locale);
  }
  if (
    /^(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck|compile)\b|(?:tsc|make|cmake)\b|(?:go|cargo|vite)\s+build\b)/.test(
      bare,
    )
  ) {
    return formatWithAction('执行构建', 'Run build', cmd, locale);
  }
  if (/^(?:curl|wget|ssh|scp|rsync)\b/.test(bare)) {
    return formatWithAction('执行网络命令', 'Run network command', cmd, locale);
  }
  if (/^(?:docker|kubectl|helm|systemctl)\b/.test(bare)) {
    return formatWithAction('执行运维命令', 'Run ops command', cmd, locale);
  }
  return formatWithAction('执行命令', 'Run command', cmd, locale);
}

/**
 * Derive a concise, human-readable approval card heading from a native approval request.
 * Existing clean human titles are preserved verbatim; raw tool names, multi-line shell
 * scripts, and shell boilerplate (`set -euo pipefail`, `cd ... &&`, env assignments,
 * heredocs) are stripped into a bounded, scannable action title.
 */
export function formatApprovalTitle(
  approval: ApprovalDisplayInput,
  locale: ApprovalDisplayLocale = 'zh',
): string {
  const hasDetail = Boolean(
    approval.command?.trim() || approval.detail?.trim() || approval.description?.trim(),
  );
  if (approval.title && isHumanReadableTitle(approval.title, hasDetail)) {
    return approval.title.trim();
  }

  const rawTool =
    approval.toolName?.trim() ||
    (approval.title && isRawToolIdentifier(approval.title) ? approval.title.trim() : undefined);
  const mcp = parseMcpTool(rawTool) ?? parseMcpTool(approval.title);
  if (mcp) {
    const label = mcp.server ? `${mcp.server}/${mcp.tool}` : mcp.tool;
    return formatWithAction('调用 MCP 工具', 'Call MCP tool', label, locale);
  }

  const toolId = normalizeToolId(rawTool);
  const kindId = normalizeToolId(approval.kind);
  const fileSource = approval.detail ?? approval.description ?? approval.command;

  if (deleteTools.has(toolId) || kindId === 'delete' || kindId === 'file-delete') {
    return formatWithAction('删除文件', 'Delete file', extractFileTarget(fileSource), locale);
  }
  if (editTools.has(toolId) || kindId === 'edit' || kindId === 'write' || kindId === 'file-edit') {
    return formatWithAction('修改文件', 'Edit file', extractFileTarget(fileSource), locale);
  }
  if (readTools.has(toolId) || kindId === 'read' || kindId === 'file-read') {
    return formatWithAction('读取文件', 'Read file', extractFileTarget(fileSource), locale);
  }

  const commandSource =
    approval.command ??
    approval.detail ??
    approval.description ??
    (approval.title && !isRawToolIdentifier(approval.title) ? approval.title : undefined);

  if (commandSource) {
    const meaningful = extractMeaningfulCommand(commandSource);
    if (meaningful) {
      return classifyCommand(meaningful, locale);
    }
  }

  if (shellTools.has(toolId) || kindId === 'command' || kindId === 'shell') {
    return locale === 'en' ? 'Run command' : '执行命令';
  }
  if (rawTool) {
    return formatWithAction('调用工具', 'Call tool', rawTool, locale);
  }
  if (approval.title?.trim()) {
    return truncateText(collapseWhitespace(approval.title), MAX_TITLE_CHARS);
  }
  return locale === 'en' ? 'Approval required' : '待确认操作';
}
