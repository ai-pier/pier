import { open } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import { redactSecrets } from './plugin-packages.ts';

export const DEFAULT_LOG_TAIL_BYTES = 128 * 1024;
export const DEFAULT_MAX_STATUS_LOG_LINES = 40;
export const DEFAULT_MAX_TOTAL_LOG_LINES = 100;
export const DEFAULT_MAX_LOG_LINE_CHARS = 360;

export type DiagnosticLogSource = 'daemon.log' | 'runtime-broker.log';
export type DiagnosticLogMatch = 'request' | 'session' | 'status';
export type DiagnosticLogFileStatus = 'ok' | 'missing' | 'empty' | 'read_error';

export interface DiagnosticLogEntry {
  source: DiagnosticLogSource;
  match: DiagnosticLogMatch;
  line: string;
}

export interface DiagnosticLogSourceStatus {
  source: DiagnosticLogSource;
  status: DiagnosticLogFileStatus;
  errorCode?: string;
  matchedLines: number;
  statusLines: number;
}

export interface TailReadResult {
  lines: string[];
  status: DiagnosticLogFileStatus;
  errorCode?: string;
}

export interface FocusedLogSliceResult {
  entries: DiagnosticLogEntry[];
  sources: DiagnosticLogSourceStatus[];
}

const SECRET_FIELD_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'setcookie',
  'x-api-key',
  'x-pier-mcp-session-credential',
  'apikey',
  'api_key',
  'api-key',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'credential',
  'credentials',
  'privatekey',
  'private_key',
]);

const CONTENT_FIELD_KEYS = new Set([
  'text',
  'prompt',
  'content',
  'messages',
  'messagebody',
  'diff',
  'filecontent',
  'body',
  'inputtext',
  'userinput',
  'transcript',
]);

