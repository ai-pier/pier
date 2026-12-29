import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import serveStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { normalizePublicBasePath } from '../config.ts';
import { firstHeaderValue, isLoopbackTcpAddress, normalizeHttpOrigin } from '../origin-policy.ts';
import { resolveCookieBasePath } from '../plugin-asset-auth.ts';
import { negotiateEncoding, parseAcceptEncoding, type SupportedEncoding } from './compression.ts';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const IMMUTABLE_HASHED_ASSET_PATTERN =
  /^assets\/[a-zA-Z0-9._-]+-[A-Za-z0-9]{8,}\.(?:js|css|woff2?|svg|png|webp|jpg|jpeg|gif|ico)$/;
const ICON_ASSET_PATTERN = /^icons\/[a-zA-Z0-9._-]+\.(?:svg|png|ico|webp)$/;
const COMPRESSIBLE_STATIC_EXTENSIONS = new Set([
  '.js',
  '.css',
  '.svg',
  '.webmanifest',
  '.html',
  '.json',
]);

const MIN_PLUGIN_COMPRESS_BYTES = 1024;
const MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES = 64;
const MAX_MANIFEST_CACHE_ENTRIES = 16;
const WEB_BUILD_ID_PATTERN = /^[A-Za-z0-9._-]{4,64}$/;
const META_TAG_PATTERN = /<meta\b[^>]*>/gi;
const META_NAME_ATTR_PATTERN = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const META_CONTENT_ATTR_PATTERN = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

/**
 * Extract the build fingerprint injected by `apps/web/build.mjs` into
 * `<meta name="pier-web-build" content="..." />`. Returns undefined when absent
 * or malformed so callers never emit untrusted header/JSON values.
 */
export function extractWebBuildId(html: string): string | undefined {
  META_TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = META_TAG_PATTERN.exec(html)) !== null) {
    const tag = match[0];
    const nameMatch = META_NAME_ATTR_PATTERN.exec(tag);
    const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim().toLowerCase();
    if (name !== 'pier-web-build') continue;
    const contentMatch = META_CONTENT_ATTR_PATTERN.exec(tag);
    const content = (contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '').trim();
    if (WEB_BUILD_ID_PATTERN.test(content)) return content;
  }
  return undefined;
}

/**
 * Single source of truth for the daemon's currently served Web build ID.
 * Caches the parsed value keyed by `index.html`'s `(mtimeMs, size)` so hot
 * `/api/devices` and `/healthz` probes avoid re-reading disk while automatically
 * reflecting rebuilt or upgraded Web assets without restarting the process.
 */
export function createWebBuildIdReader(webRoot?: string): () => Promise<string | undefined> {
  if (!webRoot) return async () => undefined;
  const indexFile = join(resolve(webRoot), 'index.html');
  let cached: { mtimeMs: number; size: number; buildId: string | undefined } | undefined;
  return async () => {
    try {
      const fileStat = await stat(indexFile);
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
        return cached.buildId;
      }
      const html = await readFile(indexFile, 'utf8');
      const buildId = extractWebBuildId(html);
      cached = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, buildId };
      return buildId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        cached = undefined;
        return undefined;
      }
      return cached?.buildId;
    }
  };
}

export type SupportedCompressionEncoding = SupportedEncoding;

export interface WebStaticOptions {
  publicBasePath?: string;
  trustForwardedPrefix?: boolean;
}

interface StaticHeaderPlan {
  cacheControl: string;
  varyAcceptEncoding: boolean;
}

interface CachedManifestVariant {
  readonly etag: string;
  readonly body: Buffer;
  readonly contentEncoding?: SupportedEncoding;
}

const pluginCompressedCache = new Map<string, Buffer>();
const manifestVariantCache = new Map<string, CachedManifestVariant>();

export function stripPrecompressedSuffix(relPath: string): {
  canonicalPath: string;
  precompressed: boolean;
} {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.br')) {
    return { canonicalPath: relPath.slice(0, -3), precompressed: true };
  }
  if (lower.endsWith('.gz')) {
    return { canonicalPath: relPath.slice(0, -3), precompressed: true };
  }
  return { canonicalPath: relPath, precompressed: false };
}

