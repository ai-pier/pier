import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile as fsReadFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import {
  countLines,
  detectLanguage,
  detectTextMime,
  filesLimits,
  knownBinaryMime,
  type FileSearchMatch,
  type FileSearchMode,
  type FileTreeEntry,
  type NodeListDirParams,
  type NodeListDirResult,
  type NodeReadFileParams,
  type NodeReadFileResult,
  type NodeSearchFilesParams,
  type NodeSearchFilesResult,
  type NodeStatParams,
  type NodeStatResult,
  type NodeWriteFileParams,
  type NodeWriteFileResult,
} from './model.ts';

export interface FsExecutorOptions {
  maxReadBytes?: number;
  allowedRoots?: readonly string[];
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

const defaultSearchSkipDirs = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.svelte-kit',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

export function isPathInside(target: string, root: string): boolean {
  const rel = relative(root, target);
  if (rel === '') return true;
  return (
    rel !== '..' &&
    !rel.startsWith('..' + sep) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function toPosixRelative(root: string, target: string): string {
  const rel = relative(root, target);
  if (!rel || rel === '.') return '';
  return sep === '/' ? rel : rel.split(sep).join('/');
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function trimTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  // Inspect up to the last 3 bytes to drop an incomplete multi-byte UTF-8 sequence split at probe boundary.
  const inspect = Math.min(3, buf.length);
  for (let back = 1; back <= inspect; back++) {
    const idx = buf.length - back;
    const byte = buf[idx];
    if ((byte & 0x80) === 0) {
      return buf;
    }
    if ((byte & 0xc0) === 0xc0) {
      let expectedLen = 0;
      if ((byte & 0xe0) === 0xc0) expectedLen = 2;
      else if ((byte & 0xf0) === 0xe0) expectedLen = 3;
      else if ((byte & 0xf8) === 0xf0) expectedLen = 4;
      if (expectedLen > back) {
        return buf.subarray(0, idx);
      }
      return buf;
    }
  }
  return buf;
}

export function isBinaryBuffer(buf: Buffer, totalSize = buf.length): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0x00)) return true;

  const sample = totalSize > buf.length ? trimTrailingIncompleteUtf8(buf) : buf;
  if (sample.length === 0) return false;

  try {
    utf8FatalDecoder.decode(sample);
  } catch {
    return true;
  }

  let suspiciousControls = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspiciousControls++;
    }
  }
  return suspiciousControls / sample.length > 0.1;
}

async function readProbeSlice(filePath: string, size: number): Promise<Buffer> {
  const length = Math.min(size, filesLimits.binaryProbeBytes);
  if (length <= 0) return Buffer.alloc(0);
  const handle = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function resolveRootDirectory(
  rawRoot: unknown,
  allowedRoots?: readonly string[],
): Promise<{ rawResolved: string; realRoot: string }> {
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) {
    throw new PierError('invalid_path', '工作区根目录无效。', 400);
  }
  const rawResolved = resolve(rawRoot.trim());
  let realRoot: string;
  try {
    realRoot = await realpath(rawResolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      throw new PierError('path_access_denied', '无权访问目标工作区根目录。', 403);
    }
    throw new PierError('root_not_found', `工作区根目录不存在：${rawRoot}`, 404);
  }
  const rootStats = await stat(realRoot).catch(() => undefined);
  if (!rootStats || !rootStats.isDirectory()) {
    throw new PierError('invalid_root', `目标根目录不是合法目录：${rawRoot}`, 400);
  }
  if (allowedRoots?.length) {
    let permitted = false;
    for (const allowed of allowedRoots) {
      try {
        const realAllowed = await realpath(allowed);
        if (isPathInside(realRoot, realAllowed)) {
          permitted = true;
          break;
        }
      } catch {
        /* ignore non-existent configured root */
      }
    }
    if (!permitted) {
      throw new PierError('path_outside_root', '目标根目录不在允许访问的目录范围内。', 403);
    }
  }
  return { rawResolved, realRoot };
}

