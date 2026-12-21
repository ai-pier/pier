import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply } from 'fastify';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Minimum uncompressed payload size (bytes) worth compressing dynamically. */
export const MIN_COMPRESS_BYTES = 2048;

const COMPRESSIBLE_MIME_TYPES = new Set([
  'application/json',
  'text/plain',
  'text/html',
  'text/css',
  'text/javascript',
  'application/javascript',
  'image/svg+xml',
  'application/manifest+json',
]);

const Q_VALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

export type SupportedEncoding = 'br' | 'gzip';

/**
 * Parse `Accept-Encoding` per RFC 9110 §12.5.3 and return all acceptable
 * supported encodings ordered by descending preference (`'br'` preferred over
 * `'gzip'` on equal weights). Explicit `q=0` exclusions are never returned.
 */
export function negotiateAcceptedEncodings(
  header: string | string[] | undefined,
): SupportedEncoding[] {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw || !raw.trim()) return [];

  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const item of raw.split(',')) {
    const parts = item.split(';');
    const coding = parts[0]?.trim().toLowerCase();
    if (!coding) continue;

    let q = 1;
    let valid = true;
    for (let i = 1; i < parts.length; i += 1) {
      const param = parts[i]?.trim();
      if (!param) continue;
      const eq = param.indexOf('=');
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== 'q') continue;
      const val = param.slice(eq + 1).trim();
      if (!Q_VALUE_PATTERN.test(val)) {
        valid = false;
        break;
      }
      q = Number(val);
    }
    if (!valid) continue;

    if (coding === 'br') {
      brQ = brQ === undefined ? q : Math.max(brQ, q);
    } else if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveBr = brQ !== undefined ? brQ : (wildcardQ ?? 0);
  const effectiveGzip = gzipQ !== undefined ? gzipQ : (wildcardQ ?? 0);

  const accepted: Array<{ encoding: SupportedEncoding; q: number }> = [];
  if (effectiveBr > 0) accepted.push({ encoding: 'br', q: effectiveBr });
  if (effectiveGzip > 0) accepted.push({ encoding: 'gzip', q: effectiveGzip });
  accepted.sort((a, b) => b.q - a.q);
  return accepted.map((entry) => entry.encoding);
}

/**
 * Parse `Accept-Encoding` per RFC 9110 §12.5.3 and pick `'br'`, `'gzip'`, or `null`.
 * Respects explicit `q=0` exclusions, relative weights, `x-gzip` alias, and `*` wildcards,
 * preferring `'br'` over `'gzip'` on equal positive weights.
 */
export function negotiateEncoding(header: string | string[] | undefined): SupportedEncoding | null {
  return negotiateAcceptedEncodings(header)[0] ?? null;
}

/** Check whether a `Content-Type` header names a compressible text/JSON media type. */
export function isCompressibleContentType(
  contentType: string | number | string[] | undefined,
): boolean {
  const first = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof first !== 'string') return false;
  const semi = first.indexOf(';');
  const mime = (semi >= 0 ? first.slice(0, semi) : first).trim().toLowerCase();
  if (!mime || mime === 'text/event-stream') return false;
  return COMPRESSIBLE_MIME_TYPES.has(mime) || mime.endsWith('+json');
}

function hasNoTransform(cacheControl: string | number | string[] | undefined): boolean {
  const raw = Array.isArray(cacheControl)
    ? cacheControl.join(',')
    : typeof cacheControl === 'string'
      ? cacheControl
      : '';
  if (!raw) return false;
  return raw.split(',').some((directive) => directive.trim().toLowerCase() === 'no-transform');
}

function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existing = reply.getHeader('vary');
  if (existing === undefined || existing === '') {
    reply.header('vary', 'Accept-Encoding');
    return;
  }
  const tokens = (Array.isArray(existing) ? existing.join(',') : String(existing))
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.some((token) => token === '*' || token.toLowerCase() === 'accept-encoding')) {
    return;
  }
  reply.header('vary', [...tokens, 'Accept-Encoding'].join(', '));
}

function weakenStrongEtag(reply: FastifyReply): void {
  const etag = reply.getHeader('etag');
  if (typeof etag !== 'string') return;
  const trimmed = etag.trim();
  if (trimmed.startsWith('"') && !trimmed.startsWith('W/')) {
    reply.header('etag', `W/${trimmed}`);
  }
}

async function compressBuffer(raw: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
  }
  return gzipAsync(raw, { level: 6 });
}

/**
 * Register zero-dependency Brotli/Gzip dynamic response compression on the root Fastify instance.
 * Only buffered text/JSON/script payloads >= 2 KiB without an existing Content-Encoding are
 * compressed; Readable streams, SSE (`text/event-stream`), HEAD, and 1xx/204/206/304 responses
 * pass through untouched.
 */
export function registerResponseCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method === 'HEAD') return payload;
    const status = reply.statusCode;
    if (status < 200 || status === 204 || status === 206 || status === 304) return payload;
    if (reply.getHeader('content-encoding') !== undefined) return payload;
    if (reply.getHeader('content-range') !== undefined) return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (hasNoTransform(reply.getHeader('cache-control'))) return payload;
    if (!isCompressibleContentType(reply.getHeader('content-type'))) return payload;

    const rawBytes =
      typeof payload === 'string' ? Buffer.byteLength(payload, 'utf8') : payload.byteLength;
    if (rawBytes < MIN_COMPRESS_BYTES) return payload;

    appendVaryAcceptEncoding(reply);

    const encoding = negotiateEncoding(req.headers['accept-encoding']);
    if (!encoding) return payload;

    const rawBuffer = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    const compressed = await compressBuffer(rawBuffer, encoding);
    if (compressed.byteLength >= rawBuffer.byteLength) return payload;

    reply.header('content-encoding', encoding);
    reply.header('content-length', compressed.byteLength);
    weakenStrongEtag(reply);
    return compressed;
  });
}
