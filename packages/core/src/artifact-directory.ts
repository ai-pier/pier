import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import {
  artifactLimits,
  PierError,
  type SessionArtifactDirectoryEntry,
  type SessionDirectoryArtifact,
} from './index.ts';

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const directoryNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function toPlatformPath(targetPath: string): string {
  if (windowsDrivePattern.test(targetPath)) {
    return process.platform === 'win32' ? normalize(targetPath) : targetPath.replace(/\\/g, '/');
  }
  return normalize(targetPath);
}

export function isRootArtifactPath(targetPath: string): boolean {
  const normalized = toPlatformPath(targetPath);
  return normalized === '/' || /^[A-Za-z]:[\\/]?$/.test(normalized);
}

/**
 * Strict containment check using `path.relative` (never string `startsWith`),
 * preventing prefix collisions like `/tmp/repo` vs `/tmp/repo-secret`.
 */
export function isPathWithinDirectory(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return (
    rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith('../') && !rel.startsWith('..\\')
  );
}

export function findContainingAllowedDirs(
  candidatePath: string,
  allowedDirRealPaths: ReadonlySet<string>,
): string[] {
  const matches: string[] = [];
  for (const dir of allowedDirRealPaths) {
    if (isPathWithinDirectory(dir, candidatePath)) {
      matches.push(dir);
    }
  }
  return matches;
}

/**
 * Verify that `targetPath` and every intermediate segment descending from `baseDir`
 * do not match sensitive artifact rules (e.g. `.env*`, `.git/config`, keys/credentials).
 */
export function hasSensitiveSegmentUnder(
  baseDir: string,
  targetPath: string,
  isSensitive: (filePath: string) => boolean,
): boolean {
  if (isSensitive(targetPath)) return true;
  const rel = relative(baseDir, targetPath);
  if (!rel) return false;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = baseDir;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (isSensitive(cursor)) return true;
  }
  return false;
}

export function isAllowedInDirectorySandbox(
  candidatePath: string,
  allowedDirRealPaths: ReadonlySet<string>,
  isSensitive: (filePath: string) => boolean,
): boolean {
  if (isRootArtifactPath(candidatePath) || isSensitive(candidatePath)) return false;
  const containing = findContainingAllowedDirs(candidatePath, allowedDirRealPaths);
  if (containing.length === 0) return false;
  return containing.some((dir) => !hasSensitiveSegmentUnder(dir, candidatePath, isSensitive));
}

function compareDirectoryEntries(
  a: { name: string; kind: 'directory' | 'file' },
  b: { name: string; kind: 'directory' | 'file' },
): number {
  if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
  const cmp = directoryNameCollator.compare(a.name, b.name);
  if (cmp !== 0) return cmp;
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

interface PendingDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  size?: number;
  updatedAt?: string;
  needsStat: boolean;
}

export async function readDirectoryArtifact(
  targetRealPath: string,
  allowedDirRealPaths: ReadonlySet<string>,
  isSensitive: (filePath: string) => boolean,
): Promise<SessionDirectoryArtifact> {
  let targetInfo;
  try {
    targetInfo = await lstat(targetRealPath);
  } catch {
    throw new PierError('artifact_unavailable', '无法读取目标产物目录。', 404);
  }
  if (!targetInfo.isDirectory()) {
    throw new PierError('artifact_not_regular_file', '仅支持预览常规文件或目录。', 403);
  }

  let dirents;
  try {
    dirents = await readdir(targetRealPath, { withFileTypes: true });
  } catch {
    throw new PierError('artifact_unavailable', '无法读取目标产物目录。', 404);
  }

  const candidates: PendingDirectoryEntry[] = [];
  for (const dirent of dirents) {
    const entryPath = join(targetRealPath, dirent.name);
    if (isSensitive(entryPath)) continue;

    if (dirent.isDirectory()) {
      candidates.push({ name: dirent.name, path: entryPath, kind: 'directory', needsStat: true });
    } else if (dirent.isFile()) {
      candidates.push({ name: dirent.name, path: entryPath, kind: 'file', needsStat: true });
    } else if (dirent.isSymbolicLink()) {
      try {
        const resolved = await realpath(entryPath);
        if (!isAllowedInDirectorySandbox(resolved, allowedDirRealPaths, isSensitive)) continue;
        const resolvedInfo = await stat(resolved);
        if (resolvedInfo.isDirectory()) {
          candidates.push({
            name: dirent.name,
            path: resolved,
            kind: 'directory',
            updatedAt: resolvedInfo.mtime.toISOString(),
            needsStat: false,
          });
        } else if (resolvedInfo.isFile()) {
          candidates.push({
            name: dirent.name,
            path: resolved,
            kind: 'file',
            size: resolvedInfo.size,
            updatedAt: resolvedInfo.mtime.toISOString(),
            needsStat: false,
          });
        }
      } catch {
        /* Skip broken, dangling, or unreadable symlinks without exposing them. */
      }
    }
    /* Skip FIFOs, sockets, character/block devices, and unknown dirent types. */
  }

  candidates.sort(compareDirectoryEntries);
  const rawTotal = candidates.length;
  const wasCapped = rawTotal > artifactLimits.directoryEntries;
  const visible = wasCapped ? candidates.slice(0, artifactLimits.directoryEntries) : candidates;

  const entries: SessionArtifactDirectoryEntry[] = [];
  let dropped = 0;
  for (const item of visible) {
    if (!item.needsStat) {
      entries.push({
        name: item.name,
        path: item.path,
        kind: item.kind,
        ...(item.size !== undefined && { size: item.size }),
        ...(item.updatedAt !== undefined && { updatedAt: item.updatedAt }),
      });
      continue;
    }
    try {
      const info = await lstat(item.path);
      if (item.kind === 'directory' && info.isDirectory()) {
        entries.push({
          name: item.name,
          path: item.path,
          kind: 'directory',
          updatedAt: info.mtime.toISOString(),
        });
      } else if (item.kind === 'file' && info.isFile()) {
        entries.push({
          name: item.name,
          path: item.path,
          kind: 'file',
          size: info.size,
          updatedAt: info.mtime.toISOString(),
        });
      } else {
        dropped += 1;
      }
    } catch {
      /* Skip entries that disappeared concurrently. */
      dropped += 1;
    }
  }

  const totalCount = wasCapped ? Math.max(entries.length, rawTotal - dropped) : entries.length;
  const truncated = totalCount > entries.length;

  const parentDir = dirname(targetRealPath);
  const parentPath =
    parentDir !== targetRealPath &&
    isAllowedInDirectorySandbox(parentDir, allowedDirRealPaths, isSensitive)
      ? parentDir
      : undefined;

  return {
    path: targetRealPath,
    name: basename(targetRealPath),
    kind: 'directory',
    entries,
    totalCount,
    truncated,
    ...(parentPath && { parentPath }),
  };
}
