import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { PierError, attachmentLimits, type UploadedAttachment } from '@ai-pier/core';

const ATTACHMENTS_DIR_NAME = 'attachments';
const TMP_FILE_PREFIX = '.tmp-';
const DOUBLE_EXTENSIONS = new Set([
  '.tar.gz',
  '.tar.bz2',
  '.tar.xz',
  '.tar.zst',
  '.tar.lz4',
  '.d.ts',
  '.d.mts',
  '.d.cts',
]);
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const DEFAULT_MEDIA_TYPE = 'application/octet-stream';
const STALE_TMP_MS = 60 * 60 * 1000;
const UPLOAD_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CONCURRENT_UPLOADS = 16;

export function attachmentScopeKey(scopeId: string): string {
  const normalized = scopeId.trim() || 'default';
  return createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

export function normalizeAttachmentMediaType(raw?: string): string {
  if (!raw) return DEFAULT_MEDIA_TYPE;
  const main = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return MEDIA_TYPE_PATTERN.test(main) ? main : DEFAULT_MEDIA_TYPE;
}

function splitPreservedExtension(name: string): { stem: string; ext: string } {
  const lower = name.toLowerCase();
  for (const doubleExt of DOUBLE_EXTENSIONS) {
    if (lower.endsWith(doubleExt) && name.length > doubleExt.length) {
      return {
        stem: name.slice(0, name.length - doubleExt.length),
        ext: name.slice(name.length - doubleExt.length),
      };
    }
  }
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot);
    if (ext.length <= 16 && /^\.[A-Za-z0-9_-]+$/.test(ext)) {
      return { stem: name.slice(0, dot), ext };
    }
  }
  return { stem: name, ext: '' };
}

export function sanitizeAttachmentFilename(raw?: string): string {
  const withoutControl = (raw ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!withoutControl) return 'attachment';
  const segments = withoutControl
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  let base = segments.at(-1) ?? '';
  if (!base) return 'attachment';
  base = base
    .replace(/\.\.+/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!base) return 'attachment';
  const { stem, ext } = splitPreservedExtension(base);
  const maxLen = attachmentLimits.maxFilenameLength;
  const safeStem = (stem || 'attachment').replace(/^\.+|\.+$/g, '') || 'attachment';
  const allowedStemLen = Math.max(1, maxLen - ext.length);
  const clippedStem = safeStem.slice(0, allowedStemLen).replace(/\.+$/g, '') || 'attachment';
  const finalName = clippedStem + ext;
  if (finalName === '.' || finalName === '..') return 'attachment';
  return finalName;
}

export function assertWithinDirectory(baseDir: string, candidatePath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(candidatePath);
  const prefix = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  if (!resolvedCandidate.startsWith(prefix)) {
    throw new PierError('invalid_attachment_path', '附件存储路径超出安全目录边界。', 400);
  }
  return resolvedCandidate;
}

async function ensureAttachmentDirs(stateDir: string, scopeId: string): Promise<string> {
  const rootDir = resolve(stateDir, ATTACHMENTS_DIR_NAME);
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  await chmod(rootDir, 0o700);
  const scopeDir = assertWithinDirectory(rootDir, join(rootDir, attachmentScopeKey(scopeId)));
  await mkdir(scopeDir, { recursive: true, mode: 0o700 });
  await chmod(scopeDir, 0o700);
  return scopeDir;
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  throw new PierError('invalid_attachment', '附件数据流格式无效。', 400);
}

export interface WriteAttachmentStreamOptions {
  stateDir: string;
  scopeId: string;
  filename?: string;
  mediaType?: string;
  stream: AsyncIterable<unknown>;
  maxBytes?: number;
  signal?: AbortSignal;
}

