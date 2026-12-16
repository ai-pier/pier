import { vncEncryptChallenge } from './des.ts';

export type RfbConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'error';

export interface RfbPixelFormat {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColor: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
  redShift: number;
  greenShift: number;
  blueShift: number;
}

export interface RfbDesktopInfo {
  width: number;
  height: number;
  name: string;
  serverVersion: string;
  negotiatedVersion: string;
}

export interface RfbMetrics {
  firstFrameMs: number | null;
  framesRendered: number;
  bytesReceived: number;
  rectanglesRendered: number;
}

export interface RfbClientCallbacks {
  onStateChange?(state: RfbConnectionState, detail?: string): void;
  onAuthRequired?(): void;
  onReady?(info: RfbDesktopInfo): void;
  onResize?(width: number, height: number): void;
  onFrame?(metrics: RfbMetrics): void;
  onBell?(): void;
  onServerCutText?(text: string): void;
  onClose?(code: number, reason: string): void;
}

type HandshakeStage =
  | 'server-version'
  | 'security-types-count'
  | 'security-types-list'
  | 'security-33-type'
  | 'security-reason-len'
  | 'security-reason-str'
  | 'vnc-auth-challenge'
  | 'vnc-auth-wait-password'
  | 'security-result'
  | 'security-fail-len'
  | 'security-fail-str'
  | 'server-init-header'
  | 'server-init-name'
  | 'normal';

type NormalStage =
  | 'msg-type'
  | 'fbu-header'
  | 'fbu-rect-header'
  | 'fbu-rect-raw'
  | 'fbu-rect-copyrect'
  | 'cmap-header'
  | 'cmap-entries'
  | 'cuttext-header'
  | 'cuttext-body';

const ENCODING_RAW = 0;
const ENCODING_COPYRECT = 1;
const ENCODING_DESKTOP_SIZE = -223;

const PREFERRED_CLIENT_PIXEL_FORMAT: RfbPixelFormat = {
  bitsPerPixel: 32,
  depth: 24,
  bigEndian: false,
  trueColor: true,
  redMax: 255,
  greenMax: 255,
  blueMax: 255,
  redShift: 0,
  greenShift: 8,
  blueShift: 16,
};

/** Efficient FIFO byte reader over chunked WebSocket binary frames. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  private headOffset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.byteLength;
  }

  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  read(count: number): Uint8Array | undefined {
    if (count === 0) return new Uint8Array(0);
    if (this.totalBytes < count) return undefined;

    const first = this.chunks[0];
    const firstAvail = first.byteLength - this.headOffset;
    if (firstAvail >= count) {
      const slice = first.subarray(this.headOffset, this.headOffset + count);
      this.headOffset += count;
      this.totalBytes -= count;
      if (this.headOffset >= first.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return slice;
    }

    const out = new Uint8Array(count);
    let written = 0;
    while (written < count) {
      const head = this.chunks[0];
      const avail = head.byteLength - this.headOffset;
      const take = Math.min(avail, count - written);
      out.set(head.subarray(this.headOffset, this.headOffset + take), written);
      written += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset >= head.byteLength) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }
}

function readU16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function readI32BE(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3];
}

function writeU16BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 8) & 0xff;
  buf[offset + 1] = val & 0xff;
}

function writeU32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function parsePixelFormat(buf: Uint8Array, offset: number): RfbPixelFormat {
  return {
    bitsPerPixel: buf[offset],
    depth: buf[offset + 1],
    bigEndian: buf[offset + 2] !== 0,
    trueColor: buf[offset + 3] !== 0,
    redMax: readU16BE(buf, offset + 4),
    greenMax: readU16BE(buf, offset + 6),
    blueMax: readU16BE(buf, offset + 8),
    redShift: buf[offset + 10],
    greenShift: buf[offset + 11],
    blueShift: buf[offset + 12],
  };
}

export function parseRfbVersionBanner(
  banner: string,
): { major: number; minor: number } | undefined {
  const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
  if (!match) return undefined;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
  };
}

export function negotiateRfbMinor(major: number, minor: number): 3 | 7 | 8 | undefined {
  if (major < 3) return undefined;
  if (major > 3 || minor >= 8) return 8;
  if (minor >= 7) return 7;
  return 3;
}

/**
 * Self-contained RFB 3.3 / 3.7 / 3.8 binary client rendering directly onto an HTMLCanvasElement.
 * Supports None (1) and VNC Auth (2), Raw (0), CopyRect (1), and DesktopSize (-223).
 */
