import { readFile, stat } from 'node:fs/promises';
import { extname, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import serveStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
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

export type SupportedCompressionEncoding = SupportedEncoding;

interface StaticHeaderPlan {
  cacheControl: string;
  varyAcceptEncoding: boolean;
}

const pluginCompressedCache = new Map<string, Buffer>();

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
export function registerWebStatic(app: FastifyInstance, webRoot: string): void {
  const resolvedRoot = resolve(webRoot);
  app.register(async (staticScope) => {
    const headerPlans = new WeakMap<object, StaticHeaderPlan>();
    const rejectIdentity = new WeakSet<object>();
    staticScope.addHook('onRequest', async (req, reply) => {
      if (req.headers['accept-encoding'] !== undefined) {
        const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
        if (!prefs.identityAcceptable) rejectIdentity.add(reply.raw);
        req.headers['accept-encoding'] = formatStaticAcceptEncoding(prefs.accepted);
      }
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