export async function writeAttachmentStream(
  options: WriteAttachmentStreamOptions,
): Promise<UploadedAttachment> {
  const maxBytes = options.maxBytes ?? attachmentLimits.maxBytesPerFile;
  const sanitizedName = sanitizeAttachmentFilename(options.filename);
  const mediaType = normalizeAttachmentMediaType(options.mediaType);
  const scopeDir = await ensureAttachmentDirs(options.stateDir, options.scopeId);
  const id = randomBytes(6).toString('hex');
  const tmpPath = assertWithinDirectory(
    scopeDir,
    join(scopeDir, `${TMP_FILE_PREFIX}${randomUUID()}`),
  );
  const finalPath = assertWithinDirectory(scopeDir, join(scopeDir, `${id}-${sanitizedName}`));

  let handle: FileHandle | undefined;
  let size = 0;
  const hash = createHash('sha256');
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    for await (const rawChunk of options.stream) {
      if (options.signal?.aborted) {
        throw new PierError('upload_aborted', '附件上传已取消。', 499);
      }
      const chunk = toUint8Array(rawChunk);
      if (chunk.byteLength === 0) continue;
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw new PierError(
          'attachment_too_large',
          `附件大小超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限。`,
          413,
        );
      }
      hash.update(chunk);
      await handle.write(chunk);
    }
    if (size === 0) {
      throw new PierError('invalid_attachment', '附件内容不能为空。', 400);
    }
    await handle.close();
    handle = undefined;
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, finalPath);
    return {
      id,
      name: sanitizedName,
      path: finalPath,
      size,
      mediaType,
      sha256: hash.digest('hex'),
    };
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      handle = undefined;
    }
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export interface CleanupExpiredAttachmentsOptions {
  retentionMs?: number;
  now?: number;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export async function cleanupExpiredAttachments(
  stateDir: string,
  options: CleanupExpiredAttachmentsOptions = {},
): Promise<{ removedFiles: number; removedDirs: number }> {
  const retentionMs = options.retentionMs ?? attachmentLimits.retentionMs;
  const now = options.now ?? Date.now();
  const rootDir = resolve(stateDir, ATTACHMENTS_DIR_NAME);
  let removedFiles = 0;
  let removedDirs = 0;
  let scopeEntries: string[];
  try {
    scopeEntries = await readdir(rootDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { removedFiles: 0, removedDirs: 0 };
    }
    options.log?.('pier.attachments.cleanup_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { removedFiles: 0, removedDirs: 0 };
  }

  for (const scopeEntry of scopeEntries) {
    const scopeDir = join(rootDir, scopeEntry);
    try {
      const scopeInfo = await stat(scopeDir);
      if (!scopeInfo.isDirectory()) continue;
      const files = await readdir(scopeDir);
      let remaining = files.length;
      for (const file of files) {
        const fullPath = join(scopeDir, file);
        try {
          const info = await stat(fullPath);
          if (!info.isFile()) continue;
          const ageMs = now - info.mtimeMs;
          const limitMs = file.startsWith(TMP_FILE_PREFIX) ? STALE_TMP_MS : retentionMs;
          if (ageMs >= limitMs) {
            await unlink(fullPath);
            removedFiles += 1;
            remaining -= 1;
          }
        } catch (fileErr) {
          options.log?.('pier.attachments.cleanup_file_failed', {
            error: fileErr instanceof Error ? fileErr.message : String(fileErr),
          });
        }
      }
      if (remaining <= 0) {
        await rmdir(scopeDir).catch(() => {});
        removedDirs += 1;
      }
    } catch (dirErr) {
      options.log?.('pier.attachments.cleanup_dir_failed', {
        error: dirErr instanceof Error ? dirErr.message : String(dirErr),
      });
    }
  }
  return { removedFiles, removedDirs };
}

interface ActiveChunkUpload {
  uploadId: string;
  id: string;
  sanitizedName: string;
  mediaType: string;
  tmpPath: string;
  finalPath: string;
  handle: FileHandle;
  hash: ReturnType<typeof createHash>;
  size: number;
  nextSeq: number;
  maxBytes: number;
  timer: NodeJS.Timeout;
  settled: boolean;
}

/**
 * Streaming chunked attachment receiver used on DeviceNode to write remote
 * uploads directly to disk with O(1) memory and atomic rename on finish.
 */
export class AttachmentUploadReceiver {
  private readonly stateDir: string;
  private readonly maxBytes: number;
  private readonly active = new Map<string, ActiveChunkUpload>();

  constructor(stateDir: string, maxBytes: number = attachmentLimits.maxBytesPerFile) {
    this.stateDir = stateDir;
    this.maxBytes = maxBytes;
  }

  get activeCount(): number {
    return this.active.size;
  }

  async begin(input: {
    uploadId: string;
    scopeId: string;
    filename?: string;
    mediaType?: string;
    totalBytes?: number;
  }): Promise<{ uploadId: string; name: string }> {
    if (this.active.has(input.uploadId)) {
      throw new PierError('upload_conflict', '上传会话标识已存在。', 409);
    }
    if (this.active.size >= MAX_CONCURRENT_UPLOADS) {
      throw new PierError('upload_limit_reached', '并发附件上传数量已达上限，请稍后重试。', 429);
    }
    if (input.totalBytes !== undefined && input.totalBytes > this.maxBytes) {
      throw new PierError(
        'attachment_too_large',
        `附件大小超过 ${Math.round(this.maxBytes / (1024 * 1024))} MiB 上限。`,
        413,
      );
    }
    const sanitizedName = sanitizeAttachmentFilename(input.filename);
    const mediaType = normalizeAttachmentMediaType(input.mediaType);
    const scopeDir = await ensureAttachmentDirs(this.stateDir, input.scopeId);
    const id = randomBytes(6).toString('hex');
    const tmpPath = assertWithinDirectory(
      scopeDir,
      join(scopeDir, `${TMP_FILE_PREFIX}${randomUUID()}`),
    );
    const finalPath = assertWithinDirectory(scopeDir, join(scopeDir, `${id}-${sanitizedName}`));
    const handle = await open(tmpPath, 'wx', 0o600);
    const entry: ActiveChunkUpload = {
      uploadId: input.uploadId,
      id,
      sanitizedName,
      mediaType,
      tmpPath,
      finalPath,
      handle,
      hash: createHash('sha256'),
      size: 0,
      nextSeq: 0,
      maxBytes: this.maxBytes,
      timer: this.createIdleTimer(input.uploadId),
      settled: false,
    };
    this.active.set(input.uploadId, entry);
    return { uploadId: input.uploadId, name: sanitizedName };
  }

  async chunk(input: {
    uploadId: string;
    seq: number;
    dataBase64: string;
  }): Promise<{ receivedBytes: number }> {
    const entry = this.active.get(input.uploadId);
    if (!entry || entry.settled) {
      throw new PierError('upload_not_found', '附件上传会话不存在或已结束。', 404);
    }
    if (input.seq !== entry.nextSeq) {
      await this.abort(input.uploadId);
      throw new PierError('invalid_upload_chunk', '附件分片序号无效。', 400);
    }
    const bytes = Buffer.from(input.dataBase64, 'base64');
    if (bytes.byteLength === 0 || bytes.toString('base64') !== input.dataBase64) {
      await this.abort(input.uploadId);
      throw new PierError('invalid_upload_chunk', '附件分片编码无效。', 400);
    }
    if (entry.size + bytes.byteLength > entry.maxBytes) {
      await this.abort(input.uploadId);
      throw new PierError(
        'attachment_too_large',
        `附件大小超过 ${Math.round(entry.maxBytes / (1024 * 1024))} MiB 上限。`,
        413,
      );
    }
    this.resetIdleTimer(entry);
    try {
      await entry.handle.write(bytes);
      entry.hash.update(bytes);
      entry.size += bytes.byteLength;
      entry.nextSeq += 1;
      return { receivedBytes: entry.size };
    } catch (error) {
      await this.abort(input.uploadId);
      throw error;
    }
  }

  async finish(uploadId: string): Promise<UploadedAttachment> {
    const entry = this.active.get(uploadId);
    if (!entry || entry.settled) {
      throw new PierError('upload_not_found', '附件上传会话不存在或已结束。', 404);
    }
    entry.settled = true;
    clearTimeout(entry.timer);
    this.active.delete(uploadId);
    if (entry.size === 0) {
      await entry.handle.close().catch(() => {});
      await unlink(entry.tmpPath).catch(() => {});
      throw new PierError('invalid_attachment', '附件内容不能为空。', 400);
    }
    try {
      await entry.handle.close();
      await chmod(entry.tmpPath, 0o600);
      await rename(entry.tmpPath, entry.finalPath);
      return {
        id: entry.id,
        name: entry.sanitizedName,
        path: entry.finalPath,
        size: entry.size,
        mediaType: entry.mediaType,
        sha256: entry.hash.digest('hex'),
      };
    } catch (error) {
      await entry.handle.close().catch(() => {});
      await unlink(entry.tmpPath).catch(() => {});
      throw error;
    }
  }

  async abort(uploadId: string): Promise<void> {
    const entry = this.active.get(uploadId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    this.active.delete(uploadId);
    await entry.handle.close().catch(() => {});
    await unlink(entry.tmpPath).catch(() => {});
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.active.keys()];
    await Promise.all(ids.map((id) => this.abort(id)));
  }

  private createIdleTimer(uploadId: string): NodeJS.Timeout {
    const timer = setTimeout(() => {
      void this.abort(uploadId);
    }, UPLOAD_IDLE_TIMEOUT_MS);
    timer.unref();
    return timer;
  }

  private resetIdleTimer(entry: ActiveChunkUpload): void {
    clearTimeout(entry.timer);
    entry.timer = this.createIdleTimer(entry.uploadId);
  }
}
