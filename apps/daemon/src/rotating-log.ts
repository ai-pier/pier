import { Writable } from 'node:stream';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { format } from 'node:util';

export interface RotatingLogOptions {
  /** Active log file path. Archives are `<path>.1`, `<path>.2`, ... */
  filePath: string;
  /** Rotate once the active file would exceed this many bytes. */
  maxBytes?: number;
  /** Number of archived files to retain (active file is not counted). */
  maxFiles?: number;
}

export const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_LOG_FILES = 5;

/**
 * Shift `<file>.1 .. <file>.(maxFiles-1)` up by one, drop the oldest archive,
 * and rename the active file to `<file>.1`. The active path is left absent so
 * the caller can reopen it. Pure filesystem operation; throws on failure.
 */
export function rotateLogFiles(filePath: string, maxFiles: number): void {
  if (!Number.isInteger(maxFiles) || maxFiles < 1)
    throw new RangeError('maxFiles must be a positive integer');
  const oldest = `${filePath}.${maxFiles}`;
  if (existsSync(oldest)) unlinkSync(oldest);
  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const from = `${filePath}.${i}`;
    if (existsSync(from)) renameSync(from, `${filePath}.${i + 1}`);
  }
  if (existsSync(filePath)) renameSync(filePath, `${filePath}.1`);
}

/**
 * A synchronous append-only Writable that size-rotates its target file.
 *
 * The daemon already runs node:sqlite in synchronous mode and logging is on the
 * hot request path, so rotation checks use cheap sync `fstat`/rename. Writes
 * are issued with `writeSync` against a long-lived fd; pino serializes chunks
 * through the Writable contract. Rotation is best-effort: if renaming fails the
 * sink keeps writing to the current fd instead of breaking request handling.
 */
export class RotatingLogStream extends Writable {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private fd: number;
  private bytesWritten: number;
  private fdClosed = false;
  rotationFailures = 0;
  writeFailures = 0;
  rotations = 0;

  constructor(options: RotatingLogOptions) {
    super();
    this.filePath = options.filePath;
    this.maxBytes =
      options.maxBytes && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_LOG_BYTES;
    this.maxFiles =
      options.maxFiles && options.maxFiles > 0 ? options.maxFiles : DEFAULT_MAX_LOG_FILES;
    this.fd = openSync(this.filePath, 'a', 0o600);
    this.bytesWritten = fstatSync(this.fd).size;
    // A logging sink must never crash the process on a disk/fd fault; count it
    // and fall back to the inherited stderr for diagnostics.
    this.on('error', (error: Error) => {
      this.writeFailures += 1;
      try {
        process.stderr.write(`rotating-log write failed: ${error.message}\n`);
      } catch {
        /* stderr is unavailable; nothing else safe to do */
      }
    });
  }

  get size(): number {
    return this.bytesWritten;
  }

  rotate(): void {
    if (this.fdClosed) return;
    try {
      closeSync(this.fd);
    } catch {
      // fd may already be closed; rotation still proceeds by path.
    }
    try {
      rotateLogFiles(this.filePath, this.maxFiles);
      this.rotations += 1;
    } catch (error) {
      this.rotationFailures += 1;
      // Reopen the active file so subsequent writes still land somewhere.
      try {
        this.fd = openSync(this.filePath, 'a', 0o600);
        this.bytesWritten = fstatSync(this.fd).size;
      } catch {
        this.fd = -1;
      }
      throw error;
    }
    this.fd = openSync(this.filePath, 'a', 0o600);
    this.bytesWritten = 0;
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.fdClosed || this.fd < 0) {
      callback(new Error('RotatingLogStream is closed'));
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, _encoding);
    try {
      if (this.bytesWritten > 0 && this.bytesWritten + buffer.length > this.maxBytes) {
        try {
          this.rotate();
        } catch {
          // Keep writing to the current fd; rotation is best-effort.
        }
      }
      const written = writeSync(this.fd, buffer);
      this.bytesWritten += written;
      callback(null);
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (!this.fdClosed) {
      this.fdClosed = true;
      try {
        if (this.fd >= 0) closeSync(this.fd);
      } catch {
        /* already closed */
      }
    }
    callback(null);
  }
}

type BridgedConsoleGlobal = { __pierConsoleBridged?: boolean };

const BRIDGED_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

/**
 * Route the process `console` through the rotating sink. The background daemon is
 * spawned with stdout/stderr bound to the original daemon.log inode; after the
 * sink renames that inode to an archive, the inherited fds keep writing to the
 * stale archive. Bridging console makes sparse runtime warnings follow the active
 * file. The inherited fds still capture early-boot and fatal output. Idempotent.
 */
export function bridgeConsoleToStream(stream: RotatingLogStream): void {
  const globalRecord = globalThis as unknown as BridgedConsoleGlobal;
  if (globalRecord.__pierConsoleBridged) return;
  globalRecord.__pierConsoleBridged = true;
  for (const name of BRIDGED_METHODS) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      try {
        stream.write(`${format(...args)}\n`);
      } catch {
        original(...args);
      }
    };
  }
}
