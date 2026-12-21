import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { pickPierSelectOption } from './helpers/pier-select.ts';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import { createPierHub, type HubAuthPolicy } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { editorRawValue } from './fixtures/editor.ts';
import {
  RfbReadOnlyFilter,
  ScreenClient,
  assertAllowedPort,
  assertLoopbackHost,
  createScreenPlugin,
  type ScreenStatusResponse,
  type ScreenTargetsResponse,
  type ScreenTicketResponse,
} from '../plugins/screen/src/index.ts';
import {
  desDecryptBlock,
  desEncryptBlock,
  vncDeobfuscatePasswd,
  vncEncryptChallenge,
  vncObfuscatePasswd,
} from '../plugins/screen/src/web/des.ts';
import { keyboardEventToKeysym } from '../plugins/screen/src/web/keysym.ts';
import { negotiateRfbMinor, parseRfbVersionBanner } from '../plugins/screen/src/web/rfb-client.ts';
import {
  describeScreenError,
  isNoAutoRetryScreenError,
} from '../plugins/screen/src/web/screen-errors.ts';
import {
  detectPassiveLoopbackListeners,
  parseLsofListenOutput,
  parseProcNetTcp,
} from '../plugins/screen/src/passive-detect.ts';
import { loadLocalVncPasswdSync } from '../plugins/screen/src/vnc-auto-auth.ts';

const run = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');
const screenPluginEntry = resolve('plugins/screen/src/index.ts');

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const WsClient = daemonRequire('ws') as new (
  address: string,
  options?: { headers?: Record<string, string> },
) => WsSocketLike;

interface WsSocketLike {
  readyState: number;
  send(data: string | Buffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off?(event: string, listener: (...args: any[]) => void): this;
}

async function freePort(): Promise<number> {
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error('Timeout waiting for: ' + label);
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise<boolean>((resolveExit) => child.once('exit', () => resolveExit(true))),
    delay(5_000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  }
}

async function spawnPierServe(
  t: TestContext,
  options: {
    stateDir: string;
    port: number;
    env?: Record<string, string>;
  },
): Promise<{ child: ChildProcess; baseUrl: string; token: string }> {
  const stderrChunks: string[] = [];
  const child = spawn(process.execPath, [cliEntry, 'serve'], {
    env: {
      ...process.env,
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
      PIER_HOST: '127.0.0.1',
      ...(options.env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));
  t.after(async () => {
    await stopChild(child);
  });
  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitFor(
    async () => {
      if (child.exitCode !== null) {
        throw new Error(
          `pier serve exited early (${child.exitCode}): ${stderrChunks.join('').slice(-1500)}`,
        );
      }
      try {
        const res = await fetch(baseUrl + '/readyz');
        return res.ok;
      } catch {
        return false;
      }
    },
    `pier serve ready on ${baseUrl}`,
    20_000,
  );
  const journal = new SendJournal(options.stateDir);
  const token = journal.token;
  journal.close();
  return { child, baseUrl, token };
}

function connectWsExpectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number }> {
  return new Promise((resolveStatus, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error(`Expected HTTP rejection for ${url}, but WebSocket upgraded (101)`));
    });
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      res.resume();
      ws.terminate();
      resolveStatus({ status: res.statusCode ?? 0 });
    });
    ws.once('error', () => {
      /* handled by unexpected-response */
    });
  });
}

function connectWsOpen(url: string, headers?: Record<string, string>): Promise<WsSocketLike> {
  return new Promise((resolveWs, reject) => {
    const ws = new WsClient(url, { headers });
    ws.once('open', () => resolveWs(ws));
    ws.once('unexpected-response', (_req, res: { statusCode?: number; resume(): void }) => {
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      reject(new Error(`Unexpected HTTP status ${code} for ${url}`));
    });
    ws.once('error', reject);
  });
}

/** Buffered binary reader over a Node `ws` client socket for raw RFB protocol E2E tests. */
class WsBinaryReader {
  private chunks: Buffer[] = [];
  private total = 0;
  private waiter: {
    needed: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;
  private closedErr: Error | null = null;

  constructor(ws: WsSocketLike) {
    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const buf = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw)
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw as Uint8Array);
      if (buf.byteLength === 0) return;
      this.chunks.push(buf);
      this.total += buf.byteLength;
      this.flush();
    });
    ws.once('close', (code: number, reason: Buffer) => {
      const err = new Error(`WS closed (${code}: ${reason?.toString('utf8') ?? ''})`);
      this.closedErr = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(err);
      }
    });
    ws.once('error', (err: Error) => {
      this.closedErr = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w.reject(err);
      }
    });
  }

  private flush() {
    if (!this.waiter || this.total < this.waiter.needed) return;
    const { needed, resolve } = this.waiter;
    this.waiter = null;
    resolve(this.take(needed));
  }

  private take(needed: number): Buffer {
    const combined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = combined.subarray(0, needed);
    const rest = combined.subarray(needed);
    this.chunks = rest.byteLength > 0 ? [rest] : [];
    this.total = rest.byteLength;
    return Buffer.from(out);
  }

  readExact(needed: number, timeoutMs = 10_000): Promise<Buffer> {
    if (this.total >= needed) return Promise.resolve(this.take(needed));
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          reject(new Error(`Timeout waiting for ${needed} RFB bytes (have ${this.total})`));
        }
      }, timeoutMs);
      timer.unref();
      this.waiter = {
        needed,
        resolve: (buf) => {
          clearTimeout(timer);
          resolve(buf);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
    });
  }
}

interface RecordedKeyEvent {
  down: boolean;
  keysym: number;
}

interface RecordedPointerEvent {
  buttonMask: number;
  x: number;
  y: number;
}

interface MockRfbServerOptions {
  width?: number;
  height?: number;
  name?: string;
  password?: string;
  protocolVersion?: '3.3' | '3.7' | '3.8';
  rejectReason?: string;
}

/**
 * Full-featured Mock RFB 3.3 / 3.7 / 3.8 TCP server supporting None (1), VNC Auth (2),
 * security rejection (0 + reason), 32bpp Raw (0) + CopyRect (1) color pattern rendering,
 * interactive pointer/key visual echo, and strict connection accounting for zero-leak verification.
 */
class MockRfbServer {
  readonly width: number;
  readonly height: number;
  readonly desktopName: string;
  readonly password?: string;
  readonly protocolVersion: '3.3' | '3.7' | '3.8';
  rejectReason?: string;
  readonly activeConnections = new Set<Socket>();
  readonly receivedKeys: RecordedKeyEvent[] = [];
  readonly receivedPointers: RecordedPointerEvent[] = [];
  readonly receivedCutTexts: string[] = [];
  fbuRequestCount = 0;
  totalConnections = 0;
  lastClientVersion = '';

  private readonly server: Server;
  private boundPort = 0;
  private closed = false;
  private readonly fb: Buffer; // RGBA 32bpp master framebuffer

  constructor(options: MockRfbServerOptions = {}) {
    this.width = options.width ?? 320;
    this.height = options.height ?? 200;
    this.protocolVersion = options.protocolVersion ?? '3.8';
    this.desktopName = options.name ?? `Mock RFB ${this.protocolVersion} Desktop`;
    this.password = options.password;
    this.rejectReason = options.rejectReason;
    this.fb = Buffer.alloc(this.width * this.height * 4);
    this.paintTestPattern();
    this.server = createServer((socket) => this.handleClient(socket));
    this.server.unref();
  }

