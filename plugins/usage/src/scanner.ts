import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProviderProfile } from '@ai-pier/core';
import type { PluginRuntimeRoot } from '@ai-pier/core/plugin';
import { ProjectKeyResolver } from './attribution.ts';
import type { UsageRescanResult } from './model.ts';
import { parseAgyFileIncremental, readAgyConversationMetadata } from './parsers/agy.ts';
import { parseClaudeFileIncremental, type ParsedFileResult } from './parsers/claude.ts';
import { parseCodexFileIncremental } from './parsers/codex.ts';
import type { ScanWatermark, UsageStoreLike } from './store-types.ts';

export type RuntimeFamily = 'claude' | 'codex' | 'agy';

export interface LocalServerBridgeContext {
  listRuntimeRoots(): PluginRuntimeRoot[];
  listProviders(): ProviderProfile[];
  listSessionProviders(): Promise<Map<string, string>>;
  /** Shared in-process Hub store so local Node RPCs reuse a single SQLite/PG store. */
  store?: UsageStoreLike;
  /** Reuse the Hub collector's scan pipeline instead of running a duplicate full-disk scan. */
  scan?: (opts?: { full?: boolean }) => Promise<UsageRescanResult>;
  /** Resolve the Hub's local device ID. */
  getLocalDeviceId?: () => string;
}

type LocalServerBridgeListener = (ctx: LocalServerBridgeContext | undefined) => void;

const serverBridgeByStateDir = new Map<string, LocalServerBridgeContext>();
const serverBridgeListenersByStateDir = new Map<string, Set<LocalServerBridgeListener>>();

function canonicalStateKey(stateDir: string): string {
  const abs = resolve(stateDir);
  try {
    if (existsSync(abs)) return realpathSync(abs);
    const missingSegments: string[] = [];
    let current = abs;
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) return abs;
      missingSegments.unshift(basename(current));
      current = parent;
    }
    return join(realpathSync(current), ...missingSegments);
  } catch {
    return abs;
  }
}

function notifyBridgeListeners(key: string, ctx: LocalServerBridgeContext | undefined): void {
  const listeners = serverBridgeListenersByStateDir.get(key);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener(ctx);
    } catch {
      /* isolate bridge listener errors so server registration never fails */
    }
  }
}

export function registerLocalServerBridge(
  stateDir: string,
  ctx: LocalServerBridgeContext,
): () => void {
  const key = canonicalStateKey(stateDir);
  serverBridgeByStateDir.set(key, ctx);
  notifyBridgeListeners(key, ctx);
  return () => {
    if (serverBridgeByStateDir.get(key) === ctx) {
      serverBridgeByStateDir.delete(key);
      notifyBridgeListeners(key, undefined);
    }
  };
}

export function getLocalServerBridge(stateDir: string): LocalServerBridgeContext | undefined {
  return serverBridgeByStateDir.get(canonicalStateKey(stateDir));
}

export function subscribeLocalServerBridge(
  stateDir: string,
  listener: LocalServerBridgeListener,
): () => void {
  const key = canonicalStateKey(stateDir);
  let set = serverBridgeListenersByStateDir.get(key);
  if (!set) {
    set = new Set();
    serverBridgeListenersByStateDir.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = serverBridgeListenersByStateDir.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      serverBridgeListenersByStateDir.delete(key);
    }
  };
}

