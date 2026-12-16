import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import type { PierPluginServerHost, PluginRuntimeRoot } from '@ai-pier/core/plugin';
import { ProjectKeyResolver } from './attribution.ts';
import { usageLimits, type UsagePluginOptions, type UsageRescanResult } from './model.ts';
import { parseAgyFileIncremental, readAgyConversationMetadata } from './parsers/agy.ts';
import { parseClaudeFileIncremental, type ParsedFileResult } from './parsers/claude.ts';
import { parseCodexFileIncremental } from './parsers/codex.ts';
import type { UsageStore } from './store.ts';

type RuntimeFamily = 'claude' | 'codex' | 'agy';

function classifyRuntimeFamily(root: PluginRuntimeRoot): RuntimeFamily | undefined {
  const ns = (root.identityNamespace || root.agent).toLowerCase();
  const agent = root.agent.toLowerCase();
  if (ns === 'claude' || agent === 'claude' || agent.startsWith('claude-')) return 'claude';
  if (ns === 'codex' || agent === 'codex' || agent.startsWith('codex-')) return 'codex';
  if (ns === 'agy' || ns === 'agy-app' || agent === 'agy' || agent === 'agy-app') return 'agy';
  // Structural auto-detection for compatible custom runtime IDs
  if (existsSync(join(root.rootDir, 'projects'))) return 'claude';
  if (
    existsSync(join(root.rootDir, 'sessions')) ||
    existsSync(join(root.rootDir, 'archived_sessions'))
  )
    return 'codex';
  if (existsSync(join(root.rootDir, 'brain'))) return 'agy';
  return undefined;
}

async function collectJsonlFiles(dir: string, maxDepth: number, out: string[], depth = 0) {
  if (depth > maxDepth || !existsSync(dir)) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, maxDepth, out, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}

async function discoverAgyFiles(
  rootDir: string,
): Promise<Array<{ convId: string; filePath: string }>> {
  const brainDir = join(rootDir, 'brain');
  if (!existsSync(brainDir)) return [];
  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: Array<{ convId: string; filePath: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const logsDir = join(brainDir, entry.name, '.system_generated', 'logs');
    const compact = join(logsDir, 'transcript.jsonl');
    if (existsSync(compact)) {
      files.push({ convId: entry.name, filePath: compact });
      continue;
    }
    const full = join(logsDir, 'transcript_full.jsonl');
    if (existsSync(full)) {
      files.push({ convId: entry.name, filePath: full });
    }
  }
  return files;
}

const TRIGGER_EVENTS = new Set([
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
  'session.updated',
  'session.discovered',
  'transcript.changed',
]);

export class UsageCollector {
  private readonly host: PierPluginServerHost;
  private readonly store: UsageStore;
  private readonly options: UsagePluginOptions;
  private readonly projectResolver = new ProjectKeyResolver();
  private readonly deviceId: string;
  private readonly debounceMs: number;
  private readonly pollIntervalMs: number;
  private unsubscribeEvent?: () => void;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private activeScan?: Promise<UsageRescanResult>;
  private pendingRescan = false;
  private closed = false;

  constructor(host: PierPluginServerHost, store: UsageStore, options: UsagePluginOptions = {}) {
    this.host = host;
    this.store = store;
    this.options = options;
    this.deviceId = options.localDeviceId ?? 'local';
    this.debounceMs = options.debounceMs ?? usageLimits.defaultDebounceMs;
    this.pollIntervalMs = options.pollIntervalMs ?? usageLimits.defaultPollIntervalMs;
  }

