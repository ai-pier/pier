export const INVALID_DIRECTORY_CODE = 'invalid_directory';

const WINDOWS_DRIVE_ROOT_PATTERN = /^[A-Za-z]:\/$/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:(?:\/|$)/;

function resolveSegments(rest: string, clampedToRoot: boolean): string[] {
  const stack: string[] = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!clampedToRoot) {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }
  return stack;
}

/**
 * Normalize a workspace path for lexical prefix comparison across POSIX and
 * Windows separators, resolving `.` and `..` segments without crossing root or
 * `~` boundaries and without ever guessing what a leading `~` expands to.
 */
export function normalizeComparablePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  let normalized = trimmed.replace(/\\/g, '/');
  const isUnc = normalized.startsWith('//');
  if (isUnc) {
    normalized = '//' + normalized.slice(2).replace(/\/+/g, '/');
    const stack = resolveSegments(normalized.slice(2), true);
    return stack.length ? '//' + stack.join('/') : '//';
  }
  normalized = normalized.replace(/\/+/g, '/');
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(normalized)) {
    const drive = normalized[0]!.toUpperCase() + ':/';
    const rest = normalized.length > 2 ? normalized.slice(3) : '';
    const stack = resolveSegments(rest, true);
    return drive + stack.join('/');
  }
  if (normalized.startsWith('/')) {
    const stack = resolveSegments(normalized.slice(1), true);
    return '/' + stack.join('/');
  }
  if (normalized === '~' || normalized.startsWith('~/')) {
    const rest = normalized === '~' ? '' : normalized.slice(2);
    const stack = resolveSegments(rest, true);
    return stack.length ? '~/' + stack.join('/') : '~';
  }
  const stack = resolveSegments(normalized, false);
  return stack.join('/') || '.';
}

function isTildePath(normalized: string): boolean {
  return normalized === '~' || normalized.startsWith('~/');
}

/**
 * True when `cwd` equals `boundCwd` or lies strictly inside `boundCwd`.
 * Never treats an unexpanded `~` path as matching an absolute path (or vice versa).
 */
export function isPathWithinBoundCwd(cwd: string, boundCwd: string): boolean {
  const normCwd = normalizeComparablePath(cwd);
  const normBound = normalizeComparablePath(boundCwd);
  if (!normCwd || !normBound) return false;
  if (isTildePath(normCwd) !== isTildePath(normBound)) return false;

  const caseInsensitive =
    WINDOWS_DRIVE_PREFIX_PATTERN.test(normBound) && WINDOWS_DRIVE_PREFIX_PATTERN.test(normCwd);
  const cmpCwd = caseInsensitive ? normCwd.toLowerCase() : normCwd;
  const cmpBound = caseInsensitive ? normBound.toLowerCase() : normBound;

  if (cmpCwd === cmpBound) return true;
  if (cmpBound === '/') return cmpCwd.startsWith('/');
  if (WINDOWS_DRIVE_ROOT_PATTERN.test(cmpBound)) return cmpCwd.startsWith(cmpBound);
  return cmpCwd.startsWith(cmpBound + '/');
}

const BOUND_CWD_MESSAGE_PATTERNS: readonly RegExp[] = [
  /(?:绑定(?:项目|工作区)?目录(?:为|是)?)\s*[:：]?\s*["'`]?((?:\/|[A-Za-z]:[\\/]|~(?:\/|\\|$))[^，。；;\r\n"'`]+?)["'`]?(?=[，。；;]|$)/u,
  /(?:bound(?:\s+(?:workspace|project))?\s+(?:directory|cwd)(?:\s+is)?)\s*[:：]?\s*["'`]?((?:\/|[A-Za-z]:[\\/]|~(?:\/|\\|$))[^，。；;\r\n"'`]+?)["'`]?(?=\.(?:\s|$)|[，。；;]|,\s*(?:please|create|use|switch)|$)/iu,
];

/**
 * Extract the target bound workspace directory from an `invalid_directory` error.
 * Prefers structured `details.boundCwd`, falling back to parsing legacy runtime
 * error messages so older sidecar adapters still offer one-click recovery.
 */
export function extractBoundCwdFromError(
  errorDetail: unknown,
  errorMessage?: string,
): string | undefined {
  if (errorDetail && typeof errorDetail === 'object' && !Array.isArray(errorDetail)) {
    const candidate = (errorDetail as { boundCwd?: unknown }).boundCwd;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (typeof errorMessage !== 'string' || !errorMessage.trim()) return undefined;
  for (const pattern of BOUND_CWD_MESSAGE_PATTERNS) {
    const match = pattern.exec(errorMessage);
    const extracted = match?.[1]?.trim();
    if (extracted) return extracted;
  }
  return undefined;
}

/**
 * Guard against replaying or surfacing a failed-send recovery action on a
 * different `(deviceId, agent)` target than the one that originally failed.
 * Legacy drafts without recorded target fields stay compatible.
 */
export function isFailedSendForTarget(
  failedSend: { agent?: string; deviceId?: string } | undefined,
  target: { agent: string; deviceId: string },
): boolean {
  if (!failedSend) return false;
  if (failedSend.agent !== undefined && failedSend.agent !== target.agent) return false;
  if (failedSend.deviceId !== undefined && failedSend.deviceId !== target.deviceId) return false;
  return true;
}