  get port(): number {
    return this.boundPort;
  }

  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once('error', rejectListen);
      this.server.listen(port, '127.0.0.1', () => {
        const addr = this.server.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : 0;
        resolveListen();
      });
    });
    return this.boundPort;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const sock of [...this.activeConnections]) {
      sock.destroy();
    }
    this.activeConnections.clear();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
  }

  resetEvents(): void {
    this.receivedKeys.length = 0;
    this.receivedPointers.length = 0;
    this.receivedCutTexts.length = 0;
    this.fbuRequestCount = 0;
  }

  private fillRect(x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) {
    for (let y = Math.max(0, y0); y < Math.min(this.height, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(this.width, x0 + w); x++) {
        const off = (y * this.width + x) * 4;
        this.fb[off] = r;
        this.fb[off + 1] = g;
        this.fb[off + 2] = b;
        this.fb[off + 3] = 255;
      }
    }
  }

  private paintTestPattern() {
    const halfW = Math.floor(this.width / 2);
    const halfH = Math.floor(this.height / 2);
    // 4 unmistakable high-contrast quadrants
    this.fillRect(0, 0, halfW, halfH, 220, 38, 38); // Top-left: Red
    this.fillRect(halfW, 0, this.width - halfW, halfH, 22, 163, 74); // Top-right: Green
    this.fillRect(0, halfH, halfW, this.height - halfH, 37, 99, 235); // Bottom-left: Blue
    this.fillRect(halfW, halfH, this.width - halfW, this.height - halfH, 234, 179, 8); // Bottom-right: Gold
    // Distinct cyan source block at (10, 10, 40, 40) that CopyRect clones into bottom-right
    this.fillRect(10, 10, 40, 40, 6, 182, 212);
  }

  private encodeRawRect(
    x0: number,
    y0: number,
    w: number,
    h: number,
    rShift: number,
    gShift: number,
    bShift: number,
  ): Buffer {
    const out = Buffer.allocUnsafe(w * h * 4);
    let dst = 0;
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const src = (y * this.width + x) * 4;
        const r = this.fb[src];
        const g = this.fb[src + 1];
        const b = this.fb[src + 2];
        const pixel = ((r << rShift) | (g << gShift) | (b << bShift)) >>> 0;
        out.writeUInt32LE(pixel, dst);
        dst += 4;
      }
    }
    return out;
  }

  private buildFullFrameMessage(rShift: number, gShift: number, bShift: number): Buffer {
    const copyW = Math.min(40, this.width - 10);
    const copyH = Math.min(40, this.height - 10);
    const copyDstX = Math.max(0, this.width - 60);
    const copyDstY = Math.max(0, this.height - 60);

    const rawPixels = this.encodeRawRect(0, 0, this.width, this.height, rShift, gShift, bShift);

    // FramebufferUpdate header (4B) + Raw rect header (12B) + rawPixels + CopyRect header (12B) + CopyRect src (4B)
    const msg = Buffer.allocUnsafe(4 + 12 + rawPixels.byteLength + 12 + 4);
    let off = 0;
    msg[off++] = 0; // FramebufferUpdate
    msg[off++] = 0; // padding
    msg.writeUInt16BE(2, off); // 2 rectangles: Raw + CopyRect
    off += 2;

    // Rect 1: Raw full screen
    msg.writeUInt16BE(0, off);
    msg.writeUInt16BE(0, off + 2);
    msg.writeUInt16BE(this.width, off + 4);
    msg.writeUInt16BE(this.height, off + 6);
    msg.writeInt32BE(0, off + 8); // Raw encoding
    off += 12;
    rawPixels.copy(msg, off);
    off += rawPixels.byteLength;

    // Rect 2: CopyRect cloning the cyan (10,10) block into bottom-right (copyDstX, copyDstY)
    msg.writeUInt16BE(copyDstX, off);
    msg.writeUInt16BE(copyDstY, off + 2);
    msg.writeUInt16BE(copyW, off + 4);
    msg.writeUInt16BE(copyH, off + 6);
    msg.writeInt32BE(1, off + 8); // CopyRect encoding
    off += 12;
    msg.writeUInt16BE(10, off);
    msg.writeUInt16BE(10, off + 2);
    return msg;
  }

  private buildPatchMessage(
    x0: number,
    y0: number,
    w: number,
    h: number,
    rShift: number,
    gShift: number,
    bShift: number,
  ): Buffer {
    const rawPixels = this.encodeRawRect(x0, y0, w, h, rShift, gShift, bShift);
    const msg = Buffer.allocUnsafe(4 + 12 + rawPixels.byteLength);
    msg[0] = 0; // FramebufferUpdate
    msg[1] = 0;
    msg.writeUInt16BE(1, 2);
    msg.writeUInt16BE(x0, 4);
    msg.writeUInt16BE(y0, 6);
    msg.writeUInt16BE(w, 8);
    msg.writeUInt16BE(h, 10);
    msg.writeInt32BE(0, 12);
    rawPixels.copy(msg, 16);
    return msg;
  }

  private handleClient(socket: Socket) {
    this.totalConnections += 1;
    this.activeConnections.add(socket);
    socket.setNoDelay(true);
    socket.once('close', () => {
      this.activeConnections.delete(socket);
    });
    socket.on('error', () => {
      this.activeConnections.delete(socket);
    });

    type Stage = 'version' | 'sec-type' | 'vnc-auth' | 'client-init' | 'normal';
    let stage: Stage = 'version';
    let buf: Buffer = Buffer.alloc(0);
    let expectedAuthResponse: Uint8Array | undefined;
    let rShift = 0;
    let gShift = 8;
    let bShift = 16;
    let awaitingIncremental = false;

    const sendServerInit = () => {
      const nameBytes = Buffer.from(this.desktopName, 'utf8');
      const init = Buffer.alloc(24 + nameBytes.byteLength);
      init.writeUInt16BE(this.width, 0);
      init.writeUInt16BE(this.height, 2);
      // 32bpp little-endian RGBX
      init[4] = 32;
      init[5] = 24;
      init[6] = 0;
      init[7] = 1;
      init.writeUInt16BE(255, 8);
      init.writeUInt16BE(255, 10);
      init.writeUInt16BE(255, 12);
      init[14] = 0;
      init[15] = 8;
      init[16] = 16;
      init.writeUInt32BE(nameBytes.byteLength, 20);
      nameBytes.copy(init, 24);
      socket.write(init);
    };

    const serverMinor = this.protocolVersion === '3.3' ? 3 : this.protocolVersion === '3.7' ? 7 : 8;
    let negotiatedMinor = serverMinor;
    socket.write(Buffer.from(`RFB 003.00${serverMinor}\n`, 'ascii'));

    socket.on('data', (chunk: Buffer) => {
      buf = buf.byteLength === 0 ? chunk : Buffer.concat([buf, chunk]);

      while (buf.byteLength > 0 && !socket.destroyed) {
        if (stage === 'version') {
          if (buf.byteLength < 12) return;
          const clientVerText = buf.subarray(0, 12).toString('ascii');
          buf = buf.subarray(12);
          this.lastClientVersion = clientVerText.trim();
          const parsed = /^RFB (\d{3})\.(\d{3})\n$/.exec(clientVerText);
          if (!parsed) {
            socket.destroy();
            return;
          }
          const clientMinor = Number.parseInt(parsed[2], 10);
          negotiatedMinor = Math.min(serverMinor, clientMinor >= 8 ? 8 : clientMinor >= 7 ? 7 : 3);

          if (this.rejectReason) {
            const reasonBuf = Buffer.from(this.rejectReason, 'utf8');
            if (negotiatedMinor < 7) {
              const packet = Buffer.alloc(8 + reasonBuf.byteLength);
              packet.writeUInt32BE(0, 0); // RFB 3.3 securityType = 0 (Invalid)
              packet.writeUInt32BE(reasonBuf.byteLength, 4);
              reasonBuf.copy(packet, 8);
              socket.write(packet);
            } else {
              const packet = Buffer.alloc(5 + reasonBuf.byteLength);
              packet[0] = 0; // RFB 3.7/3.8 security types count = 0
              packet.writeUInt32BE(reasonBuf.byteLength, 1);
              reasonBuf.copy(packet, 5);
              socket.write(packet);
            }
            socket.end();
            return;
          }

          if (negotiatedMinor < 7) {
            // RFB 3.3: server picks security type as 4-byte big-endian uint32.
            const secHdr = Buffer.alloc(4);
            if (this.password) {
              secHdr.writeUInt32BE(2, 0); // VNC Authentication
              const challenge = randomBytes(16);
              expectedAuthResponse = vncEncryptChallenge(challenge, this.password);
              socket.write(Buffer.concat([secHdr, challenge]));
              stage = 'vnc-auth';
            } else {
              secHdr.writeUInt32BE(1, 0); // None (no SecurityResult in RFB 3.3!)
              socket.write(secHdr);
              stage = 'client-init';
            }
            continue;
          }

          // RFB 3.7 / 3.8: advertise security type 2 (VNC Auth) when password is set, else 1 (None).
          const secType = this.password ? 2 : 1;
          socket.write(Buffer.from([1, secType]));
          stage = 'sec-type';
          continue;
        }

        if (stage === 'sec-type') {
          const chosen = buf[0];
          buf = buf.subarray(1);
          if (this.password) {
            if (chosen !== 2) {
              socket.destroy();
              return;
            }
            const challenge = randomBytes(16);
            expectedAuthResponse = vncEncryptChallenge(challenge, this.password);
            socket.write(challenge);
            stage = 'vnc-auth';
          } else {
            if (chosen !== 1) {
              socket.destroy();
              return;
            }
            // RFB 3.8 sends 4-byte SecurityResult=OK for None; RFB 3.7 skips SecurityResult!
            if (negotiatedMinor >= 8) {
              socket.write(Buffer.from([0, 0, 0, 0]));
            }
            stage = 'client-init';
          }
          continue;
        }

        if (stage === 'vnc-auth') {
          if (buf.byteLength < 16) return;
          const resp = buf.subarray(0, 16);
          buf = buf.subarray(16);
          const ok =
            expectedAuthResponse !== undefined &&
            Buffer.compare(resp, Buffer.from(expectedAuthResponse)) === 0;
          if (ok) {
            socket.write(Buffer.from([0, 0, 0, 0]));
            stage = 'client-init';
          } else {
            if (negotiatedMinor >= 8) {
              const reason = Buffer.from('Invalid VNC password', 'utf8');
              const fail = Buffer.alloc(8 + reason.byteLength);
              fail.writeUInt32BE(1, 0);
              fail.writeUInt32BE(reason.byteLength, 4);
              reason.copy(fail, 8);
              socket.write(fail);
            } else {
              // RFB 3.3 & 3.7: 4-byte failed SecurityResult only (NO reason string), then close!
              const fail = Buffer.alloc(4);
              fail.writeUInt32BE(1, 0);
              socket.write(fail);
            }
            socket.end();
            return;
          }
          continue;
        }

        if (stage === 'client-init') {
          buf = buf.subarray(1); // shared-flag
          sendServerInit();
          stage = 'normal';
          continue;
        }

        // Normal Client-to-Server RFB 3.8 messages
        const msgType = buf[0];
        if (msgType === 0) {
          // SetPixelFormat (20 bytes)
          if (buf.byteLength < 20) return;
          rShift = buf[14];
          gShift = buf[15];
          bShift = buf[16];
          buf = buf.subarray(20);
          continue;
        }
        if (msgType === 2) {
          // SetEncodings
          if (buf.byteLength < 4) return;
          const count = buf.readUInt16BE(2);
          const total = 4 + count * 4;
          if (buf.byteLength < total) return;
          buf = buf.subarray(total);
          continue;
        }
        if (msgType === 3) {
          // FramebufferUpdateRequest (10 bytes)
          if (buf.byteLength < 10) return;
          const incremental = buf[1] !== 0;
          buf = buf.subarray(10);
          this.fbuRequestCount += 1;
          if (!incremental) {
            awaitingIncremental = false;
            socket.write(this.buildFullFrameMessage(rShift, gShift, bShift));
          } else {
            awaitingIncremental = true;
          }
          continue;
        }
        if (msgType === 4) {
          // KeyEvent (8 bytes)
          if (buf.byteLength < 8) return;
          const down = buf[1] !== 0;
          const keysym = buf.readUInt32BE(4);
          buf = buf.subarray(8);
          this.receivedKeys.push({ down, keysym });
          if (down && awaitingIncremental) {
            awaitingIncremental = false;
            // Paint magenta echo marker on key press
            this.fillRect(140, 80, 24, 24, 217, 70, 239);
            socket.write(this.buildPatchMessage(140, 80, 24, 24, rShift, gShift, bShift));
          }
          continue;
        }
        if (msgType === 5) {
          // PointerEvent (6 bytes)
          if (buf.byteLength < 6) return;
          const buttonMask = buf[1];
          const x = buf.readUInt16BE(2);
          const y = buf.readUInt16BE(4);
          buf = buf.subarray(6);
          this.receivedPointers.push({ buttonMask, x, y });
          if (buttonMask !== 0 && awaitingIncremental) {
            awaitingIncremental = false;
            const px = Math.max(0, Math.min(this.width - 16, x - 8));
            const py = Math.max(0, Math.min(this.height - 16, y - 8));
            // Paint crisp white marker square around clicked coordinates
            this.fillRect(px, py, 16, 16, 255, 255, 255);
            socket.write(this.buildPatchMessage(px, py, 16, 16, rShift, gShift, bShift));
          }
          continue;
        }
        if (msgType === 6) {
          // ClientCutText
          if (buf.byteLength < 8) return;
          const len = buf.readUInt32BE(4);
          if (buf.byteLength < 8 + len) return;
          const text = buf.subarray(8, 8 + len).toString('latin1');
          buf = buf.subarray(8 + len);
          this.receivedCutTexts.push(text);
          continue;
        }
        socket.destroy();
        return;
      }
    });
  }
}

