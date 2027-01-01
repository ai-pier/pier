import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPlugin, PierPluginSummary } from '@ai-pier/core/plugin';
import { parseAcceptEncoding, type SupportedEncoding } from './compression.ts';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const MIN_PLUGIN_COMPRESS_BYTES = 1024;
const MAX_PLUGIN_META_CACHE_ENTRIES = 128;
const MAX_PLUGIN_DECISION_CACHE_ENTRIES = 256;
const MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES = 128;
const MAX_PLUGIN_COMPRESSED_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_PLUGIN_COMPRESSED_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_META_DISCOVERY_CONCURRENCY = 4;

export interface FileStatFingerprint {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
}

export interface PluginAssetMeta {
  readonly hash: string;
  readonly size: number;
  readonly fingerprint: FileStatFingerprint;
}

type CompressionDecision = 'compressed' | 'identity';

const pluginMetaCache = new Map<string, PluginAssetMeta>();
const pluginDecisionCache = new Map<string, CompressionDecision>();
const pluginCompressedCache = new Map<string, Buffer>();
const inFlightMetaReads = new Map<string, Promise<PluginAssetMeta | undefined>>();
let pluginCompressedCacheBytes = 0;

function getLru<T>(cache: Map<string, T>, key: string): T | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLru<T>(cache: Map<string, T>, maxEntries: number, key: string, value: T): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function getCompressedLru(key: string): Buffer | undefined {
  return getLru(pluginCompressedCache, key);
}

function setCompressedLru(key: string, value: Buffer): void {
  if (value.byteLength > MAX_PLUGIN_COMPRESSED_ENTRY_BYTES) return;
  const existing = pluginCompressedCache.get(key);
  if (existing) {
    pluginCompressedCacheBytes -= existing.byteLength;
    pluginCompressedCache.delete(key);
  }
  while (
    pluginCompressedCache.size > 0 &&
    (pluginCompressedCache.size >= MAX_PLUGIN_COMPRESSED_CACHE_ENTRIES ||
      pluginCompressedCacheBytes + value.byteLength > MAX_PLUGIN_COMPRESSED_TOTAL_BYTES)
  ) {
    const oldestKey = pluginCompressedCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = pluginCompressedCache.get(oldestKey);
    if (evicted) pluginCompressedCacheBytes -= evicted.byteLength;
    pluginCompressedCache.delete(oldestKey);
  }
  pluginCompressedCache.set(key, value);
  pluginCompressedCacheBytes += value.byteLength;
}

function fingerprintFromStat(fileStat: {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
}): FileStatFingerprint {
  return {
    dev: fileStat.dev,
    ino: fileStat.ino,
    ctimeNs: fileStat.ctimeNs,
    mtimeNs: fileStat.mtimeNs,
    size: fileStat.size,
  };
}

function fingerprintMatches(a: FileStatFingerprint, b: FileStatFingerprint): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size
  );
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

function formatEtag(hash: string, contentEncoding: SupportedEncoding | undefined): string {
  return contentEncoding ? `"${hash}-${contentEncoding}"` : `"${hash}"`;
}

function resolveRequestedVersion(req: FastifyRequest): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  return typeof query?.v === 'string' && query.v.length > 0 ? query.v : undefined;
}

async function compressPayload(raw: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
  }
  return gzipAsync(raw, { level: 6 });
}

/**
 * Read and cache `(hash, size, 5-tuple stat)` for a plugin web asset using a single
 * file handle (`open` -> `fstat` -> `readFile`) to eliminate path-replacement TOCTOU.
 * Deduplicates concurrent in-flight reads per path and reports non-ENOENT I/O errors.
 */
export function readPluginAssetMeta(
  file: string,
  onError?: (error: unknown) => void,
): Promise<PluginAssetMeta | undefined> {
  const existing = inFlightMetaReads.get(file);
  if (existing) return existing;

  const task = (async (): Promise<PluginAssetMeta | undefined> => {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(file, 'r');
      const fileStat = await handle.stat({ bigint: true });
      const fingerprint = fingerprintFromStat(fileStat);
      const cached = getLru(pluginMetaCache, file);
      if (cached && fingerprintMatches(cached.fingerprint, fingerprint)) {
        return cached;
      }
      const raw = await handle.readFile();
      const meta: PluginAssetMeta = {
        hash: computeContentHash(raw),
        size: raw.byteLength,
        fingerprint,
      };
      setLru(pluginMetaCache, MAX_PLUGIN_META_CACHE_ENTRIES, file, meta);
      return meta;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        pluginMetaCache.delete(file);
        return undefined;
      }
      onError?.(error);
      return undefined;
    } finally {
      if (handle) await handle.close();
      inFlightMetaReads.delete(file);
    }
  })();

  inFlightMetaReads.set(file, task);
  return task;
}

/**
 * Serve authenticated plugin static JS/CSS bundles with:
 * - Single-handle 5-tuple stat verification + zero-`readFile()` `304 Not Modified` short-circuit
 * - Strict `Cache-Control: private, no-cache` when `?v=<matchingHash>` matches (always revalidates
 *   auth with the daemon so shared-browser logout/account switches never reuse prior-user cache)
 * - Strict `Cache-Control: no-store` for unversioned/mismatched `?v=` and all 401/403/404/406
 * - Content-hash-keyed Brotli/Gzip true-LRU cache with byte budget & unconditional `Vary: Accept-Encoding`
 */
