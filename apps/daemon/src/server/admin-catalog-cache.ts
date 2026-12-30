import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { maintenanceExpiry, type SessionList } from '@ai-pier/core';
import { writeSerializedDiscovery, type SerializedDiscovery } from '../agent-routes.ts';
import type { DeviceHub } from '../device-hub.ts';
import type { SessionDirectory } from '../session-directory.ts';
import type { EventStorage } from '../storage/event-types.ts';
import type { DeviceMetaSummary, JournalStorage } from '../storage/types.ts';
import { MIN_COMPRESS_BYTES, parseAcceptEncoding, type SupportedEncoding } from './compression.ts';
import type { SessionSummaryProjector } from './session-summary-projector.ts';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export interface AdminCatalogVolatileState {
  volatileKey: string;
  /** Exact key usable for pre-read cache hit when catalog metadata is already published. */
  preReadKey?: string;
  catalogRevision?: number;
  archivedIds: ReadonlySet<string>;
}

export interface AdminCatalogCacheEntry {
  key: string;
  preReadKey?: string;
  serialized: SerializedDiscovery;
  rawBytes: number;
  sessionCount: number;
  expiresAtMs: number;
  compressed: Partial<Record<SupportedEncoding, Buffer>>;
  compressing: Partial<Record<SupportedEncoding, Promise<Buffer | null>>>;
}

export interface AdminCatalogCacheDeps {
  events: EventStorage;
  directory: SessionDirectory;
  journal: JournalStorage;
  hub?: DeviceHub;
  sessionSummaryProjector: SessionSummaryProjector;
  getOwnershipGeneration: () => number | undefined;
  getBindingRevision: () => number | undefined;
}

function sortedKey<V>(
  map: ReadonlyMap<string, V>,
  format: (id: string, value: V) => string,
): string {
  if (map.size === 0) return '';
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, value]) => format(id, value))
    .join('\x1e');
}

function summarizeDeviceMeta(
  devices: readonly DeviceMetaSummary[] | undefined,
  hub: DeviceHub | undefined,
): { hubKey: string; earliestExpiryMs: number } {
  if (!devices || devices.length === 0 || !hub) {
    return { hubKey: '', earliestExpiryMs: Number.POSITIVE_INFINITY };
  }
  let earliestExpiryMs = Number.POSITIVE_INFINITY;
  const parts = [...devices]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((device) => {
      if (device.maintenance) {
        const expiry = maintenanceExpiry(device.maintenance);
        if (Number.isFinite(expiry) && expiry < earliestExpiryMs) {
          earliestExpiryMs = expiry;
        }
      }
      const online = hub.online(device.id);
      const issuesPart =
        online && device.issues.length > 0
          ? device.issues
              .map(
                (issue) =>
                  `${issue.agent}\x1f${issue.code}\x1f${issue.severity ?? ''}\x1f${issue.message}`,
              )
              .join('\x1e')
          : '';
      return `${device.id}\x1f${device.name}\x1f${online ? 1 : 0}\x1f${device.lastSeen ?? ''}\x1f${device.maintenance ? JSON.stringify(device.maintenance) : ''}\x1f${device.sessionCount}\x1f${device.issueCount}\x1f${issuesPart}`;
    });
  return { hubKey: parts.join('\x1e'), earliestExpiryMs };
}

function summarizeResultDevices(list: SessionList): {
  deviceKey: string;
  earliestExpiryMs: number;
} {
  const byDeviceAgent = new Map<string, string>();
  let earliestExpiryMs = Number.POSITIVE_INFINITY;
  for (const session of list.sessions) {
    const dev = session.device;
    if (!dev) continue;
    if (dev.maintenance) {
      const expiry = maintenanceExpiry(dev.maintenance);
      if (Number.isFinite(expiry) && expiry < earliestExpiryMs) {
        earliestExpiryMs = expiry;
      }
    }
    const slotKey = `${dev.id}\x1f${session.agent}`;
    if (!byDeviceAgent.has(slotKey)) {
      byDeviceAgent.set(
        slotKey,
        `${slotKey}\x1f${dev.name}\x1f${dev.online ? 1 : 0}\x1f${dev.lastSeen ?? ''}\x1f${dev.sourceUnavailable ? 1 : 0}\x1f${dev.maintenance ? JSON.stringify(dev.maintenance) : ''}`,
      );
    }
  }
  const devicesPart =
    byDeviceAgent.size === 0
      ? ''
      : [...byDeviceAgent.keys()]
          .sort()
          .map((k) => byDeviceAgent.get(k)!)
          .join('\x1e');
  const issuesPart =
    list.issues.length === 0
      ? ''
      : list.issues
          .map(
            (issue) =>
              `${issue.deviceId ?? ''}\x1f${issue.agent}\x1f${issue.code}\x1f${issue.severity ?? ''}\x1f${issue.message}`,
          )
          .join('\x1e');
  return { deviceKey: `${devicesPart}\x1d${issuesPart}`, earliestExpiryMs };
}