  start() {
    if (this.closed) return;
    this.unsubscribeEvent = this.host.onEvent((event) => {
      if (this.closed) return;
      if (TRIGGER_EVENTS.has(event.type)) {
        this.scheduleDebouncedScan();
      }
    });

    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        if (!this.closed) {
          void this.scan().catch((err) => {
            this.host.log('warn', 'pier.usage.poll_scan_failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    if (!this.options.disableStartupScan) {
      void this.scan().catch((err) => {
        this.host.log('warn', 'pier.usage.startup_scan_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  async close() {
    this.closed = true;
    this.unsubscribeEvent?.();
    this.unsubscribeEvent = undefined;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.activeScan) {
      await this.activeScan.catch(() => {});
    }
  }

  private scheduleDebouncedScan() {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.closed) {
        void this.scan().catch((err) => {
          this.host.log('warn', 'pier.usage.event_scan_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private resolveRoots(): PluginRuntimeRoot[] {
    const byKey = new Map<string, PluginRuntimeRoot>();
    for (const root of this.host.listRuntimeRoots()) {
      if (root.rootDir && isAbsolute(root.rootDir)) {
        byKey.set(`${root.agent}:${root.rootDir}`, root);
      }
    }
    for (const root of this.options.runtimeRoots ?? []) {
      if (root.rootDir && isAbsolute(root.rootDir)) {
        byKey.set(`${root.agent}:${root.rootDir}`, root);
      }
    }
    return [...byKey.values()];
  }

  getProvidersMap(): Map<string, ProviderProfile> {
    const map = new Map<string, ProviderProfile>();
    try {
      for (const p of this.host.listProviders()) {
        map.set(p.id.toLowerCase(), p);
      }
    } catch {
      /* graceful */
    }
    return map;
  }

  private async buildSessionProviderMap(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const list = await this.host.listSessions();
      for (const s of list.sessions) {
        if (s.provider && s.provider !== 'native') {
          map.set(s.id, s.provider);
          if (s.nativeId) map.set(s.nativeId, s.provider);
        }
      }
    } catch {
      /* graceful */
    }
    return map;
  }

  async scan(opts: { full?: boolean } = {}): Promise<UsageRescanResult> {
    if (this.activeScan) {
      if (opts.full) {
        await this.activeScan.catch(() => {});
      } else {
        this.pendingRescan = true;
        return this.activeScan;
      }
    }

    const run = this.executeScan(opts);
    this.activeScan = run;
    try {
      return await run;
    } finally {
      if (this.activeScan === run) this.activeScan = undefined;
      if (this.pendingRescan && !this.closed) {
        this.pendingRescan = false;
        this.scheduleDebouncedScan();
      }
    }
  }

  private async executeScan(opts: { full?: boolean }): Promise<UsageRescanResult> {
    const started = performance.now();
    if (opts.full) {
      this.store.resetAllWatermarks();
    }

    const roots = this.resolveRoots();
    const providersById = this.getProvidersMap();
    const sessionProviderById = await this.buildSessionProviderMap();

    let scannedFiles = 0;
    let updatedFiles = 0;
    let callsUpserted = 0;

    for (const root of roots) {
      if (this.closed) break;
      const family = classifyRuntimeFamily(root);
      if (!family) continue;

      if (family === 'claude') {
        const files: string[] = [];
        await collectJsonlFiles(join(root.rootDir, 'projects'), 4, files);
        for (const filePath of files) {
          if (this.closed) break;
          scannedFiles++;
          const changed = await this.processFile(filePath, root, (wm) =>
            parseClaudeFileIncremental({
              filePath,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: this.deviceId,
              watermark: wm,
              providersById,
              sessionProviderById,
              projectResolver: this.projectResolver,
            }),
          );
          if (changed.updated) updatedFiles++;
          callsUpserted += changed.callsUpserted;
        }
      } else if (family === 'codex') {
        const files: string[] = [];
        await collectJsonlFiles(join(root.rootDir, 'sessions'), 6, files);
        await collectJsonlFiles(join(root.rootDir, 'archived_sessions'), 6, files);
        for (const filePath of files) {
          if (this.closed) break;
          scannedFiles++;
          const changed = await this.processFile(filePath, root, (wm) =>
            parseCodexFileIncremental({
              filePath,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: this.deviceId,
              watermark: wm,
              providersById,
              sessionProviderById,
              projectResolver: this.projectResolver,
            }),
          );
          if (changed.updated) updatedFiles++;
          callsUpserted += changed.callsUpserted;
        }
      } else if (family === 'agy') {
        const metaByConv = readAgyConversationMetadata(root.rootDir);
        const files = await discoverAgyFiles(root.rootDir);
        for (const { convId, filePath } of files) {
          if (this.closed) break;
          scannedFiles++;
          const changed = await this.processFile(filePath, root, (wm) =>
            parseAgyFileIncremental({
              filePath,
              conversationId: convId,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: this.deviceId,
              watermark: wm,
              meta: metaByConv.get(convId),
              providersById,
              sessionProviderById,
              projectResolver: this.projectResolver,
            }),
          );
          if (changed.updated) updatedFiles++;
          callsUpserted += changed.callsUpserted;
        }
      }
    }

    const lastScanAt = new Date().toISOString();
    this.store.setMeta('last_scan_at', lastScanAt);
    const durationMs = Number((performance.now() - started).toFixed(2));
    return { scannedFiles, updatedFiles, callsUpserted, durationMs, lastScanAt };
  }

  private async processFile(
    filePath: string,
    root: PluginRuntimeRoot,
    parse: (watermark: ReturnType<UsageStore['getWatermark']>) => Promise<ParsedFileResult>,
  ): Promise<{ updated: boolean; callsUpserted: number }> {
    let st;
    try {
      st = await stat(filePath);
    } catch {
      return { updated: false, callsUpserted: 0 };
    }
    const wm = this.store.getWatermark(filePath);
    if (
      wm &&
      wm.inode === String(st.ino) &&
      wm.byteOffset === st.size &&
      wm.mtimeMs === Math.floor(st.mtimeMs)
    ) {
      return { updated: false, callsUpserted: 0 };
    }

    let result: ParsedFileResult;
    try {
      result = await parse(wm);
    } catch (err) {
      this.host.log('warn', 'pier.usage.parse_file_failed', {
        runtime: root.agent,
        error: err instanceof Error ? err.message : String(err),
      });
      return { updated: false, callsUpserted: 0 };
    }

    if (result.truncated) {
      this.store.deleteCallsBySourceFile(filePath);
    } else if (result.purgeSourceKind) {
      this.store.deleteCallsBySourceFile(filePath, result.purgeSourceKind);
    }

    const callsUpserted = this.store.upsertCalls(result.calls);
    this.store.saveWatermark({
      filePath,
      runtime: root.agent,
      rootDir: root.rootDir,
      ...result.nextWatermark,
      updatedAt: new Date().toISOString(),
    });
    return { updated: true, callsUpserted };
  }
}
