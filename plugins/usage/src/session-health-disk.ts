import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { nonNegativeInt } from './model.ts';
import type { SessionHealthDiskSnapshot, SessionHealthStorageKind } from './session-health.ts';

export interface SessionHealthSourceInfo {
  sourceFile?: string | null;
  sourceKind?: string | null;
  watermarkFileSize?: number;
}

const DEFAULT_STAT_TIMEOUT_MS = 300;
const AGY_TRANSCRIPT_PATH_RE =
  /^(.*)[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/i;

export function inferStorageKindFromSource(
  sourceFile?: string | null,
  sourceKind?: string | null,
): SessionHealthStorageKind {
  if (sourceFile) {
    const ext = extname(sourceFile).toLowerCase();
    if (ext === '.db' || ext === '.sqlite' || ext === '.sqlite3') return 'sqlite';
    if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  }
  if (sourceKind) {
    const kind = sourceKind.toLowerCase();
    if (kind.includes('sqlite')) return 'sqlite';
    if (
      kind.includes('jsonl') ||
      kind.includes('codex_') ||
      kind.includes('agy_transcript') ||
      kind.includes('claude_')
    ) {
      return 'jsonl';
    }
  }
  return 'unknown';
}

/**
 * Derive `<rootDir>/conversations/<convId>.db` from an Agy transcript path so
 * disk health checks reflect the primary SQLite trajectory store when present.
 */
export function resolveAgyConversationDbPath(sourceFile?: string | null): string | undefined {
  if (!sourceFile) return undefined;
  const match = AGY_TRANSCRIPT_PATH_RE.exec(sourceFile);
  if (!match || !match[1] || !match[2]) return undefined;
  return join(match[1], 'conversations', `${match[2]}.db`);
}

async function statSizeWithTimeout(
  filePath: string,
  statFn: (path: string) => Promise<{ size: number }>,
  timeoutMs: number,
): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      statFn(filePath),
      new Promise<undefined>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (res && typeof res.size === 'number' && Number.isFinite(res.size) && res.size >= 0) {
      return Math.floor(res.size);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * On-demand single-file `stat` helper for session disk size. Never scans directories,
 * never throws, and bounds slow filesystem calls with a short fail-safe timeout.
 */
export async function probeSessionDiskAsync(
  source?: SessionHealthSourceInfo,
  opts?: {
    statFn?: (path: string) => Promise<{ size: number }>;
    timeoutMs?: number;
  },
): Promise<SessionHealthDiskSnapshot> {
  const statFn = opts?.statFn ?? ((p: string) => stat(p));
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_STAT_TIMEOUT_MS;
  const sourceFile = source?.sourceFile?.trim() || undefined;

  if (sourceFile) {
    const agyDbPath = resolveAgyConversationDbPath(sourceFile);
    if (agyDbPath) {
      const dbBytes = await statSizeWithTimeout(agyDbPath, statFn, timeoutMs);
      if (dbBytes !== undefined && dbBytes > 0) {
        return { bytes: dbBytes, storageKind: 'sqlite' };
      }
    }

    const fileBytes = await statSizeWithTimeout(sourceFile, statFn, timeoutMs);
    if (fileBytes !== undefined) {
      return {
        bytes: fileBytes,
        storageKind: inferStorageKindFromSource(sourceFile, source?.sourceKind),
      };
    }
  }

  const fallbackBytes = nonNegativeInt(source?.watermarkFileSize ?? 0);
  if (fallbackBytes > 0) {
    return {
      bytes: fallbackBytes,
      storageKind: inferStorageKindFromSource(sourceFile, source?.sourceKind),
    };
  }

  return { bytes: 0, storageKind: 'unknown' };
}
