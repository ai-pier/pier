import type { PierCoordinatorAssistRequest } from '@ai-pier/core/plugin';
import { detectSensitiveSecret, detectSensitiveSecretInRequest } from '@ai-pier/sdk';

const GENERIC_CREDENTIAL_ASSIGNMENT_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:["'])?(?:token|secret|password|passwd|pwd)(?:["'])?\s*(?:=|:|：)\s*(?:["']([^"'\r\n]{8,})["']|([A-Za-z0-9._~+/=-]{8,}))/gi;

const GENERIC_CREDENTIAL_CLI_FLAG_PATTERN =
  /(?:^|\s)--(?:token|secret|password|passwd)(?:=|\s+)(?:["']([^"'\r\n]{8,})["']|([A-Za-z0-9._~+/=-]{8,}))/gi;

const PLACEHOLDER_CREDENTIAL_PATTERN =
  /^(?:x{4,}|\*{4,}|0{4,}|your[_-]?.*|example[_-]?.*|placeholder|redacted|changeme|dummy|test[_-]?only|disabled|required|optional|configured|unset|null|none|true|false)$/i;

const CREDENTIAL_CHARSET_PATTERN = /^[A-Za-z0-9._~+/=-]{8,}$/;

function isLikelyPlaintextCredential(raw: string): boolean {
  const value = raw.trim();
  if (value.length < 8) return false;
  if (value.startsWith('$') || value.startsWith('<')) return false;
  if (PLACEHOLDER_CREDENTIAL_PATTERN.test(value)) return false;
  if (!CREDENTIAL_CHARSET_PATTERN.test(value)) return false;
  // Pure numeric counts (e.g. "token: 10000000") are treated as budgets/limits, not secrets,
  // unless unusually long (>= 16 digits).
  if (/^\d+$/.test(value) && value.length < 16) return false;
  return true;
}

function scanPattern(
  text: string,
  pattern: RegExp,
  kind: string,
): { matched: boolean; kind?: string } {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const candidate = match[1] ?? match[2] ?? '';
    if (isLikelyPlaintextCredential(candidate)) {
      return { matched: true, kind };
    }
  }
  return { matched: false };
}

/**
 * Supplements `@ai-pier/sdk` secret detection with generic `token=` / `token:` / JSON `"token"`
 * and `--token` CLI credential guards while avoiding false positives on natural language like
 * "token 预算" or "max tokens: 4096".
 */
export function detectBriefingSensitiveSecretText(text: string): {
  matched: boolean;
  kind?: string;
} {
  if (!text || typeof text !== 'string') return { matched: false };
  const sdkMatch = detectSensitiveSecret(text);
  if (sdkMatch.matched) return sdkMatch;

  const assignmentMatch = scanPattern(
    text,
    GENERIC_CREDENTIAL_ASSIGNMENT_PATTERN,
    'generic-credential-assignment',
  );
  if (assignmentMatch.matched) return assignmentMatch;

  const flagMatch = scanPattern(
    text,
    GENERIC_CREDENTIAL_CLI_FLAG_PATTERN,
    'generic-credential-flag',
  );
  if (flagMatch.matched) return flagMatch;

  return { matched: false };
}

export function detectBriefingSensitiveSecret(
  request: PierCoordinatorAssistRequest,
  promptText?: string,
): { matched: boolean; kind?: string } {
  const sdkReqMatch = detectSensitiveSecretInRequest(request);
  if (sdkReqMatch.matched) return sdkReqMatch;

  for (const field of [request.intent, request.stateSummary, promptText]) {
    if (!field) continue;
    const hit = detectBriefingSensitiveSecretText(field);
    if (hit.matched) return hit;
  }
  return { matched: false };
}
