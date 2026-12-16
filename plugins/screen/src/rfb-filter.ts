import { screenLimits } from './model.ts';

type FilterPhase =
  | 'version'
  | 'security-type'
  | 'security-33-wait'
  | 'vnc-auth-response'
  | 'client-init'
  | 'messages';

export interface RfbFilterStats {
  droppedKeyEvents: number;
  droppedPointerEvents: number;
  droppedCutTexts: number;
  droppedTotal: number;
  forwardedMessages: number;
}

export interface RfbFilterResult {
  forward: Buffer[];
  dropped: number;
  error?: string;
}

const RFB_MSG_SET_PIXEL_FORMAT = 0;
const RFB_MSG_SET_ENCODINGS = 2;
const RFB_MSG_FRAMEBUFFER_UPDATE_REQUEST = 3;
const RFB_MSG_KEY_EVENT = 4;
const RFB_MSG_POINTER_EVENT = 5;
const RFB_MSG_CLIENT_CUT_TEXT = 6;

const MAX_ENCODINGS_PER_MESSAGE = 4096;

/**
 * Stateful RFB 3.3 / 3.7 / 3.8 Client-to-Server packet filter that strictly enforces
 * server-side read-only observation by stripping KeyEvent (4), PointerEvent (5), and
 * ClientCutText (6) across arbitrary WebSocket/TCP framing boundaries.
 */
export class RfbReadOnlyFilter {
  private phase: FilterPhase = 'version';
  private pending: Buffer = Buffer.alloc(0);
  private skipRemaining = 0;

  private serverHeaderBuf: Buffer = Buffer.alloc(0);
  private serverVersionMajor: number | undefined;
  private serverVersionMinor: number | undefined;
  private negotiatedMinor: 3 | 7 | 8 | undefined;
  private serverSecType33: number | undefined;

  private droppedKeyEvents = 0;
  private droppedPointerEvents = 0;
  private droppedCutTexts = 0;
  private forwardedMessages = 0;

  getNegotiatedMinor(): 3 | 7 | 8 | undefined {
    return this.negotiatedMinor;
  }

  hasPendingClientBytes(): boolean {
    return this.pending.byteLength > 0;
  }

  getStats(): RfbFilterStats {
    return {
      droppedKeyEvents: this.droppedKeyEvents,
      droppedPointerEvents: this.droppedPointerEvents,
      droppedCutTexts: this.droppedCutTexts,
      droppedTotal: this.droppedKeyEvents + this.droppedPointerEvents + this.droppedCutTexts,
      forwardedMessages: this.forwardedMessages,
    };
  }