export class RfbCanvasClient {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx2d: CanvasRenderingContext2D;
  private readonly callbacks: RfbClientCallbacks;
  private readonly readOnly: boolean;

  private ws?: WebSocket;
  private readonly queue = new ByteQueue();
  private state: RfbConnectionState = 'disconnected';
  private handshakeStage: HandshakeStage = 'server-version';
  private normalStage: NormalStage = 'msg-type';

  private serverVersion = '';
  private negotiatedMinor: 3 | 7 | 8 = 8;
  private securityCount = 0;
  private pendingReasonLen = 0;
  private pendingChallenge?: Uint8Array;
  private pendingNameLen = 0;

  private fbWidth = 0;
  private fbHeight = 0;
  private desktopName = '';
  private pixelFormat: RfbPixelFormat = { ...PREFERRED_CLIENT_PIXEL_FORMAT };
  private readonly colorMap = new Map<number, [number, number, number]>();

  private fbuRectsRemaining = 0;
  private fbuHadDrawableRect = false;
  private fbuSawResize = false;
  private rectX = 0;
  private rectY = 0;
  private rectW = 0;
  private rectH = 0;
  private rectEncoding = 0;
  private cmapFirstColor = 0;
  private cmapCount = 0;
  private cutTextLen = 0;

  private connectStartedAt = 0;
  private firstFrameMs: number | null = null;
  private framesRendered = 0;
  private bytesReceived = 0;
  private rectanglesRendered = 0;
  private closedByCaller = false;
  private readonly textDecoder = new TextDecoder('utf-8');

