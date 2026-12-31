import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginRuntimeRoot } from '@ai-pier/core/plugin';
import type { ParsedFileResult } from '../parsers/claude.ts';
import type { ScanWatermark, UsageStoreLike } from '../store-types.ts';

export async function collectJsonlFiles(
  dir: string,
  maxDepth: number,
  out: string[],
  counter: { dirWalkCount: number },
  depth = 0,
): Promise<void> {
  if (depth > maxDepth || !existsSync(dir)) return;
  counter.dirWalkCount += 1;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      console.warn(
        'pier.usage.readdir_failed',
        code ?? (error instanceof Error ? error.name : 'unknown'),
      );
    }
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, maxDepth, out, counter, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}

export async function discoverAgyFiles(
  rootDir: string,
  counter: { dirWalkCount: number },
): Promise<Array<{ convId: string; filePath: string }>> {
  const brainDir = join(rootDir, 'brain');
  if (!existsSync(brainDir)) return [];
  counter.dirWalkCount += 1;
  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      console.warn(
        'pier.usage.readdir_failed',
        code ?? (error instanceof Error ? error.name : 'unknown'),
      );
    }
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

export async function processUsageFileIncremental(input: {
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
}): Promise<{
  updated: boolean;
  callsUpserted: number;
  failed: boolean;
  statCount: number;
  parsedBytes: number;
}> {
  if (input.isAborted?.()) {
    return { updated: false, callsUpserted: 0, failed: false, statCount: 0, parsedBytes: 0 };
  }
  let st;
  try {
    st = await stat(input.filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { updated: false, callsUpserted: 0, failed: false, statCount: 1, parsedBytes: 0 };
    }
    input.onError?.(err);
    return { updated: false, callsUpserted: 0, failed: true, statCount: 1, parsedBytes: 0 };
  }
  if (input.isAborted?.()) {
    return { updated: false, callsUpserted: 0, failed: false, statCount: 1, parsedBytes: 0 };
  }
  const wm = await input.store.getWatermark(input.filePath);
  if (input.isAborted?.()) {
    return { updated: false, callsUpserted: 0, failed: false, statCount: 1, parsedBytes: 0 };
  }
  if (
    !input.full &&
    wm &&
    wm.inode === String(st.ino) &&
    wm.byteOffset === st.size &&
    wm.mtimeMs === Math.floor(st.mtimeMs)
  ) {
    return { updated: false, callsUpserted: 0, failed: false, statCount: 1, parsedBytes: 0 };
  }

  let result: ParsedFileResult;
  try {
    result = await input.parse(wm, Boolean(input.full));
  } catch (err) {
    input.onError?.(err);
    return { updated: false, callsUpserted: 0, failed: true, statCount: 1, parsedBytes: 0 };
  }
  if (input.isAborted?.()) {
    return { updated: false, callsUpserted: 0, failed: false, statCount: 1, parsedBytes: 0 };
  }
  const parsedBytes =
    input.full || result.truncated || !wm
      ? st.size
      : Math.max(0, result.nextWatermark.byteOffset - wm.byteOffset);

  if ((result.parseErrors ?? 0) > 0) {
    input.onError?.(
      new Error(`Corrupt JSONL record(s) detected (${result.parseErrors}) in ${input.filePath}`),
    );
    return { updated: false, callsUpserted: 0, failed: true, statCount: 1, parsedBytes };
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
    input.onError?.(
      new Error(
        `Oversized JSONL line(s) skipped (${result.skippedOversizedLines}) during full replace of ${input.filePath}`,
      ),
    );
    return { updated: false, callsUpserted: 0, failed: true, statCount: 1, parsedBytes };
  }

  if (input.store.commitFileScan) {
    const committed = await input.store.commitFileScan({
      filePath: input.filePath,
      watermark,
      calls: result.calls,
      replaceAllForFile,
      purgeSourceKind: result.purgeSourceKind,
    });
    return {
      updated: true,
      callsUpserted: committed.callsUpserted,
      failed: false,
      statCount: 1,
      parsedBytes,
    };
  }

  if (replaceAllForFile) {
    await input.store.deleteCallsBySourceFile(input.filePath);
  } else if (result.purgeSourceKind) {
    await input.store.deleteCallsBySourceFile(input.filePath, result.purgeSourceKind);
  }

  const callsUpserted = await input.store.upsertCalls(result.calls);
  await input.store.saveWatermark(watermark);
  return { updated: true, callsUpserted, failed: false, statCount: 1, parsedBytes };
}
