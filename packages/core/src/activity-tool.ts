export const ACTIVE_TOOL_MAX_LENGTH = 64;

const SAFE_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SECRET_LIKE_PATTERN =
  /(?:sk-[a-z0-9]|ghp_|gho_|bearer|token=|password=|secret=|api[_-]?key)/i;

/**
 * Normalize and sanitize a runtime tool name for read-only activity projection.
 * Strips arguments, paths, quotes, and control characters so neither file paths
 * nor credentials can leak through `Session.activity.activeTool`.
 */
export function sanitizeActiveToolName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Take only the leading token before any whitespace or argument separator.
  const firstToken = trimmed.split(/[\s(]/, 1)[0]?.trim() ?? '';
  if (!firstToken) return undefined;
  // Reject file paths, URLs, flags, or secret-like strings.
  if (
    firstToken.includes('/') ||
    firstToken.includes('\\') ||
    firstToken.startsWith('-') ||
    firstToken.includes('=') ||
    SECRET_LIKE_PATTERN.test(firstToken)
  ) {
    return undefined;
  }
  const bounded =
    firstToken.length > ACTIVE_TOOL_MAX_LENGTH
      ? firstToken.slice(0, ACTIVE_TOOL_MAX_LENGTH)
      : firstToken;
  return SAFE_TOOL_NAME_PATTERN.test(bounded) ? bounded : undefined;
}
