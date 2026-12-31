import { z } from 'zod';
import { sanitizeFailureDetail } from './turn-failure-parse.ts';

export const MAX_TURN_FAILURE_LINKS = 4;
export const MAX_TURN_FAILURE_URL_CHARS = 2048;
export const MAX_TURN_FAILURE_LABEL_CHARS = 80;

const MAX_LINK_EXTRACT_DEPTH = 5;

export interface TurnFailureLink {
  url: string;
  label?: string;
}

export type TextUrlSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string };

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:api[_-]?key|apikey|x-api-key|key|token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|oauth[_-]?token|bearer|jwt|secret|client[_-]?secret|api[_-]?secret|private[_-]?key|password|passwd|pwd|auth|authorization|credential|credentials|cookie|session|session[_-]?id|sessionid|sid|csrf|xsrf)$/i;

const SENSITIVE_VALUE_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{6,}|(?:sk|pk)-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})\b/i;

const SENSITIVE_FRAGMENT_RE =
  /(?:^|[&#?])(?:api[_-]?key|access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|authorization|cookie)=|\bBearer\s+/i;

const NESTED_REDIRECT_PARAM_RE = /^(?:continue|redirect|redirect_uri|next|return_to|returnUrl)$/i;

const TRAILING_PUNCT_RE = /[.,;:!?'"`>]+$/;

const MARKDOWN_LINK_RE = /\[([^\]\r\n]{1,120})\]\((https?:\/\/[^\s<>"'`)]+)\)/gi;
const BARE_URL_RE = /\bhttps?:\/\/[^\s<>"'`\\]+/gi;

interface MetadataUrlField {
  urlKeys: readonly string[];
  labelKeys: readonly string[];
}

const KNOWN_METADATA_URL_FIELDS: readonly MetadataUrlField[] = [
  {
    urlKeys: ['validation_url', 'validationUrl'],
    labelKeys: ['validation_url_link_text', 'validationUrlLinkText'],
  },
  {
    urlKeys: ['appeal_url', 'appealUrl'],
    labelKeys: ['appeal_url_link_text', 'appealUrlLinkText'],
  },
  {
    urlKeys: ['verification_url', 'verificationUrl'],
    labelKeys: ['verification_url_link_text', 'verificationUrlLinkText'],
  },
  {
    urlKeys: ['validation_learn_more_url', 'validationLearnMoreUrl'],
    labelKeys: ['validation_learn_more_link_text', 'validationLearnMoreLinkText'],
  },
  {
    urlKeys: ['learn_more_url', 'learnMoreUrl'],
    labelKeys: ['learn_more_link_text', 'learnMoreLinkText'],
  },
  {
    urlKeys: ['help_url', 'helpUrl'],
    labelKeys: ['help_url_link_text', 'helpUrlLinkText', 'help_text'],
  },
  {
    urlKeys: ['docs_url', 'docsUrl'],
    labelKeys: ['docs_url_link_text', 'docsUrlLinkText'],
  },
  {
    urlKeys: ['billing_url', 'billingUrl'],
    labelKeys: ['billing_url_link_text', 'billingUrlLinkText'],
  },
  {
    urlKeys: ['upgrade_url', 'upgradeUrl'],
    labelKeys: ['upgrade_url_link_text', 'upgradeUrlLinkText'],
  },
  {
    urlKeys: ['action_url', 'actionUrl'],
    labelKeys: ['action_url_link_text', 'actionUrlLinkText', 'action_label', 'actionLabel'],
  },
  {
    urlKeys: ['url', 'href'],
    labelKeys: ['label', 'description', 'title', 'link_text', 'linkText', 'text'],
  },
];

function stripTrailingDelimiters(raw: string): string {
  let value = raw.trim();
  while (value.length > 0) {
    const trimmed = value.replace(TRAILING_PUNCT_RE, '');
    if (trimmed !== value) {
      value = trimmed;
      continue;
    }
    const last = value[value.length - 1];
    if (last === ')') {
      const opens = (value.match(/\(/g) ?? []).length;
      const closes = (value.match(/\)/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (value.match(/\[/g) ?? []).length;
      const closes = (value.match(/\]/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    if (last === '}') {
      const opens = (value.match(/\{/g) ?? []).length;
      const closes = (value.match(/\}/g) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
}

function sanitizeUrlInternal(raw: string, depth: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TURN_FAILURE_URL_CHARS) return undefined;
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (!parsed.hostname) return undefined;

  parsed.username = '';
  parsed.password = '';

  const entries = [...parsed.searchParams.entries()];
  if (entries.length > 0) {
    const kept: Array<[string, string]> = [];
    let changed = false;
    for (const [key, value] of entries) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key) || SENSITIVE_VALUE_RE.test(value)) {
        changed = true;
        continue;
      }
      if (depth < 2 && NESTED_REDIRECT_PARAM_RE.test(key) && /^https?:\/\//i.test(value.trim())) {
        const sanitizedNested = sanitizeUrlInternal(value, depth + 1);
        if (!sanitizedNested) {
          changed = true;
          continue;
        }
        if (sanitizedNested !== value) changed = true;
        kept.push([key, sanitizedNested]);
        continue;
      }
      kept.push([key, value]);
    }
    if (changed) {
      parsed.search = '';
      for (const [key, value] of kept) {
        parsed.searchParams.append(key, value);
      }
    }
  }

  if (parsed.hash && SENSITIVE_FRAGMENT_RE.test(parsed.hash)) {
    parsed.hash = '';
  }

  const href = parsed.href;
  if (href.length > MAX_TURN_FAILURE_URL_CHARS) return undefined;
  return href;
}

/**
 * Validate and sanitize an actionable failure URL.
 * Strictly allows only `http:` and `https:` URLs, strips embedded userinfo and
 * sensitive query/fragment credentials, and enforces bounded URL length.
 */
export function sanitizeActionUrl(raw: string): string | undefined {
  return sanitizeUrlInternal(raw, 0);
}

/** Sanitize and bound a human-readable link label. */
export function sanitizeActionLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = sanitizeFailureDetail(raw, MAX_TURN_FAILURE_LABEL_CHARS).trim();
  if (!cleaned) return undefined;
  if (/^https?:\/\//i.test(cleaned)) return undefined;
  return cleaned;
}

export const turnFailureLinkSchema = z
  .object({
    url: z
      .string()
      .max(MAX_TURN_FAILURE_URL_CHARS)
      .refine((value) => sanitizeActionUrl(value) !== undefined, {
        message: 'URL must use http or https protocol',
      }),
    label: z.string().max(MAX_TURN_FAILURE_LABEL_CHARS).optional(),
  })
  .transform((value): TurnFailureLink => {
    const url = sanitizeActionUrl(value.url)!;
    const label = sanitizeActionLabel(value.label);
    return label ? { url, label } : { url };
  });

function clampMaxLinks(maxLinks: number): number {
  if (!Number.isFinite(maxLinks)) return MAX_TURN_FAILURE_LINKS;
  return Math.max(1, Math.min(MAX_TURN_FAILURE_LINKS, Math.trunc(maxLinks)));
}

function canonicalUrlDedupKey(url: string): string {
  try {
    const parsed = new URL(url);
    const search = parsed.searchParams.toString();
    return `${parsed.origin}${parsed.pathname}${search ? `?${search}` : ''}${parsed.hash}`;
  } catch {
    return url;
  }
}

function pushUniqueLink(
  out: TurnFailureLink[],
  byUrl: Map<string, TurnFailureLink>,
  rawUrl: unknown,
  rawLabel: unknown,
  limit: number,
): void {
  if (typeof rawUrl !== 'string') return;
  const url = sanitizeActionUrl(rawUrl);
  if (!url) return;
  const label = sanitizeActionLabel(rawLabel);
  const key = canonicalUrlDedupKey(url);
  const existing = byUrl.get(key);
  if (existing) {
    if (!existing.label && label) existing.label = label;
    return;
  }
  if (out.length >= limit) return;
  const entry: TurnFailureLink = label ? { url, label } : { url };
  out.push(entry);
  byUrl.set(key, entry);
}

/**
 * Normalize, sanitize, deduplicate, and bound a structured list of failure links.
 */
export function normalizeTurnFailureLinks(
  input: unknown,
  maxLinks = MAX_TURN_FAILURE_LINKS,
): TurnFailureLink[] {
  const limit = clampMaxLinks(maxLinks);
  const out: TurnFailureLink[] = [];
  const byUrl = new Map<string, TurnFailureLink>();

  const consumeItem = (item: unknown) => {
    if (typeof item === 'string') {
      pushUniqueLink(out, byUrl, item, undefined, limit);
      return;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const rec = item as Record<string, unknown>;
    const rawUrl = rec.url ?? rec.href;
    const rawLabel = rec.label ?? rec.description ?? rec.title ?? rec.text;
    pushUniqueLink(out, byUrl, rawUrl, rawLabel, limit);
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      consumeItem(item);
      if (out.length >= limit) break;
    }
  } else if (input != null) {
    consumeItem(input);
  }
  return out;
}

function collectLinksFromText(
  text: string,
  out: TurnFailureLink[],
  byUrl: Map<string, TurnFailureLink>,
  limit: number,
): void {
  if (!text || !/https?:\/\//i.test(text)) return;

  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const label = match[1];
    const candidate = stripTrailingDelimiters(match[2] ?? '');
    pushUniqueLink(out, byUrl, candidate, label, limit);
  }

  for (const match of text.matchAll(BARE_URL_RE)) {
    const candidate = stripTrailingDelimiters(match[0] ?? '');
    pushUniqueLink(out, byUrl, candidate, undefined, limit);
  }
}

function firstStringValue(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

function isUrlMetadataKey(key: string): boolean {
  return /(?:^|_)(?:url|href|link)$/i.test(key) || /[a-z](?:Url|Href|Link)$/.test(key);
}

function findCompanionLabel(record: Record<string, unknown>, urlKey: string): string | undefined {
  const snakeBase = urlKey.replace(/_(?:url|href|link)$/i, '');
  const camelBase = urlKey.replace(/(?:Url|Href|Link)$/, '');
  const candidates = [
    `${urlKey}_link_text`,
    `${urlKey}LinkText`,
    `${urlKey}_text`,
    `${urlKey}Text`,
    `${urlKey}_label`,
    `${urlKey}Label`,
    `${snakeBase}_link_text`,
    `${snakeBase}_text`,
    `${snakeBase}_label`,
    `${camelBase}LinkText`,
    `${camelBase}Text`,
    `${camelBase}Label`,
  ];
  return firstStringValue(record, candidates);
}

function collectLinksFromUnknown(
  value: unknown,
  out: TurnFailureLink[],
  byUrl: Map<string, TurnFailureLink>,
  limit: number,
  depth: number,
): void {
  if (value == null || depth > MAX_LINK_EXTRACT_DEPTH) return;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed === 'object') {
        collectLinksFromUnknown(parsed, out, byUrl, limit, depth + 1);
        return;
      }
    }
    collectLinksFromText(trimmed, out, byUrl, limit);
    return;
  }

  if (typeof value !== 'object') return;

  if (Array.isArray(value)) {
    for (const item of value.slice(0, 16)) {
      collectLinksFromUnknown(item, out, byUrl, limit, depth + 1);
    }
    return;
  }

  const record = value as Record<string, unknown>;

  if (Array.isArray(record.links)) {
    for (const item of record.links.slice(0, 16)) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const linkRec = item as Record<string, unknown>;
        pushUniqueLink(
          out,
          byUrl,
          linkRec.url ?? linkRec.href,
          linkRec.label ?? linkRec.description ?? linkRec.title ?? linkRec.text,
          limit,
        );
      } else if (typeof item === 'string') {
        pushUniqueLink(out, byUrl, item, undefined, limit);
      }
    }
  }

  const consumedUrlKeys = new Set<string>();
  for (const field of KNOWN_METADATA_URL_FIELDS) {
    const urlValue = firstStringValue(record, field.urlKeys);
    if (!urlValue) continue;
    for (const key of field.urlKeys) consumedUrlKeys.add(key);
    const labelValue = firstStringValue(record, field.labelKeys);
    pushUniqueLink(out, byUrl, urlValue, labelValue, limit);
  }

  for (const [key, raw] of Object.entries(record)) {
    if (consumedUrlKeys.has(key) || key === 'links') continue;
    if (typeof raw === 'string' && isUrlMetadataKey(key)) {
      pushUniqueLink(out, byUrl, raw, findCompanionLabel(record, key), limit);
    }
  }

  for (const nestedKey of [
    'metadata',
    'details',
    'rpcDetails',
    'error',
    'detail',
    'data',
    'additionalDetails',
    'additional_details',
    'message',
    'validation_error_message',
    'validationErrorMessage',
  ]) {
    if (nestedKey in record && !consumedUrlKeys.has(nestedKey)) {
      collectLinksFromUnknown(record[nestedKey], out, byUrl, limit, depth + 1);
    }
  }
}

/**
 * Extract, sanitize, deduplicate, and cap actionable `http:`/`https:` links from
 * explicit structured `links`, structured `detail` payloads (including Google RPC
 * `ErrorInfo` / `Help` objects or JSON), and fallback free-text fields.
 */
export function extractTurnFailureLinks(
  sources: { links?: unknown; detail?: unknown; text?: string },
  maxLinks = MAX_TURN_FAILURE_LINKS,
): TurnFailureLink[] {
  const limit = clampMaxLinks(maxLinks);
  const out: TurnFailureLink[] = [];
  const byUrl = new Map<string, TurnFailureLink>();

  if (sources.links != null) {
    for (const item of normalizeTurnFailureLinks(sources.links, limit)) {
      pushUniqueLink(out, byUrl, item.url, item.label, limit);
    }
  }
  if (sources.detail != null) {
    collectLinksFromUnknown(sources.detail, out, byUrl, limit, 0);
  }
  if (sources.text) {
    collectLinksFromText(sources.text, out, byUrl, limit);
  }
  return out;
}

/**
 * Split a plain text or serialized JSON string into alternating text and safe
 * clickable `http:`/`https:` link segments for UI highlighting.
 */
export function splitTextWithSafeUrls(text: string): TextUrlSegment[] {
  if (!text || !/https?:\/\//i.test(text)) {
    return text ? [{ kind: 'text', text }] : [];
  }
  const segments: TextUrlSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(BARE_URL_RE)) {
    const start = match.index ?? 0;
    const rawMatched = match[0] ?? '';
    const cleaned = stripTrailingDelimiters(rawMatched);
    const href = cleaned ? sanitizeActionUrl(cleaned) : undefined;
    if (!href) continue;
    if (start > cursor) {
      segments.push({ kind: 'text', text: text.slice(cursor, start) });
    }
    const trailing = rawMatched.slice(cleaned.length);
    segments.push({ kind: 'link', text: href, href });
    if (trailing) {
      segments.push({ kind: 'text', text: trailing });
    }
    cursor = start + rawMatched.length;
  }
  if (cursor < text.length) {
    segments.push({ kind: 'text', text: text.slice(cursor) });
  }
  return segments;
}