function buildLexicalCandidate(
  realRoot: string,
  rawResolvedRoot: string,
  rawRelPath: unknown,
): string {
  if (rawRelPath === undefined || rawRelPath === null || rawRelPath === '') {
    return realRoot;
  }
  if (typeof rawRelPath !== 'string' || rawRelPath.includes('\0')) {
    throw new PierError('invalid_path', '文件路径无效。', 400);
  }
  if (rawRelPath.length > filesLimits.maxPathChars) {
    throw new PierError('invalid_path', '文件路径过长。', 400);
  }
  if (rawRelPath === '.' || rawRelPath === './') {
    return realRoot;
  }

  let candidate: string;
  if (isAbsolute(rawRelPath)) {
    const normalizedAbs = resolve(rawRelPath);
    if (isPathInside(normalizedAbs, realRoot)) {
      candidate = normalizedAbs;
    } else if (isPathInside(normalizedAbs, rawResolvedRoot)) {
      candidate = resolve(realRoot, relative(rawResolvedRoot, normalizedAbs));
    } else {
      throw new PierError('path_outside_root', '目标路径超出允许的工作区根目录范围。', 403);
    }
  } else {
    candidate = resolve(realRoot, rawRelPath);
  }

  if (!isPathInside(candidate, realRoot)) {
    throw new PierError('path_outside_root', '目标路径超出允许的工作区根目录范围。', 403);
  }
  return candidate;
}

async function verifyIntermediateSymlinks(realRoot: string, candidate: string): Promise<void> {
  const rel = relative(realRoot, candidate);
  if (!rel || rel === '.') return;
  const segments = rel.split(sep).filter(Boolean);
  let cursor = realRoot;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    let lst;
    try {
      lst = await lstat(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return;
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      try {
        const canonical = await realpath(cursor);
        if (!isPathInside(canonical, realRoot)) {
          throw new PierError(
            'path_outside_root',
            '符号链接指向工作区根目录之外，已拒绝访问。',
            403,
          );
        }
      } catch (err) {
        if (err instanceof PierError) throw err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
          let linkTarget: string | undefined;
          try {
            linkTarget = await readlink(cursor);
          } catch {
            linkTarget = undefined;
          }
          if (linkTarget !== undefined) {
            const resolvedLink = resolve(dirname(cursor), linkTarget);
            if (!isPathInside(resolvedLink, realRoot)) {
              throw new PierError(
                'path_outside_root',
                '悬空符号链接指向工作区根目录之外，已拒绝访问。',
                403,
              );
            }
          }
          return;
        }
        throw err;
      }
    }
  }
}

async function resolveExistingConfinedPath(
  rawRoot: unknown,
  rawRelPath: unknown,
  allowedRoots?: readonly string[],
): Promise<{
  realRoot: string;
  candidate: string;
  realTarget: string;
  relPath: string;
  isSymlink: boolean;
}> {
  const { rawResolved, realRoot } = await resolveRootDirectory(rawRoot, allowedRoots);
  const candidate = buildLexicalCandidate(realRoot, rawResolved, rawRelPath);
  await verifyIntermediateSymlinks(realRoot, candidate);

  let lst;
  try {
    lst = await lstat(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PierError('file_not_found', `文件或目录不存在：${String(rawRelPath ?? '')}`, 404);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new PierError('path_access_denied', '无权访问目标路径。', 403);
    }
    throw err;
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PierError('file_not_found', `目标路径不存在：${String(rawRelPath ?? '')}`, 404);
    }
    if (code === 'ELOOP') {
      throw new PierError('invalid_path', '检测到循环符号链接，无法读取目标路径。', 400);
    }
    throw err;
  }

  if (!isPathInside(realTarget, realRoot)) {
    throw new PierError('path_outside_root', '目标路径真实位置超出工作区根目录范围。', 403);
  }

  return {
    realRoot,
    candidate,
    realTarget,
    relPath: toPosixRelative(realRoot, candidate),
    isSymlink: lst.isSymbolicLink(),
  };
}