const STATUS_LOG_PATTERN =
  /\b(?:warn|warning|error|fatal|failed|failure|timeout|timed out|disconnect(?:ed)?|reconnect|crash(?:ed)?|restart(?:ing|ed)?|shutdown|unconfirmed|degraded|broker_detached|delivery_unknown|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENOSPC|EMFILE|ENFILE|SQLITE_BUSY|SQLITE_CORRUPT)\b|pier\.(?:send\.failure|plugin\.load_failed|runtime\.load_failed|native\.diagnostic|operation\.unconfirmed|device\.handshake_failed|quota\.read_failed|shutdown\.)/i;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactUserHomePaths(text: string, extraHomeDir?: string): string {
  let out = text;
  const homes = new Set<string>();
  const detectedHome = extraHomeDir ?? osHomedir();
  if (detectedHome && detectedHome.length > 3 && detectedHome !== '/') {
    homes.add(detectedHome);
    if (detectedHome.includes('\\')) {
      homes.add(detectedHome.replace(/\\/g, '\\\\'));
    }
  }
  for (const home of homes) {
    out = out.replace(new RegExp(escapeRegex(home), 'g'), '~');
  }
  return out
    .replace(/\/data\d+\/home\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/\/home\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/\/Users\/[^/\s'"`\\,;:)}\]]+/g, '~')
    .replace(/\b[A-Za-z]:\\\\Users\\\\[^\\\s'"`,;:)}\]]+/gi, '~')
    .replace(/\b[A-Za-z]:\\Users\\[^\\\s'"`,;:)}\]]+/gi, '~');
}

export function redactDiagnosticText(input: string, extraHomeDir?: string): string {
  if (!input) return '';
  let out = redactSecrets(input);
  out = out
    .replace(/(["'](?:set-)?cookie["']\s*[:=]\s*["'])[^"\r\n']+/gi, '$1<redacted>')
    .replace(
      /(\b(?:set-)?cookie\s*[:=]\s*)[^\s\r\n"'};]+(?:;\s*[A-Za-z0-9._-]+=[^\s\r\n"'};]+)*/gi,
      '$1<redacted>',
    )
    .replace(/(["']authorization["']\s*[:=]\s*["'])[^"\r\n']+/gi, '$1<redacted>')
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s'",;}\]]+/gi,
      '$1<redacted>',
    )
    .replace(
      /(["'](?:x-api-key|x-pier-mcp-session-credential|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|pwd|secret|credential)["']\s*[:=]\s*["'])[^"\r\n']+/gi,
      '$1<redacted>',
    )
    .replace(
      /(\b(?:x-api-key|x-pier-mcp-session-credential|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|pwd|secret|credential)\s*[:=]\s*)[^\s'",;&}\]]+/gi,
      '$1<redacted>',
    )
    .replace(
      /\b(?:sk|ak|pk|rk)-[A-Za-z0-9._-]{8,}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
      '<redacted>',
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<redacted-email>');
  return redactUserHomePaths(out, extraHomeDir);
}

export function clampSingleLine(text: string, maxChars: number): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(1, maxChars - 1))}…`;
}

function scrubLogObject(value: unknown, depth = 0): unknown {
  if (depth > 5) return '<truncated>';
  if (typeof value === 'string') return redactDiagnosticText(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.slice(0, 12).map((item) => scrubLogObject(item, depth + 1));
  const record = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const normalizedKey = key.toLowerCase();
    if (SECRET_FIELD_KEYS.has(normalizedKey)) {
      cleaned[key] = '<redacted>';
      continue;
    }
    if (CONTENT_FIELD_KEYS.has(normalizedKey)) {
      cleaned[key] = '<omitted>';
      continue;
    }
    cleaned[key] = scrubLogObject(item, depth + 1);
  }
  return cleaned;
}

export function redactLogLine(
  rawLine: string,
  maxChars = DEFAULT_MAX_LOG_LINE_CHARS,
  extraHomeDir?: string,
): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const scrubbed = scrubLogObject(parsed);
        return clampSingleLine(
          redactDiagnosticText(JSON.stringify(scrubbed), extraHomeDir),
          maxChars,
        );
      }
    } catch {
      /* treat as plain text line */
    }
  }
  return clampSingleLine(redactDiagnosticText(trimmed, extraHomeDir), maxChars);
}

function isStatusLogLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        level?: unknown;
        statusCode?: unknown;
        status?: unknown;
      };
      if (typeof parsed.level === 'number' && parsed.level >= 40) return true;
      if (typeof parsed.statusCode === 'number' && parsed.statusCode >= 400) return true;
      if (typeof parsed.status === 'number' && parsed.status >= 400) return true;
    } catch {
      /* fall through to text matcher */
    }
  }
  return STATUS_LOG_PATTERN.test(trimmed);
}

export async function readTailLines(
  filePath: string,
  maxBytes = DEFAULT_LOG_TAIL_BYTES,
): Promise<TailReadResult> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let result: TailReadResult;
  try {
    handle = await open(filePath, 'r');
    const info = await handle.stat();
    if (!info.isFile()) {
      result = { lines: [], status: 'read_error', errorCode: 'NOT_A_FILE' };
    } else if (info.size <= 0) {
      result = { lines: [], status: 'empty' };
    } else {
      const bytesToRead = Math.min(info.size, Math.max(1024, maxBytes));
      const startOffset = info.size - bytesToRead;
      const buffer = Buffer.allocUnsafe(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          bytesToRead - offset,
          startOffset + offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const text = buffer.subarray(0, offset).toString('utf8');
      const lines = text.split(/\r?\n/);
      if (startOffset > 0 && lines.length > 0) lines.shift();
      const nonEmpty = lines.filter((line) => line.trim().length > 0);
      result = { lines: nonEmpty, status: nonEmpty.length > 0 ? 'ok' : 'empty' };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      result = { lines: [], status: 'missing' };
    } else {
      result = {
        lines: [],
        status: 'read_error',
        errorCode: typeof code === 'string' && code ? code : 'READ_ERROR',
      };
    }
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        const closeCode = (closeError as NodeJS.ErrnoException).code;
        if (result! && result.status !== 'read_error') {
          result = {
            lines: result.lines,
            status: 'read_error',
            errorCode: typeof closeCode === 'string' && closeCode ? closeCode : 'CLOSE_ERROR',
          };
        }
      }
    }
  }
  return result!;
}

export async function collectFocusedLogSlices(options: {
  stateDir: string;
  sessionId?: string;
  requestId?: string;
  maxLogTailBytes?: number;
  maxStatusLogLines?: number;
  maxTotalLogLines?: number;
}): Promise<FocusedLogSliceResult> {
  const maxBytes = options.maxLogTailBytes ?? DEFAULT_LOG_TAIL_BYTES;
  const maxStatus = options.maxStatusLogLines ?? DEFAULT_MAX_STATUS_LOG_LINES;
  const maxTotal = options.maxTotalLogLines ?? DEFAULT_MAX_TOTAL_LOG_LINES;
  const requestNeedle = options.requestId?.trim();
  const sessionNeedle = options.sessionId?.trim();

  const sources: readonly DiagnosticLogSource[] = ['daemon.log', 'runtime-broker.log'];
  const fileReads = await Promise.all(
    sources.map(async (source) => ({
      source,
      result: await readTailLines(join(options.stateDir, source), maxBytes),
    })),
  );

  const matched: Array<{ key: string; entry: DiagnosticLogEntry }> = [];
  const status: Array<{ key: string; entry: DiagnosticLogEntry }> = [];
  const sourceStatuses: DiagnosticLogSourceStatus[] = [];

  for (const { source, result } of fileReads) {
    let matchedCount = 0;
    let statusCount = 0;
    result.lines.forEach((rawLine, index) => {
      const key = `${source}:${index}`;
      if (requestNeedle && requestNeedle.length >= 4 && rawLine.includes(requestNeedle)) {
        const line = redactLogLine(rawLine);
        if (line) {
          matched.push({ key, entry: { source, match: 'request', line } });
          matchedCount += 1;
        }
        return;
      }
      if (sessionNeedle && sessionNeedle.length >= 4 && rawLine.includes(sessionNeedle)) {
        const line = redactLogLine(rawLine);
        if (line) {
          matched.push({ key, entry: { source, match: 'session', line } });
          matchedCount += 1;
        }
        return;
      }
      if (isStatusLogLine(rawLine)) {
        const line = redactLogLine(rawLine);
        if (line) {
          status.push({ key, entry: { source, match: 'status', line } });
          statusCount += 1;
        }
      }
    });
    sourceStatuses.push({
      source,
      status: result.status,
      ...(result.errorCode && { errorCode: result.errorCode }),
      matchedLines: matchedCount,
      statusLines: statusCount,
    });
  }

  const statusTail = status.slice(-maxStatus);
  const matchedBudget = Math.max(0, maxTotal - statusTail.length);
  const matchedTail = matched.slice(-matchedBudget);

  const seen = new Set<string>();
  const combined: DiagnosticLogEntry[] = [];
  for (const item of [...matchedTail, ...statusTail]) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    combined.push(item.entry);
    if (combined.length >= maxTotal) break;
  }
  return { entries: combined, sources: sourceStatuses };
}