async function compressOnce(
  entry: AdminCatalogCacheEntry,
  encoding: SupportedEncoding,
): Promise<Buffer | null> {
  const existing = entry.compressed[encoding];
  if (existing) return existing;
  const inflight = entry.compressing[encoding];
  if (inflight) return inflight;
  const rawBuffer = Buffer.from(entry.serialized.payload, 'utf8');
  const task = (async (): Promise<Buffer | null> => {
    try {
      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(rawBuffer, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: rawBuffer.byteLength,
              },
            })
          : await gzipAsync(rawBuffer, { level: 6 });
      entry.compressed[encoding] = compressed;
      return compressed;
    } finally {
      delete entry.compressing[encoding];
    }
  })();
  entry.compressing[encoding] = task;
  return task;
}

/**
 * Serve a cached admin catalog entry with zero-allocation ETag 304 and lazily
 * pre-compressed `br`/`gzip` buffers, keeping RFC 9110 `Accept-Encoding` and
 * weak-ETag semantics identical to `registerResponseCompression`.
 */
export async function writeCachedAdminDiscovery(
  req: FastifyRequest,
  reply: FastifyReply,
  entry: AdminCatalogCacheEntry,
): Promise<FastifyReply> {
  const { etag } = entry.serialized;
  const rawMatch = req.headers['if-none-match'];
  const matchedToken = rawMatch
    ?.split(',')
    .map((token) => token.trim())
    .find((token) => token === '*' || token === etag || token === `W/${etag}`);
  if (matchedToken) {
    reply.header('ETag', matchedToken === `W/${etag}` ? matchedToken : etag);
    return reply.code(304).send();
  }
  const prefs = parseAcceptEncoding(req.headers['accept-encoding']);
  const encoding = prefs.accepted[0] ?? null;
  if (!encoding || (entry.rawBytes < MIN_COMPRESS_BYTES && prefs.identityAcceptable)) {
    return writeSerializedDiscovery(req, reply, entry.serialized);
  }
  const compressed = await compressOnce(entry, encoding);
  if (!compressed || (compressed.byteLength >= entry.rawBytes && prefs.identityAcceptable)) {
    return writeSerializedDiscovery(req, reply, entry.serialized);
  }
  const existingVary = reply.getHeader('vary');
  if (existingVary === undefined || existingVary === '') {
    reply.header('vary', 'Accept-Encoding');
  } else {
    const tokens = (Array.isArray(existingVary) ? existingVary.join(',') : String(existingVary))
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tokens.some((t) => t === '*' || t.toLowerCase() === 'accept-encoding')) {
      reply.header('vary', [...tokens, 'Accept-Encoding'].join(', '));
    }
  }
  reply.header('content-encoding', encoding);
  reply.header('content-length', compressed.byteLength);
  reply.header('etag', `W/${etag}`);
  return reply.type('application/json; charset=utf-8').send(compressed);
}

/**
 * Per-server serialized JSON + ETag + pre-compressed buffer cache strictly scoped
 * to the default admin `GET /api/sessions` view.
 *
 * Supports:
 * 1. Pre-read fast path: skips `directory.read()`, `mergeCatalogAsync()`, and
 *    `annotateCatalog()` completely when volatile + catalog metadata is unchanged.
 * 2. Single-flight deduplication: concurrent cache-miss reads share one build pass.
 * 3. Before/after volatile-state snapshots around `directory.read()` so concurrent
 *    mutations during a read can never poison the cache with a stale payload.
 */
export class AdminCatalogCache {
  private readonly deps: AdminCatalogCacheDeps;
  private readonly entries = new Map<boolean, AdminCatalogCacheEntry>();
  private readonly inFlight = new Map<boolean, Promise<AdminCatalogCacheEntry>>();

  constructor(deps: AdminCatalogCacheDeps) {
    this.deps = deps;
  }

