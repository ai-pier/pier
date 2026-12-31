const DEFAULT_MAX_DETAIL_CHARS = 280;
const MAX_EXTRACT_DEPTH = 4;
const MAX_RELATIVE_RESET_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_VALID_YEAR = 2000;
const MAX_VALID_YEAR = 2100;

export const SENSITIVE_URL_PARAM_PATTERN =
  'api[_-]?key|apikey|x[_-]?api[_-]?key|key|token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|x[_-]?auth[_-]?token|session[_-]?token|oauth[_-]?token|private[_-]?token|bearer|jwt|secret|client[_-]?secret|api[_-]?secret|secret[_-]?key|access[_-]?key|private[_-]?key|password|passwd|pwd|auth|authorization|credential|credentials|cookie|session|session[_-]?id|sessionid|sid|csrf|xsrf|code|sig|signature|x[_-]?amz[_-]?(?:signature|credential|security[_-]?token)|x[_-]?goog[_-]?(?:signature|credential|security[_-]?token)';

export const SENSITIVE_QUERY_PARAM_RE = new RegExp(`^(?:${SENSITIVE_URL_PARAM_PATTERN})$`, 'i');

export const SENSITIVE_VALUE_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{6,}|(?:sk|pk)-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})\b/i;

export const SENSITIVE_FRAGMENT_RE = new RegExp(
  `(?:^|[&#?])(?:${SENSITIVE_URL_PARAM_PATTERN})=|\\bBearer\\s+`,
  'i',
);

const SECRET_KEYS =
  'api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|x[_-]?auth[_-]?token|private[_-]?token|access[_-]?key|secret[_-]?key|secret|password|authorization|cookie';
const JSON_SECRET_RE = new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*")((?:\\\\.|[^"\\\\])+)(")`, 'gi');
const QUOTED_SECRET_RE = new RegExp(
  `(['"]?\\b(?:${SECRET_KEYS})\\b['"]?\\s*[:=]\\s*)(['"])((?:\\\\.|[^'"\\\\])+)\\2`,
  'gi',
);
const BARE_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEYS})\\s*([:=])\\s*(?:\\[REDACTED\\]|[^\\s,;'"}\\]\\)&#]+)`,
  'gi',
);
const BARE_URL_QUERY_PARAM_RE = new RegExp(
  `([?&](?:${SENSITIVE_URL_PARAM_PATTERN})=)(?:\\[REDACTED\\]|[^&#\\s"'<>\\)]+)`,
  'gi',
);
const DETAIL_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const URL_USERINFO_RE = /^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@"'<>]+@/;
const RESET_CONTEXT_RE =
  /(?:try again|retry|resets?|available|resume|unlocks?|after|until)\b.{0,32}$/i;

export function decodeUriLayers(value: string, maxLayers = 2): string[] {
  const layers = [value];
  let current = value;
  for (let i = 0; i < maxLayers; i += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      break;
    }
    if (decoded === current) break;
    layers.push(decoded);
    current = decoded;
  }
  return layers;
}

export function hasSensitiveFragment(hash: string): boolean {
  if (!hash) return false;
  for (const candidate of decodeUriLayers(hash)) {
    const body = candidate.startsWith('#') ? candidate.slice(1) : candidate;
    if (!body) continue;
    if (SENSITIVE_FRAGMENT_RE.test(body) || SENSITIVE_VALUE_RE.test(body)) {
      return true;
    }
  }
  return false;
}

function isSensitiveQueryPair(key: string, value: string): boolean {
  for (const decodedKey of decodeUriLayers(key)) {
    const trimmedKey = decodedKey.trim();
    if (SENSITIVE_QUERY_PARAM_RE.test(trimmedKey)) return true;
    const nestedEq = trimmedKey.indexOf('=');
    if (nestedEq > 0) {
      const left = trimmedKey.slice(0, nestedEq).trim();
      const right = trimmedKey.slice(nestedEq + 1);
      if (SENSITIVE_QUERY_PARAM_RE.test(left) || SENSITIVE_VALUE_RE.test(right)) return true;
    }
  }
  for (const decodedValue of decodeUriLayers(value)) {
    if (SENSITIVE_VALUE_RE.test(decodedValue)) return true;
  }
  return false;
}