function createFixtureAdapter(sessions: readonly NativeSession[]): Adapter {
  return {
    agent: 'codex',
    async list() {
      return [...sessions];
    },
    async lookup(id) {
      const found = sessions.find((s) => s.nativeId === id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return found;
    },
    async read(id) {
      const found = sessions.find((s) => s.nativeId === id);
      if (!found) throw new PierError('session_not_found', 'Not found', 404);
      return {
        session: found,
        access: { mode: 'reply' },
        messages: [
          {
            id: 'm1',
            turnId: 't1',
            role: 'assistant',
            text: 'Remote screen observation test session ready.',
          },
        ],
      };
    },
    async send() {
      return { nativeId: sessions[0]?.nativeId ?? 'unknown' };
    },
  };
}

test('unit: DES VNC Auth vectors, KeySym mapping, loopback/port policy, and stateful RFB read-only filter', async () => {
  // 1. Official FIPS 46-3 DES ECB test vectors
  const vec1 = desEncryptBlock(
    Buffer.from('0123456789abcdef', 'hex'),
    Buffer.from('133457799bbcdff1', 'hex'),
  );
  assert.equal(Buffer.from(vec1).toString('hex'), '85e813540f0ab405');

  const vec2 = desEncryptBlock(
    Buffer.from('0123456789abcdef', 'hex'),
    Buffer.from('0123456789abcdef', 'hex'),
  );
  assert.equal(Buffer.from(vec2).toString('hex'), '56cc09e7cfdc4cef');

  // VNC challenge encryption uses first 8 chars only and is deterministic
  const challenge = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const r1 = vncEncryptChallenge(challenge, 'secret12');
  const r2 = vncEncryptChallenge(challenge, 'secret12extra');
  const r3 = vncEncryptChallenge(challenge, 'different');
  assert.equal(r1.byteLength, 16);
  assert.deepEqual(r1, r2);
  assert.notDeepEqual(r1, r3);

  // 2. KeySym mapping
  assert.equal(keyboardEventToKeysym({ key: 'A', code: 'KeyA' }), 0x41);
  assert.equal(keyboardEventToKeysym({ key: 'Enter', code: 'Enter' }), 0xff0d);
  assert.equal(keyboardEventToKeysym({ key: 'Escape', code: 'Escape' }), 0xff1b);
  assert.equal(keyboardEventToKeysym({ key: 'ArrowUp', code: 'ArrowUp' }), 0xff52);
  assert.equal(keyboardEventToKeysym({ key: 'Shift', code: 'ShiftRight' }), 0xffe2);
  assert.equal(keyboardEventToKeysym({ key: '中', code: '' }), 0x01000000 | '中'.codePointAt(0)!);

  // 3. Strict SSRF loopback host & port allowlist policy
  assert.equal(assertLoopbackHost(undefined), '127.0.0.1');
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLoopbackHost('::1'), '::1');
  for (const badHost of [
    'localhost',
    '0.0.0.0',
    '127.0.0.2',
    '10.0.0.1',
    '192.168.1.5',
    '169.254.169.254',
    '::ffff:127.0.0.1',
    'example.com',
  ]) {
    assert.throws(
      () => assertLoopbackHost(badHost),
      (err: unknown) =>
        err instanceof PierError && err.code === 'screen_host_forbidden' && err.status === 403,
    );
  }
  assert.equal(assertAllowedPort(5900, [[5900, 5999]]), 5900);
  assert.equal(assertAllowedPort(5999, [[5900, 5999]]), 5999);
  for (const badPort of [22, 80, 443, 5899, 6000, 8080]) {
    assert.throws(
      () => assertAllowedPort(badPort, [[5900, 5999]]),
      (err: unknown) =>
        err instanceof PierError && err.code === 'screen_port_forbidden' && err.status === 403,
    );
  }

  // 3b. Passive OS listener table parsers (Linux /proc/net/tcp + tcp6, macOS lsof) -> 0 TCP handshakes
  const sampleProcTcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:170D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001 0 12345', // 127.0.0.1:5901 LISTEN
    '   1: 00000000:170E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001 0 12346', // 0.0.0.0:5902 LISTEN
    '   2: 0100007F:170F 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1001 0 12347', // ESTABLISHED (ignore)
    '   3: 0501A8C0:1710 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001 0 12348', // 192.168.1.5:5904 (non-loopback, ignore)
  ].join('\n');
  assert.deepEqual([...parseProcNetTcp(sampleProcTcp, 'ipv4', 'LE')], [5901, 5902]);

  const sampleProcTcp6 = [
    '  sl  local_address                         remote_address                        st',
    '   0: 00000000000000000000000001000000:170D 00000000000000000000000000000000:0000 0A', // [::1]:5901 LISTEN
    '   1: 00000000000000000000000000000000:1711 00000000000000000000000000000000:0000 0A', // [::]:5905 LISTEN
    '   2: 0000000000000000FFFF00000100007F:1712 00000000000000000000000000000000:0000 0A', // [::ffff:127.0.0.1]:5906 LISTEN
  ].join('\n');
  assert.deepEqual([...parseProcNetTcp(sampleProcTcp6, 'ipv6', 'LE')], [5901, 5905, 5906]);

  const lsofParsed = parseLsofListenOutput(
    [
      'p123',
      'f7',
      'n127.0.0.1:5901',
      'f8',
      'n[::1]:5903',
      'f9',
      'n*:5900',
      'f10',
      'n10.0.0.8:5909',
    ].join('\n'),
  );
  assert.deepEqual(
    [...lsofParsed.ipv4Ports].sort((a, b) => a - b),
    [5900, 5901],
  );
  assert.deepEqual([...lsofParsed.ipv6Ports], [5903]);

  const linuxPassive = await detectPassiveLoopbackListeners([5901, 5902, 5904, 5905], {
    platform: 'linux',
    byteOrder: 'LE',
    readProcFile: async (p) => (p.endsWith('tcp6') ? sampleProcTcp6 : sampleProcTcp),
  });
  assert.ok(linuxPassive);
  assert.deepEqual(
    [...linuxPassive.entries()],
    [
      [5901, '127.0.0.1'],
      [5902, '127.0.0.1'],
      [5905, '::1'],
    ],
  );

  const darwinPassive = await detectPassiveLoopbackListeners([5900, 5901, 5903, 5909], {
    platform: 'darwin',
    runLsof: async () => 'p1\nn127.0.0.1:5901\nn[::1]:5903\nn*:5900\nn10.0.0.8:5909\n',
  });
  assert.ok(darwinPassive);
  assert.deepEqual(
    [...darwinPassive.entries()],
    [
      [5900, '127.0.0.1'],
      [5901, '127.0.0.1'],
      [5903, '::1'],
    ],
  );

  const unreadablePassive = await detectPassiveLoopbackListeners([5901], {
    platform: 'linux',
    readProcFile: async () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(unreadablePassive, null);

  // 4. Stateful RfbReadOnlyFilter across 1-byte fragmentation and coalesced input/control frames
  const filter = new RfbReadOnlyFilter();
  const fbuReq = Buffer.from([3, 0, 0, 0, 0, 0, 0x01, 0x40, 0x00, 0xc8]); // 10B
  const keyEv = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]); // 8B (MUST DROP)
  const ptrEv = Buffer.from([5, 1, 0, 50, 0, 60]); // 6B (MUST DROP)
  const cutPayload = Buffer.from('clipboard-secret-text', 'latin1');
  const cutEv = Buffer.concat([
    Buffer.from([6, 0, 0, 0, 0, 0, 0, cutPayload.byteLength]),
    cutPayload,
  ]); // 8 + 21B (MUST DROP)
  const setEnc = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]); // 8B (ALLOW)

  const streamPayload = Buffer.concat([
    Buffer.from('RFB 003.008\n', 'ascii'), // 12B version
    Buffer.from([1]), // security type None
    Buffer.from([1]), // ClientInit shared=1
    setEnc,
    keyEv,
    ptrEv,
    fbuReq,
    cutEv,
    fbuReq,
  ]);

  // Feed 1 byte at a time to stress arbitrary TCP/WS fragmentation
  const forwardedParts: Buffer[] = [];
  for (let i = 0; i < streamPayload.byteLength; i++) {
    const res = filter.processClientBytes(streamPayload.subarray(i, i + 1));
    assert.equal(res.error, undefined);
    forwardedParts.push(...res.forward);
  }
  const forwarded = Buffer.concat(forwardedParts);
  const expectedForwarded = Buffer.concat([
    Buffer.from('RFB 003.008\n', 'ascii'),
    Buffer.from([1]),
    Buffer.from([1]),
    setEnc,
    fbuReq,
    fbuReq,
  ]);
  assert.deepEqual(forwarded, expectedForwarded);
  const stats = filter.getStats();
  assert.equal(stats.droppedKeyEvents, 1);
  assert.equal(stats.droppedPointerEvents, 1);
  assert.equal(stats.droppedCutTexts, 1);
  assert.equal(stats.forwardedMessages, 3);

  // Unknown message type in read-only mode fails closed
  const badRes = filter.processClientBytes(Buffer.from([255, 0, 0, 0]));
  assert.ok(badRes.error);

  // 5. RFB 3.3 / 3.7 / 3.8 version negotiation & bilingual error mapper unit checks
  assert.deepEqual(parseRfbVersionBanner('RFB 003.003\n'), { major: 3, minor: 3 });
  assert.deepEqual(parseRfbVersionBanner('RFB 003.007\n'), { major: 3, minor: 7 });
  assert.deepEqual(parseRfbVersionBanner('RFB 003.008\n'), { major: 3, minor: 8 });
  assert.equal(parseRfbVersionBanner('HTTP/1.1 200'), undefined);
  assert.equal(negotiateRfbMinor(2, 9), undefined);
  assert.equal(negotiateRfbMinor(3, 3), 3);
  assert.equal(negotiateRfbMinor(3, 5), 3);
  assert.equal(negotiateRfbMinor(3, 7), 7);
  assert.equal(negotiateRfbMinor(3, 8), 8);
  assert.equal(negotiateRfbMinor(3, 889), 8);
  assert.equal(negotiateRfbMinor(4, 0), 8);

  const lockoutZh = describeScreenError('Too many security failures', false);
  assert.equal(lockoutZh.kind, 'too_many_security_failures');
  assert.equal(lockoutZh.noAutoRetry, true);
  assert.equal(isNoAutoRetryScreenError('Too many security failures'), true);
  assert.match(lockoutZh.title, /锁定/);
  assert.equal(lockoutZh.rawDetail, 'Too many security failures');
  const lockoutEn = describeScreenError('Too many security failures', true);
  assert.match(lockoutEn.title, /locked/i);

  const authZh = describeScreenError('VNC authentication failed', false);
  assert.equal(authZh.kind, 'auth_failed');
  assert.equal(authZh.noAutoRetry, true);

  const refusedEn = describeScreenError('vnc_connect_failed: ECONNREFUSED', true);
  assert.equal(refusedEn.kind, 'connection_refused');
  assert.equal(refusedEn.noAutoRetry, false);

  // 6. RfbReadOnlyFilter across RFB 3.3 (None + VNC Auth + pipelined drain + Invalid 0) and RFB 3.7
  {
    // RFB 3.3 None with 1-byte server & client fragmentation
    const f33None = new RfbReadOnlyFilter();
    const server33None = Buffer.concat([
      Buffer.from('RFB 003.003\n', 'ascii'),
      Buffer.from([0, 0, 0, 1]), // securityType = 1 (None)
    ]);
    for (let i = 0; i < server33None.byteLength; i++) {
      f33None.observeServerBytes(server33None.subarray(i, i + 1));
    }
    const client33None = Buffer.concat([
      Buffer.from('RFB 003.003\n', 'ascii'),
      Buffer.from([1]), // ClientInit directly (NO client securityType byte in 3.3!)
      setEnc,
      keyEv,
      ptrEv,
      fbuReq,
      cutEv,
    ]);
    const outParts: Buffer[] = [];
    for (let i = 0; i < client33None.byteLength; i++) {
      const res = f33None.processClientBytes(client33None.subarray(i, i + 1));
      assert.equal(res.error, undefined);
      outParts.push(...res.forward);
    }
    assert.equal(f33None.getNegotiatedMinor(), 3);
    assert.deepEqual(
      Buffer.concat(outParts),
      Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), Buffer.from([1]), setEnc, fbuReq]),
    );
    assert.equal(f33None.getStats().droppedTotal, 3);
    assert.equal(f33None.getStats().forwardedMessages, 2);
  }

  {
    // RFB 3.3 VNC Auth: 16B DES response + 1B ClientInit allowed, key/pointer stripped
    const f33Auth = new RfbReadOnlyFilter();
    f33Auth.observeServerBytes(
      Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), Buffer.from([0, 0, 0, 2])]),
    );
    const desResp = Buffer.alloc(16, 0xab);
    const client33Auth = Buffer.concat([
      Buffer.from('RFB 003.003\n', 'ascii'),
      desResp,
      Buffer.from([1]),
      keyEv,
      fbuReq,
      ptrEv,
    ]);
    const outParts: Buffer[] = [];
    for (let i = 0; i < client33Auth.byteLength; i++) {
      const res = f33Auth.processClientBytes(client33Auth.subarray(i, i + 1));
      assert.equal(res.error, undefined);
      outParts.push(...res.forward);
    }
    assert.deepEqual(
      Buffer.concat(outParts),
      Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), desResp, Buffer.from([1]), fbuReq]),
    );
    assert.equal(f33Auth.getStats().droppedKeyEvents, 1);
    assert.equal(f33Auth.getStats().droppedPointerEvents, 1);
  }

  {
    // RFB 3.3 pipelined ClientInit before server 4B securityType arrives -> drained cleanly without deadlock
    const f33Pipe = new RfbReadOnlyFilter();
    f33Pipe.observeServerBytes(Buffer.from('RFB 003.003\n', 'ascii'));
    const early = f33Pipe.processClientBytes(
      Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), Buffer.from([1]), keyEv, fbuReq]),
    );
    assert.equal(early.error, undefined);
    assert.deepEqual(Buffer.concat(early.forward), Buffer.from('RFB 003.003\n', 'ascii'));
    assert.equal(f33Pipe.hasPendingClientBytes(), true);
    f33Pipe.observeServerBytes(Buffer.from([0, 0, 0, 1]));
    const drained = f33Pipe.drainPendingClientBytes();
    assert.equal(drained.error, undefined);
    assert.deepEqual(Buffer.concat(drained.forward), Buffer.concat([Buffer.from([1]), fbuReq]));
    assert.equal(f33Pipe.getStats().droppedKeyEvents, 1);
  }

  {
    // RFB 3.3 server Invalid (0) rejects unexpected post-rejection client bytes cleanly
    const f33Invalid = new RfbReadOnlyFilter();
    f33Invalid.observeServerBytes(
      Buffer.concat([Buffer.from('RFB 003.003\n', 'ascii'), Buffer.from([0, 0, 0, 0])]),
    );
    const vRes = f33Invalid.processClientBytes(Buffer.from('RFB 003.003\n', 'ascii'));
    assert.equal(vRes.error, undefined);
    const postRes = f33Invalid.processClientBytes(Buffer.from([1]));
    assert.match(postRes.error ?? '', /rejected by server/);
  }

  {
    // RFB 3.7 None & VNC Auth
    const f37 = new RfbReadOnlyFilter();
    f37.observeServerBytes(Buffer.from('RFB 003.007\n', 'ascii'));
    const res37 = f37.processClientBytes(
      Buffer.concat([
        Buffer.from('RFB 003.007\n', 'ascii'),
        Buffer.from([1]), // chosen None
        Buffer.from([1]), // ClientInit
        ptrEv,
        fbuReq,
      ]),
    );
    assert.equal(res37.error, undefined);
    assert.equal(f37.getNegotiatedMinor(), 7);
    assert.deepEqual(
      Buffer.concat(res37.forward),
      Buffer.concat([
        Buffer.from('RFB 003.007\n', 'ascii'),
        Buffer.from([1]),
        Buffer.from([1]),
        fbuReq,
      ]),
    );
    assert.equal(f37.getStats().droppedPointerEvents, 1);
  }
});