  /**
   * Observe the first 16 server-to-client bytes so RFB 3.3 / 3.7 / 3.8 negotiation stays in sync:
   * - bytes 0..11: server ProtocolVersion banner (`RFB XXX.YYY\n`)
   * - bytes 12..15: RFB 3.3 4-byte big-endian uint32 securityType (0=Invalid, 1=None, 2=VNC Auth)
   */
  observeServerBytes(chunk: Uint8Array): void {
    if (this.serverSecType33 !== undefined || this.serverHeaderBuf.byteLength >= 16) return;
    const needed = 16 - this.serverHeaderBuf.byteLength;
    const slice = Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(chunk.byteLength, needed));
    this.serverHeaderBuf =
      this.serverHeaderBuf.byteLength === 0
        ? Buffer.from(slice)
        : Buffer.concat([this.serverHeaderBuf, slice]);
    if (this.serverVersionMinor === undefined && this.serverHeaderBuf.byteLength >= 12) {
      const serverBanner = this.serverHeaderBuf.subarray(0, 12).toString('ascii');
      const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(serverBanner);
      if (match) {
        this.serverVersionMajor = Number.parseInt(match[1], 10);
        this.serverVersionMinor = Number.parseInt(match[2], 10);
      }
    }
    if (this.serverHeaderBuf.byteLength >= 16) {
      this.serverSecType33 = this.serverHeaderBuf.readUInt32BE(12);
    }
  }

  /**
   * Drain any previously buffered client bytes (e.g. pipelined RFB 3.3 ClientInit or VNC auth
   * response) once server-to-client handshake bytes unblock the state machine.
   */
  drainPendingClientBytes(): RfbFilterResult {
    return this.processClientBytes(Buffer.alloc(0));
  }

  processClientBytes(chunk: Uint8Array): RfbFilterResult {
    const forward: Buffer[] = [];
    let dropped = 0;

    if (chunk.byteLength === 0 && this.pending.byteLength === 0) {
      return { forward, dropped };
    }

    if (chunk.byteLength > 0) {
      let incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

      // Discard remaining payload bytes of an already-dropped ClientCutText message.
      if (this.skipRemaining > 0) {
        if (incoming.byteLength <= this.skipRemaining) {
          this.skipRemaining -= incoming.byteLength;
          return { forward, dropped };
        }
        incoming = incoming.subarray(this.skipRemaining);
        this.skipRemaining = 0;
      }

      if (this.pending.byteLength > 0) {
        this.pending = Buffer.concat([this.pending, incoming]);
      } else {
        this.pending = Buffer.from(incoming);
      }
    }

    let offset = 0;
    const buf = this.pending;

    while (offset < buf.byteLength) {
      const remaining = buf.byteLength - offset;

      if (this.phase === 'version') {
        if (remaining < 12) break;
        const versionBytes = buf.subarray(offset, offset + 12);
        const versionText = versionBytes.toString('ascii');
        const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(versionText);
        if (!match) {
          this.pending = Buffer.alloc(0);
          return { forward, dropped, error: 'Invalid RFB protocol version header' };
        }
        const major = Number.parseInt(match[1], 10);
        const minor = Number.parseInt(match[2], 10);
        if (major !== 3) {
          this.pending = Buffer.alloc(0);
          return { forward, dropped, error: `Unsupported RFB major version ${major}` };
        }
        forward.push(Buffer.from(versionBytes));
        offset += 12;
        const effectiveMinor =
          this.serverVersionMajor === 3 && this.serverVersionMinor !== undefined
            ? Math.min(this.serverVersionMinor, minor)
            : minor;
        this.negotiatedMinor = effectiveMinor >= 8 ? 8 : effectiveMinor >= 7 ? 7 : 3;
        if (this.negotiatedMinor >= 7) {
          this.phase = 'security-type';
        } else {
          this.phase = 'security-33-wait';
        }
        continue;
      }

      if (this.phase === 'security-33-wait') {
        if (this.serverSecType33 === undefined) {
          if (remaining > 64) {
            this.pending = Buffer.alloc(0);
            return {
              forward,
              dropped,
              error: 'Unexpected client bytes before RFB 3.3 security negotiation',
            };
          }
          break;
        }
        if (this.serverSecType33 === 0) {
          this.pending = Buffer.alloc(0);
          return {
            forward,
            dropped,
            error: 'RFB 3.3 security handshake rejected by server',
          };
        }
        if (this.serverSecType33 === 1) {
          this.phase = 'client-init';
          continue;
        }
        if (this.serverSecType33 === 2) {
          this.phase = 'vnc-auth-response';
          continue;
        }
        this.pending = Buffer.alloc(0);
        return {
          forward,
          dropped,
          error: `Unsupported RFB 3.3 security type ${this.serverSecType33} in read-only mode`,
        };
      }

      if (this.phase === 'security-type') {
        const secType = buf[offset];
        if (secType !== 1 && secType !== 2) {
          this.pending = Buffer.alloc(0);
          return {
            forward,
            dropped,
            error: `Unsupported RFB security type ${secType} in read-only mode`,
          };
        }
        forward.push(Buffer.from([secType]));
        offset += 1;
        this.phase = secType === 1 ? 'client-init' : 'vnc-auth-response';
        continue;
      }

      if (this.phase === 'vnc-auth-response') {
        if (remaining < 16) break;
        forward.push(Buffer.from(buf.subarray(offset, offset + 16)));
        offset += 16;
        this.phase = 'client-init';
        continue;
      }

      if (this.phase === 'client-init') {
        forward.push(Buffer.from([buf[offset]]));
        offset += 1;
        this.phase = 'messages';
        continue;
      }

      // Phase: RFB Client-to-Server messages (RFC 6143 §7.5)
      const msgType = buf[offset];

      if (msgType === RFB_MSG_SET_PIXEL_FORMAT) {
        if (remaining < 20) break;
        forward.push(Buffer.from(buf.subarray(offset, offset + 20)));
        offset += 20;
        this.forwardedMessages += 1;
        continue;
      }

      if (msgType === RFB_MSG_SET_ENCODINGS) {
        if (remaining < 4) break;
        const count = buf.readUInt16BE(offset + 2);
        if (count > MAX_ENCODINGS_PER_MESSAGE) {
          this.pending = Buffer.alloc(0);
          return { forward, dropped, error: `Excessive RFB SetEncodings count: ${count}` };
        }
        const totalBytes = 4 + count * 4;
        if (remaining < totalBytes) break;
        forward.push(Buffer.from(buf.subarray(offset, offset + totalBytes)));
        offset += totalBytes;
        this.forwardedMessages += 1;
        continue;
      }

      if (msgType === RFB_MSG_FRAMEBUFFER_UPDATE_REQUEST) {
        if (remaining < 10) break;
        forward.push(Buffer.from(buf.subarray(offset, offset + 10)));
        offset += 10;
        this.forwardedMessages += 1;
        continue;
      }

      if (msgType === RFB_MSG_KEY_EVENT) {
        if (remaining < 8) break;
        offset += 8;
        this.droppedKeyEvents += 1;
        dropped += 1;
        continue;
      }

      if (msgType === RFB_MSG_POINTER_EVENT) {
        if (remaining < 6) break;
        offset += 6;
        this.droppedPointerEvents += 1;
        dropped += 1;
        continue;
      }

      if (msgType === RFB_MSG_CLIENT_CUT_TEXT) {
        if (remaining < 8) break;
        const textLen = buf.readUInt32BE(offset + 4);
        if (textLen > screenLimits.maxClientCutTextBytes) {
          this.pending = Buffer.alloc(0);
          return { forward, dropped, error: `RFB ClientCutText payload too large: ${textLen}` };
        }
        offset += 8;
        this.droppedCutTexts += 1;
        dropped += 1;
        const availablePayload = buf.byteLength - offset;
        if (availablePayload >= textLen) {
          offset += textLen;
        } else {
          this.skipRemaining = textLen - availablePayload;
          offset = buf.byteLength;
        }
        continue;
      }

      // Fail closed on unknown or extension client-to-server messages in read-only mode
      // so framing can never desynchronize or smuggle input events.
      this.pending = Buffer.alloc(0);
      return {
        forward,
        dropped,
        error: `Unsupported RFB client message type ${msgType} in read-only mode`,
      };
    }

    this.pending = offset >= buf.byteLength ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset));
    return { forward, dropped };
  }
}
