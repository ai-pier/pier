import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { PluginRuntimeRoot } from '@ai-pier/core/plugin';
import type { UsageStoreLike } from '../store-types.ts';

export const DEFAULT_USAGE_INVENTORY_REFRESH_MS = 5 * 60 * 1000;
export const DEFAULT_USAGE_BATCH_SIZE = 128;
export const DEFAULT_USAGE_PROVIDER_CACHE_TTL_MS = 60 * 1000;

export type UsageScanMode = 'full' | 'discovery' | 'targeted' | 'batched';

export interface DiscoveredUsageFile {
  filePath: string;
  convId?: string;
}

export interface UsageScanMetrics {
  mode: UsageScanMode;
  statCount: number;
  dirWalkCount: number;
  parsedBytes: number;
  scannedFiles: number;
  updatedFiles: number;
  effectiveChangeRatio: number;
}

export interface UsageScanPlan {
  mode: UsageScanMode;
  roots: readonly PluginRuntimeRoot[];
  /** When present for a rootKey (`agent:rootDir`), scanner processes ONLY these files without directory walks. */
  targetFilesByRoot?: Map<string, DiscoveredUsageFile[]>;
}

export function rootInventoryKey(root: Pick<PluginRuntimeRoot, 'agent' | 'rootDir'>): string {
  return `${root.agent}:${root.rootDir}`;
}

export function computeRootsSignature(roots: readonly PluginRuntimeRoot[]): string {
  return roots
    .map((r) => rootInventoryKey(r))
    .sort()
    .join('\n');
}

function extractNativeIdCandidate(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) return '';
  const lastDot = trimmed.lastIndexOf('.');
  return lastDot >= 0 ? trimmed.slice(lastDot + 1) : trimmed;
}

/**
 * Incremental dirty-file & cursor-batched inventory manager for `UsageCollector`:
 * - Avoids full-root `readdir` directory enumeration on every event trigger
 * - Caches `sessionProviderById` across rapid event scans (refreshing on root change, full scan, or TTL)
 * - Indexes discovered file paths by session/conversation ID for O(1) targeted dirty-file rescans
 * - Advances a bounded cursor batch across warm known files on periodic polls (never inferring deletion on partial batches)
 */
export class UsageScanInventory {
  private readonly inventoryRefreshMs: number;
  private readonly batchSize: number;
  private readonly providerCacheTtlMs: number;
  private rootsSignature = '';
  private lastDiscoveryAtMs = 0;
  private readonly filesByRoot = new Map<string, DiscoveredUsageFile[]>();
  private readonly cursorByRoot = new Map<string, number>();
  private rootBatchOffset = 0;
  private readonly filesBySessionKey = new Map<string, Set<string>>();
  private readonly fileMetaByPath = new Map<string, { rootKey: string; convId?: string }>();
  private readonly dirtySessionIds = new Set<string>();
  private readonly dirtyAgents = new Set<string>();
  private cachedProviderMap?: Map<string, string>;
  private cachedProviderRootsSig = '';
  private cachedProviderAtMs = 0;
  private lastMetrics?: UsageScanMetrics;