test(
  'RFB 003.003 (None & VNC Auth & Lockout) and RFB 003.007 tunnel E2E + 10s detect TTL cache',
  { timeout: 60_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-screen-rfb33-'));
    const hubStateDir = join(workDir, 'hub-state');
    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const rfb33None = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'RFB 3.3 None Desktop',
      protocolVersion: '3.3',
    });
    const rfb33Auth = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'RFB 3.3 Auth Desktop',
      protocolVersion: '3.3',
      password: 'rfb33-secret',
    });
    const rfb33Locked = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'RFB 3.3 Locked Desktop',
      protocolVersion: '3.3',
      rejectReason: 'Too many security failures',
    });
    const rfb37None = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'RFB 3.7 None Desktop',
      protocolVersion: '3.7',
    });

    const [p33None, p33Auth, p33Locked, p37None] = await Promise.all([
      rfb33None.listen(),
      rfb33Auth.listen(),
      rfb33Locked.listen(),
      rfb37None.listen(),
    ]);
    t.after(async () => {
      await Promise.all([
        rfb33None.close(),
        rfb33Auth.close(),
        rfb33Locked.close(),
        rfb37None.close(),
      ]);
    });

    const detectPorts = [p33None, p33Auth, p33Locked, p37None];
    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'RFB33 Compat Hub',
      plugins: [
        createScreenPlugin({
          allowedPorts: detectPorts,
          detectPorts,
          detectTimeoutMs: 250,
          detectCacheTtlMs: 10_000,
          autoVncPasswd: false,
        }),
      ],
      bindings: [
        {
          source: '000000000000000000000002',
          adapter: createFixtureAdapter([
            {
              nativeId: 'rfb33-session',
              title: 'RFB 3.3 Compat Session',
              cwd: workDir,
              updatedAt: new Date().toISOString(),
              activity: { state: 'idle' },
            },
          ]),
        },
      ],
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const screenApi = new ScreenClient(hubApi);
    const sessionId = (await hubApi.list()).sessions[0]!.id;

    // 1. Default passive OS discovery finds all four loopback listeners with ZERO TCP handshakes
    //    (so TigerVNC / RealVNC / Apple Screen Sharing security blacklists are NEVER incremented!).
    const firstDetect = await screenApi.targets({ sessionId });
    assert.equal(firstDetect.targets.length, 4);
    for (const port of [p33None, p33Auth, p33Locked, p37None]) {
      const found = firstDetect.targets.find((item) => item.port === port);
      assert.ok(found, `Passive detect must find listening loopback port ${port}`);
      assert.equal(found.isRfb, true);
      if (process.platform === 'linux' || process.platform === 'darwin') {
        assert.equal(found.discovery, 'passive');
      }
    }

    // 2. Zero-TCP-handshake guarantee + 10s TTL cache: repeated calls & explicit refresh=true MUST NOT poke VNC!
    const expectedAfterPassive =
      process.platform === 'linux' || process.platform === 'darwin' ? 0 : 1;
    assert.equal(
      rfb33None.totalConnections,
      expectedAfterPassive,
      'Passive detect must open 0 TCP sockets to VNC server',
    );
    assert.equal(
      rfb33Locked.totalConnections,
      expectedAfterPassive,
      'Passive detect must open 0 TCP sockets to locked VNC server',
    );
    const cachedDetect1 = await screenApi.targets({ sessionId });
    const cachedDetect2 = await screenApi.targets({ sessionId });
    assert.equal(cachedDetect1.detectedAt, firstDetect.detectedAt);
    assert.equal(cachedDetect2.detectedAt, firstDetect.detectedAt);
    assert.equal(rfb33None.totalConnections, expectedAfterPassive);
    assert.equal(rfb33Locked.totalConnections, expectedAfterPassive);

    // Explicit refresh=true bypasses cache and re-reads OS listener table — STILL 0 TCP connections on Linux/macOS!
    const refreshedDetect = await screenApi.targets({ sessionId, refresh: true });
    assert.equal(refreshedDetect.targets.length, 4);
    assert.equal(
      rfb33Locked.totalConnections,
      process.platform === 'linux' || process.platform === 'darwin' ? 0 : 2,
      'Explicit refresh=true must not poke locked VNC server under passive discovery',
    );

    const wsBase = hubUrl.replace(/^http/, 'ws') + '/api/plugins/screen/ws';
    const fbuReq = Buffer.from([3, 0, 0, 0, 0, 0, 0x00, 0xa0, 0x00, 0x78]); // 160x120
    const smuggledKey = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]);
    const smuggledPtr = Buffer.from([5, 1, 0, 20, 0, 30]);
    const smuggledCut = Buffer.concat([
      Buffer.from([6, 0, 0, 0, 0, 0, 0, 4]),
      Buffer.from('test', 'latin1'),
    ]);
    const expectedFrameBytes = 4 + 12 + 160 * 120 * 4 + 12 + 4;

    // 3. RFB 003.003 None over read-only tunnel: 4B secType=1, NO SecurityResult, direct ClientInit, input stripped
    {
      const ticket = await screenApi.issueTicket({ sessionId, port: p33None, readOnly: true });
      const ws = await connectWsOpen(`${wsBase}?ticket=${ticket.ticket}`, { Origin: hubUrl });
      const reader = new WsBinaryReader(ws);
      assert.equal((await reader.readExact(12)).toString('ascii'), 'RFB 003.003\n');
      ws.send(Buffer.from('RFB 003.003\n', 'ascii'));
      assert.equal((await reader.readExact(4)).readUInt32BE(0), 1);
      // RFB 3.3 None skips SecurityResult -> send ClientInit directly!
      ws.send(Buffer.from([1]));
      const initHdr = await reader.readExact(24);
      assert.equal(initHdr.readUInt16BE(0), 160);
      assert.equal(initHdr.readUInt16BE(2), 120);
      const desktopName = (await reader.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'RFB 3.3 None Desktop');
      ws.send(Buffer.concat([fbuReq, smuggledKey, smuggledPtr, smuggledCut, fbuReq]));
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal(rfb33None.fbuRequestCount, 2);
      assert.equal(rfb33None.receivedKeys.length, 0);
      assert.equal(rfb33None.receivedPointers.length, 0);
      assert.equal(rfb33None.receivedCutTexts.length, 0);
      ws.close(1000, 'done 3.3 none');
      await waitFor(() => rfb33None.activeConnections.size === 0, 'rfb33None closed');
    }

    // 4. RFB 003.003 VNC Auth over read-only tunnel: 4B secType=2 + 16B challenge -> 16B DES -> 4B OK -> ClientInit
    {
      const ticket = await screenApi.issueTicket({ sessionId, port: p33Auth, readOnly: true });
      const ws = await connectWsOpen(`${wsBase}?ticket=${ticket.ticket}`, { Origin: hubUrl });
      const reader = new WsBinaryReader(ws);
      assert.equal((await reader.readExact(12)).toString('ascii'), 'RFB 003.003\n');
      ws.send(Buffer.from('RFB 003.003\n', 'ascii'));
      assert.equal((await reader.readExact(4)).readUInt32BE(0), 2);
      const challenge = await reader.readExact(16);
      ws.send(Buffer.from(vncEncryptChallenge(challenge, 'rfb33-secret')));
      assert.equal((await reader.readExact(4)).readUInt32BE(0), 0); // SecurityResult OK
      ws.send(Buffer.from([1])); // ClientInit
      const initHdr = await reader.readExact(24);
      const desktopName = (await reader.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'RFB 3.3 Auth Desktop');
      ws.send(Buffer.concat([smuggledKey, fbuReq, smuggledPtr]));
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal(rfb33Auth.fbuRequestCount, 1);
      assert.equal(rfb33Auth.receivedKeys.length, 0);
      assert.equal(rfb33Auth.receivedPointers.length, 0);
      ws.close(1000, 'done 3.3 auth');
      await waitFor(() => rfb33Auth.activeConnections.size === 0, 'rfb33Auth closed');
    }

    // 5. RFB 003.007 None over read-only tunnel: 1B count + list -> 1B [1] -> NO SecurityResult -> direct ClientInit
    {
      const ticket = await screenApi.issueTicket({ sessionId, port: p37None, readOnly: true });
      const ws = await connectWsOpen(`${wsBase}?ticket=${ticket.ticket}`, { Origin: hubUrl });
      const reader = new WsBinaryReader(ws);
      assert.equal((await reader.readExact(12)).toString('ascii'), 'RFB 003.007\n');
      ws.send(Buffer.from('RFB 003.007\n', 'ascii'));
      const secList = await reader.readExact(2);
      assert.deepEqual([...secList], [1, 1]);
      ws.send(Buffer.from([1, 1])); // choose None + immediate ClientInit (no SecurityResult in 3.7!)
      const initHdr = await reader.readExact(24);
      const desktopName = (await reader.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'RFB 3.7 None Desktop');
      ws.send(Buffer.concat([smuggledKey, fbuReq, smuggledPtr]));
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal(rfb37None.fbuRequestCount, 1);
      assert.equal(rfb37None.receivedKeys.length, 0);
      assert.equal(rfb37None.receivedPointers.length, 0);
      ws.close(1000, 'done 3.7 none');
      await waitFor(() => rfb37None.activeConnections.size === 0, 'rfb37None closed');
    }
  },
);

