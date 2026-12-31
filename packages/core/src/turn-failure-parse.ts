const DEFAULT_MAX_DETAIL_CHARS = 280;
const MAX_EXTRACT_DEPTH = 4;
const MAX_RELATIVE_RESET_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_VALID_YEAR = 2000;
const MAX_VALID_YEAR = 2100;

const SECRET_KEYS =
  'api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|authorization|cookie';
const JSON_SECRET_RE = new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*")((?:\\\\.|[^"\\\\])+)(")`, 'gi');
const QUOTED_SECRET_RE = new RegExp(
  `(['"]?\\b(?:${SECRET_KEYS})\\b['"]?\\s*[:=]\\s*)(['"])((?:\\\\.|[^'"\\\\])+)\\2`,
  'gi',
);
const BARE_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEYS})\\s*([:=])\\s*(?:\\[REDACTED\\]|[^\\s,;'"}\\]\\)]+)`,
  'gi',
);
const RESET_CONTEXT_RE =
  /(?:try again|retry|resets?|available|resume|unlocks?|after|until)\b.{0,32}$/i;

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
    .replace(JSON_SECRET_RE, '$1[REDACTED]$3')
    .replace(QUOTED_SECRET_RE, '$1$2[REDACTED]$2')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(BARE_SECRET_RE, '$1$2[REDACTED]')
    .replace(/([?&](?:api_?key|token|key|secret|password|auth)=)[^&\s]+/gi, '$1[REDACTED]');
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
