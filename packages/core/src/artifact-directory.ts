import type { Dir, Stats } from 'node:fs';
import { lstat, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import {
  artifactLimits,
  isBroadStaticDirectoryPath,
  isRootArtifactPath,
  PierError,
  type SessionArtifactDirectoryEntry,
  type SessionDirectoryArtifact,
} from './index.ts';

const windowsDrivePattern = /^[A-Za-z]:[\\/]/;
const directoryNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

function toCanonicalComparePath(targetPath: string): string {
  let result = windowsDrivePattern.test(targetPath)
    ? process.platform === 'win32'
      ? normalize(targetPath)
      : targetPath.replace(/\\/g, '/')
    : normalize(targetPath);
  while (
    result.length > 1 &&
    (result.endsWith('/') || result.endsWith('\\')) &&
    !/^[A-Za-z]:[\\/]$/.test(result)
  ) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * Resolve the dynamic set of overly broad top-level directories (including `os.homedir()` and its
 * realpath) that must never become browsable directory sandbox roots.
 */
export async function resolveBroadDirectorySet(): Promise<ReadonlySet<string>> {
  const blocked = new Set<string>();
  const home = homedir();
  if (home) {
    blocked.add(toCanonicalComparePath(home));
    try {
      blocked.add(toCanonicalComparePath(await realpath(home)));
    } catch {
      /* Ignore unreadable homedir realpath in isolated test environments. */
    }
  }
  return blocked;
}

export function isBroadTopLevelDirectory(
  targetPath: string,
  broadDirs: ReadonlySet<string>,
): boolean {
  if (isBroadStaticDirectoryPath(targetPath)) return true;
  const canonical = toCanonicalComparePath(targetPath);
  if (broadDirs.has(canonical)) return true;
  if (process.platform === 'win32') {
    const lower = canonical.toLowerCase();
    for (const dir of broadDirs) {
      if (dir.toLowerCase() === lower) return true;
    }
  }
  return false;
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

function sameInode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function openVerifiedDirectoryStream(
  targetRealPath: string,
  dirHandle?: FileHandle,
  dirStat?: Stats,
): Promise<Dir> {
  // On Linux, `/proc/self/fd/<fd>` opens the exact inode pinned by our `O_NOFOLLOW` FileHandle,
  // completely eliminating any path-based TOCTOU symlink replacement window.
  if (process.platform === 'linux' && dirHandle && dirStat?.isDirectory()) {
    try {
      return await opendir(`/proc/self/fd/${dirHandle.fd}`);
    } catch {
      /* Fall back to pre/post `(dev, ino)` verification if procfs is unavailable. */
    }
  }

  let preStat: Stats;
  try {
    preStat = await lstat(targetRealPath);
  } catch {
    throw new PierError('artifact_unavailable', '无法读取目标产物目录。', 404);
  }
  if (preStat.isSymbolicLink() || !preStat.isDirectory()) {
    throw new PierError('artifact_not_regular_file', '仅支持预览常规文件或目录。', 403);
  }
  if (dirStat && !sameInode(preStat, dirStat)) {
    throw new PierError('artifact_not_regular_file', '目录状态发生变更，已中止读取。', 403);
  }

  let dir: Dir;
  try {
    dir = await opendir(targetRealPath);
  } catch {
    throw new PierError('artifact_unavailable', '无法读取目标产物目录。', 404);
  }

  try {
    const postStat = await lstat(targetRealPath);
    if (
      postStat.isSymbolicLink() ||
      !postStat.isDirectory() ||
      !sameInode(preStat, postStat) ||
      (dirStat && !sameInode(postStat, dirStat))
    ) {
      await dir.close();
      throw new PierError('artifact_not_regular_file', '目录状态发生变更，已中止读取。', 403);
    }
  } catch (error) {
    await dir.close().catch(() => {});
    if (error instanceof PierError) throw error;
    throw new PierError('artifact_unavailable', '无法读取目标产物目录。', 404);
  }

  return dir;
}

interface PendingDirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
  size?: number;
  updatedAt?: string;
  needsStat: boolean;
}

export async function readDirectoryArtifact(options: {
  targetRealPath: string;
  allowedDirRealPaths: ReadonlySet<string>;
  broadDirs: ReadonlySet<string>;
  isSensitive: (filePath: string) => boolean;
  dirHandle?: FileHandle;
  dirStat?: Stats;
}): Promise<SessionDirectoryArtifact> {
  const { targetRealPath, allowedDirRealPaths, broadDirs, isSensitive, dirHandle, dirStat } =
    options;

  if (isBroadTopLevelDirectory(targetRealPath, broadDirs)) {
    throw new PierError(
      'artifact_forbidden',
      '禁止直接浏览系统顶层或用户主目录，请引用具体的项目子目录或文件。',
      403,
    );
  }

  const dir = await openVerifiedDirectoryStream(targetRealPath, dirHandle, dirStat);
  const candidates: PendingDirectoryEntry[] = [];
  let scannedCount = 0;
  let symlinkResolvedCount = 0;
  let scanLimitReached = false;
  let symlinkLimitReached = false;

  try {
    while (true) {
      const dirent = await dir.read();
      if (!dirent) break;
      scannedCount += 1;
      if (scannedCount > artifactLimits.directoryScanLimit) {
        scanLimitReached = true;
        break;
      }

      const entryPath = join(targetRealPath, dirent.name);
      if (isSensitive(entryPath)) continue;

      if (dirent.isDirectory()) {
        candidates.push({ name: dirent.name, path: entryPath, kind: 'directory', needsStat: true });
      } else if (dirent.isFile()) {
        candidates.push({ name: dirent.name, path: entryPath, kind: 'file', needsStat: true });
      } else if (dirent.isSymbolicLink()) {
        if (symlinkResolvedCount >= artifactLimits.directorySymlinkResolveLimit) {
          symlinkLimitReached = true;
          continue;
        }
        symlinkResolvedCount += 1;
        try {
          const resolved = await realpath(entryPath);
          if (!isAllowedInDirectorySandbox(resolved, allowedDirRealPaths, isSensitive)) continue;
          const resolvedInfo = await lstat(resolved);
          if (resolvedInfo.isSymbolicLink()) continue;
          if (resolvedInfo.isDirectory()) {
            if (isBroadTopLevelDirectory(resolved, broadDirs)) continue;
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
          /* Skip broken, circular (ELOOP), or unreadable symlinks without exposing them. */
        }
      }
      /* Skip FIFOs, sockets, character/block devices, and unknown dirent types. */
    }
  } finally {
    await dir.close().catch(() => {});
  }

  candidates.sort(compareDirectoryEntries);
  const rawTotal = candidates.length;
  const entryCapReached = rawTotal > artifactLimits.directoryEntries;
  const visible = entryCapReached
    ? candidates.slice(0, artifactLimits.directoryEntries)
    : candidates;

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
      if (info.isSymbolicLink()) {
        dropped += 1;
        continue;
      }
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

  const budgetTruncated = scanLimitReached || symlinkLimitReached;
  const baseTotal = entryCapReached ? Math.max(entries.length, rawTotal - dropped) : entries.length;
  const totalCount = budgetTruncated ? Math.max(baseTotal, entries.length + 1) : baseTotal;
  const truncated = totalCount > entries.length;

  const parentDir = dirname(targetRealPath);
  const parentPath =
    parentDir !== targetRealPath &&
    !isBroadTopLevelDirectory(parentDir, broadDirs) &&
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