function sanitizeUrlInDetail(rawUrl: string): string {
  let url = rawUrl;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if ('.,;:!?'.includes(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' && (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ']' && (url.match(/\]/g)?.length ?? 0) > (url.match(/\[/g)?.length ?? 0)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }

  url = url.replace(URL_USERINFO_RE, '$1[REDACTED]@');

  const hashIdx = url.indexOf('#');
  let beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  let hashPart = hashIdx >= 0 ? url.slice(hashIdx) : '';
  if (hashPart && hasSensitiveFragment(hashPart)) {
    hashPart = '#[REDACTED]';
  }

  const queryIdx = beforeHash.indexOf('?');
  if (queryIdx >= 0) {
    const base = beforeHash.slice(0, queryIdx);
    const query = beforeHash.slice(queryIdx + 1);
    const segments = query.split('&').map((segment) => {
      if (!segment) return segment;
      const eqIdx = segment.indexOf('=');
      if (eqIdx >= 0) {
        const rawKey = segment.slice(0, eqIdx);
        const rawVal = segment.slice(eqIdx + 1);
        if (isSensitiveQueryPair(rawKey, rawVal)) {
          return `${rawKey}=[REDACTED]`;
        }
        return segment;
      }
      return isSensitiveQueryPair(segment, '') ? '[REDACTED]' : segment;
    });
    beforeHash = `${base}?${segments.join('&')}`;
  }

  return `${beforeHash}${hashPart}${trailing}`;
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

export interface ExtractedFailureFields {
  messages: string[];
  codes: string[];
  statuses: number[];
  resetsAt?: string;
}

function toValidatedIso(ms: number): string | undefined {
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getUTCFullYear();
  if (year < MIN_VALID_YEAR || year > MAX_VALID_YEAR) return undefined;
  return date.toISOString();
}

function hasResetCueBefore(raw: string, matchIndex: number): boolean {
  const prefix = raw.slice(Math.max(0, matchIndex - 48), matchIndex);
  return RESET_CONTEXT_RE.test(prefix);
}

export function sanitizeFailureDetail(raw: string, maxChars = DEFAULT_MAX_DETAIL_CHARS): string {
  const limit = Math.max(16, Math.floor(maxChars));
  let cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  cleaned = cleaned
    .replace(DETAIL_URL_RE, (match) => sanitizeUrlInDetail(match))
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(QUOTED_SECRET_RE, '$1$2[REDACTED]$2')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(BARE_SECRET_RE, '$1$2[REDACTED]')
    .replace(BARE_URL_QUERY_PARAM_RE, '$1[REDACTED]');
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit - 1).trimEnd() + '…';
}

function parseIsoCandidate(
  raw: string,
  options?: { requireContextOrFuture?: boolean; referenceMs?: number },
): string | undefined {
  const re =
    /\b(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2}|\s*(?:UTC|GMT))\b/gi;
  for (const isoMatch of raw.matchAll(re)) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
    if (
      year < MIN_VALID_YEAR ||
      year > MAX_VALID_YEAR ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      continue;
    }
    let tz = isoMatch[7].trim().toUpperCase();
    if (tz === 'UTC' || tz === 'GMT') tz = 'Z';
    else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    const normalized = `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}T${isoMatch[4]}:${isoMatch[5]}:${String(second).padStart(2, '0')}${tz}`;
    const parsed = new Date(normalized);
    if (Number.isNaN(parsed.getTime())) continue;
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      continue;
    }
    const iso = toValidatedIso(parsed.getTime());
    if (!iso) continue;
    if (options?.requireContextOrFuture) {
      const refMs = options.referenceMs ?? Date.now();
      const idx = isoMatch.index ?? 0;
      if (parsed.getTime() <= refMs && !hasResetCueBefore(raw, idx)) continue;
    }
    return iso;
  }
  return undefined;
}

function parseHumanMonthDate(
  raw: string,
  options?: { requireContextOrFuture?: boolean; referenceMs?: number },
): string | undefined {
  const re =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,|\s)+\s*(\d{4})(?:,?\s*(?:at\s+)?)(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?(?:\s*(UTC|GMT|[+-]\d{2}:?\d{2}))?\b/gi;
  for (const match of raw.matchAll(re)) {
    const monthIndex = MONTHS[match[1].toLowerCase()];
    if (monthIndex === undefined) continue;
    const day = Number(match[2]);
    const year = Number(match[3]);
    let hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] ? Number(match[6]) : 0;
    const meridiem = match[7]?.toUpperCase();
    const tzRaw = match[8]?.trim().toUpperCase();
    if (
      year < MIN_VALID_YEAR ||
      year > MAX_VALID_YEAR ||
      day < 1 ||
      day > 31 ||
      minute > 59 ||
      second > 59
    ) {
      continue;
    }
    if (meridiem) {
      if (hour < 1 || hour > 12) continue;
      if (meridiem === 'AM') hour = hour === 12 ? 0 : hour;
      else hour = hour === 12 ? 12 : hour + 12;
    } else if (hour > 23) {
      continue;
    }
    let timestampMs: number;
    if (tzRaw) {
      let offsetMinutes = 0;
      if (tzRaw !== 'UTC' && tzRaw !== 'GMT') {
        const sign = tzRaw.startsWith('-') ? -1 : 1;
        const digits = tzRaw.slice(1).replace(':', '');
        const oh = Number(digits.slice(0, 2));
        const om = Number(digits.slice(2, 4));
        if (oh > 14 || om > 59) continue;
        offsetMinutes = sign * (oh * 60 + om);
      }
      const verify = new Date(Date.UTC(year, monthIndex, day));
      if (
        verify.getUTCFullYear() !== year ||
        verify.getUTCMonth() !== monthIndex ||
        verify.getUTCDate() !== day
      ) {
        continue;
      }
      timestampMs = Date.UTC(year, monthIndex, day, hour, minute, second) - offsetMinutes * 60_000;
    } else {
      const local = new Date(year, monthIndex, day, hour, minute, second, 0);
      if (
        Number.isNaN(local.getTime()) ||
        local.getFullYear() !== year ||
        local.getMonth() !== monthIndex ||
        local.getDate() !== day ||
        local.getHours() !== hour ||
        local.getMinutes() !== minute
      ) {
        continue;
      }
      timestampMs = local.getTime();
    }
    const iso = toValidatedIso(timestampMs);
    if (!iso) continue;
    if (options?.requireContextOrFuture) {
      const refMs = options.referenceMs ?? Date.now();
      const idx = match.index ?? 0;
      if (timestampMs <= refMs && !hasResetCueBefore(raw, idx)) continue;
    }
    return iso;
  }
  return undefined;
}

