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
/**
 * POSIX NAME_MAX is 255 bytes. Prefix `<12-hex-id>-` uses 13 bytes; cap the
 * sanitized filename to 200 UTF-8 bytes so `<id>-<sanitizedName>` stays well
 * below 255 bytes even for multi-byte CJK/emoji filenames.
 */
export const MAX_ATTACHMENT_FILENAME_UTF8_BYTES = 200;

export type AttachmentLogFn = (msg: string, fields: Record<string, unknown>) => void;

export interface WritableFileHandle {
  write(
    buffer: Uint8Array,
    offset?: number,
    length?: number,
    position?: number | null,
  ): Promise<{ bytesWritten: number }>;
  close(): Promise<void>;
}

export type AttachmentFileOpener = (
  path: string,
  flags: string,
  mode: number,
) => Promise<WritableFileHandle>;

const defaultOpenFile: AttachmentFileOpener = (path, flags, mode) =>
  open(path, flags, mode) as Promise<FileHandle>;

function isEnoent(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT',
  );
}

async function safeCloseHandle(
  handle: WritableFileHandle | undefined,
  log?: AttachmentLogFn,
): Promise<void> {
  if (!handle) return;
  try {
    await handle.close();
  } catch (error) {
    log?.('pier.attachments.handle_close_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function safeUnlink(path: string, log?: AttachmentLogFn): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isEnoent(error)) {
      log?.('pier.attachments.temp_cleanup_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Write the full buffer to a FileHandle, handling POSIX partial writes.
 * Throws immediately if the kernel/fd reports zero progress so truncated
 * payloads can never be reported as HTTP 200.
 */
export async function writeAllBuffer(
  handle: Pick<WritableFileHandle, 'write'>,
  chunk: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw new PierError('attachment_write_failed', '附件写入磁盘中断，未能完成完整落盘。', 500);
    }
    offset += bytesWritten;
  }
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || !input) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let used = 0;
  let out = '';
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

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
  const maxChars = attachmentLimits.maxFilenameLength;
  const safeStem = (stem || 'attachment').replace(/^\.+|\.+$/g, '') || 'attachment';
  const charClippedStem = safeStem.slice(0, Math.max(1, maxChars - ext.length));
  const extBytes = Buffer.byteLength(ext, 'utf8');
  const maxStemBytes = Math.max(1, MAX_ATTACHMENT_FILENAME_UTF8_BYTES - extBytes);
  const clippedStem =
    truncateUtf8Bytes(charClippedStem, maxStemBytes).replace(/\.+$/g, '') || 'attachment';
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
  log?: AttachmentLogFn;
  openFile?: AttachmentFileOpener;
}

export async function writeAttachmentStream(
  options: WriteAttachmentStreamOptions,
): Promise<UploadedAttachment> {
  const maxBytes = options.maxBytes ?? attachmentLimits.maxBytesPerFile;
  const openFile = options.openFile ?? defaultOpenFile;
  const sanitizedName = sanitizeAttachmentFilename(options.filename);
  const mediaType = normalizeAttachmentMediaType(options.mediaType);
  const scopeDir = await ensureAttachmentDirs(options.stateDir, options.scopeId);
  const id = randomBytes(6).toString('hex');
  const tmpPath = assertWithinDirectory(
    scopeDir,
    join(scopeDir, `${TMP_FILE_PREFIX}${randomUUID()}`),
  );
  const finalPath = assertWithinDirectory(scopeDir, join(scopeDir, `${id}-${sanitizedName}`));

  let handle: WritableFileHandle | undefined;
  let size = 0;
  const hash = createHash('sha256');
  try {
    handle = await openFile(tmpPath, 'wx', 0o600);
    for await (const rawChunk of options.stream) {
      if (options.signal?.aborted) {
        throw new PierError('upload_aborted', '附件上传已取消。', 499);
      }
      const chunk = toUint8Array(rawChunk);
      if (chunk.byteLength === 0) continue;
      if (size + chunk.byteLength > maxBytes) {
        throw new PierError(
          'attachment_too_large',
          `附件大小超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限。`,
          413,
        );
      }
      await writeAllBuffer(handle, chunk);
      hash.update(chunk);
      size += chunk.byteLength;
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
    await safeCloseHandle(handle, options.log);
    handle = undefined;
    await safeUnlink(tmpPath, options.log);
    throw error;
  }
}

export interface CleanupExpiredAttachmentsOptions {
  retentionMs?: number;
  now?: number;
  log?: AttachmentLogFn;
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
    if (isEnoent(error)) {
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
        try {
          await rmdir(scopeDir);
          removedDirs += 1;
        } catch (rmdirErr) {
          if (!isEnoent(rmdirErr)) {
            options.log?.('pier.attachments.cleanup_dir_failed', {
              error: rmdirErr instanceof Error ? rmdirErr.message : String(rmdirErr),
            });
          }
        }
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
  handle: WritableFileHandle;
  hash: ReturnType<typeof createHash>;
  size: number;
  nextSeq: number;
  maxBytes: number;
  timer: NodeJS.Timeout;
  settled: boolean;
}

interface PendingBeginState {
  aborted: boolean;
}

/**
 * Streaming chunked attachment receiver used on DeviceNode to write remote
 * uploads directly to disk with O(1) memory and atomic rename on finish.
 */
export class AttachmentUploadReceiver {
  private readonly stateDir: string;
  private readonly maxBytes: number;
  private readonly log?: AttachmentLogFn;
  private readonly openFile: AttachmentFileOpener;
  private readonly active = new Map<string, ActiveChunkUpload>();
  private readonly pendingBegins = new Map<string, PendingBeginState>();

  constructor(
    stateDir: string,
    maxBytes: number = attachmentLimits.maxBytesPerFile,
    options?: { log?: AttachmentLogFn; openFile?: AttachmentFileOpener },
  ) {
    this.stateDir = stateDir;
    this.maxBytes = maxBytes;
    this.log = options?.log;
    this.openFile = options?.openFile ?? defaultOpenFile;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get pendingBeginCount(): number {
    return this.pendingBegins.size;
  }

  async begin(input: {
    uploadId: string;
    scopeId: string;
    filename?: string;
    mediaType?: string;
    totalBytes?: number;
  }): Promise<{ uploadId: string; name: string }> {
    if (this.active.has(input.uploadId) || this.pendingBegins.has(input.uploadId)) {
      throw new PierError('upload_conflict', '上传会话标识已存在。', 409);
    }
    if (this.active.size + this.pendingBegins.size >= MAX_CONCURRENT_UPLOADS) {
      throw new PierError('upload_limit_reached', '并发附件上传数量已达上限，请稍后重试。', 429);
    }
    if (input.totalBytes !== undefined && input.totalBytes > this.maxBytes) {
      throw new PierError(
        'attachment_too_large',
        `附件大小超过 ${Math.round(this.maxBytes / (1024 * 1024))} MiB 上限。`,
        413,
      );
    }

    const pendingState: PendingBeginState = { aborted: false };
    this.pendingBegins.set(input.uploadId, pendingState);
    let handle: WritableFileHandle | undefined;
    let tmpPath: string | undefined;
    try {
      const sanitizedName = sanitizeAttachmentFilename(input.filename);
      const mediaType = normalizeAttachmentMediaType(input.mediaType);
      const scopeDir = await ensureAttachmentDirs(this.stateDir, input.scopeId);
      if (pendingState.aborted) {
        throw new PierError('upload_aborted', '附件上传已取消。', 499);
      }
      const id = randomBytes(6).toString('hex');
      tmpPath = assertWithinDirectory(
        scopeDir,
        join(scopeDir, `${TMP_FILE_PREFIX}${randomUUID()}`),
      );
      const finalPath = assertWithinDirectory(scopeDir, join(scopeDir, `${id}-${sanitizedName}`));
      handle = await this.openFile(tmpPath, 'wx', 0o600);
      if (pendingState.aborted) {
        throw new PierError('upload_aborted', '附件上传已取消。', 499);
      }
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
      handle = undefined;
      return { uploadId: input.uploadId, name: sanitizedName };
    } catch (error) {
      await safeCloseHandle(handle, this.log);
      if (tmpPath) await safeUnlink(tmpPath, this.log);
      throw error;
    } finally {
      this.pendingBegins.delete(input.uploadId);
    }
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
      await writeAllBuffer(entry.handle, bytes);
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
      await safeCloseHandle(entry.handle, this.log);
      await safeUnlink(entry.tmpPath, this.log);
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
      await safeCloseHandle(entry.handle, this.log);
      await safeUnlink(entry.tmpPath, this.log);
      throw error;
    }
  }

  async abort(uploadId: string): Promise<void> {
    const pending = this.pendingBegins.get(uploadId);
    if (pending) {
      pending.aborted = true;
    }
    const entry = this.active.get(uploadId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    this.active.delete(uploadId);
    await safeCloseHandle(entry.handle, this.log);
    await safeUnlink(entry.tmpPath, this.log);
  }

  async disposeAll(): Promise<void> {
    for (const pending of this.pendingBegins.values()) {
      pending.aborted = true;
    }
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