  constructor(
    options: {
      inventoryRefreshMs?: number;
      batchSize?: number;
      providerCacheTtlMs?: number;
    } = {},
  ) {
    this.inventoryRefreshMs = Math.max(
      1_000,
      Math.trunc(options.inventoryRefreshMs ?? DEFAULT_USAGE_INVENTORY_REFRESH_MS),
    );
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_USAGE_BATCH_SIZE));
    this.providerCacheTtlMs = Math.max(
      1_000,
      Math.trunc(options.providerCacheTtlMs ?? DEFAULT_USAGE_PROVIDER_CACHE_TTL_MS),
    );
  }

  recordEvent(event: { sessionId?: string; agent?: string }): void {
    const sid = event.sessionId?.trim();
    if (sid && !sid.startsWith('device.')) {
      this.dirtySessionIds.add(sid);
    }
    const agent = event.agent?.trim();
    if (agent) {
      this.dirtyAgents.add(agent);
    }
  }

  getLastMetrics(): UsageScanMetrics | undefined {
    return this.lastMetrics;
  }

  recordMetrics(metrics: UsageScanMetrics): void {
    this.lastMetrics = metrics;
  }

  totalKnownFiles(roots: readonly PluginRuntimeRoot[]): number {
    let total = 0;
    for (const root of roots) {
      total += this.filesByRoot.get(rootInventoryKey(root))?.length ?? 0;
    }
    return total;
  }

  /**
   * Returns cached `sessionProviderById` when roots match and TTL has not expired,
   * eliminating redundant full `host.listSessions()` calls on rapid event-triggered scans.
   */
  async getSessionProviderMap(
    roots: readonly PluginRuntimeRoot[],
    opts: { full?: boolean; nowMs?: number },
    loadFresh: () => Promise<Map<string, string>>,
  ): Promise<Map<string, string>> {
    if (roots.length === 0) {
      this.cachedProviderMap = undefined;
      this.cachedProviderRootsSig = '';
      this.cachedProviderAtMs = 0;
      return new Map<string, string>();
    }
    const sig = computeRootsSignature(roots);
    const now = opts.nowMs ?? Date.now();
    const cacheValid =
      !opts.full &&
      this.cachedProviderMap !== undefined &&
      this.cachedProviderRootsSig === sig &&
      now - this.cachedProviderAtMs < this.providerCacheTtlMs;
    if (cacheValid) {
      return this.cachedProviderMap!;
    }
    const loaded = await loadFresh();
    this.cachedProviderMap = loaded;
    this.cachedProviderRootsSig = sig;
    this.cachedProviderAtMs = now;
    return loaded;
  }

  recordDiscoveredFiles(rootKey: string, files: readonly DiscoveredUsageFile[]): void {
    // Remove previous index entries belonging to this root before replacing.
    const previous = this.filesByRoot.get(rootKey);
    if (previous) {
      for (const prev of previous) {
        this.fileMetaByPath.delete(prev.filePath);
        this.removeFileFromSessionIndex(prev);
      }
    }
    const copy = [...files];
    this.filesByRoot.set(rootKey, copy);
    for (const item of copy) {
      this.fileMetaByPath.set(item.filePath, { rootKey, convId: item.convId });
      this.indexFileForSessions(item);
    }
  }

  private indexKeysForFile(item: DiscoveredUsageFile): string[] {
    const keys: string[] = [];
    if (item.convId) keys.push(item.convId);
    const stem = basename(item.filePath, '.jsonl');
    if (stem && stem !== 'transcript' && stem !== 'transcript_full') {
      keys.push(stem);
      // Codex filenames often embed UUIDs at the tail (`rollout-2026-...-<uuid>.jsonl`).
      const uuidMatch = stem.match(
        /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
      );
      if (uuidMatch?.[1]) keys.push(uuidMatch[1]);
    }
    return keys;
  }

  private indexFileForSessions(item: DiscoveredUsageFile): void {
    for (const key of this.indexKeysForFile(item)) {
      let set = this.filesBySessionKey.get(key);
      if (!set) {
        set = new Set();
        this.filesBySessionKey.set(key, set);
      }
      set.add(item.filePath);
    }
  }

  private removeFileFromSessionIndex(item: DiscoveredUsageFile): void {
    for (const key of this.indexKeysForFile(item)) {
      const set = this.filesBySessionKey.get(key);
      if (!set) continue;
      set.delete(item.filePath);
      if (set.size === 0) this.filesBySessionKey.delete(key);
    }
  }

  /**
   * Builds an incremental scan plan:
   * - `full: true` or root-set change or cold/expired inventory -> full discovery across roots
   * - Warm inventory + dirty local session IDs all resolvable -> `targeted` scan of ONLY dirty files (0 dir walks)
   * - Warm inventory + unindexed dirty session ID -> targeted discovery ONLY on matching dirty agent roots
   * - Warm inventory + poll/no dirty IDs -> `batched` cursor slice (<= 128 files) with 0 dir walks
   */
  async planScan(
    roots: readonly PluginRuntimeRoot[],
    store: Pick<UsageStoreLike, 'getSessionSourceInfo'>,
    opts: { full?: boolean; nowMs?: number } = {},
  ): Promise<UsageScanPlan> {
    const now = opts.nowMs ?? Date.now();
    const sig = computeRootsSignature(roots);
    const rootsChanged = sig !== this.rootsSignature;
    const dirtySessions = [...this.dirtySessionIds];
    const dirtyAgents = new Set(this.dirtyAgents);
    this.dirtySessionIds.clear();
    this.dirtyAgents.clear();

    if (roots.length === 0) {
      this.reset();
      return { mode: opts.full ? 'full' : 'discovery', roots };
    }

    if (rootsChanged) {
      this.resetFiles();
      this.rootsSignature = sig;
    }

    const allRootsWarm =
      !rootsChanged &&
      this.lastDiscoveryAtMs > 0 &&
      now - this.lastDiscoveryAtMs < this.inventoryRefreshMs &&
      roots.every((root) => this.filesByRoot.has(rootInventoryKey(root)));

    if (opts.full) {
      this.lastDiscoveryAtMs = now;
      return { mode: 'full', roots };
    }
    if (!allRootsWarm) {
      this.lastDiscoveryAtMs = now;
      return { mode: 'discovery', roots };
    }

    if (dirtySessions.length > 0) {
      const targetFilesByRoot = new Map<string, DiscoveredUsageFile[]>();
      const addedPaths = new Set<string>();
      let unresolvedLocal = false;

      const addTarget = (rootKey: string, item: DiscoveredUsageFile) => {
        if (addedPaths.has(item.filePath)) return;
        addedPaths.add(item.filePath);
        let list = targetFilesByRoot.get(rootKey);
        if (!list) {
          list = [];
          targetFilesByRoot.set(rootKey, list);
        }
        list.push(item);
      };

      for (const sid of dirtySessions) {
        let matched = false;
        const nativeId = extractNativeIdCandidate(sid);
        const candidates = new Set<string>([sid, ...(nativeId ? [nativeId] : [])]);

        // 1. Check persisted source file mapping from UsageStore if available.
        if (store.getSessionSourceInfo) {
          const info = await store.getSessionSourceInfo(sid);
          const sourceFile = info?.sourceFile ?? undefined;
          if (sourceFile) {
            const meta = this.fileMetaByPath.get(sourceFile);
            const owningRoot =
              meta?.rootKey ??
              roots
                .map((r) => rootInventoryKey(r))
                .find((k) => sourceFile.startsWith(k.slice(k.indexOf(':') + 1)));
            if (owningRoot) {
              addTarget(owningRoot, { filePath: sourceFile, convId: meta?.convId });
              matched = true;
            }
          }
        }

        // 2. Check warm in-memory session-to-file index.
        if (!matched) {
          for (const key of candidates) {
            const paths = this.filesBySessionKey.get(key);
            if (!paths) continue;
            for (const filePath of paths) {
              const meta = this.fileMetaByPath.get(filePath);
              if (meta) {
                addTarget(meta.rootKey, { filePath, convId: meta.convId });
                matched = true;
              }
            }
          }
        }

        // 3. Direct Agy conversation transcript path probe (0 directory walk).
        if (!matched && nativeId) {
          for (const root of roots) {
            const logsDir = join(root.rootDir, 'brain', nativeId, '.system_generated', 'logs');
            const compact = join(logsDir, 'transcript.jsonl');
            const full = join(logsDir, 'transcript_full.jsonl');
            const chosen = existsSync(compact) ? compact : existsSync(full) ? full : undefined;
            if (chosen) {
              const rk = rootInventoryKey(root);
              const item = { filePath: chosen, convId: nativeId };
              addTarget(rk, item);
              const known = this.filesByRoot.get(rk);
              if (known && !this.fileMetaByPath.has(chosen)) {
                known.push(item);
                this.fileMetaByPath.set(chosen, { rootKey: rk, convId: nativeId });
                this.indexFileForSessions(item);
              }
              matched = true;
            }
          }
        }

        if (!matched) unresolvedLocal = true;
      }

      if (!unresolvedLocal && targetFilesByRoot.size > 0) {
        const targetedRoots = roots.filter((r) => targetFilesByRoot.has(rootInventoryKey(r)));
        return { mode: 'targeted', roots: targetedRoots, targetFilesByRoot };
      }

      // New file not yet in warm index: narrow discovery to dirty agent roots if known.
      const narrowRoots =
        dirtyAgents.size > 0 ? roots.filter((r) => dirtyAgents.has(r.agent)) : roots;
      return {
        mode: 'discovery',
        roots: narrowRoots.length > 0 ? narrowRoots : roots,
      };
    }

    // Periodic poll / non-local event on warm inventory: fair multi-root bounded cursor batch
    // using round-robin water-filling so a large first root never starves peer roots.
    const targetFilesByRoot = new Map<string, DiscoveredUsageFile[]>();
    const nonEmpty: Array<{ rk: string; files: DiscoveredUsageFile[] }> = [];
    for (const root of roots) {
      const rk = rootInventoryKey(root);
      const allFiles = this.filesByRoot.get(rk) ?? [];
      if (allFiles.length === 0) {
        targetFilesByRoot.set(rk, []);
      } else {
        nonEmpty.push({ rk, files: allFiles });
      }
    }

    if (nonEmpty.length > 0) {
      const offset = this.rootBatchOffset % nonEmpty.length;
      const ordered = [...nonEmpty.slice(offset), ...nonEmpty.slice(0, offset)];
      const allocation = new Array<number>(ordered.length).fill(0);
      let remaining = this.batchSize;

      while (remaining > 0) {
        const candidates: number[] = [];
        for (let i = 0; i < ordered.length; i += 1) {
          if (allocation[i]! < ordered[i]!.files.length) candidates.push(i);
        }
        if (candidates.length === 0) break;
        const baseShare = Math.floor(remaining / candidates.length);
        let extra = remaining % candidates.length;
        let allocatedThisRound = 0;
        for (const idx of candidates) {
          const share = baseShare + (extra > 0 ? 1 : 0);
          if (extra > 0) extra -= 1;
          if (share <= 0) continue;
          const cap = ordered[idx]!.files.length - allocation[idx]!;
          const grant = Math.min(cap, share);
          allocation[idx]! += grant;
          remaining -= grant;
          allocatedThisRound += grant;
        }
        if (allocatedThisRound === 0) break;
      }

      let servedCount = 0;
      for (let i = 0; i < ordered.length; i += 1) {
        const take = allocation[i]!;
        if (take <= 0) continue;
        servedCount += 1;
        const { rk, files } = ordered[i]!;
        const start = (this.cursorByRoot.get(rk) ?? 0) % files.length;
        const slice: DiscoveredUsageFile[] = [];
        for (let j = 0; j < take; j += 1) {
          slice.push(files[(start + j) % files.length]!);
        }
        this.cursorByRoot.set(rk, (start + take) % files.length);
        targetFilesByRoot.set(rk, slice);
      }

      const advance = servedCount > 0 && servedCount < nonEmpty.length ? servedCount : 1;
      this.rootBatchOffset = (offset + advance) % nonEmpty.length;
    }

    const batchedRoots = roots.filter((r) => targetFilesByRoot.has(rootInventoryKey(r)));
    return { mode: 'batched', roots: batchedRoots, targetFilesByRoot };
  }

  private resetFiles(): void {
    this.rootsSignature = '';
    this.lastDiscoveryAtMs = 0;
    this.filesByRoot.clear();
    this.cursorByRoot.clear();
    this.rootBatchOffset = 0;
    this.filesBySessionKey.clear();
    this.fileMetaByPath.clear();
    this.dirtySessionIds.clear();
    this.dirtyAgents.clear();
  }

  reset(): void {
    this.resetFiles();
    this.cachedProviderMap = undefined;
    this.cachedProviderRootsSig = '';
    this.cachedProviderAtMs = 0;
  }
}