export function resolveStaticCacheControl(canonicalRelPath: string): string {
  if (IMMUTABLE_HASHED_ASSET_PATTERN.test(canonicalRelPath)) {
    return 'public, max-age=31536000, immutable';
  }
  if (ICON_ASSET_PATTERN.test(canonicalRelPath)) {
    return 'public, no-cache';
  }
  return 'no-cache';
}

function planStaticHeaders(resolvedRoot: string, filePath: string): StaticHeaderPlan | undefined {
  const rawRel = relative(resolvedRoot, resolve(filePath));
  if (!rawRel || rawRel === '..' || rawRel.startsWith('..' + sep)) {
    return undefined;
  }
  const normalizedRel = rawRel.split(sep).join('/');
  const { canonicalPath, precompressed } = stripPrecompressedSuffix(normalizedRel);
  const lowerCanonical = canonicalPath.toLowerCase();
  const compressible =
    precompressed ||
    (!lowerCanonical.endsWith('.map') &&
      COMPRESSIBLE_STATIC_EXTENSIONS.has(extname(lowerCanonical)));
  return {
    cacheControl: resolveStaticCacheControl(canonicalPath),
    varyAcceptEncoding: compressible,
  };
}

export function appendVaryHeader(reply: FastifyReply, token: string): void {
  const current = reply.getHeader('vary');
  const existing =
    typeof current === 'string' ? current : Array.isArray(current) ? current.join(', ') : undefined;
  if (!existing || !existing.trim()) {
    reply.header('Vary', token);
    return;
  }
  const entries = existing
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const target = token.toLowerCase();
  if (entries.some((entry) => entry.toLowerCase() === target)) {
    return;
  }
  reply.header('Vary', [...entries, token].join(', '));
}

export function negotiateCompressionEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): SupportedCompressionEncoding | undefined {
  return negotiateEncoding(acceptEncodingHeader) ?? undefined;
}

function formatStaticAcceptEncoding(accepted: readonly SupportedEncoding[]): string {
  if (accepted.length === 0) return 'identity';
  if (accepted.length === 1) return accepted[0]!;
  return `${accepted[0]};q=1, ${accepted[1]};q=0.5`;
}

function cacheCompressedBuffer(key: string, value: Buffer): void {
  if (pluginCompressedCache.has(key)) {
    pluginCompressedCache.delete(key);
  } else if (pluginCompressedCache.size >= MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES) {
    const oldestKey = pluginCompressedCache.keys().next().value;
    if (oldestKey !== undefined) pluginCompressedCache.delete(oldestKey);
  }
  pluginCompressedCache.set(key, value);
}

function cacheManifestVariant(key: string, value: CachedManifestVariant): void {
  if (manifestVariantCache.has(key)) {
    manifestVariantCache.delete(key);
  } else if (manifestVariantCache.size >= MAX_MANIFEST_CACHE_ENTRIES) {
    const oldestKey = manifestVariantCache.keys().next().value;
    if (oldestKey !== undefined) manifestVariantCache.delete(oldestKey);
  }
  manifestVariantCache.set(key, value);
}

/**
 * Derive the absolute manifest ID (`<origin><scopePath>`) for the current HTTP
 * request so desktop Chromium's `navigator.getInstalledRelatedApps()` can match
 * the installed PWA by its resolved `manifest_id` (Chromium parses
 * `related_applications[].id` strictly as an absolute `GURL`, unlike `url`).
 */
export function resolveManifestScopeId(
  req: FastifyRequest,
  options?: WebStaticOptions,
): string | undefined {
  const fromLoopbackProxy = isLoopbackTcpAddress(req.raw.socket?.remoteAddress);
  const trustedProxy = options?.trustForwardedPrefix === true || fromLoopbackProxy;
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase();
  const protocol =
    req.protocol === 'https' || (trustedProxy && forwardedProto === 'https') ? 'https' : 'http';
  const directHost = firstHeaderValue(req.headers[':authority'] ?? req.headers.host);
  const forwardedHost = trustedProxy
    ? firstHeaderValue(req.headers['x-forwarded-host'])
    : undefined;
  const host = directHost ?? forwardedHost;
  if (!host) return undefined;
  const origin = normalizeHttpOrigin(`${protocol}://${host}`);
  if (!origin) return undefined;
  const staticBasePath = normalizePublicBasePath(options?.publicBasePath);
  const basePath = resolveCookieBasePath(
    req,
    staticBasePath,
    options?.trustForwardedPrefix === true,
  );
  const scopePath = basePath ? `${basePath}/` : '/';
  return `${origin}${scopePath}`;
}