test(
  'dual-process Hub + remote DeviceNode cross-device VNC tunnel E2E: detect, SSRF block, ticket replay, Share Token 403, server-enforced read-only, CLI, throughput & SIGKILL 0-leak teardown',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-screen-e2e-'));
    const hubStateDir = join(workDir, 'hub-state');
    const nodeStateDir = join(workDir, 'node-state');
    await mkdir(hubStateDir, { recursive: true, mode: 0o700 });
    await mkdir(nodeStateDir, { recursive: true, mode: 0o700 });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // 1. Start Mock RFB 3.8 TCP server on ephemeral loopback port.
    const mockRfb = new MockRfbServer({ width: 320, height: 200, name: 'Remote Box Display :0' });
    const vncPort = await mockRfb.listen();
    t.after(() => mockRfb.close());

    const allowedPorts: readonly (number | readonly [number, number])[] = [[5900, 5999], vncPort];
    const detectPorts = [vncPort];

    // Configure Hub with real @ai-pier/plugin-screen plus an inspector hook to verify direct node SSRF checks.
    const baseScreenPlugin = createScreenPlugin({
      allowedPorts,
      detectPorts,
      detectTimeoutMs: 250,
    });
    let screenHost!: PierPluginServerHost;
    const hubScreenPlugin = {
      ...baseScreenPlugin,
      server(host: PierPluginServerHost) {
        screenHost = host;
        return baseScreenPlugin.server?.(host);
      },
    };

    let localSessionId = '';
    const localSession: NativeSession = {
      nativeId: 'local-screen',
      title: 'Local Screen Session',
      cwd: workDir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };

    const policy: HubAuthPolicy = {
      resolvePrincipal(req) {
        const user = req.headers['x-test-user'];
        if (typeof user === 'string' && user.trim()) {
          return { id: user.trim(), role: 'user' };
        }
        return undefined;
      },
      authorizeSession(principal, action, ctx) {
        if (principal.role === 'admin') return true;
        if (principal.id === 'alice' && ctx.sessionId === localSessionId) return true;
        if (principal.id === 'viewer' && ctx.sessionId === localSessionId) {
          return action === 'read';
        }
        return false;
      },
    };

    const hub = await createPierHub({
      stateDir: hubStateDir,
      name: 'Screen E2E Hub',
      plugins: [hubScreenPlugin],
      bindings: [
        { source: '000000000000000000000001', adapter: createFixtureAdapter([localSession]) },
      ],
      policy,
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen();
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const screenApi = new ScreenClient(hubApi);
    localSessionId = (await hubApi.list()).sessions[0]?.id ?? '';
    assert.ok(localSessionId, 'Expected fixture session ID from Hub');

    // 2. Spawn REAL second OS process (`pier serve`) with @ai-pier/plugin-screen and pair as remote DeviceNode owned by 'alice'.
    const nodePort = await freePort();
    await writeFile(
      join(nodeStateDir, 'plugins.json'),
      JSON.stringify([
        {
          id: 'screen',
          module: screenPluginEntry,
          options: {
            allowedPorts,
            detectPorts,
            detectTimeoutMs: 250,
            autoVncPasswd: false,
          },
        },
      ]),
    );
    const remoteProc = await spawnPierServe(t, {
      stateDir: nodeStateDir,
      port: nodePort,
    });
    const nodeLocalApi = new PierClient({ baseUrl: remoteProc.baseUrl, token: remoteProc.token });
    const pairAlice = await hub.issuePairCode({ ownerId: 'alice', origin: hubUrl });
    await nodeLocalApi.pairDeviceWithCode({
      origin: hubUrl,
      code: pairAlice.code,
      name: 'Remote VNC Devbox',
    });
    const remoteDeviceId = (await nodeLocalApi.devices()).id;
    await waitFor(() => hub.hub.online(remoteDeviceId), 'remote DeviceNode online');

    // 3. Verify GET /api/plugins/screen/targets detects the Mock RFB 3.8 server across the remote DeviceNode.
    const detectStart = performance.now();
    const remoteTargets = await screenApi.targets({ deviceId: remoteDeviceId });
    const detectElapsedMs = performance.now() - detectStart;
    assert.equal(remoteTargets.deviceId, remoteDeviceId);
    assert.equal(remoteTargets.online, true);
    assert.equal(remoteTargets.pluginAvailable, true);
    assert.equal(remoteTargets.targets.length, 1);
    assert.equal(remoteTargets.targets[0].host, '127.0.0.1');
    assert.equal(remoteTargets.targets[0].port, vncPort);
    assert.equal(remoteTargets.targets[0].isRfb, true);
    if (process.platform === 'linux' || process.platform === 'darwin') {
      assert.equal(remoteTargets.targets[0].discovery, 'passive');
      assert.equal(mockRfb.totalConnections, 0, 'Remote passive detect must open 0 TCP sockets');
    } else {
      assert.equal(remoteTargets.targets[0].rfbVersion, 'RFB 003.008');
    }

    // Verify `pier screen status` CLI works end-to-end and outputs valid JSON!
    const cliStart = performance.now();
    const { stdout: cliStdout } = await run(process.execPath, [cliEntry, 'screen', 'status'], {
      env: {
        ...process.env,
        PIER_HOST: '127.0.0.1',
        PIER_PORT: new URL(hubUrl).port,
        PIER_PLUGINS: screenPluginEntry,
        PIER_STATE_DIR: hubStateDir,
      },
    });
    const cliElapsedMs = performance.now() - cliStart;
    const cliStatus = JSON.parse(cliStdout) as ScreenStatusResponse;
    const remoteEntry = cliStatus.devices.find((d) => d.deviceId === remoteDeviceId);
    assert.ok(remoteEntry?.pluginAvailable);
    assert.equal(remoteEntry.targets.length, 1);
    assert.equal(remoteEntry.targets[0].port, vncPort);

    // 4. Verify strict SSRF non-loopback & disallowed-port blocking at BOTH Hub HTTP and remote DeviceNode stream layers!
    for (const badHost of ['169.254.169.254', '10.0.0.1', '192.168.1.20', 'localhost', '0.0.0.0']) {
      const ticketRes = await fetch(hubUrl + '/api/plugins/screen/ticket', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + hub.masterToken,
        },
        body: JSON.stringify({ deviceId: remoteDeviceId, host: badHost, port: vncPort }),
      });
      assert.equal(ticketRes.status, 403, `Hub must block non-loopback host ${badHost}`);

      // Local Hub node() synchronously rejects SSRF directly with 403 PierError
      await assert.rejects(
        () =>
          screenHost.openDeviceStream(hub.hubId, {
            streamType: 'screen',
            params: { host: badHost, port: vncPort },
          }),
        (err: unknown) =>
          err instanceof PierError && err.code === 'screen_host_forbidden' && err.status === 403,
      );

      // Remote DeviceNode independently blocks SSRF before any TCP dial (either rejecting or immediately closing 4003)
      let remoteBlocked = false;
      try {
        const badStream = await screenHost.openDeviceStream(remoteDeviceId, {
          streamType: 'screen',
          params: { host: badHost, port: vncPort },
        });
        const closeInfo = await new Promise<{ code?: number; reason?: string }>((resolveClose) => {
          badStream.onClose((info) => resolveClose(info));
        });
        assert.equal(closeInfo.code, 4003);
        assert.match(closeInfo.reason ?? '', /screen_host_forbidden/);
        remoteBlocked = true;
      } catch (err) {
        assert.ok(
          err instanceof PierError && err.code === 'screen_host_forbidden' && err.status === 403,
        );
        remoteBlocked = true;
      }
      assert.equal(remoteBlocked, true, `Remote DeviceNode must block SSRF host ${badHost}`);
    }

    // Disallowed port (SSH port 22) MUST be blocked with 403 at Hub, local Node, and remote DeviceNode!
    const badPortRes = await fetch(hubUrl + '/api/plugins/screen/ticket', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + hub.masterToken,
      },
      body: JSON.stringify({ deviceId: remoteDeviceId, host: '127.0.0.1', port: 22 }),
    });
    assert.equal(badPortRes.status, 403);
    await assert.rejects(
      () =>
        screenHost.openDeviceStream(hub.hubId, {
          streamType: 'screen',
          params: { host: '127.0.0.1', port: 22 },
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'screen_port_forbidden' && err.status === 403,
    );
    {
      let remotePortBlocked = false;
      try {
        const badPortStream = await screenHost.openDeviceStream(remoteDeviceId, {
          streamType: 'screen',
          params: { host: '127.0.0.1', port: 22 },
        });
        const closeInfo = await new Promise<{ code?: number; reason?: string }>((resolveClose) => {
          badPortStream.onClose((info) => resolveClose(info));
        });
        assert.equal(closeInfo.code, 4003);
        assert.match(closeInfo.reason ?? '', /screen_port_forbidden/);
        remotePortBlocked = true;
      } catch (err) {
        assert.ok(
          err instanceof PierError && err.code === 'screen_port_forbidden' && err.status === 403,
        );
        remotePortBlocked = true;
      }
      assert.equal(remotePortBlocked, true);
    }
    await waitFor(
      () => hub.hub.activeStreamCount(remoteDeviceId) === 0,
      'blocked streams cleaned up',
    );

    // 5. Verify Share Token is ALWAYS rejected with 403, and multi-tenant read vs reply permissions are enforced!
    const shareGrant = await hub.issueSessionGrant(localSessionId, { mode: 'reply' });
    const shareTargetsRes = await fetch(
      hubUrl + '/api/plugins/screen/targets?sessionId=' + encodeURIComponent(localSessionId),
      { headers: { authorization: 'Bearer ' + shareGrant.token } },
    );
    assert.equal(shareTargetsRes.status, 403);

    const shareTicketRes = await fetch(hubUrl + '/api/plugins/screen/ticket', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + shareGrant.token,
      },
      body: JSON.stringify({ sessionId: localSessionId, port: vncPort, readOnly: true }),
    });
    assert.equal(shareTicketRes.status, 403);

    // 'viewer' has only `read` on localSessionId -> readOnly ticket allowed, interactive ticket rejected 403!
    const viewerTargetsRes = await fetch(
      hubUrl + '/api/plugins/screen/targets?sessionId=' + encodeURIComponent(localSessionId),
      { headers: { 'x-test-user': 'viewer' } },
    );
    assert.equal(viewerTargetsRes.status, 200);
    const viewerTargetsBody = (await viewerTargetsRes.json()) as ScreenTargetsResponse;
    assert.equal(viewerTargetsBody.canControl, false);

    const viewerReadTicketRes = await fetch(hubUrl + '/api/plugins/screen/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'viewer' },
      body: JSON.stringify({ sessionId: localSessionId, port: vncPort, readOnly: true }),
    });
    assert.equal(viewerReadTicketRes.status, 200);

    const viewerWriteTicketRes = await fetch(hubUrl + '/api/plugins/screen/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'viewer' },
      body: JSON.stringify({ sessionId: localSessionId, port: vncPort, readOnly: false }),
    });
    assert.equal(viewerWriteTicketRes.status, 403);

    // Unauthorized user 'mallory' gets 403 even on nonexistent session (authorize BEFORE lookup -> no oracle).
    const malloryOracleRes = await fetch(
      hubUrl +
        '/api/plugins/screen/targets?sessionId=codex.000000000000000000000001.does-not-exist',
      { headers: { 'x-test-user': 'mallory' } },
    );
    assert.equal(malloryOracleRes.status, 403);

    // 6. Verify one-time Ticket + Origin check + Replay rejection + Share Token WS rejection!
    const wsBase = hubUrl.replace(/^http/, 'ws') + '/api/plugins/screen/ws';
    const roTicket = await screenApi.issueTicket({
      deviceId: remoteDeviceId,
      host: '127.0.0.1',
      port: vncPort,
      readOnly: true,
    });
    assert.equal(roTicket.readOnly, true);
    assert.ok(roTicket.ttlMs <= 30_000);

    // Evil Origin & null Origin rejected 403 without consuming ticket
    assert.equal(
      (
        await connectWsExpectStatus(`${wsBase}?ticket=${roTicket.ticket}`, {
          Origin: 'https://evil.example',
        })
      ).status,
      403,
    );
    assert.equal(
      (await connectWsExpectStatus(`${wsBase}?ticket=${roTicket.ticket}`, { Origin: 'null' }))
        .status,
      403,
    );
    // Share Token on WS rejected 403
    assert.equal(
      (
        await connectWsExpectStatus(`${wsBase}?ticket=${roTicket.ticket}`, {
          Origin: hubUrl,
          Authorization: 'Bearer ' + shareGrant.token,
        })
      ).status,
      403,
    );

    // 7. Server-Enforced Read-Only E2E across remote DeviceNode outbound WSS tunnel!
    mockRfb.resetEvents();
    const firstFrameStart = performance.now();
    const roWs = await connectWsOpen(`${wsBase}?ticket=${roTicket.ticket}`, { Origin: hubUrl });
    const roReader = new WsBinaryReader(roWs);

    // Replaying the EXACT same one-time ticket MUST be rejected with 401!
    assert.equal(
      (await connectWsExpectStatus(`${wsBase}?ticket=${roTicket.ticket}`, { Origin: hubUrl }))
        .status,
      401,
    );

    // Complete RFB 3.8 handshake over the cross-device tunnel
    const serverVer = await roReader.readExact(12);
    assert.equal(serverVer.toString('ascii'), 'RFB 003.008\n');
    roWs.send(Buffer.from('RFB 003.008\n', 'ascii'));
    const secCount = await roReader.readExact(1);
    assert.equal(secCount[0], 1);
    const secTypes = await roReader.readExact(1);
    assert.equal(secTypes[0], 1);
    roWs.send(Buffer.from([1])); // choose None
    const secResult = await roReader.readExact(4);
    assert.equal(secResult.readUInt32BE(0), 0);
    roWs.send(Buffer.from([1])); // ClientInit shared=1

    const serverInitHdr = await roReader.readExact(24);
    assert.equal(serverInitHdr.readUInt16BE(0), 320);
    assert.equal(serverInitHdr.readUInt16BE(2), 200);
    const nameLen = serverInitHdr.readUInt32BE(20);
    const serverName = (await roReader.readExact(nameLen)).toString('utf8');
    assert.equal(serverName, 'Remote Box Display :0');

    // Request full framebuffer update AND attempt to smuggle KeyEvent (4), PointerEvent (5), ClientCutText (6)
    const fbuReq = Buffer.from([3, 0, 0, 0, 0, 0, 0x01, 0x40, 0x00, 0xc8]);
    const smuggledKey = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]);
    const smuggledPtr = Buffer.from([5, 1, 0, 80, 0, 90]);
    const smuggledCut = Buffer.concat([
      Buffer.from([6, 0, 0, 0, 0, 0, 0, 5]),
      Buffer.from('hello', 'latin1'),
    ]);
    // Pack forbidden input packets right between two valid FramebufferUpdateRequests!
    roWs.send(Buffer.concat([fbuReq, smuggledKey, smuggledPtr, smuggledCut, fbuReq]));

    // Read BOTH full frames (Raw 320x200x4 = 256,000B + CopyRect 16B + headers = 256,032B per frame!)
    const expectedFrameBytes = 4 + 12 + 320 * 200 * 4 + 12 + 4;
    const frame1 = await roReader.readExact(expectedFrameBytes);
    const tunnelFirstFrameMs = performance.now() - firstFrameStart;
    assert.equal(frame1[0], 0); // FramebufferUpdate
    assert.equal(frame1.readUInt16BE(2), 2); // 2 rects (Raw + CopyRect)
    const frame2 = await roReader.readExact(expectedFrameBytes);
    assert.equal(frame2[0], 0);

    // Server MUST have received BOTH FramebufferUpdateRequests and ZERO keyboard/mouse/clipboard packets!
    assert.equal(mockRfb.fbuRequestCount, 2);
    assert.equal(mockRfb.receivedKeys.length, 0, 'Hub MUST strip KeyEvent in readOnly mode');
    assert.equal(
      mockRfb.receivedPointers.length,
      0,
      'Hub MUST strip PointerEvent in readOnly mode',
    );
    assert.equal(
      mockRfb.receivedCutTexts.length,
      0,
      'Hub MUST strip ClientCutText in readOnly mode',
    );

    // Clean disconnect -> 0 active streams and 0 active TCP connections on Mock RFB!
    roWs.close(1000, 'done readonly');
    await waitFor(
      () => hub.hub.activeStreamCount(remoteDeviceId) === 0 && mockRfb.activeConnections.size === 0,
      'clean disconnect tears down stream and TCP socket',
    );

    // 8. Interactive Mode + Sustained Throughput Benchmark (16 full frames = 4.0 MiB across processes)
    mockRfb.resetEvents();
    const rwTicket = await screenApi.issueTicket({
      deviceId: remoteDeviceId,
      host: '127.0.0.1',
      port: vncPort,
      readOnly: false,
    });
    assert.equal(rwTicket.readOnly, false);
    const rwWs = await connectWsOpen(`${wsBase}?ticket=${rwTicket.ticket}`, { Origin: hubUrl });
    const rwReader = new WsBinaryReader(rwWs);

    // Handshake
    await rwReader.readExact(12);
    rwWs.send(Buffer.from('RFB 003.008\n', 'ascii'));
    await rwReader.readExact(2);
    rwWs.send(Buffer.from([1]));
    await rwReader.readExact(4);
    rwWs.send(Buffer.from([1]));
    const rwInit = await rwReader.readExact(24);
    await rwReader.readExact(rwInit.readUInt32BE(20));

    // Send KeyEvent & PointerEvent in interactive mode -> MUST arrive at remote Mock RFB!
    rwWs.send(Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x58])); // 'X' down
    rwWs.send(Buffer.from([5, 1, 0, 123, 0, 77])); // left click (123, 77)
    await waitFor(
      () => mockRfb.receivedKeys.length === 1 && mockRfb.receivedPointers.length === 1,
      'interactive key & pointer reached remote RFB server',
    );
    assert.deepEqual(mockRfb.receivedKeys[0], { down: true, keysym: 0x58 });
    assert.deepEqual(mockRfb.receivedPointers[0], { buttonMask: 1, x: 123, y: 77 });

    // Throughput benchmark: pull 16 full 320x200x32bpp frames (~4 MiB) across real dual-process WSS tunnel
    const benchFrames = 16;
    const benchStart = performance.now();
    for (let i = 0; i < benchFrames; i++) {
      rwWs.send(fbuReq);
    }
    let benchBytes = 0;
    for (let i = 0; i < benchFrames; i++) {
      const f = await rwReader.readExact(expectedFrameBytes);
      benchBytes += f.byteLength;
    }
    const benchMs = performance.now() - benchStart;
    const throughputMiBs = benchBytes / (1024 * 1024) / (benchMs / 1000);

    // 9. SIGKILL abrupt remote DeviceNode crash -> instant teardown, activeStreams === 0, zero TCP leaks!
    assert.equal(hub.hub.activeStreamCount(remoteDeviceId), 1);
    assert.equal(mockRfb.activeConnections.size, 1);

    const wsClosedPromise = new Promise<number>((resolveClose) =>
      rwWs.once('close', () => resolveClose(performance.now())),
    );
    const killStart = performance.now();
    remoteProc.child.kill('SIGKILL');
    const wsClosedAt = await wsClosedPromise;
    const teardownMs = wsClosedAt - killStart;

    assert.ok(teardownMs < 2000, `SIGKILL teardown took too long: ${teardownMs.toFixed(1)}ms`);
    await waitFor(
      () =>
        hub.hub.activeStreamCount(remoteDeviceId) === 0 &&
        hub.hub.pendingStreamCount(remoteDeviceId) === 0 &&
        mockRfb.activeConnections.size === 0,
      'zero streams and zero TCP connections after SIGKILL',
    );
    assert.equal(hub.hub.online(remoteDeviceId), false);

    t.diagnostic(
      `[perf] dual-process VNC E2E: detect=${detectElapsedMs.toFixed(1)}ms cli=${cliElapsedMs.toFixed(1)}ms firstFrame=${tunnelFirstFrameMs.toFixed(1)}ms throughput=${throughputMiBs.toFixed(1)} MiB/s (${(benchBytes / (1024 * 1024)).toFixed(2)} MiB in ${benchMs.toFixed(1)}ms) sigkillTeardown=${teardownMs.toFixed(1)}ms activeStreams=0 tcpLeaks=0`,
    );
  },
);