function sortTreeEntries(entries: FileTreeEntry[]): FileTreeEntry[] {
  return entries.sort((a, b) => {
    const aDir = a.kind === 'directory' ? 0 : 1;
    const bDir = b.kind === 'directory' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function buildBinaryPreviewHint(name: string, mimeType: string, size: number): string {
  const kb = size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KiB`;
  return `Binary file (${mimeType}, ${kb}) cannot be opened in the text editor: ${name}`;
}

export class SafeFsExecutor {
  private readonly defaultMaxReadBytes: number;
  private readonly allowedRoots?: readonly string[];

  constructor(options: FsExecutorOptions = {}) {
    this.defaultMaxReadBytes = clampInt(
      options.maxReadBytes,
      filesLimits.defaultMaxReadBytes,
      1024,
      filesLimits.maxConfigurableReadBytes,
    );
    this.allowedRoots = options.allowedRoots;
  }

  private effectiveMaxBytes(requested?: number): number {
    if (requested === undefined) return this.defaultMaxReadBytes;
    return Math.min(
      this.defaultMaxReadBytes,
      clampInt(requested, this.defaultMaxReadBytes, 1024, filesLimits.maxConfigurableReadBytes),
    );
  }

  async listDir(params: NodeListDirParams, signal?: AbortSignal): Promise<NodeListDirResult> {
    const resolved = await resolveExistingConfinedPath(params.root, params.path, this.allowedRoots);
    const dirStats = await stat(resolved.realTarget);
    if (!dirStats.isDirectory()) {
      throw new PierError('not_a_directory', `目标路径不是目录：${resolved.relPath || '.'}`, 400);
    }

    const depth = clampInt(params.depth, filesLimits.defaultTreeDepth, 1, filesLimits.maxTreeDepth);
    const maxEntries = clampInt(
      params.maxEntries,
      filesLimits.defaultMaxEntries,
      1,
      filesLimits.maxEntriesCeiling,
    );

    const visitedDirs = new Set<string>([resolved.realTarget]);

    const readLevel = async (
      logicalDir: string,
      realDir: string,
      remainingDepth: number,
    ): Promise<{ entries: FileTreeEntry[]; truncated: boolean }> => {
      if (signal?.aborted) {
        throw new PierError('aborted', '目录读取已取消。', 499);
      }
      let dirents;
      try {
        dirents = await readdir(realDir, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EACCES' || code === 'EPERM') {
          throw new PierError('path_access_denied', '无权读取目录内容。', 403);
        }
        throw err;
      }

      const items: FileTreeEntry[] = [];
      let truncated = false;
      for (const dirent of dirents) {
        if (signal?.aborted) {
          throw new PierError('aborted', '目录读取已取消。', 499);
        }
        const entryLogicalPath = join(logicalDir, dirent.name);
        const entryRelPath = toPosixRelative(resolved.realRoot, entryLogicalPath);
        const isSymlink = dirent.isSymbolicLink();

        if (isSymlink) {
          let targetReal: string | undefined;
          let targetStat;
          try {
            targetReal = await realpath(entryLogicalPath);
            if (!isPathInside(targetReal, resolved.realRoot)) {
              const lst = await lstat(entryLogicalPath).catch(() => undefined);
              items.push({
                name: dirent.name,
                relPath: entryRelPath,
                absolutePath: entryLogicalPath,
                kind: 'symlink',
                size: lst?.size ?? 0,
                mtimeMs: lst?.mtimeMs ?? 0,
                isSymlink: true,
                escaped: true,
              });
              continue;
            }
            targetStat = await stat(targetReal);
          } catch {
            // Dangling or unreadable symlink: inspect raw link target to flag outside escapes.
            let escaped = false;
            try {
              const rawTarget = await readlink(entryLogicalPath);
              const resolvedTarget = resolve(dirname(entryLogicalPath), rawTarget);
              escaped = !isPathInside(resolvedTarget, resolved.realRoot);
            } catch {
              escaped = true;
            }
            const lst = await lstat(entryLogicalPath).catch(() => undefined);
            items.push({
              name: dirent.name,
              relPath: entryRelPath,
              absolutePath: entryLogicalPath,
              kind: 'symlink',
              size: lst?.size ?? 0,
              mtimeMs: lst?.mtimeMs ?? 0,
              isSymlink: true,
              ...(escaped && { escaped: true }),
            });
            continue;
          }

          if (targetStat.isDirectory()) {
            const entry: FileTreeEntry = {
              name: dirent.name,
              relPath: entryRelPath,
              absolutePath: targetReal,
              kind: 'directory',
              size: targetStat.size,
              mtimeMs: targetStat.mtimeMs,
              isSymlink: true,
            };
            if (remainingDepth > 1 && !visitedDirs.has(targetReal)) {
              visitedDirs.add(targetReal);
              const sub = await readLevel(entryLogicalPath, targetReal, remainingDepth - 1);
              entry.children = sub.entries;
              if (sub.truncated) entry.truncated = true;
            }
            items.push(entry);
          } else {
            items.push({
              name: dirent.name,
              relPath: entryRelPath,
              absolutePath: targetReal,
              kind: 'file',
              size: targetStat.size,
              mtimeMs: targetStat.mtimeMs,
              isSymlink: true,
            });
          }
          continue;
        }

        const entryRealPath = join(realDir, dirent.name);
        let entryStat;
        try {
          entryStat = await lstat(entryRealPath);
        } catch {
          continue;
        }

        if (entryStat.isDirectory()) {
          const entry: FileTreeEntry = {
            name: dirent.name,
            relPath: entryRelPath,
            absolutePath: entryRealPath,
            kind: 'directory',
            size: entryStat.size,
            mtimeMs: entryStat.mtimeMs,
            isSymlink: false,
          };
          if (remainingDepth > 1 && !visitedDirs.has(entryRealPath)) {
            visitedDirs.add(entryRealPath);
            const sub = await readLevel(entryLogicalPath, entryRealPath, remainingDepth - 1);
            entry.children = sub.entries;
            if (sub.truncated) entry.truncated = true;
          }
          items.push(entry);
        } else if (entryStat.isFile()) {
          items.push({
            name: dirent.name,
            relPath: entryRelPath,
            absolutePath: entryRealPath,
            kind: 'file',
            size: entryStat.size,
            mtimeMs: entryStat.mtimeMs,
            isSymlink: false,
          });
        }
      }

      const sorted = sortTreeEntries(items);
      if (sorted.length > maxEntries) {
        truncated = true;
        return { entries: sorted.slice(0, maxEntries), truncated };
      }
      return { entries: sorted, truncated };
    };

    const listing = await readLevel(resolved.candidate, resolved.realTarget, depth);
    return {
      root: resolved.realRoot,
      path: resolved.relPath,
      absolutePath: resolved.realTarget,
      entries: listing.entries,
      truncated: listing.truncated,
    };
  }

  async stat(params: NodeStatParams): Promise<NodeStatResult> {
    const resolved = await resolveExistingConfinedPath(params.root, params.path, this.allowedRoots);
    const maxBytes = this.effectiveMaxBytes(params.maxBytes);
    const stats = await stat(resolved.realTarget);
    const name = basename(resolved.realTarget);
    const kind = stats.isDirectory() ? 'directory' : 'file';
    const base: NodeStatResult = {
      root: resolved.realRoot,
      relPath: resolved.relPath,
      absolutePath: resolved.realTarget,
      name,
      kind,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      updatedAt: new Date(stats.mtimeMs).toISOString(),
      isSymlink: resolved.isSymlink,
    };

    if (kind === 'file') {
      const tooLarge = stats.size > maxBytes;
      const extBinaryMime = stats.size > 0 ? knownBinaryMime(name) : undefined;
      let isBinary = Boolean(extBinaryMime);
      if (!isBinary && !tooLarge && stats.size > 0) {
        const probe = await readProbeSlice(resolved.realTarget, stats.size);
        isBinary = isBinaryBuffer(probe, stats.size);
      }
      base.tooLarge = tooLarge;
      base.isBinary = isBinary;
      base.mimeType = isBinary
        ? (extBinaryMime ?? 'application/octet-stream')
        : detectTextMime(name);
      base.language = isBinary ? 'binary' : detectLanguage(name);
    }

    return base;
  }

  async readFile(params: NodeReadFileParams): Promise<NodeReadFileResult> {
    if (typeof params.path !== 'string' || !params.path.trim()) {
      throw new PierError('invalid_path', '读取文件必须提供有效相对路径。', 400);
    }
    const resolved = await resolveExistingConfinedPath(params.root, params.path, this.allowedRoots);
    const maxBytes = this.effectiveMaxBytes(params.maxBytes);
    const stats = await stat(resolved.realTarget);
    if (stats.isDirectory()) {
      throw new PierError(
        'is_directory',
        `目标路径是目录，无法按文件读取：${resolved.relPath}`,
        400,
      );
    }
    if (!stats.isFile()) {
      throw new PierError('unsupported_file_type', '仅支持读取常规文件。', 400);
    }
    if (stats.size > maxBytes) {
      throw new PierError(
        'file_too_large',
        `文件大小（${stats.size} 字节）超过单次读取上限（${maxBytes} 字节）。`,
        413,
      );
    }

    const name = basename(resolved.realTarget);
    const extBinaryMime = stats.size > 0 ? knownBinaryMime(name) : undefined;
    if (extBinaryMime) {
      return {
        root: resolved.realRoot,
        relPath: resolved.relPath,
        absolutePath: resolved.realTarget,
        name,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        updatedAt: new Date(stats.mtimeMs).toISOString(),
        isBinary: true,
        editable: false,
        mimeType: extBinaryMime,
        language: 'binary',
        content: null,
        lineCount: 0,
        previewHint: buildBinaryPreviewHint(name, extBinaryMime, stats.size),
      };
    }

    const probe = await readProbeSlice(resolved.realTarget, stats.size);
    if (isBinaryBuffer(probe, stats.size)) {
      const mimeType = 'application/octet-stream';
      return {
        root: resolved.realRoot,
        relPath: resolved.relPath,
        absolutePath: resolved.realTarget,
        name,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        updatedAt: new Date(stats.mtimeMs).toISOString(),
        isBinary: true,
        editable: false,
        mimeType,
        language: 'binary',
        content: null,
        lineCount: 0,
        previewHint: buildBinaryPreviewHint(name, mimeType, stats.size),
      };
    }

    const rawBuffer = stats.size <= probe.length ? probe : await fsReadFile(resolved.realTarget);
    // Re-check full buffer for NUL bytes or invalid UTF-8 beyond the initial 8 KiB probe.
    if (rawBuffer.length > probe.length && isBinaryBuffer(rawBuffer, rawBuffer.length)) {
      const mimeType = 'application/octet-stream';
      return {
        root: resolved.realRoot,
        relPath: resolved.relPath,
        absolutePath: resolved.realTarget,
        name,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        updatedAt: new Date(stats.mtimeMs).toISOString(),
        isBinary: true,
        editable: false,
        mimeType,
        language: 'binary',
        content: null,
        lineCount: 0,
        previewHint: buildBinaryPreviewHint(name, mimeType, stats.size),
      };
    }

    const content = rawBuffer.toString('utf8');
    return {
      root: resolved.realRoot,
      relPath: resolved.relPath,
      absolutePath: resolved.realTarget,
      name,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      updatedAt: new Date(stats.mtimeMs).toISOString(),
      isBinary: false,
      editable: true,
      mimeType: detectTextMime(name),
      language: detectLanguage(name),
      content,
      lineCount: countLines(content),
    };
  }

  async writeFile(params: NodeWriteFileParams): Promise<NodeWriteFileResult> {
    if (typeof params.path !== 'string' || !params.path.trim()) {
      throw new PierError('invalid_path', '写入文件必须提供有效相对路径。', 400);
    }
    if (typeof params.content !== 'string') {
      throw new PierError('invalid_request', '文件内容必须是字符串。', 400);
    }
    if (params.content.includes('\0')) {
      throw new PierError('binary_file', '禁止通过文本编辑接口写入包含空字节的二进制数据。', 415);
    }

    const maxBytes = this.effectiveMaxBytes(params.maxBytes);
    const contentBuf = Buffer.from(params.content, 'utf8');
    if (contentBuf.byteLength > maxBytes) {
      throw new PierError(
        'file_too_large',
        `写入内容大小（${contentBuf.byteLength} 字节）超过单次上限（${maxBytes} 字节）。`,
        413,
      );
    }

    const { rawResolved, realRoot } = await resolveRootDirectory(params.root, this.allowedRoots);
    const candidate = buildLexicalCandidate(realRoot, rawResolved, params.path);
    if (candidate === realRoot) {
      throw new PierError('is_directory', '不能直接覆盖工作区根目录。', 400);
    }
    await verifyIntermediateSymlinks(realRoot, candidate);

    const parentDir = dirname(candidate);
    let realParent: string;
    try {
      realParent = await realpath(parentDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && params.createParents === true) {
        // Verify nearest existing ancestor stays inside realRoot before creating directories.
        let ancestor = parentDir;
        while (ancestor !== realRoot && ancestor !== dirname(ancestor)) {
          try {
            const realAncestor = await realpath(ancestor);
            if (!isPathInside(realAncestor, realRoot)) {
              throw new PierError('path_outside_root', '父目录位置超出工作区根目录范围。', 403);
            }
            break;
          } catch (ancErr) {
            if (ancErr instanceof PierError) throw ancErr;
            ancestor = dirname(ancestor);
          }
        }
        await mkdir(parentDir, { recursive: true });
        realParent = await realpath(parentDir);
      } else {
        throw new PierError('parent_not_found', '目标文件的父目录不存在。', 404);
      }
    }

    if (!isPathInside(realParent, realRoot)) {
      throw new PierError('path_outside_root', '目标父目录超出允许的工作区根目录范围。', 403);
    }

    const targetName = basename(candidate);
    if (knownBinaryMime(targetName)) {
      throw new PierError('binary_file', `二进制文件类型禁止纯文本编辑：${targetName}`, 415);
    }

    let existingStat;
    let realTarget = join(realParent, targetName);
    let existingLst;
    try {
      existingLst = await lstat(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
    }

    if (existingLst) {
      if (existingLst.isSymbolicLink()) {
        try {
          realTarget = await realpath(candidate);
        } catch {
          throw new PierError('path_outside_root', '目标为悬空符号链接，拒绝覆盖写入。', 403);
        }
        if (!isPathInside(realTarget, realRoot)) {
          throw new PierError(
            'path_outside_root',
            '符号链接指向工作区根目录之外，已拒绝写入。',
            403,
          );
        }
      }
      existingStat = await stat(realTarget);
      if (existingStat.isDirectory()) {
        throw new PierError('is_directory', '目标路径是目录，无法作为文件写入。', 400);
      }
      if (!existingStat.isFile()) {
        throw new PierError('unsupported_file_type', '仅支持编辑常规文件。', 400);
      }
      if (existingStat.size > 0) {
        const probe = await readProbeSlice(realTarget, existingStat.size);
        if (isBinaryBuffer(probe, existingStat.size)) {
          throw new PierError('binary_file', '目标文件为二进制文件，拒绝文本编辑保存。', 415);
        }
      }
      if (
        params.expectedMtimeMs !== undefined &&
        Math.abs(existingStat.mtimeMs - params.expectedMtimeMs) > 0.0005
      ) {
        throw new PierError(
          'conflict',
          '文件已被外部进程修改，检测到并发冲突（409），请刷新后重试。',
          409,
        );
      }
    } else if (params.expectedMtimeMs !== undefined && params.expectedMtimeMs > 0) {
      throw new PierError(
        'conflict',
        '目标文件已被外部删除或移动，检测到并发冲突（409），请刷新后重试。',
        409,
      );
    }

    if (!isPathInside(realTarget, realRoot)) {
      throw new PierError('path_outside_root', '目标写入路径超出允许的工作区根目录范围。', 403);
    }

    const writeDir = dirname(realTarget);
    const tmpPath = join(writeDir, `.pier-files-tmp-${randomUUID()}`);
    try {
      await fsWriteFile(tmpPath, contentBuf, {
        mode: existingStat ? existingStat.mode & 0o777 : 0o644,
      });
      if (existingStat) {
        await chmod(tmpPath, existingStat.mode & 0o777).catch(() => undefined);
      }
      await rename(tmpPath, realTarget);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        throw new PierError(
          'path_access_denied',
          '无权写入目标文件（权限不足或只读文件系统）。',
          403,
        );
      }
      throw err;
    }

    const freshStat = await stat(realTarget);
    return {
      root: realRoot,
      relPath: toPosixRelative(realRoot, candidate),
      absolutePath: realTarget,
      name: basename(realTarget),
      size: freshStat.size,
      mtimeMs: freshStat.mtimeMs,
      updatedAt: new Date(freshStat.mtimeMs).toISOString(),
      lineCount: countLines(params.content),
    };
  }

  async searchFiles(
    params: NodeSearchFilesParams,
    signal?: AbortSignal,
  ): Promise<NodeSearchFilesResult> {
    const rawQuery = typeof params.query === 'string' ? params.query.trim() : '';
    if (!rawQuery) {
      throw new PierError('invalid_request', '搜索关键词不能为空。', 400);
    }
    if (rawQuery.length > filesLimits.maxSearchQueryChars) {
      throw new PierError('invalid_request', '搜索关键词过长。', 400);
    }

    const mode: FileSearchMode =
      params.mode === 'name' || params.mode === 'content' || params.mode === 'all'
        ? params.mode
        : 'all';
    const limit = clampInt(
      params.limit,
      filesLimits.defaultSearchLimit,
      1,
      filesLimits.maxSearchLimit,
    );

    const resolved = await resolveExistingConfinedPath(params.root, params.path, this.allowedRoots);
    const startStats = await stat(resolved.realTarget);
    if (!startStats.isDirectory()) {
      throw new PierError('not_a_directory', '搜索起始路径必须是目录。', 400);
    }

    const needle = rawQuery.toLowerCase();
    const results: FileSearchMatch[] = [];
    const visitedDirs = new Set<string>([resolved.realTarget]);
    let scannedFiles = 0;
    let truncated = false;

    const queue: Array<{ logicalDir: string; realDir: string }> = [
      { logicalDir: resolved.candidate, realDir: resolved.realTarget },
    ];

    while (queue.length > 0 && results.length < limit) {
      if (signal?.aborted) {
        throw new PierError('aborted', '搜索已取消。', 499);
      }
      const current = queue.shift()!;
      let dirents;
      try {
        dirents = await readdir(current.realDir, { withFileTypes: true });
      } catch {
        continue;
      }

      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (signal?.aborted) {
          throw new PierError('aborted', '搜索已取消。', 499);
        }
        if (results.length >= limit) {
          truncated = true;
          break;
        }
        if (scannedFiles >= filesLimits.maxSearchScannedFiles) {
          truncated = true;
          break;
        }

        const entryLogical = join(current.logicalDir, dirent.name);
        const entryRel = toPosixRelative(resolved.realRoot, entryLogical);

        let entryReal = join(current.realDir, dirent.name);
        let entryStat;
        if (dirent.isSymbolicLink()) {
          try {
            entryReal = await realpath(entryLogical);
            if (!isPathInside(entryReal, resolved.realRoot)) continue;
            entryStat = await stat(entryReal);
          } catch {
            continue;
          }
        } else {
          try {
            entryStat = await lstat(entryReal);
          } catch {
            continue;
          }
        }

        if (entryStat.isDirectory()) {
          if (defaultSearchSkipDirs.has(dirent.name)) continue;
          if ((mode === 'name' || mode === 'all') && entryRel.toLowerCase().includes(needle)) {
            results.push({
              relPath: entryRel,
              absolutePath: entryReal,
              name: dirent.name,
              kind: 'directory',
              matchType: 'name',
              mtimeMs: entryStat.mtimeMs,
            });
          }
          if (!visitedDirs.has(entryReal)) {
            visitedDirs.add(entryReal);
            queue.push({ logicalDir: entryLogical, realDir: entryReal });
          }
          continue;
        }

        if (!entryStat.isFile()) continue;
        scannedFiles++;

        if ((mode === 'name' || mode === 'all') && entryRel.toLowerCase().includes(needle)) {
          results.push({
            relPath: entryRel,
            absolutePath: entryReal,
            name: dirent.name,
            kind: 'file',
            matchType: 'name',
            size: entryStat.size,
            mtimeMs: entryStat.mtimeMs,
          });
          if (results.length >= limit) {
            truncated = true;
            break;
          }
        }

        if (
          (mode === 'content' || mode === 'all') &&
          entryStat.size > 0 &&
          entryStat.size <= filesLimits.maxSearchContentBytes &&
          !knownBinaryMime(dirent.name)
        ) {
          let buf: Buffer;
          try {
            buf = await fsReadFile(entryReal);
          } catch {
            continue;
          }
          if (isBinaryBuffer(buf, buf.length)) continue;
          const text = buf.toString('utf8');
          const lowerText = text.toLowerCase();
          if (!lowerText.includes(needle)) continue;

          const lines = text.split(/\r?\n/);
          let fileMatches = 0;
          for (let idx = 0; idx < lines.length; idx++) {
            const lineText = lines[idx];
            const col = lineText.toLowerCase().indexOf(needle);
            if (col === -1) continue;
            const trimmedPreview =
              lineText.trim().length > filesLimits.maxSearchPreviewChars
                ? lineText.trim().slice(0, filesLimits.maxSearchPreviewChars - 1) + '…'
                : lineText.trim();
            results.push({
              relPath: entryRel,
              absolutePath: entryReal,
              name: dirent.name,
              kind: 'file',
              matchType: 'content',
              line: idx + 1,
              column: col + 1,
              preview: trimmedPreview,
              size: entryStat.size,
              mtimeMs: entryStat.mtimeMs,
            });
            fileMatches++;
            if (results.length >= limit) {
              truncated = true;
              break;
            }
            if (fileMatches >= 5) break;
          }
        }
      }
      if (scannedFiles >= filesLimits.maxSearchScannedFiles) {
        truncated = true;
        break;
      }
    }

    return {
      root: resolved.realRoot,
      query: rawQuery,
      mode,
      results,
      truncated,
      scannedFiles,
    };
  }
}