function parseRelativeReset(raw: string, referenceMs: number): string | undefined {
  const clause =
    /\b(?:try again|retry|resets?|available|wait|after)\s+(?:in\s+)?((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\s+and\s+|\s*,?\s*)?)+)/i.exec(
      raw,
    ) ??
    /\bin\s+(\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\s*,?\s*\d+\s*(?:hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s))*)/i.exec(
      raw,
    );
  if (!clause) return undefined;
  let totalMs = 0;
  for (const part of clause[1].matchAll(
    /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi,
  )) {
    const value = Number(part[1]);
    const unit = part[2].toLowerCase();
    if (!Number.isFinite(value) || value < 0) return undefined;
    if (unit.startsWith('d')) totalMs += value * 86_400_000;
    else if (unit.startsWith('h')) totalMs += value * 3_600_000;
    else if (unit.startsWith('m')) totalMs += value * 60_000;
    else if (unit.startsWith('s')) totalMs += value * 1000;
  }
  if (totalMs <= 0 || totalMs > MAX_RELATIVE_RESET_MS) return undefined;
  return toValidatedIso(referenceMs + totalMs);
}

export function parseResetTimestamp(text: string, referenceMs?: number): string | undefined {
  if (!text) return undefined;
  const ref = referenceMs ?? Date.now();
  const scanOpts = { requireContextOrFuture: true, referenceMs: ref };
  const iso = parseIsoCandidate(text, scanOpts);
  if (iso) return iso;
  const human = parseHumanMonthDate(text, scanOpts);
  if (human) return human;
  return Number.isFinite(ref) ? parseRelativeReset(text, ref) : undefined;
}

function parseExplicitTimestamp(value: unknown, refMs: number): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const direct = parseIsoCandidate(trimmed) ?? parseHumanMonthDate(trimmed);
    if (direct) return direct;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0 && num <= MAX_RELATIVE_RESET_MS / 1000) {
      return toValidatedIso(refMs + num * 1000);
    }
    return undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    if (value >= 1e12) return toValidatedIso(value);
    if (value >= 1e9) return toValidatedIso(value * 1000);
    if (value <= MAX_RELATIVE_RESET_MS / 1000) return toValidatedIso(refMs + value * 1000);
  }
  return undefined;
}

export function collectFailureFields(
  value: unknown,
  out: ExtractedFailureFields,
  refMs: number,
  depth = 0,
): void {
  if (value == null || depth > MAX_EXTRACT_DEPTH) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.messages.push(trimmed);
    return;
  }
  if (typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 8)) collectFailureFields(item, out, refMs, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key of ['code', 'errorCode', 'error_code', 'type', 'codexErrorInfo']) {
    const raw = record[key];
    if (typeof raw === 'string' && raw.trim()) out.codes.push(raw.trim());
    else if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599) {
      out.statuses.push(raw);
    } else if (raw && typeof raw === 'object') {
      collectFailureFields(raw, out, refMs, depth + 1);
    }
  }
  if (typeof record.reason === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(record.reason.trim())) {
    out.codes.push(record.reason.trim());
  }
  for (const key of ['status', 'httpStatus', 'http_status', 'statusCode', 'status_code']) {
    const raw = record[key];
    if (typeof raw === 'number' && Number.isInteger(raw)) out.statuses.push(raw);
  }
  if (!out.resetsAt) {
    for (const key of ['resetsAt', 'resets_at', 'resetAt', 'reset_at', 'retryAt', 'retry_at']) {
      const parsed = parseExplicitTimestamp(record[key], refMs);
      if (parsed) {
        out.resetsAt = parsed;
        break;
      }
    }
  }
  if (!out.resetsAt) {
    for (const key of ['retryAfter', 'retry_after', 'retryAfterSeconds', 'retry_after_seconds']) {
      const parsed = parseExplicitTimestamp(record[key], refMs);
      if (parsed) {
        out.resetsAt = parsed;
        break;
      }
    }
  }
  for (const key of [
    'message',
    'validation_error_message',
    'validationErrorMessage',
    'detail',
    'reason',
    'error',
    'additionalDetails',
    'additional_details',
  ]) {
    if (key in record) collectFailureFields(record[key], out, refMs, depth + 1);
  }
}