export function computeDeterministicSourcePrefix(
  identityNamespace: string,
  rootDir: string,
): string {
  const canonical = existsSync(rootDir)
    ? (() => {
        try {
          return realpathSync(rootDir);
        } catch {
          return resolve(rootDir);
        }
      })()
    : resolve(rootDir);
  return `${identityNamespace}.${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

export function normalizeRuntimeRoot(raw: unknown): PluginRuntimeRoot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const agent = typeof obj.agent === 'string' ? obj.agent.trim() : '';
  const rootDir = typeof obj.rootDir === 'string' ? obj.rootDir.trim() : '';
  if (!agent || !rootDir || !isAbsolute(rootDir)) return undefined;
  const identityNamespace =
    typeof obj.identityNamespace === 'string' && obj.identityNamespace.trim()
      ? obj.identityNamespace.trim()
      : agent;
  const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : agent;
  const sourcePrefix =
    typeof obj.sourcePrefix === 'string' && obj.sourcePrefix.trim()
      ? obj.sourcePrefix.trim()
      : computeDeterministicSourcePrefix(identityNamespace, rootDir);
  return {
    agent,
    label,
    sourcePrefix,
    rootDir,
    identityNamespace,
  };
}

export function parseConfiguredRuntimeRoots(raw: unknown): PluginRuntimeRoot[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginRuntimeRoot[] = [];
  for (const item of raw) {
    const normalized = normalizeRuntimeRoot(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function discoverDefaultHomeRuntimeRoots(
  env: NodeJS.ProcessEnv = process.env,
): PluginRuntimeRoot[] {
  const home = env.HOME?.trim() || homedir();
  const candidates: Array<{
    agent: string;
    label: string;
    identityNamespace: string;
    rootDir: string;
  }> = [
    {
      agent: 'claude',
      label: 'Claude Code',
      identityNamespace: 'claude',
      rootDir: env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude'),
    },
    {
      agent: 'codex',
      label: 'Codex',
      identityNamespace: 'codex',
      rootDir: env.CODEX_HOME?.trim() || join(home, '.codex'),
    },
    {
      agent: 'agy-app',
      label: 'Agy App',
      identityNamespace: 'agy-app',
      rootDir: env.AGY_DATA_DIR?.trim() || join(home, '.gemini', 'antigravity'),
    },
  ];

  const roots: PluginRuntimeRoot[] = [];
  for (const c of candidates) {
    if (!c.rootDir || !isAbsolute(c.rootDir) || !existsSync(c.rootDir)) continue;
    const normalized = normalizeRuntimeRoot(c);
    if (normalized && classifyRuntimeFamily(normalized)) {
      roots.push(normalized);
    }
  }
  return roots;
}

export function classifyRuntimeFamily(root: PluginRuntimeRoot): RuntimeFamily | undefined {
  const ns = (root.identityNamespace || root.agent).toLowerCase();
  const agent = root.agent.toLowerCase();
  if (ns === 'claude' || agent === 'claude' || agent.startsWith('claude-')) return 'claude';
  if (ns === 'codex' || agent === 'codex' || agent.startsWith('codex-')) return 'codex';
  if (ns === 'agy' || ns === 'agy-app' || agent === 'agy' || agent === 'agy-app') return 'agy';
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

async function processFileIncremental(input: {
  store: UsageStoreLike;
  filePath: string;
  root: PluginRuntimeRoot;
  full?: boolean;
  parse: (
    watermark: ScanWatermark | undefined,
    forceFromStart: boolean,
  ) => Promise<ParsedFileResult>;
  isAborted?: () => boolean;
  onError?: (err: unknown) => void;
}): Promise<{ updated: boolean; callsUpserted: number; failed: boolean }> {
  if (input.isAborted?.()) return { updated: false, callsUpserted: 0, failed: false };
  let st;
  try {
    st = await stat(input.filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { updated: false, callsUpserted: 0, failed: false };
    }
    input.onError?.(err);
    return { updated: false, callsUpserted: 0, failed: true };
  }
  if (input.isAborted?.()) return { updated: false, callsUpserted: 0, failed: false };
  const wm = await input.store.getWatermark(input.filePath);
  if (input.isAborted?.()) return { updated: false, callsUpserted: 0, failed: false };
  if (
    !input.full &&
    wm &&
    wm.inode === String(st.ino) &&
    wm.byteOffset === st.size &&
    wm.mtimeMs === Math.floor(st.mtimeMs)
  ) {
    return { updated: false, callsUpserted: 0, failed: false };
  }

  let result: ParsedFileResult;
  try {
    result = await input.parse(wm, Boolean(input.full));
  } catch (err) {
    input.onError?.(err);
    return { updated: false, callsUpserted: 0, failed: true };
  }
  if (input.isAborted?.()) return { updated: false, callsUpserted: 0, failed: false };

  if ((result.parseErrors ?? 0) > 0) {
    // Non-trailing corrupt JSONL detected: never enter destructive replace/delete or advance the
    // watermark past corrupt data; preserve existing history and surface the failure explicitly.
    input.onError?.(
      new Error(`Corrupt JSONL record(s) detected (${result.parseErrors}) in ${input.filePath}`),
    );
    return { updated: false, callsUpserted: 0, failed: true };
  }

  const watermark: ScanWatermark = {
    filePath: input.filePath,
    runtime: input.root.agent,
    rootDir: input.root.rootDir,
    ...result.nextWatermark,
    updatedAt: new Date().toISOString(),
  };
  const replaceAllForFile = Boolean(input.full || result.truncated);
  if (replaceAllForFile && (result.skippedOversizedLines ?? 0) > 0) {
    // Skipped oversized lines mean full-file completeness cannot be proven: never enter
    // destructive `replaceAllForFile`; preserve existing calls & watermark and surface failure.
    input.onError?.(
      new Error(
        `Oversized JSONL line(s) skipped (${result.skippedOversizedLines}) during full replace of ${input.filePath}`,
      ),
    );
    return { updated: false, callsUpserted: 0, failed: true };
  }

  if (input.store.commitFileScan) {
    const committed = await input.store.commitFileScan({
      filePath: input.filePath,
      watermark,
      calls: result.calls,
      replaceAllForFile,
      purgeSourceKind: result.purgeSourceKind,
    });
    return { updated: true, callsUpserted: committed.callsUpserted, failed: false };
  }

  if (replaceAllForFile) {
    await input.store.deleteCallsBySourceFile(input.filePath);
  } else if (result.purgeSourceKind) {
    await input.store.deleteCallsBySourceFile(input.filePath, result.purgeSourceKind);
  }

  const callsUpserted = await input.store.upsertCalls(result.calls);
  await input.store.saveWatermark(watermark);
  return { updated: true, callsUpserted, failed: false };
}

export interface ScanRootsInput {
  store: UsageStoreLike;
  roots: readonly PluginRuntimeRoot[];
  deviceId: string;
  providersById: ReadonlyMap<string, ProviderProfile>;
  sessionProviderById: ReadonlyMap<string, string>;
  projectResolver: ProjectKeyResolver;
  full?: boolean;
  isAborted?: () => boolean;
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

/**
 * Isomorphic incremental scan engine shared identically by Hub `UsageCollector`
 * and remote DeviceNode `UsageNodeCollector`.
 */
export async function scanRuntimeRootsIntoStore(input: ScanRootsInput): Promise<UsageRescanResult> {
  const started = performance.now();
  if (input.isAborted?.()) {
    return {
      scannedFiles: 0,
      updatedFiles: 0,
      callsUpserted: 0,
      durationMs: 0,
      lastScanAt: new Date().toISOString(),
    };
  }
  if (input.full) {
    // Do NOT clear watermarks before scanning: keep prior watermark/inode facts intact while
    // forcing full re-parse from offset 0 with atomic per-file reconciliation.
    await input.store.bumpEpoch();
  }

  let scannedFiles = 0;
  let updatedFiles = 0;
  let callsUpserted = 0;
  let failedFiles = 0;

  for (const root of input.roots) {
    if (input.isAborted?.()) break;
    const family = classifyRuntimeFamily(root);
    if (!family) continue;

    if (family === 'claude') {
      const files: string[] = [];
      await collectJsonlFiles(join(root.rootDir, 'projects'), 4, files);
      for (const filePath of files) {
        if (input.isAborted?.()) break;
        scannedFiles++;
        const changed = await processFileIncremental({
          store: input.store,
          filePath,
          root,
          full: input.full,
          isAborted: input.isAborted,
          parse: (wm, forceFromStart) =>
            parseClaudeFileIncremental({
              filePath,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: input.deviceId,
              watermark: wm,
              forceFromStart,
              providersById: input.providersById,
              sessionProviderById: input.sessionProviderById,
              projectResolver: input.projectResolver,
            }),
          onError: (err) => {
            input.log?.('warn', 'pier.usage.parse_file_failed', {
              runtime: root.agent,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        });
        if (changed.updated) updatedFiles++;
        if (changed.failed) failedFiles++;
        callsUpserted += changed.callsUpserted;
      }
    } else if (family === 'codex') {
      const files: string[] = [];
      await collectJsonlFiles(join(root.rootDir, 'sessions'), 6, files);
      await collectJsonlFiles(join(root.rootDir, 'archived_sessions'), 6, files);
      for (const filePath of files) {
        if (input.isAborted?.()) break;
        scannedFiles++;
        const changed = await processFileIncremental({
          store: input.store,
          filePath,
          root,
          full: input.full,
          isAborted: input.isAborted,
          parse: (wm, forceFromStart) =>
            parseCodexFileIncremental({
              filePath,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: input.deviceId,
              watermark: wm,
              forceFromStart,
              providersById: input.providersById,
              sessionProviderById: input.sessionProviderById,
              projectResolver: input.projectResolver,
            }),
          onError: (err) => {
            input.log?.('warn', 'pier.usage.parse_file_failed', {
              runtime: root.agent,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        });
        if (changed.updated) updatedFiles++;
        if (changed.failed) failedFiles++;
        callsUpserted += changed.callsUpserted;
      }
    } else if (family === 'agy') {
      const metaByConv = readAgyConversationMetadata(root.rootDir);
      const files = await discoverAgyFiles(root.rootDir);
      for (const { convId, filePath } of files) {
        if (input.isAborted?.()) break;
        scannedFiles++;
        const changed = await processFileIncremental({
          store: input.store,
          filePath,
          root,
          full: input.full,
          isAborted: input.isAborted,
          parse: (wm, forceFromStart) =>
            parseAgyFileIncremental({
              filePath,
              conversationId: convId,
              runtime: root.agent,
              sourcePrefix: root.sourcePrefix || undefined,
              deviceId: input.deviceId,
              watermark: wm,
              forceFromStart,
              meta: metaByConv.get(convId),
              providersById: input.providersById,
              sessionProviderById: input.sessionProviderById,
              projectResolver: input.projectResolver,
            }),
          onError: (err) => {
            input.log?.('warn', 'pier.usage.parse_file_failed', {
              runtime: root.agent,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        });
        if (changed.updated) updatedFiles++;
        if (changed.failed) failedFiles++;
        callsUpserted += changed.callsUpserted;
      }
    }
  }

  const lastScanAt = new Date().toISOString();
  if (!input.isAborted?.()) {
    await input.store.setMeta('last_scan_at', lastScanAt);
  }
  const durationMs = Number((performance.now() - started).toFixed(2));
  return {
    scannedFiles,
    updatedFiles,
    callsUpserted,
    ...(failedFiles > 0 && { failedFiles }),
    durationMs,
    lastScanAt,
  };
}