/**
 * Chromium resolves the top-level id against the start URL's origin. Give it
 * the same absolute scope ID as the self-reference, including any base path.
 */
export function injectRelatedWebAppManifestId(
  rawManifest: string,
  manifestId: string | undefined,
): string {
  if (!manifestId) return rawManifest;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawManifest);
  } catch {
    return rawManifest;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawManifest;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.related_applications)) return rawManifest;
  let changed = false;
  const nextRelated = record.related_applications.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const item = entry as Record<string, unknown>;
    if (item.platform !== 'webapp' || (typeof item.id === 'string' && item.id.trim().length > 0)) {
      return entry;
    }
    changed = true;
    return { ...item, id: manifestId };
  });
  if (!changed) return rawManifest;
  return JSON.stringify({ ...record, id: manifestId, related_applications: nextRelated });
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const normalizedTarget = stripWeakEtagPrefix(etag);
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (candidate === '*' || stripWeakEtagPrefix(candidate) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Serve authenticated plugin static JS/CSS bundles with optional Brotli/Gzip transfer compression
 * while strictly preserving `Cache-Control: no-store` and auth isolation.
 */
export async function sendCompressedPluginAsset(
  req: FastifyRequest,
  reply: FastifyReply,
  file: string,
  contentType: string,
): Promise<FastifyReply> {
  const [fileStat, raw] = await Promise.all([stat(file), readFile(file)]);
  reply.type(contentType).header('Cache-Control', 'no-store');
  const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
  if (prefs.accepted.length === 0 && !prefs.identityAcceptable) {
    appendVaryHeader(reply, 'Accept-Encoding');
    return reply.code(406).send();
  }
  if (raw.byteLength < MIN_PLUGIN_COMPRESS_BYTES && prefs.identityAcceptable) {
    return reply.send(raw);
  }
  appendVaryHeader(reply, 'Accept-Encoding');
  const encoding = prefs.accepted[0];
  if (!encoding) {
    return reply.send(raw);
  }
  const cacheKey = `${file}\0${encoding}\0${fileStat.mtimeMs}\0${fileStat.size}`;
  let compressed = pluginCompressedCache.get(cacheKey);
  if (!compressed) {
    compressed =
      encoding === 'br'
        ? await brotliAsync(raw, {
            params: {
              [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
              [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
            },
          })
        : await gzipAsync(raw, { level: 6 });
    cacheCompressedBuffer(cacheKey, compressed);
  }
  if (compressed.byteLength < raw.byteLength || !prefs.identityAcceptable) {
    reply.header('Content-Encoding', encoding);
    return reply.send(compressed);
  }
  return reply.send(raw);
}

/**
 * Register `@fastify/static` inside an isolated scope with build-time pre-compression
 * (`preCompressed: true`) and per-asset `Cache-Control` / `Vary: Accept-Encoding` headers.
 * Non-static routes and 404/error responses retain the default `Cache-Control: no-store`.
 */
export function registerWebStatic(
  app: FastifyInstance,
  webRoot: string,
  options?: WebStaticOptions,
): void {
  const resolvedRoot = resolve(webRoot);
  const manifestFile = join(resolvedRoot, 'manifest.webmanifest');
  app.register(async (staticScope) => {
    const headerPlans = new WeakMap<object, StaticHeaderPlan>();
    const rejectIdentity = new WeakSet<object>();
    staticScope.addHook('onRequest', async (req, reply) => {
      if (req.url.split('?', 1)[0] === '/manifest.webmanifest') return;
      if (req.headers['accept-encoding'] !== undefined) {
        const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
        if (!prefs.identityAcceptable) rejectIdentity.add(reply.raw);
        req.headers['accept-encoding'] = formatStaticAcceptEncoding(prefs.accepted);
      }
    });
    staticScope.get('/manifest.webmanifest', async (req, reply) => {
      let fileStat: Awaited<ReturnType<typeof stat>>;
      let rawText: string;
      try {
        [fileStat, rawText] = await Promise.all([
          stat(manifestFile),
          readFile(manifestFile, 'utf8'),
        ]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          reply.header('Cache-Control', 'no-store');
          return reply.code(404).send();
        }
        throw error;
      }
      const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
      if (prefs.accepted.length === 0 && !prefs.identityAcceptable) {
        reply.header('Cache-Control', 'no-store');
        appendVaryHeader(reply, 'Accept-Encoding');
        return reply.code(406).send();
      }
      const manifestId = resolveManifestScopeId(req, options);
      const encoding = prefs.accepted[0];
      const cacheKey = `${manifestFile}\0${manifestId ?? ''}\0${encoding ?? 'identity'}\0${prefs.identityAcceptable ? '1' : '0'}\0${fileStat.mtimeMs}\0${fileStat.size}`;
      let variant = manifestVariantCache.get(cacheKey);
      if (!variant) {
        const rendered = injectRelatedWebAppManifestId(rawText, manifestId);
        const rawBody = Buffer.from(rendered, 'utf8');
        const hash = createHash('sha256').update(rawBody).digest('hex').slice(0, 16);
        let body = rawBody;
        let contentEncoding: SupportedEncoding | undefined;
        if (encoding) {
          const compressed =
            encoding === 'br'
              ? await brotliAsync(rawBody, {
                  params: {
                    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
                    [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawBody.byteLength,
                  },
                })
              : await gzipAsync(rawBody, { level: 6 });
          if (compressed.byteLength < rawBody.byteLength || !prefs.identityAcceptable) {
            body = compressed;
            contentEncoding = encoding;
          }
        }
        const etag = contentEncoding ? `"${hash}-${contentEncoding}"` : `"${hash}"`;
        variant = { etag, body, ...(contentEncoding && { contentEncoding }) };
        cacheManifestVariant(cacheKey, variant);
      }
      reply
        .type('application/manifest+json; charset=utf-8')
        .header('Cache-Control', 'no-cache')
        .header('ETag', variant.etag);
      appendVaryHeader(reply, 'Accept-Encoding');
      appendVaryHeader(reply, 'Host');
      appendVaryHeader(reply, 'X-Forwarded-Proto');
      if (options?.trustForwardedPrefix) {
        appendVaryHeader(reply, 'X-Forwarded-Host');
        appendVaryHeader(reply, 'X-Forwarded-Prefix');
      }
      if (matchesIfNoneMatch(req.headers['if-none-match'], variant.etag)) {
        return reply.code(304).send();
      }
      if (variant.contentEncoding) {
        reply.header('Content-Encoding', variant.contentEncoding);
      }
      return reply.send(variant.body);
    });
    staticScope.addHook('onSend', async (_req, reply, payload) => {
      if (
        rejectIdentity.has(reply.raw) &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300 &&
        reply.statusCode !== 204 &&
        reply.statusCode !== 206 &&
        !reply.getHeader('content-encoding')
      ) {
        if (payload && typeof (payload as { destroy?: () => void }).destroy === 'function') {
          (payload as { destroy: () => void }).destroy();
        }
        reply.removeHeader('content-length');
        reply.removeHeader('content-type');
        reply.removeHeader('etag');
        reply.removeHeader('last-modified');
        reply.header('Cache-Control', 'no-store');
        appendVaryHeader(reply, 'Accept-Encoding');
        reply.code(406);
        return '';
      }
      const plan = headerPlans.get(reply.raw);
      if (!plan || reply.statusCode >= 400) return payload;
      reply.header('Cache-Control', plan.cacheControl);
      if (plan.varyAcceptEncoding || reply.getHeader('content-encoding')) {
        appendVaryHeader(reply, 'Accept-Encoding');
      }
      return payload;
    });
    await staticScope.register(serveStatic, {
      root: resolvedRoot,
      preCompressed: true,
      cacheControl: false,
      setHeaders(res, filePath) {
        const plan = planStaticHeaders(resolvedRoot, filePath);
        if (!plan) return;
        headerPlans.set(res, plan);
        res.setHeader('Cache-Control', plan.cacheControl);
      },
    });
  });
}