  constructor(
    canvas: HTMLCanvasElement,
    options: { readOnly: boolean; callbacks?: RfbClientCallbacks },
  ) {
    this.canvas = canvas;
    const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx2d) {
      throw new Error('Failed to initialize 2D canvas context for RFB renderer');
    }
    this.ctx2d = ctx2d;
    this.readOnly = options.readOnly;
    this.callbacks = options.callbacks ?? {};
  }

  get connectionState(): RfbConnectionState {
    return this.state;
  }

  get width(): number {
    return this.fbWidth;
  }

  get height(): number {
    return this.fbHeight;
  }

  getMetrics(): RfbMetrics {
    return {
      firstFrameMs: this.firstFrameMs,
      framesRendered: this.framesRendered,
      bytesReceived: this.bytesReceived,
      rectanglesRendered: this.rectanglesRendered,
    };
  }

  connect(wsUrl: string): void {
    this.disconnect();
    this.closedByCaller = false;
    this.queue.clear();
    this.handshakeStage = 'server-version';
    this.normalStage = 'msg-type';
    this.serverVersion = '';
    this.negotiatedMinor = 8;
    this.securityCount = 0;
    this.pendingReasonLen = 0;
    this.pendingChallenge = undefined;
    this.pendingNameLen = 0;
    this.fbWidth = 0;
    this.fbHeight = 0;
    this.desktopName = '';
    this.pixelFormat = { ...PREFERRED_CLIENT_PIXEL_FORMAT };
    this.colorMap.clear();
    this.fbuRectsRemaining = 0;
    this.fbuHadDrawableRect = false;
    this.fbuSawResize = false;
    this.firstFrameMs = null;
    this.framesRendered = 0;
    this.bytesReceived = 0;
    this.rectanglesRendered = 0;
    this.connectStartedAt = performance.now();
    this.setState('connecting');

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(ev.data);
        this.bytesReceived += bytes.byteLength;
        this.queue.push(bytes);
        this.pump();
      } else if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          if (this.ws !== ws) return;
          const bytes = new Uint8Array(buf);
          this.bytesReceived += bytes.byteLength;
          this.queue.push(bytes);
          this.pump();
        });
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws || this.closedByCaller) return;
      this.setState('error', 'WebSocket transport error');
    });

    ws.addEventListener('close', (ev) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.pendingChallenge = undefined;
      const reason = ev.reason || (ev.code === 1000 ? 'closed' : `code ${ev.code}`);
      if (!this.closedByCaller && this.state !== 'error') {
        if (this.handshakeStage !== 'normal') {
          const partial =
            (this.handshakeStage === 'security-reason-str' ||
              this.handshakeStage === 'security-fail-str') &&
            this.queue.length > 0
              ? this.textDecoder.decode(this.queue.read(this.queue.length) ?? new Uint8Array(0))
              : '';
          const handshakeError =
            partial.trim() ||
            (this.handshakeStage === 'security-result' ||
            this.handshakeStage === 'security-fail-len' ||
            this.handshakeStage === 'security-fail-str'
              ? 'VNC authentication failed'
              : this.handshakeStage === 'security-reason-len' ||
                  this.handshakeStage === 'security-reason-str'
                ? 'RFB security handshake rejected'
                : ev.reason ||
                  (ev.code === 1000
                    ? 'VNC server closed connection during handshake'
                    : `code ${ev.code}`));
          this.setState('error', handshakeError);
        } else {
          this.setState(ev.code === 1000 ? 'disconnected' : 'error', reason);
        }
      } else if (this.closedByCaller) {
        this.setState('disconnected');
      }
      this.callbacks.onClose?.(ev.code, reason);
    });
  }

  disconnect(): void {
    this.closedByCaller = true;
    this.pendingChallenge = undefined;
    const ws = this.ws;
    this.ws = undefined;
    this.queue.clear();
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'client disconnect');
        }
      } catch {
        /* ignore close errors */
      }
    }
    if (this.state !== 'disconnected') {
      this.setState('disconnected');
    }
  }

  submitPassword(password: string): void {
    if (
      this.handshakeStage !== 'vnc-auth-wait-password' ||
      !this.pendingChallenge ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const response = vncEncryptChallenge(this.pendingChallenge, password);
    this.pendingChallenge = undefined;
    this.sendBytes(response);
    this.handshakeStage = 'security-result';
    this.setState('connecting');
    this.pump();
  }

  requestFullRefresh(): void {
    if (this.state !== 'connected' || this.fbWidth <= 0 || this.fbHeight <= 0) return;
    this.sendFramebufferUpdateRequest(false, 0, 0, this.fbWidth, this.fbHeight);
  }

  sendPointerEvent(buttonMask: number, x: number, y: number): void {
    if (this.readOnly || this.state !== 'connected' || this.fbWidth <= 0 || this.fbHeight <= 0) {
      return;
    }
    const clampedX = Math.max(0, Math.min(this.fbWidth - 1, Math.round(x)));
    const clampedY = Math.max(0, Math.min(this.fbHeight - 1, Math.round(y)));
    const msg = new Uint8Array(6);
    msg[0] = 5; // PointerEvent
    msg[1] = buttonMask & 0xff;
    writeU16BE(msg, 2, clampedX);
    writeU16BE(msg, 4, clampedY);
    this.sendBytes(msg);
  }

  sendKeyEvent(down: boolean, keysym: number): void {
    if (this.readOnly || this.state !== 'connected') return;
    const msg = new Uint8Array(8);
    msg[0] = 4; // KeyEvent
    msg[1] = down ? 1 : 0;
    msg[2] = 0;
    msg[3] = 0;
    writeU32BE(msg, 4, keysym >>> 0);
    this.sendBytes(msg);
  }

  private setState(next: RfbConnectionState, detail?: string): void {
    this.state = next;
    this.callbacks.onStateChange?.(next, detail);
  }

  private fail(reason: string): void {
    this.setState('error', reason);
    const ws = this.ws;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1002, reason.slice(0, 100));
      } catch {
        /* ignore */
      }
    }
  }

  private sendBytes(bytes: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(bytes);
  }

  private sendAscii(text: string): void {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      out[i] = text.charCodeAt(i) & 0x7f;
    }
    this.sendBytes(out);
  }

  private sendClientInit(): void {
    this.sendBytes(new Uint8Array([1])); // shared = true
    this.handshakeStage = 'server-init-header';
  }

  private sendSetPixelFormat(pf: RfbPixelFormat): void {
    const msg = new Uint8Array(20);
    msg[0] = 0; // SetPixelFormat
    msg[4] = pf.bitsPerPixel;
    msg[5] = pf.depth;
    msg[6] = pf.bigEndian ? 1 : 0;
    msg[7] = pf.trueColor ? 1 : 0;
    writeU16BE(msg, 8, pf.redMax);
    writeU16BE(msg, 10, pf.greenMax);
    writeU16BE(msg, 12, pf.blueMax);
    msg[14] = pf.redShift;
    msg[15] = pf.greenShift;
    msg[16] = pf.blueShift;
    this.sendBytes(msg);
  }

  private sendSetEncodings(encodings: readonly number[]): void {
    const msg = new Uint8Array(4 + encodings.length * 4);
    msg[0] = 2; // SetEncodings
    writeU16BE(msg, 2, encodings.length);
    for (let i = 0; i < encodings.length; i++) {
      writeU32BE(msg, 4 + i * 4, encodings[i] >>> 0);
    }
    this.sendBytes(msg);
  }

  private sendFramebufferUpdateRequest(
    incremental: boolean,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    const msg = new Uint8Array(10);
    msg[0] = 3; // FramebufferUpdateRequest
    msg[1] = incremental ? 1 : 0;
    writeU16BE(msg, 2, x);
    writeU16BE(msg, 4, y);
    writeU16BE(msg, 6, w);
    writeU16BE(msg, 8, h);
    this.sendBytes(msg);
  }

  private pump(): void {
    while (this.ws && this.state !== 'error' && this.state !== 'disconnected') {
      if (this.handshakeStage !== 'normal') {
        if (!this.pumpHandshake()) return;
      } else {
        if (!this.pumpNormal()) return;
      }
    }
  }

  private pumpHandshake(): boolean {
    switch (this.handshakeStage) {
      case 'server-version': {
        const bytes = this.queue.read(12);
        if (!bytes) return false;
        const text = this.textDecoder.decode(bytes);
        const parsed = parseRfbVersionBanner(text);
        if (!parsed) {
          this.fail('Invalid RFB server banner');
          return false;
        }
        const negotiated = negotiateRfbMinor(parsed.major, parsed.minor);
        if (negotiated === undefined) {
          this.fail(`Unsupported RFB protocol version: ${text.trim()}`);
          return false;
        }
        this.serverVersion = text.trim();
        this.negotiatedMinor = negotiated;
        const replyVersion = `RFB 003.00${this.negotiatedMinor}\n`;
        this.sendAscii(replyVersion);
        this.handshakeStage =
          this.negotiatedMinor >= 7 ? 'security-types-count' : 'security-33-type';
        return true;
      }

      case 'security-33-type': {
        const bytes = this.queue.read(4);
        if (!bytes) return false;
        const secType = readU32BE(bytes, 0);
        if (secType === 0) {
          this.handshakeStage = 'security-reason-len';
          return true;
        }
        if (secType === 1) {
          this.sendClientInit();
          return true;
        }
        if (secType === 2) {
          this.handshakeStage = 'vnc-auth-challenge';
          return true;
        }
        this.fail(`Unsupported RFB 3.3 security type: ${secType}`);
        return false;
      }

      case 'security-types-count': {
        const bytes = this.queue.read(1);
        if (!bytes) return false;
        const count = bytes[0];
        if (count === 0) {
          this.handshakeStage = 'security-reason-len';
          return true;
        }
        this.securityCount = count;
        this.handshakeStage = 'security-types-list';
        return true;
      }

      case 'security-types-list': {
        const types = this.queue.read(this.securityCount);
        if (!types) return false;
        let hasNone = false;
        let hasVncAuth = false;
        for (let i = 0; i < types.byteLength; i++) {
          if (types[i] === 1) hasNone = true;
          if (types[i] === 2) hasVncAuth = true;
        }
        if (hasNone) {
          this.sendBytes(new Uint8Array([1]));
          if (this.negotiatedMinor >= 8) {
            this.handshakeStage = 'security-result';
          } else {
            this.sendClientInit();
          }
          return true;
        }
        if (hasVncAuth) {
          this.sendBytes(new Uint8Array([2]));
          this.handshakeStage = 'vnc-auth-challenge';
          return true;
        }
        this.fail(`Server offered no supported security types (${[...types].join(', ')})`);
        return false;
      }

      case 'security-reason-len': {
        const bytes = this.queue.read(4);
        if (!bytes) return false;
        this.pendingReasonLen = Math.min(readU32BE(bytes, 0), 4096);
        if (this.pendingReasonLen === 0) {
          this.fail('RFB security handshake rejected');
          return false;
        }
        this.handshakeStage = 'security-reason-str';
        return true;
      }

      case 'security-reason-str': {
        const bytes = this.queue.read(this.pendingReasonLen);
        if (!bytes) return false;
        this.fail(this.textDecoder.decode(bytes).trim() || 'RFB security handshake rejected');
        return false;
      }

      case 'vnc-auth-challenge': {
        const challenge = this.queue.read(16);
        if (!challenge) return false;
        this.pendingChallenge = new Uint8Array(challenge);
        this.handshakeStage = 'vnc-auth-wait-password';
        this.setState('authenticating');
        this.callbacks.onAuthRequired?.();
        return false;
      }

      case 'vnc-auth-wait-password':
        return false;

      case 'security-result': {
        const bytes = this.queue.read(4);
        if (!bytes) return false;
        const status = readU32BE(bytes, 0);
        if (status === 0) {
          this.sendClientInit();
          return true;
        }
        if (this.negotiatedMinor >= 8) {
          this.handshakeStage = 'security-fail-len';
          return true;
        }
        // In RFB 3.3 / 3.7, failed SecurityResult carries no reason string; status 2 is legacy TooMany.
        this.fail(status === 2 ? 'Too many security failures' : 'VNC authentication failed');
        return false;
      }

      case 'security-fail-len': {
        const bytes = this.queue.read(4);
        if (!bytes) return false;
        this.pendingReasonLen = Math.min(readU32BE(bytes, 0), 4096);
        if (this.pendingReasonLen === 0) {
          this.fail('VNC authentication failed');
          return false;
        }
        this.handshakeStage = 'security-fail-str';
        return true;
      }

      case 'security-fail-str': {
        const bytes = this.queue.read(this.pendingReasonLen);
        if (!bytes) return false;
        this.fail(this.textDecoder.decode(bytes).trim() || 'VNC authentication failed');
        return false;
      }

      case 'server-init-header': {
        const bytes = this.queue.read(24);
        if (!bytes) return false;
        this.fbWidth = readU16BE(bytes, 0);
        this.fbHeight = readU16BE(bytes, 2);
        this.pixelFormat = parsePixelFormat(bytes, 4);
        const rawNameLen = readU32BE(bytes, 20);
        if (rawNameLen > 65536) {
          this.fail(`Excessive RFB desktop name length: ${rawNameLen}`);
          return false;
        }
        this.pendingNameLen = rawNameLen;
        this.handshakeStage = 'server-init-name';
        return true;
      }

      case 'server-init-name': {
        const bytes = this.queue.read(this.pendingNameLen);
        if (!bytes) return false;
        this.desktopName = this.textDecoder.decode(bytes);
        if (this.fbWidth > 0 && this.fbHeight > 0) {
          this.canvas.width = this.fbWidth;
          this.canvas.height = this.fbHeight;
        }
        // Request 32bpp RGBX true-color and Raw + CopyRect + DesktopSize encodings.
        this.pixelFormat = { ...PREFERRED_CLIENT_PIXEL_FORMAT };
        this.sendSetPixelFormat(this.pixelFormat);
        this.sendSetEncodings([ENCODING_RAW, ENCODING_COPYRECT, ENCODING_DESKTOP_SIZE]);
        this.handshakeStage = 'normal';
        this.normalStage = 'msg-type';
        this.setState('connected');
        this.callbacks.onReady?.({
          width: this.fbWidth,
          height: this.fbHeight,
          name: this.desktopName,
          serverVersion: this.serverVersion,
          negotiatedVersion: `RFB 003.00${this.negotiatedMinor}`,
        });
        if (this.fbWidth > 0 && this.fbHeight > 0) {
          this.sendFramebufferUpdateRequest(false, 0, 0, this.fbWidth, this.fbHeight);
        }
        return true;
      }

      default:
        return false;
    }
  }

  private pumpNormal(): boolean {
    switch (this.normalStage) {
      case 'msg-type': {
        const bytes = this.queue.read(1);
        if (!bytes) return false;
        const msgType = bytes[0];
        if (msgType === 0) {
          this.normalStage = 'fbu-header';
          return true;
        }
        if (msgType === 1) {
          this.normalStage = 'cmap-header';
          return true;
        }
        if (msgType === 2) {
          this.callbacks.onBell?.();
          return true;
        }
        if (msgType === 3) {
          this.normalStage = 'cuttext-header';
          return true;
        }
        this.fail(`Unsupported RFB server message type: ${msgType}`);
        return false;
      }

      case 'fbu-header': {
        const bytes = this.queue.read(3); // 1 padding + u16 rectCount
        if (!bytes) return false;
        this.fbuRectsRemaining = readU16BE(bytes, 1);
        this.fbuHadDrawableRect = false;
        this.fbuSawResize = false;
        if (this.fbuRectsRemaining === 0) {
          this.normalStage = 'msg-type';
          if (this.fbWidth > 0 && this.fbHeight > 0) {
            this.sendFramebufferUpdateRequest(true, 0, 0, this.fbWidth, this.fbHeight);
          }
          return true;
        }
        this.normalStage = 'fbu-rect-header';
        return true;
      }

      case 'fbu-rect-header': {
        const bytes = this.queue.read(12);
        if (!bytes) return false;
        this.rectX = readU16BE(bytes, 0);
        this.rectY = readU16BE(bytes, 2);
        this.rectW = readU16BE(bytes, 4);
        this.rectH = readU16BE(bytes, 6);
        this.rectEncoding = readI32BE(bytes, 8);

        if (this.rectEncoding === ENCODING_RAW) {
          this.normalStage = 'fbu-rect-raw';
          return true;
        }
        if (this.rectEncoding === ENCODING_COPYRECT) {
          this.normalStage = 'fbu-rect-copyrect';
          return true;
        }
        if (this.rectEncoding === ENCODING_DESKTOP_SIZE) {
          if (this.rectW > 0 && this.rectH > 0) {
            this.fbWidth = this.rectW;
            this.fbHeight = this.rectH;
            this.canvas.width = this.fbWidth;
            this.canvas.height = this.fbHeight;
            this.callbacks.onResize?.(this.fbWidth, this.fbHeight);
          }
          this.fbuSawResize = true;
          this.finishRectangle();
          return true;
        }
        this.fail(`Unsupported RFB rectangle encoding: ${this.rectEncoding}`);
        return false;
      }

      case 'fbu-rect-raw': {
        const bytesPerPixel = Math.max(1, Math.floor(this.pixelFormat.bitsPerPixel / 8));
        const byteCount = this.rectW * this.rectH * bytesPerPixel;
        const payload = this.queue.read(byteCount);
        if (!payload) return false;
        if (this.rectW > 0 && this.rectH > 0) {
          this.drawRawRect(this.rectX, this.rectY, this.rectW, this.rectH, payload);
          this.fbuHadDrawableRect = true;
          this.rectanglesRendered += 1;
        }
        this.finishRectangle();
        return true;
      }

      case 'fbu-rect-copyrect': {
        const bytes = this.queue.read(4);
        if (!bytes) return false;
        const srcX = readU16BE(bytes, 0);
        const srcY = readU16BE(bytes, 2);
        if (this.rectW > 0 && this.rectH > 0) {
          const snapshot = this.ctx2d.getImageData(srcX, srcY, this.rectW, this.rectH);
          this.ctx2d.putImageData(snapshot, this.rectX, this.rectY);
          this.fbuHadDrawableRect = true;
          this.rectanglesRendered += 1;
        }
        this.finishRectangle();
        return true;
      }

      case 'cmap-header': {
        const bytes = this.queue.read(5); // 1 padding + u16 first + u16 count
        if (!bytes) return false;
        this.cmapFirstColor = readU16BE(bytes, 1);
        this.cmapCount = readU16BE(bytes, 3);
        this.normalStage = 'cmap-entries';
        return true;
      }

      case 'cmap-entries': {
        const bytes = this.queue.read(this.cmapCount * 6);
        if (!bytes) return false;
        for (let i = 0; i < this.cmapCount; i++) {
          const base = i * 6;
          this.colorMap.set(this.cmapFirstColor + i, [
            readU16BE(bytes, base) >>> 8,
            readU16BE(bytes, base + 2) >>> 8,
            readU16BE(bytes, base + 4) >>> 8,
          ]);
        }
        this.normalStage = 'msg-type';
        return true;
      }

      case 'cuttext-header': {
        const bytes = this.queue.read(7); // 3 padding + u32 len
        if (!bytes) return false;
        this.cutTextLen = readU32BE(bytes, 3);
        if (this.cutTextLen > 4 * 1024 * 1024) {
          this.fail(`Excessive RFB ServerCutText length: ${this.cutTextLen}`);
          return false;
        }
        this.normalStage = 'cuttext-body';
        return true;
      }

      case 'cuttext-body': {
        const bytes = this.queue.read(this.cutTextLen);
        if (!bytes) return false;
        const text = this.textDecoder.decode(bytes);
        this.callbacks.onServerCutText?.(text);
        this.normalStage = 'msg-type';
        return true;
      }
    }
  }

  private finishRectangle(): void {
    this.fbuRectsRemaining -= 1;
    if (this.fbuRectsRemaining > 0) {
      this.normalStage = 'fbu-rect-header';
      return;
    }
    this.normalStage = 'msg-type';
    if (this.fbuHadDrawableRect) {
      if (this.firstFrameMs === null) {
        this.firstFrameMs = performance.now() - this.connectStartedAt;
      }
      this.framesRendered += 1;
      this.callbacks.onFrame?.(this.getMetrics());
    }
    if (this.fbWidth > 0 && this.fbHeight > 0) {
      const needsFullRefresh = this.fbuSawResize && !this.fbuHadDrawableRect;
      this.sendFramebufferUpdateRequest(!needsFullRefresh, 0, 0, this.fbWidth, this.fbHeight);
    }
  }

  private drawRawRect(x: number, y: number, w: number, h: number, raw: Uint8Array): void {
    const img = this.ctx2d.createImageData(w, h);
    const dst = img.data;
    const pf = this.pixelFormat;
    const pixels = w * h;

    // Fast path 1: 32bpp little-endian RGBX (preferred format requested by SetPixelFormat).
    if (
      pf.bitsPerPixel === 32 &&
      !pf.bigEndian &&
      pf.trueColor &&
      pf.redMax === 255 &&
      pf.greenMax === 255 &&
      pf.blueMax === 255 &&
      pf.redShift === 0 &&
      pf.greenShift === 8 &&
      pf.blueShift === 16
    ) {
      for (let i = 0; i < pixels * 4; i += 4) {
        dst[i] = raw[i];
        dst[i + 1] = raw[i + 1];
        dst[i + 2] = raw[i + 2];
        dst[i + 3] = 255;
      }
      this.ctx2d.putImageData(img, x, y);
      return;
    }

    // Fast path 2: 32bpp little-endian BGRX (common default in TigerVNC / x11vnc).
    if (
      pf.bitsPerPixel === 32 &&
      !pf.bigEndian &&
      pf.trueColor &&
      pf.redMax === 255 &&
      pf.greenMax === 255 &&
      pf.blueMax === 255 &&
      pf.redShift === 16 &&
      pf.greenShift === 8 &&
      pf.blueShift === 0
    ) {
      for (let i = 0; i < pixels * 4; i += 4) {
        dst[i] = raw[i + 2];
        dst[i + 1] = raw[i + 1];
        dst[i + 2] = raw[i];
        dst[i + 3] = 255;
      }
      this.ctx2d.putImageData(img, x, y);
      return;
    }

    // General path supporting arbitrary true-color / indexed RFB pixel formats (8/16/24/32 bpp).
    const bppBytes = Math.max(1, Math.floor(pf.bitsPerPixel / 8));
    const rScale = pf.redMax > 0 ? 255 / pf.redMax : 0;
    const gScale = pf.greenMax > 0 ? 255 / pf.greenMax : 0;
    const bScale = pf.blueMax > 0 ? 255 / pf.blueMax : 0;

    for (let p = 0; p < pixels; p++) {
      const srcOff = p * bppBytes;
      let pixel = 0;
      if (bppBytes === 4) {
        pixel = pf.bigEndian
          ? readU32BE(raw, srcOff)
          : (raw[srcOff] |
              (raw[srcOff + 1] << 8) |
              (raw[srcOff + 2] << 16) |
              (raw[srcOff + 3] << 24)) >>>
            0;
      } else if (bppBytes === 2) {
        pixel = pf.bigEndian ? readU16BE(raw, srcOff) : raw[srcOff] | (raw[srcOff + 1] << 8);
      } else if (bppBytes === 3) {
        pixel = pf.bigEndian
          ? (raw[srcOff] << 16) | (raw[srcOff + 1] << 8) | raw[srcOff + 2]
          : raw[srcOff] | (raw[srcOff + 1] << 8) | (raw[srcOff + 2] << 16);
      } else {
        pixel = raw[srcOff];
      }

      const dstOff = p * 4;
      if (pf.trueColor) {
        const r = (pixel >>> pf.redShift) & pf.redMax;
        const g = (pixel >>> pf.greenShift) & pf.greenMax;
        const b = (pixel >>> pf.blueShift) & pf.blueMax;
        dst[dstOff] = Math.round(r * rScale);
        dst[dstOff + 1] = Math.round(g * gScale);
        dst[dstOff + 2] = Math.round(b * bScale);
        dst[dstOff + 3] = 255;
      } else {
        const rgb = this.colorMap.get(pixel);
        dst[dstOff] = rgb ? rgb[0] : 0;
        dst[dstOff + 1] = rgb ? rgb[1] : 0;
        dst[dstOff + 2] = rgb ? rgb[2] : 0;
        dst[dstOff + 3] = 255;
      }
    }
    this.ctx2d.putImageData(img, x, y);
  }
}
