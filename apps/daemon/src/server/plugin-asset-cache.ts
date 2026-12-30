import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PierPlugin, PierPluginSummary } from '@ai-pier/core/plugin';
import { parseAcceptEncoding, type SupportedEncoding } from './compression.ts';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MIN_PLUGIN_COMPRESS_BYTES = 1024;
const MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES = 128;
const MAX_PLUGIN_META_CACHE_ENTRIES = 128;

export interface PluginAssetMeta {
  readonly hash: string;
  readonly size: number;
  readonly mtimeMs: number;
}

const pluginCompressedCache = new Map<string, Buffer>();
const pluginMetaCache = new Map<string, PluginAssetMeta>();

function cacheLruEntry<T>(cache: Map<string, T>, maxEntries: number, key: string, value: T): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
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

function computeContentHash(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Read and cache `(hash, size, mtimeMs)` for a plugin web asset file.
 * Re-hashes automatically whenever `(mtimeMs, size)` changes on disk.
 */
export async function readPluginAssetMeta(file: string): Promise<PluginAssetMeta | undefined> {
  try {
    const fileStat = await stat(file);
    const cached = pluginMetaCache.get(file);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
      return cached;
    }
    const raw = await readFile(file);
    const meta: PluginAssetMeta = {
      hash: computeContentHash(raw),
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    };
    cacheLruEntry(pluginMetaCache, MAX_PLUGIN_META_CACHE_ENTRIES, file, meta);
    return meta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pluginMetaCache.delete(file);
      return undefined;
    }
    return undefined;
  }
}

function resolveRequestedVersion(req: FastifyRequest): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  return typeof query?.v === 'string' && query.v.length > 0 ? query.v : undefined;
}

/**
 * Serve authenticated plugin static JS/CSS bundles with:
 * - Content-hash-validated `Cache-Control: private, max-age=31536000, immutable` when `?v=<contentHash>` matches
 *   (strictly `no-store` for unversioned or mismatched queries, and always `no-store` on 401/403/404/406)
 * - Strong `ETag` + `If-None-Match` -> `304 Not Modified`
 * - Cached Brotli/Gzip transfer compression with `Vary: Accept-Encoding`
 */
export async function sendCompressedPluginAsset(
  req: FastifyRequest,
  reply: FastifyReply,
  file: string,
  contentType: string,
): Promise<FastifyReply> {
  const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
  if (prefs.accepted.length === 0 && !prefs.identityAcceptable) {
    reply.type(contentType).header('Cache-Control', 'no-store');
    appendVaryHeader(reply, 'Accept-Encoding');
    return reply.code(406).send();
  }

  const [fileStat, raw] = await Promise.all([stat(file), readFile(file)]);
  let meta = pluginMetaCache.get(file);
  if (!meta || meta.mtimeMs !== fileStat.mtimeMs || meta.size !== fileStat.size) {
    meta = {
      hash: computeContentHash(raw),
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
    };
    cacheLruEntry(pluginMetaCache, MAX_PLUGIN_META_CACHE_ENTRIES, file, meta);
  }

  const requestedVersion = resolveRequestedVersion(req);
  const cacheControl =
    requestedVersion !== undefined && requestedVersion === meta.hash
      ? 'private, max-age=31536000, immutable'
      : 'no-store';

  let contentEncoding: SupportedEncoding | undefined;
  let body: Buffer = raw;

  if (raw.byteLength >= MIN_PLUGIN_COMPRESS_BYTES || !prefs.identityAcceptable) {
    appendVaryHeader(reply, 'Accept-Encoding');
    const encoding = prefs.accepted[0];
    if (encoding) {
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
        cacheLruEntry(
          pluginCompressedCache,
          MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES,
          cacheKey,
          compressed,
        );
      }
      if (compressed.byteLength < raw.byteLength || !prefs.identityAcceptable) {
        contentEncoding = encoding;
        body = compressed;
      }
    }
  }

  const etag = contentEncoding ? `"${meta.hash}-${contentEncoding}"` : `"${meta.hash}"`;
  reply.type(contentType).header('Cache-Control', cacheControl).header('ETag', etag);

  if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
    return reply.code(304).send();
  }

  if (contentEncoding) {
    reply.header('Content-Encoding', contentEncoding);
  }
  return reply.send(body);
}

/**
 * Attach fresh content hashes and bundle sizes to visible plugin summaries
 * without leaking metadata for plugins hidden from the current principal.
 */
export async function enrichPluginSummariesWithAssetMeta(
  visible: readonly PierPluginSummary[],
  assets: ReadonlyMap<string, NonNullable<PierPlugin['web']>>,
): Promise<PierPluginSummary[]> {
  return Promise.all(
    visible.map(async (summary) => {
      const asset = assets.get(summary.id);
      if (!summary.web || !asset) return summary;
      const [entryMeta, cssMeta] = await Promise.all([
        readPluginAssetMeta(asset.entryFile),
        asset.cssFile ? readPluginAssetMeta(asset.cssFile) : Promise.resolve(undefined),
      ]);
      return {
        ...summary,
        web: {
          ...summary.web,
          ...(entryMeta && { entryHash: entryMeta.hash, entryBytes: entryMeta.size }),
          ...(cssMeta && { cssHash: cssMeta.hash }),
        },
      };
    }),
  );
}