export async function sendCompressedPluginAsset(
  req: FastifyRequest,
  reply: FastifyReply,
  file: string,
  contentType: string,
): Promise<FastifyReply> {
  appendVaryHeader(reply, 'Accept-Encoding');
  const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
  if (prefs.accepted.length === 0 && !prefs.identityAcceptable) {
    reply.type(contentType).header('Cache-Control', 'no-store');
    return reply.code(406).send();
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      pluginMetaCache.delete(file);
      reply.header('Cache-Control', 'no-store');
      throw new PierError('not_found', 'Plugin asset not found', 404);
    }
    throw error;
  }
  try {
    const fileStat = await handle.stat({ bigint: true });
    const fingerprint = fingerprintFromStat(fileStat);
    let meta = getLru(pluginMetaCache, file);
    let raw: Buffer | undefined;

    if (!meta || !fingerprintMatches(meta.fingerprint, fingerprint)) {
      raw = await handle.readFile();
      meta = {
        hash: computeContentHash(raw),
        size: raw.byteLength,
        fingerprint,
      };
      setLru(pluginMetaCache, MAX_PLUGIN_META_CACHE_ENTRIES, file, meta);
    }

    const requestedVersion = resolveRequestedVersion(req);
    const cacheControl =
      requestedVersion !== undefined && requestedVersion === meta.hash
        ? 'private, no-cache'
        : 'no-store';
    const preferredEncoding = prefs.accepted[0];
    const shouldTryCompress =
      preferredEncoding !== undefined &&
      (meta.size >= MIN_PLUGIN_COMPRESS_BYTES || !prefs.identityAcceptable);
    const decisionKey = preferredEncoding ? `${meta.hash}\0${preferredEncoding}` : undefined;

    // Zero-readFile() 304 fast path: only short-circuit when the 200 encoding decision is already known.
    if (req.headers['if-none-match'] !== undefined) {
      let knownEncoding: SupportedEncoding | undefined;
      let encodingKnown = false;
      if (!shouldTryCompress) {
        knownEncoding = undefined;
        encodingKnown = true;
      } else if (!prefs.identityAcceptable) {
        knownEncoding = preferredEncoding;
        encodingKnown = true;
      } else if (decisionKey) {
        const decision = getLru(pluginDecisionCache, decisionKey);
        if (decision !== undefined) {
          knownEncoding = decision === 'compressed' ? preferredEncoding : undefined;
          encodingKnown = true;
        }
      }
      if (encodingKnown) {
        const fastEtag = formatEtag(meta.hash, knownEncoding);
        if (matchesIfNoneMatch(req.headers['if-none-match'], fastEtag)) {
          reply.type(contentType).header('Cache-Control', cacheControl).header('ETag', fastEtag);
          return reply.code(304).send();
        }
      }
    }

    let contentEncoding: SupportedEncoding | undefined;
    let body: Buffer | undefined;

    if (shouldTryCompress && preferredEncoding && decisionKey) {
      const cachedCompressed = getCompressedLru(decisionKey);
      if (cachedCompressed) {
        contentEncoding = preferredEncoding;
        body = cachedCompressed;
        setLru(pluginDecisionCache, MAX_PLUGIN_DECISION_CACHE_ENTRIES, decisionKey, 'compressed');
      } else {
        raw ??= await handle.readFile();
        const compressed = await compressPayload(raw, preferredEncoding);
        const adoptCompressed = compressed.byteLength < raw.byteLength || !prefs.identityAcceptable;
        setLru(
          pluginDecisionCache,
          MAX_PLUGIN_DECISION_CACHE_ENTRIES,
          decisionKey,
          adoptCompressed ? 'compressed' : 'identity',
        );
        if (adoptCompressed) {
          setCompressedLru(decisionKey, compressed);
          contentEncoding = preferredEncoding;
          body = compressed;
        } else {
          body = raw;
        }
      }
    } else {
      raw ??= await handle.readFile();
      body = raw;
    }

    const etag = formatEtag(meta.hash, contentEncoding);
    reply.type(contentType).header('Cache-Control', cacheControl).header('ETag', etag);

    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      return reply.code(304).send();
    }

    if (contentEncoding) {
      reply.header('Content-Encoding', contentEncoding);
    }
    return reply.send(body);
  } finally {
    await handle.close();
  }
}

/**
 * Attach fresh content hashes and bundle sizes to visible plugin summaries with
 * bounded concurrency and structured I/O error diagnostics, without leaking metadata
 * for plugins hidden from the current principal.
 */
export async function enrichPluginSummariesWithAssetMeta(
  visible: readonly PierPluginSummary[],
  assets: ReadonlyMap<string, NonNullable<PierPlugin['web']>>,
  log?: FastifyBaseLogger,
): Promise<PierPluginSummary[]> {
  const results = new Array<PierPluginSummary>(visible.length);
  let cursor = 0;

  async function worker() {
    while (cursor < visible.length) {
      const index = cursor++;
      const summary = visible[index];
      const asset = assets.get(summary.id);
      if (!summary.web || !asset) {
        results[index] = summary;
        continue;
      }
      const reportError = (file: string) => (error: unknown) => {
        const code = (error as NodeJS.ErrnoException)?.code;
        log?.warn(
          {
            pluginId: summary.id,
            file,
            code: code ?? null,
            error: error instanceof Error ? error.message : String(error),
          },
          'pier.plugin.asset_meta_failed',
        );
      };
      const [entryMeta, cssMeta] = await Promise.all([
        readPluginAssetMeta(asset.entryFile, reportError(asset.entryFile)),
        asset.cssFile
          ? readPluginAssetMeta(asset.cssFile, reportError(asset.cssFile))
          : Promise.resolve(undefined),
      ]);
      results[index] = {
        ...summary,
        web: {
          ...summary.web,
          ...(entryMeta && { entryHash: entryMeta.hash, entryBytes: entryMeta.size }),
          ...(cssMeta && { cssHash: cssMeta.hash }),
        },
      };
    }
  }

  const workerCount = Math.min(MAX_META_DISCOVERY_CONCURRENCY, visible.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