  async captureVolatileState(): Promise<AdminCatalogVolatileState> {
    const { events, directory, journal, hub, sessionSummaryProjector } = this.deps;
    const [catalogMeta, directoryRevision, archivedIds, isolations, locks, titles, devicesMeta] =
      await Promise.all([
        events.catalogMeta ? events.catalogMeta() : Promise.resolve(undefined),
        events.catalogMeta ? Promise.resolve(undefined) : events.directoryRevision(),
        journal.archivedSessionIds('admin'),
        journal.allSessionIsolations(),
        journal.allSessionPermissionLocks(),
        journal.allSessionTitles(),
        hub
          ? hub.store.listMeta
            ? hub.store.listMeta()
            : hub.store.list().then((list) =>
                list.map(
                  (d): DeviceMetaSummary => ({
                    id: d.id,
                    name: d.name,
                    ...(d.lastSeen && { lastSeen: d.lastSeen }),
                    ...(d.maintenance && { maintenance: d.maintenance }),
                    sessionCount: d.sessions.length,
                    issueCount: d.issues.length,
                    issues: d.issues,
                  }),
                ),
              )
          : Promise.resolve(undefined),
      ]);
    const effectiveDirRev = catalogMeta?.directoryRevision ?? directoryRevision ?? 0;
    const archivedKey = archivedIds.size === 0 ? '' : [...archivedIds].sort().join('\0');
    const isolationKey = sortedKey(isolations, (id, meta) => `${id}\x1f${JSON.stringify(meta)}`);
    const lockKey = sortedKey(locks, (id, lock) => `${id}\x1f${JSON.stringify(lock)}`);
    const titleKey = sortedKey(titles, (id, title) => `${id}\x1f${title}`);
    const { hubKey } = summarizeDeviceMeta(devicesMeta, hub);
    const volatileKey = [
      effectiveDirRev,
      directory.invalidationEpoch,
      this.deps.getOwnershipGeneration() ?? 0,
      this.deps.getBindingRevision() ?? 0,
      sessionSummaryProjector.revision,
      archivedKey,
      isolationKey,
      lockKey,
      titleKey,
      hubKey,
    ].join('\x1c');
    const preReadKey =
      catalogMeta && catalogMeta.revision > 0
        ? [
            catalogMeta.revision,
            catalogMeta.directoryRevision,
            catalogMeta.completed,
            catalogMeta.reconciledAt ?? '',
            volatileKey,
          ].join('\x1c')
        : undefined;
    return {
      volatileKey,
      preReadKey,
      catalogRevision: catalogMeta?.directoryRevision,
      archivedIds,
    };
  }

  buildKey(
    rawResult: SessionList & {
      catalog: {
        revision: number;
        observedAt?: string;
        reconciledAt?: string;
        refreshState?: 'fresh' | 'stale';
      };
    },
    volatileKey: string,
  ): { cacheKey: string; expiresAtMs: number } {
    const { deviceKey, earliestExpiryMs } = summarizeResultDevices(rawResult);
    const cacheKey = [
      rawResult.catalog.revision,
      rawResult.catalog.observedAt ?? '',
      rawResult.catalog.reconciledAt ?? '',
      rawResult.catalog.refreshState ?? '',
      volatileKey,
      deviceKey,
    ].join('\x1c');
    return { cacheKey, expiresAtMs: earliestExpiryMs };
  }

  getPreRead(
    includeHidden: boolean,
    preReadKey: string | undefined,
    now = Date.now(),
  ): AdminCatalogCacheEntry | undefined {
    if (!preReadKey) return undefined;
    const entry = this.entries.get(includeHidden);
    if (!entry || !entry.preReadKey) return undefined;
    if (entry.preReadKey !== preReadKey || now >= entry.expiresAtMs) return undefined;
    return entry;
  }

  get(
    includeHidden: boolean,
    cacheKey: string,
    now = Date.now(),
  ): AdminCatalogCacheEntry | undefined {
    const entry = this.entries.get(includeHidden);
    if (!entry) return undefined;
    if (entry.key !== cacheKey || now >= entry.expiresAtMs) return undefined;
    return entry;
  }

  createEntry(input: {
    key: string;
    preReadKey?: string;
    serialized: SerializedDiscovery;
    sessionCount: number;
    expiresAtMs: number;
  }): AdminCatalogCacheEntry {
    return {
      ...input,
      rawBytes: Buffer.byteLength(input.serialized.payload, 'utf8'),
      compressed: {},
      compressing: {},
    };
  }

  set(includeHidden: boolean, entry: AdminCatalogCacheEntry, now = Date.now()): void {
    if (now >= entry.expiresAtMs) return;
    this.entries.set(includeHidden, entry);
  }

  runSingleFlight(
    includeHidden: boolean,
    build: () => Promise<AdminCatalogCacheEntry>,
  ): Promise<AdminCatalogCacheEntry> {
    const existing = this.inFlight.get(includeHidden);
    if (existing) return existing;
    const task = build().finally(() => {
      if (this.inFlight.get(includeHidden) === task) {
        this.inFlight.delete(includeHidden);
      }
    });
    this.inFlight.set(includeHidden, task);
    return task;
  }
}