test(
  'Playwright real Web E2E (pier serve): Screen side-pane Canvas Raw+CopyRect pixel rendering, VNC Auth password prompt, interactive click echo, Capture to Composer (never auto-sends), and Desktop 1440px & Mobile 390px Light/Dark zero-overflow verification',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-screen-web-'));
    const stateDir = join(workDir, 'state');
    const projectDir = join(workDir, 'project');
    const sendLogFile = join(workDir, 'send-count.txt');
    const runtimeEntry = join(workDir, 'fixture-screen-rt.mjs');
    const runtimeConfig = join(workDir, 'runtimes.json');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(projectDir, { recursive: true });
    await writeFile(sendLogFile, '0');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // Primary Mock RFB 3.8 server (None auth) + RFB 3.8 VNC Auth + RFB 3.3 (None, VNC Auth, Lockout) + RFB 3.7 None
    const primaryRfb = new MockRfbServer({
      width: 320,
      height: 200,
      name: 'Devbox Desktop :0',
      protocolVersion: '3.8',
    });
    const authRfb = new MockRfbServer({
      width: 240,
      height: 160,
      name: 'Protected Desktop :1',
      protocolVersion: '3.8',
      password: 'pier-vnc',
    });
    const rfb33None = new MockRfbServer({
      width: 280,
      height: 180,
      name: 'Legacy RFB 3.3 None :2',
      protocolVersion: '3.3',
    });
    const rfb33Auth = new MockRfbServer({
      width: 260,
      height: 170,
      name: 'Legacy RFB 3.3 Auth :3',
      protocolVersion: '3.3',
      password: 'rfb33-pw',
    });
    const rfb33Locked = new MockRfbServer({
      width: 240,
      height: 160,
      name: 'Locked RFB 3.3 :4',
      protocolVersion: '3.3',
      rejectReason: 'Too many security failures',
    });
    const rfb37None = new MockRfbServer({
      width: 300,
      height: 180,
      name: 'RFB 3.7 None :5',
      protocolVersion: '3.7',
    });

    // Allocate 6 distinct ephemeral ports in sorted order so primaryRfb (3.8 None) is deterministically targets[0]
    const portSet = new Set<number>();
    while (portSet.size < 6) {
      portSet.add(await freePort());
    }
    const [pPrimary, pAuth, p33None, p33Auth, p33Locked, p37None] = [...portSet].sort(
      (a, b) => a - b,
    );
    const primaryPort = await primaryRfb.listen(pPrimary);
    const authPort = await authRfb.listen(pAuth);
    const rfb33NonePort = await rfb33None.listen(p33None);
    const rfb33AuthPort = await rfb33Auth.listen(p33Auth);
    const rfb33LockedPort = await rfb33Locked.listen(p33Locked);
    const rfb37NonePort = await rfb37None.listen(p37None);
    t.after(async () => {
      await Promise.all([
        primaryRfb.close(),
        authRfb.close(),
        rfb33None.close(),
        rfb33Auth.close(),
        rfb33Locked.close(),
        rfb37None.close(),
      ]);
    });

    await writeFile(
      runtimeEntry,
      `
import { readFileSync, writeFileSync } from 'node:fs';

export default {
  protocolVersion: 1,
  id: 'fixture-screen-rt',
  label: 'Fixture Screen Runtime',
  create({ options }) {
    const session = {
      nativeId: 'screen-demo',
      title: '远程桌面观测联调会话',
      cwd: options.cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    return {
      source: options.cwd,
      adapter: {
        agent: 'fixture-screen-rt',
        supportsImageInput: true,
        async list() {
          return [session];
        },
        async lookup(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return session;
        },
        async read(id) {
          if (id !== session.nativeId) throw new Error('missing session');
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'm-1',
                role: 'assistant',
                text: '点击右上角「屏幕」标签即可观测远端桌面，并可将实时画面截屏回填至输入框草稿。',
                at: session.updatedAt,
              },
            ],
          };
        },
        async send(id) {
          const prev = Number(readFileSync(options.sendLogFile, 'utf8') || '0');
          writeFileSync(options.sendLogFile, String(prev + 1));
          return { nativeId: id };
        },
      },
    };
  },
};
`,
    );
    await writeFile(
      runtimeConfig,
      JSON.stringify([{ module: runtimeEntry, options: { cwd: projectDir, sendLogFile } }]),
    );

    await writeFile(
      join(stateDir, 'plugins.json'),
      JSON.stringify([
        {
          id: 'screen',
          module: screenPluginEntry,
          options: {
            allowedPorts: [
              [5900, 5999],
              primaryPort,
              authPort,
              rfb33NonePort,
              rfb33AuthPort,
              rfb33LockedPort,
              rfb37NonePort,
            ],
            detectPorts: [
              primaryPort,
              authPort,
              rfb33NonePort,
              rfb33AuthPort,
              rfb33LockedPort,
              rfb37NonePort,
            ],
            detectTimeoutMs: 250,
            autoVncPasswd: false,
          },
        },
      ]),
    );

    const servePort = await freePort();
    const { baseUrl, token } = await spawnPierServe(t, {
      stateDir,
      port: servePort,
      env: {
        PIER_RUNTIME_CONFIG: runtimeConfig,
      },
    });

    const screenshotDir = process.env.PIER_SAVE_SCREENSHOTS_DIR;
    if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(token));
    await page.locator('[data-testid="session-row"]').first().click();
    await page.waitForSelector('[data-testid="reply-input"]');
    const screenTrigger = page.locator(
      '[data-testid="plugin-sidepane-trigger"][data-plugin="screen"]',
    );
    await screenTrigger.waitFor();

    // 1. Open the Screen side-pane tab -> auto-detects loopback targets & connects in safe View-Only mode!
    const uiOpenStart = performance.now();
    await screenTrigger.click();
    await page.waitForSelector('[data-testid="pier-screen-pane"][data-screen-status="connected"]');
    await waitFor(async () => {
      const frames = await page.getAttribute(
        '[data-testid="pier-screen-pane"]',
        'data-screen-frames',
      );
      return Number(frames || '0') >= 1;
    }, 'Canvas rendered first RFB 3.8 frame');
    const uiFirstFrameMs = performance.now() - uiOpenStart;

    const firstFrameBadge = await page
      .locator('[data-testid="screen-first-frame-ms"]')
      .textContent();
    assert.equal(
      await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-mode'),
      'readonly',
      'Must default to View-Only mode',
    );

    // 2. Verify Canvas pixels actually rendered the exact Raw (4-quadrant + cyan block) & CopyRect (cloned cyan block) colors!
    const readCanvasRgb = (x: number, y: number) =>
      page.evaluate(
        ({ px, py }) => {
          const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="screen-canvas"]');
          if (!canvas) throw new Error('missing screen canvas');
          const ctx2d = canvas.getContext('2d');
          if (!ctx2d) throw new Error('missing 2d context');
          const d = ctx2d.getImageData(px, py, 1, 1).data;
          return [d[0], d[1], d[2], d[3]];
        },
        { px: x, py: y },
      );

    assert.deepEqual(
      await readCanvasRgb(80, 50),
      [220, 38, 38, 255],
      'Top-left quadrant must be Red',
    );
    assert.deepEqual(
      await readCanvasRgb(240, 50),
      [22, 163, 74, 255],
      'Top-right quadrant must be Green',
    );
    assert.deepEqual(
      await readCanvasRgb(80, 150),
      [37, 99, 235, 255],
      'Bottom-left quadrant must be Blue',
    );
    assert.deepEqual(
      await readCanvasRgb(200, 150),
      [234, 179, 8, 255],
      'Bottom-right quadrant must be Gold',
    );
    assert.deepEqual(await readCanvasRgb(20, 20), [6, 182, 212, 255], 'Source Raw cyan block');
    assert.deepEqual(
      await readCanvasRgb(270, 150),
      [6, 182, 212, 255],
      'CopyRect target at (260..300, 140..180) must clone the Cyan block pixel-for-pixel',
    );

    // 3. Clicking canvas in View-Only mode must send 0 PointerEvents to the RFB server!
    const canvasLoc = page.locator('[data-testid="screen-canvas"]');
    await canvasLoc.click({ position: { x: 40, y: 40 } });
    await delay(120);
    assert.equal(primaryRfb.receivedPointers.length, 0);

    // 4. Switch to Interactive mode, click Canvas center, and verify pointer arrives at RFB server & white click-echo renders!
    await page.click('[data-testid="screen-mode-toggle"]');
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-mode')) ===
          'interactive' &&
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        Number(await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) >=
          1,
      'Interactive mode reconnected and rendered frame',
    );

    const box = await canvasLoc.boundingBox();
    assert.ok(box && box.width > 50 && box.height > 50);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await waitFor(
      () => primaryRfb.receivedPointers.some((p) => p.buttonMask === 1),
      'Canvas click reached RFB server',
    );
    const clickEv = primaryRfb.receivedPointers.find((p) => p.buttonMask === 1)!;
    assert.ok(
      Math.abs(clickEv.x - 160) <= 4 && Math.abs(clickEv.y - 100) <= 4,
      `Expected click near (160, 100), got (${clickEv.x}, ${clickEv.y})`,
    );

    // Verify server's white click-echo patch painted onto the browser canvas!
    await waitFor(async () => {
      const [r, g, b] = await readCanvasRgb(160, 100);
      return r === 255 && g === 255 && b === 255;
    }, 'White interactive click-echo pixel rendered on Canvas');

    // Also press 'A' key on focused canvas -> arrives at RFB server!
    await page.keyboard.press('KeyA');
    await waitFor(
      () => primaryRfb.receivedKeys.some((k) => k.down && (k.keysym === 0x61 || k.keysym === 0x41)),
      'KeyEvent reached RFB server',
    );

    // 5. Click "截屏回传对话" -> PNG screenshot & contextual draft inserted into Composer, NEVER auto-sent!
    await page.click('[data-testid="screen-capture-btn"]');
    const textarea = page.locator('[data-testid="reply-input"]');
    await waitFor(async () => {
      const val = await editorRawValue(textarea);
      return val.includes('320×200');
    }, 'Composer received screen capture text');
    await page.waitForSelector('.draft-photos img');
    assert.equal(await page.locator('.draft-photos img').count(), 1);
    const isFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'reply-input',
    );
    assert.equal(isFocused, true, 'Composer textarea must be focused after capture');
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0', 'Capture must NEVER auto-send');

    // Helper asserting zero horizontal overflow on both viewport and Screen pane
    const assertZeroOverflow = async (label: string) => {
      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
        const pane = document.querySelector<HTMLElement>('[data-testid="pier-screen-pane"]');
        const paneOverflow = pane ? pane.scrollWidth - pane.clientWidth : 0;
        return { docOverflow, paneOverflow };
      });
      assert.ok(
        metrics.docOverflow <= 1,
        `Document horizontal overflow at ${label}: ${metrics.docOverflow}px`,
      );
      assert.ok(
        metrics.paneOverflow <= 1,
        `Screen pane horizontal overflow at ${label}: ${metrics.paneOverflow}px`,
      );
    };

    // Capture Desktop 1440px Light (Screen + Composer PNG draft)
    await assertZeroOverflow('desktop-1440-light');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-light.png') });
    }

    // Toggle Dark Theme -> verify & capture Desktop 1440px Dark
    const darkToggle = page.locator(
      'button.rail-btn[aria-label*="深色"], button.rail-btn[aria-label*="dark" i]',
    );
    await darkToggle.click();
    await delay(180);
    await assertZeroOverflow('desktop-1440-dark');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-dark.png') });
    }

    // 6. Test VNC Auth (password) flow in UI: select authPort target, submit 'pier-vnc', verify render & zero storage persistence!
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${authPort}`,
    );
    await page.waitForSelector('[data-testid="screen-auth-form"]');
    await page.fill('[data-testid="screen-auth-input"]', 'pier-vnc');
    await page.click('[data-testid="screen-auth-submit"]');
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        (await page.locator('[data-testid="screen-dims"]').textContent()) === '240×160' &&
        Number(await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) >=
          1,
      'VNC Auth password desktop connected and rendered',
    );
    const leakedPassword = await page.evaluate(() => {
      const checkStorage = (s: Storage) => {
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          if (k && (s.getItem(k) || '').includes('pier-vnc')) return true;
        }
        return false;
      };
      return checkStorage(localStorage) || checkStorage(sessionStorage);
    });
    assert.equal(leakedPassword, false, 'VNC password MUST NEVER be persisted in browser storage');

    // 6b. Test RFB 003.003 None in real browser -> negotiates RFB 003.003, skips SecurityResult, renders exact pixels!
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb33NonePort}`,
    );
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        (await page.locator('[data-testid="screen-dims"]').textContent()) === '280×180' &&
        Number(await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) >=
          1,
      'RFB 003.003 None desktop connected and rendered',
    );
    assert.equal(rfb33None.lastClientVersion, 'RFB 003.003');
    assert.deepEqual(
      await readCanvasRgb(60, 40),
      [220, 38, 38, 255],
      'RFB 3.3 None top-left quadrant must be Red',
    );

    // 6c. Test RFB 003.003 VNC Auth: wrong password -> bilingual error banner (no auto-retry!) -> Reconnect + valid password!
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb33AuthPort}`,
    );
    await page.waitForSelector('[data-testid="screen-auth-form"]');
    await page.fill('[data-testid="screen-auth-input"]', 'wrong-pw');
    await page.click('[data-testid="screen-auth-submit"]');
    await page.waitForSelector('[data-testid="screen-error"][data-error-kind="auth_failed"]');
    const authFailConns = rfb33Auth.totalConnections;
    await delay(350);
    assert.equal(
      rfb33Auth.totalConnections,
      authFailConns,
      'Must NOT auto-retry after RFB 3.3 auth failure',
    );
    await page.click('[data-testid="screen-card-reconnect-btn"]');
    await page.waitForSelector('[data-testid="screen-auth-form"]');
    await page.fill('[data-testid="screen-auth-input"]', 'rfb33-pw');
    await page.click('[data-testid="screen-auth-submit"]');
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        (await page.locator('[data-testid="screen-dims"]').textContent()) === '260×170' &&
        Number(await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) >=
          1,
      'RFB 003.003 VNC Auth desktop connected and rendered',
    );
    assert.equal(rfb33Auth.lastClientVersion, 'RFB 003.003');

    // 6d. Test RFB 003.007 None in real browser -> negotiates RFB 003.007, skips SecurityResult, renders exact pixels!
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb37NonePort}`,
    );
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        (await page.locator('[data-testid="screen-dims"]').textContent()) === '300×180' &&
        Number(await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-frames')) >=
          1,
      'RFB 003.007 None desktop connected and rendered',
    );
    assert.equal(rfb37None.lastClientVersion, 'RFB 003.007');
    assert.deepEqual(
      await readCanvasRgb(200, 40),
      [22, 163, 74, 255],
      'RFB 3.7 None top-right quadrant must be Green',
    );

    // Helper asserting state card is centered vertically & horizontally inside screen stage
    const assertCardCentered = async (label: string) => {
      const boxInfo = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>('[data-testid="screen-stage"]');
        const card = document.querySelector<HTMLElement>('[data-testid="screen-empty-state"]');
        if (!stage || !card) return null;
        const sr = stage.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        return {
          stageW: sr.width,
          stageH: sr.height,
          cardW: cr.width,
          cardH: cr.height,
          dy: Math.abs(cr.top + cr.height / 2 - (sr.top + sr.height / 2)),
          dx: Math.abs(cr.left + cr.width / 2 - (sr.left + sr.width / 2)),
          insideStage: cr.top >= sr.top - 1 && cr.bottom <= sr.bottom + 1,
        };
      });
      assert.ok(boxInfo, `Missing stage or card at ${label}`);
      assert.ok(
        boxInfo.dx <= 4 && boxInfo.dy <= 4,
        `Card not centered at ${label}: dx=${boxInfo.dx.toFixed(1)}px dy=${boxInfo.dy.toFixed(1)}px (stage=${boxInfo.stageW}x${boxInfo.stageH}, card=${boxInfo.cardW}x${boxInfo.cardH})`,
      );
      assert.equal(boxInfo.insideStage, true, `Card clipped outside stage at ${label}`);
    };

    // 6e. Test RFB 003.003 "Too many security failures" -> centered bilingual Alert Banner, zero bare red text, zero auto-retry!
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb33LockedPort}`,
    );
    await page.waitForSelector(
      '[data-testid="screen-error"][data-error-kind="too_many_security_failures"]',
    );
    const errorText = (await page.locator('[data-testid="screen-error"]').textContent()) || '';
    assert.match(errorText, /锁定/, 'Expected friendly Chinese lockout explanation');
    assert.match(errorText, /Too many security failures/, 'Expected raw protocol detail preserved');
    const errorInsideCard = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="screen-empty-state"]');
      const alert = document.querySelector('[data-testid="screen-error"]');
      return Boolean(card && alert && card.contains(alert));
    });
    assert.equal(
      errorInsideCard,
      true,
      'Alert banner must live cleanly inside the centered state card (no bare red strip)',
    );
    const lockedConnsAfterErr = rfb33Locked.totalConnections;
    await delay(400);
    assert.equal(
      rfb33Locked.totalConnections,
      lockedConnsAfterErr,
      'Must NEVER auto-retry after Too many security failures',
    );

    // Desktop 1440px Dark Error Card centering + screenshot
    await assertZeroOverflow('desktop-1440-dark-error');
    await assertCardCentered('desktop-1440-dark-error');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-dark-error.png') });
    }

    // Desktop 1440px Light Error Card centering + screenshot (toggling theme keeps desktop docked pane mounted)
    const lightToggleForErr = page.locator(
      'button.rail-btn[aria-label*="浅色"], button.rail-btn[aria-label*="light" i]',
    );
    await lightToggleForErr.first().click();
    await delay(150);
    await assertZeroOverflow('desktop-1440-light-error');
    await assertCardCentered('desktop-1440-light-error');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-light-error.png') });
    }

    // Mobile 390px Light Error Card centering + screenshot (docked -> drawer remounts tab, so re-select locked endpoint)
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    await page.waitForSelector('[data-testid="screen-target-select"]');
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb33LockedPort}`,
    );
    await page.waitForSelector(
      '[data-testid="screen-error"][data-error-kind="too_many_security_failures"]',
    );
    await assertZeroOverflow('mobile-390-light-error');
    await assertCardCentered('mobile-390-light-error');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-light-error.png') });
    }

    // Switch back to Desktop Dark -> Mobile 390px Dark Error Card centering + screenshot
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(150);
    await darkToggle.click();
    await delay(150);
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    await page.waitForSelector('[data-testid="screen-target-select"]');
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${rfb33LockedPort}`,
    );
    await page.waitForSelector(
      '[data-testid="screen-error"][data-error-kind="too_many_security_failures"]',
    );
    await assertZeroOverflow('mobile-390-dark-error');
    await assertCardCentered('mobile-390-dark-error');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-dark-error.png') });
    }

    // Return to Desktop Dark for the remaining existing flow checks
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(150);

    // Switch back to primary colorful 320x200 desktop for Mobile 390px visual checks
    await pickPierSelectOption(
      page,
      page.getByTestId('screen-target-select'),
      `127.0.0.1:${primaryPort}`,
    );
    await waitFor(
      async () =>
        (await page.getAttribute('[data-testid="pier-screen-pane"]', 'data-screen-status')) ===
          'connected' &&
        (await page.locator('[data-testid="screen-dims"]').textContent()) === '320×200',
      'Primary desktop reconnected for mobile checks',
    );

    // 7. Mobile 390x844 Dark & Light zero-overflow verification!
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    await assertZeroOverflow('mobile-390-dark');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-dark.png') });
    }

    // Toggle back to Light via desktop rail, then return to Mobile 390x844 so the drawer stays open cleanly
    await page.setViewportSize({ width: 1440, height: 900 });
    await delay(120);
    const lightToggle = page.locator(
      'button.rail-btn[aria-label*="浅色"], button.rail-btn[aria-label*="light" i]',
    );
    await lightToggle.first().click();
    await delay(120);
    await page.setViewportSize({ width: 390, height: 844 });
    await delay(200);
    await assertZeroOverflow('mobile-390-light');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-light.png') });
    }

    // Disconnect cleanly -> verify centered Disconnected card & zero TCP leaks on all Mock RFB servers!
    await page.click('[data-testid="screen-disconnect-btn"]');
    await page.waitForSelector('[data-testid="screen-empty-state"]');
    await waitFor(
      () =>
        primaryRfb.activeConnections.size === 0 &&
        authRfb.activeConnections.size === 0 &&
        rfb33None.activeConnections.size === 0 &&
        rfb33Auth.activeConnections.size === 0 &&
        rfb33Locked.activeConnections.size === 0 &&
        rfb37None.activeConnections.size === 0,
      'Zero active Mock RFB TCP connections after browser disconnect',
    );
    await assertZeroOverflow('mobile-390-light-disconnected');
    await assertCardCentered('mobile-390-light-disconnected');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-light-disconnected.png') });
      await page.setViewportSize({ width: 1440, height: 900 });
      await delay(180);
      // Docked remount reconnects targets[0], so disconnect cleanly on desktop to capture desktop disconnected cards
      const desktopDisconnect = page.locator('[data-testid="screen-disconnect-btn"]');
      if (await desktopDisconnect.isVisible()) {
        await desktopDisconnect.click();
        await page.waitForSelector('[data-testid="screen-empty-state"]');
      }
      await assertZeroOverflow('desktop-1440-light-disconnected');
      await assertCardCentered('desktop-1440-light-disconnected');
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-light-disconnected.png') });
      await darkToggle.click();
      await delay(150);
      await assertZeroOverflow('desktop-1440-dark-disconnected');
      await assertCardCentered('desktop-1440-dark-disconnected');
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-dark-disconnected.png') });
      await lightToggle.first().click();
      await delay(120);
      await page.setViewportSize({ width: 390, height: 844 });
      await delay(180);
      const mobileDisconnect = page.locator('[data-testid="screen-disconnect-btn"]');
      if (await mobileDisconnect.isVisible()) {
        await mobileDisconnect.click();
      }
    }

    // 8. Stop all Mock RFB servers and click Rescan (forces refresh=true, bypassing 10s cache!) -> verify friendly VNC startup Empty State!
    await Promise.all([
      primaryRfb.close(),
      authRfb.close(),
      rfb33None.close(),
      rfb33Auth.close(),
      rfb33Locked.close(),
      rfb37None.close(),
    ]);
    await page.click('[data-testid="screen-rescan-btn"]');
    await page.waitForSelector('[data-testid="screen-empty-state"]');
    await waitFor(async () => {
      const text = (await page.locator('[data-testid="screen-empty-state"]').textContent()) || '';
      return text.includes('x11vnc') && text.includes('tigervncserver');
    }, 'Empty state displays x11vnc and tigervncserver guidance');
    await assertZeroOverflow('mobile-390-empty');
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, 'screen-mobile-empty.png') });
      await page.setViewportSize({ width: 1440, height: 900 });
      await delay(150);
      await assertZeroOverflow('desktop-1440-empty');
      await page.screenshot({ path: join(screenshotDir, 'screen-desktop-empty.png') });
    }

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
    assert.equal((await readFile(sendLogFile, 'utf8')).trim(), '0', 'Zero messages auto-sent');

    t.diagnostic(
      `[perf] Playwright real-browser Screen E2E: uiOpenToFirstFrame=${uiFirstFrameMs.toFixed(1)}ms clientFirstFrameBadge=${firstFrameBadge?.trim()} pageErrors=0 consoleErrors=0`,
    );
  },
);

test(
  'host-side transparent ~/.vnc/passwd auto-auth: golden TigerVNC vector, 0600 guard, RFB 3.8 & 3.3 zero-prompt read-only tunnel, and mismatch fallback',
  { timeout: 60_000 },
  async (t: TestContext) => {
    // 1. Golden TigerVNC `vncpasswd -f` vector ("test1234" -> 70685069802a5e92) + DES round-trip
    const goldenHex = '70685069802a5e92';
    const goldenBytes = Buffer.from(goldenHex, 'hex');
    assert.equal(vncDeobfuscatePasswd(goldenBytes), 'test1234');
    assert.equal(Buffer.from(vncObfuscatePasswd('test1234')).toString('hex'), goldenHex);
    const sampleBlock = Buffer.from('0123456789abcdef', 'hex');
    const sampleKey = Buffer.from('133457799bbcdff1', 'hex');
    assert.deepEqual(
      Buffer.from(desDecryptBlock(desEncryptBlock(sampleBlock, sampleKey), sampleKey)),
      sampleBlock,
    );

    const workDir = await mkdtemp(join(tmpdir(), 'pier-screen-autoauth-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    // 2. Owner-only 0600 file permission enforcement
    const badPermPath = join(workDir, 'passwd-0644');
    await writeFile(badPermPath, goldenBytes, { mode: 0o644 });
    if (typeof process.getuid === 'function') {
      assert.equal(
        loadLocalVncPasswdSync(badPermPath),
        null,
        'Group/world-readable passwd file must be refused',
      );
    }

    const goodPasswdPath = join(workDir, 'passwd-0600');
    await writeFile(goodPasswdPath, goldenBytes, { mode: 0o600 });
    const loaded = loadLocalVncPasswdSync(goodPasswdPath);
    assert.ok(loaded);
    assert.equal(loaded.password, 'test1234');

    // 3. Real RFB 3.8 + RFB 3.3 VncAuth servers + mismatched server
    const rfb38Auth = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'AutoAuth RFB 3.8',
      protocolVersion: '3.8',
      password: 'test1234',
    });
    const rfb33Auth = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'AutoAuth RFB 3.3',
      protocolVersion: '3.3',
      password: 'test1234',
    });
    const rfbMismatch = new MockRfbServer({
      width: 160,
      height: 120,
      name: 'Mismatch VncAuth',
      protocolVersion: '3.8',
      password: 'other-pw',
    });
    const [p38, p33, pMismatch] = await Promise.all([
      rfb38Auth.listen(),
      rfb33Auth.listen(),
      rfbMismatch.listen(),
    ]);
    t.after(() => Promise.all([rfb38Auth.close(), rfb33Auth.close(), rfbMismatch.close()]));

    const stateDir = join(workDir, 'state');
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const session: NativeSession = {
      nativeId: 'autoauth-sess',
      title: 'AutoAuth Session',
      cwd: workDir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };
    const hub = await createPierHub({
      stateDir,
      name: 'AutoAuth Hub',
      plugins: [
        createScreenPlugin({
          allowedPorts: [p38, p33, pMismatch],
          detectPorts: [p38, p33, pMismatch],
          autoVncPasswd: goodPasswdPath,
        }),
      ],
      bindings: [
        {
          adapter: {
            agent: 'codex',
            list: async () => [session],
            lookup: async () => session,
            read: async () => ({
              session,
              messages: [],
              access: { mode: 'reply' as const },
            }),
            send: async () => ({ nativeId: 'autoauth-sess' }),
          },
          source: workDir,
          label: 'Codex',
        },
      ],
    });
    t.after(() => hub.close());
    const hubUrl = await hub.listen({ host: '127.0.0.1', port: 0 });
    const hubApi = new PierClient({ baseUrl: hubUrl, token: hub.masterToken });
    const screenApi = new ScreenClient(hubApi);
    const sessionId = (await hubApi.list()).sessions[0]!.id;
    const wsBase = hubUrl.replace(/^http/, 'ws') + '/api/plugins/screen/ws';
    const fbuReq = Buffer.from([3, 0, 0, 0, 0, 0, 0x00, 0xa0, 0x00, 0x78]);
    const smuggledKey = Buffer.from([4, 1, 0, 0, 0, 0, 0, 0x41]);
    const expectedFrameBytes = 4 + 12 + 160 * 120 * 4;

    // 3a. RFB 3.8: host transparently solves VncAuth; browser receives SecurityType=None (1) + SecurityResult=OK + ServerInit!
    {
      const ticket = await screenApi.issueTicket({ sessionId, port: p38, readOnly: true });
      const ws = await connectWsOpen(`${wsBase}?ticket=${ticket.ticket}`, { Origin: hubUrl });
      const reader = new WsBinaryReader(ws);
      assert.equal((await reader.readExact(12)).toString('ascii'), 'RFB 003.008\n');
      ws.send(Buffer.from('RFB 003.008\n', 'ascii'));
      const secOffer = await reader.readExact(2);
      assert.deepEqual([...secOffer], [1, 1], 'Browser must receive None (1) after host auto-auth');
      ws.send(Buffer.from([1])); // Browser selects None
      assert.equal((await reader.readExact(4)).readUInt32BE(0), 0); // SecurityResult OK
      ws.send(Buffer.from([1])); // ClientInit
      const initHdr = await reader.readExact(24);
      const desktopName = (await reader.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'AutoAuth RFB 3.8');
      ws.send(Buffer.concat([fbuReq, smuggledKey, fbuReq]));
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal((await reader.readExact(expectedFrameBytes))[0], 0);
      assert.equal(rfb38Auth.receivedKeys.length, 0, 'Read-only filter must still strip keys');
      ws.close(1000, 'done 3.8 auto-auth');
      await waitFor(() => rfb38Auth.activeConnections.size === 0, 'rfb38Auth closed');
    }

    // 3b. RFB 3.3: host transparently solves VncAuth; browser receives uint32 None (1) -> ClientInit -> ServerInit!
    {
      const ticket = await screenApi.issueTicket({ sessionId, port: p33, readOnly: true });
      const ws = await connectWsOpen(`${wsBase}?ticket=${ticket.ticket}`, { Origin: hubUrl });
      const reader = new WsBinaryReader(ws);
      assert.equal((await reader.readExact(12)).toString('ascii'), 'RFB 003.003\n');
      ws.send(Buffer.from('RFB 003.003\n', 'ascii'));
      assert.equal((await reader.readExact(4)).readUInt32BE(0), 1); // None
      ws.send(Buffer.from([1])); // ClientInit directly (RFB 3.3 None skips SecurityResult)
      const initHdr = await reader.readExact(24);
      const desktopName = (await reader.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'AutoAuth RFB 3.3');
      ws.close(1000, 'done 3.3 auto-auth');
      await waitFor(() => rfb33Auth.activeConnections.size === 0, 'rfb33Auth closed');
    }

    // 3c. Mismatch: wrong ~/.vnc/passwd fails once -> records mismatch cache -> next connection goes straight to manual VncAuth!
    {
      const ticket1 = await screenApi.issueTicket({ sessionId, port: pMismatch, readOnly: true });
      const ws1 = await connectWsOpen(`${wsBase}?ticket=${ticket1.ticket}`, { Origin: hubUrl });
      const reader1 = new WsBinaryReader(ws1);
      assert.equal((await reader1.readExact(12)).toString('ascii'), 'RFB 003.008\n');
      ws1.send(Buffer.from('RFB 003.008\n', 'ascii'));
      assert.equal((await reader1.readExact(1))[0], 0, 'Mismatch must emit count=0 failure reason');
      const reasonLen = (await reader1.readExact(4)).readUInt32BE(0);
      const reasonText = (await reader1.readExact(reasonLen)).toString('utf8');
      assert.match(reasonText, /~\/\.vnc\/passwd/);
      ws1.close(1000, 'done mismatch');
      await waitFor(() => rfbMismatch.activeConnections.size === 0, 'rfbMismatch 1 closed');

      // Second connection skips cached mismatched ~/.vnc/passwd and exposes VncAuth (2) for manual password!
      const ticket2 = await screenApi.issueTicket({ sessionId, port: pMismatch, readOnly: true });
      const ws2 = await connectWsOpen(`${wsBase}?ticket=${ticket2.ticket}`, { Origin: hubUrl });
      const reader2 = new WsBinaryReader(ws2);
      assert.equal((await reader2.readExact(12)).toString('ascii'), 'RFB 003.008\n');
      ws2.send(Buffer.from('RFB 003.008\n', 'ascii'));
      const secOffer2 = await reader2.readExact(2);
      assert.deepEqual(
        [...secOffer2],
        [1, 2],
        'Second connect must bypass mismatched auto-auth for manual VncAuth',
      );
      ws2.send(Buffer.from([2]));
      const challenge = await reader2.readExact(16);
      ws2.send(Buffer.from(vncEncryptChallenge(challenge, 'other-pw')));
      assert.equal((await reader2.readExact(4)).readUInt32BE(0), 0);
      ws2.send(Buffer.from([1]));
      const initHdr = await reader2.readExact(24);
      const desktopName = (await reader2.readExact(initHdr.readUInt32BE(20))).toString('utf8');
      assert.equal(desktopName, 'Mismatch VncAuth');
      ws2.close(1000, 'done manual fallback');
      await waitFor(() => rfbMismatch.activeConnections.size === 0, 'rfbMismatch 2 closed');
    }
  },
);
