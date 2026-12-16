import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { vncDeobfuscatePasswd, vncEncryptChallenge } from './web/des.ts';

export interface LocalVncPasswd {
  password: string;
  mtimeMs: number;
  path: string;
}

/**
 * Safely load the same-UID owner-only `~/.vnc/passwd` file on the target host.
 * Never returns credentials for non-regular files, other users, or group/world-readable files.
 */
export function loadLocalVncPasswdSync(
  option: boolean | string | undefined,
): LocalVncPasswd | null {
  if (option === false) return null;
  const passwdPath =
    typeof option === 'string' && option.trim().length > 0
      ? option.trim()
      : join(homedir(), '.vnc', 'passwd');
  try {
    const info = statSync(passwdPath);
    if (!info.isFile() || info.size < 8 || info.size > 64) return null;
    if (typeof process.getuid === 'function') {
      if (info.uid !== process.getuid()) return null;
      if ((info.mode & 0o077) !== 0) return null;
    }
    const raw = readFileSync(passwdPath);
    if (raw.byteLength < 8) return null;
    const password = vncDeobfuscatePasswd(raw);
    raw.fill(0);
    if (!password) return null;
    return { password, mtimeMs: Math.trunc(info.mtimeMs), path: passwdPath };
  } catch {
    return null;
  }
}

export interface AutoAuthStep {
  toClient: Buffer[];
  toServer: Buffer[];
  /** True when the local `~/.vnc/passwd` was rejected by the VNC server. */
  authMismatch?: boolean;
}

type ProxyPhase =
  | 'server-version'
  | 'client-version'
  | 'server-sec-types'
  | 'server-challenge'
  | 'server-sec-result'
  | 'server-sec-fail-reason'
  | 'wait-client-sec-choice'
  | 'passthrough';

/**
 * Host-side transparent VNC Auth (RFC 6143 §7.2.2) handshake proxy.
 * Answers the local VNC server's 16-byte DES challenge using the same-UID `~/.vnc/passwd`
 * completely inside the target DeviceNode/Hub process — presenting standard `SecurityType=None (1)`
 * to the browser so passwords NEVER leave the host machine.
 * Once past handshake (or if the server already offers None / doesn't offer VncAuth), switches
 * immediately to zero-overhead raw pass-through.
 */
export class RfbAutoAuthInterceptor {
  private phase: ProxyPhase = 'server-version';
  private serverBuf: Buffer = Buffer.alloc(0);
  private clientBuf: Buffer = Buffer.alloc(0);
  private serverMinor = 8;
  private negotiatedMinor: 3 | 7 | 8 = 8;
  private password: string | null;
  private failReasonLen = 0;

  constructor(password: string) {
    this.password = password;
  }

  isPassthrough(): boolean {
    return this.phase === 'passthrough';
  }

  destroy(): void {
    this.password = null;
    this.serverBuf = Buffer.alloc(0);
    this.clientBuf = Buffer.alloc(0);
  }

  private consumeServer(n: number): Buffer {
    const out = this.serverBuf.subarray(0, n);
    this.serverBuf = n >= this.serverBuf.byteLength ? Buffer.alloc(0) : this.serverBuf.subarray(n);
    return out;
  }

  private consumeClient(n: number): Buffer {
    const out = this.clientBuf.subarray(0, n);
    this.clientBuf = n >= this.clientBuf.byteLength ? Buffer.alloc(0) : this.clientBuf.subarray(n);
    return out;
  }

  private enterPassthrough(step: AutoAuthStep): void {
    this.phase = 'passthrough';
    this.password = null;
    if (this.serverBuf.byteLength > 0) {
      step.toClient.push(this.serverBuf);
      this.serverBuf = Buffer.alloc(0);
    }
    if (this.clientBuf.byteLength > 0) {
      step.toServer.push(this.clientBuf);
      this.clientBuf = Buffer.alloc(0);
    }
  }

  onServerBytes(chunk: Buffer): AutoAuthStep {
    const step: AutoAuthStep = { toClient: [], toServer: [] };
    if (this.phase === 'passthrough') {
      if (chunk.byteLength > 0) step.toClient.push(chunk);
      return step;
    }
    if (chunk.byteLength > 0) {
      this.serverBuf =
        this.serverBuf.byteLength === 0 ? chunk : Buffer.concat([this.serverBuf, chunk]);
    }
    this.pump(step);
    return step;
  }

  onClientBytes(chunk: Buffer): AutoAuthStep {
    const step: AutoAuthStep = { toClient: [], toServer: [] };
    if (this.phase === 'passthrough') {
      if (chunk.byteLength > 0) step.toServer.push(chunk);
      return step;
    }
    if (chunk.byteLength > 0) {
      this.clientBuf =
        this.clientBuf.byteLength === 0 ? chunk : Buffer.concat([this.clientBuf, chunk]);
    }
    this.pump(step);
    return step;
  }

  private pump(step: AutoAuthStep): void {
    while (this.phase !== 'passthrough') {
      if (this.phase === 'server-version') {
        if (this.serverBuf.byteLength < 12) return;
        const banner = this.consumeServer(12);
        const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner.toString('ascii'));
        if (!match) {
          step.toClient.push(banner);
          this.enterPassthrough(step);
          return;
        }
        this.serverMinor = Number.parseInt(match[2], 10);
        step.toClient.push(banner);
        this.phase = 'client-version';
        continue;
      }

      if (this.phase === 'client-version') {
        if (this.clientBuf.byteLength < 12) return;
        const clientBanner = this.consumeClient(12);
        const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(clientBanner.toString('ascii'));
        if (!match) {
          step.toServer.push(clientBanner);
          this.enterPassthrough(step);
          return;
        }
        const clientMinor = Number.parseInt(match[2], 10);
        const effective = Math.min(this.serverMinor, clientMinor);
        this.negotiatedMinor = effective >= 8 ? 8 : effective === 7 ? 7 : 3;
        step.toServer.push(clientBanner);
        this.phase = 'server-sec-types';
        continue;
      }

      if (this.phase === 'server-sec-types') {
        if (this.negotiatedMinor === 3) {
          if (this.serverBuf.byteLength < 4) return;
          const secType = this.serverBuf.readUInt32BE(0);
          if (secType !== 2 || !this.password) {
            this.enterPassthrough(step);
            return;
          }
          this.consumeServer(4);
          this.phase = 'server-challenge';
          continue;
        }
        // RFB 3.7 / 3.8: [count, ...types]
        if (this.serverBuf.byteLength < 1) return;
        const count = this.serverBuf[0];
        if (count === 0) {
          // Server rejected connection (e.g. blacklist); forward verbatim with reason string.
          this.enterPassthrough(step);
          return;
        }
        if (this.serverBuf.byteLength < 1 + count) return;
        const types = [...this.serverBuf.subarray(1, 1 + count)];
        if (types.includes(1) || !types.includes(2) || !this.password) {
          // Server already offers None or doesn't offer VncAuth -> transparent bypass.
          this.enterPassthrough(step);
          return;
        }
        this.consumeServer(1 + count);
        // Select VncAuth (2) directly with local VNC server
        step.toServer.push(Buffer.from([2]));
        this.phase = 'server-challenge';
        continue;
      }

      if (this.phase === 'server-challenge') {
        if (this.serverBuf.byteLength < 16) return;
        const challenge = this.consumeServer(16);
        const pw = this.password;
        this.password = null;
        if (!pw) {
          this.enterPassthrough(step);
          return;
        }
        const response = Buffer.from(vncEncryptChallenge(challenge, pw));
        step.toServer.push(response);
        this.phase = 'server-sec-result';
        continue;
      }

      if (this.phase === 'server-sec-result') {
        if (this.serverBuf.byteLength < 4) return;
        const status = this.consumeServer(4).readUInt32BE(0);
        if (status === 0) {
          // Local VncAuth succeeded! Present SecurityType=None (1) to browser.
          if (this.negotiatedMinor === 3) {
            const none33 = Buffer.alloc(4);
            none33.writeUInt32BE(1, 0);
            step.toClient.push(none33);
            this.enterPassthrough(step);
            return;
          }
          step.toClient.push(Buffer.from([1, 1]));
          this.phase = 'wait-client-sec-choice';
          continue;
        }
        // Local ~/.vnc/passwd was rejected by the VNC server
        step.authMismatch = true;
        if (this.negotiatedMinor === 8) {
          this.phase = 'server-sec-fail-reason';
          continue;
        }
        this.emitFailureToClient(
          step,
          'Local ~/.vnc/passwd did not match; enter password manually',
        );
        this.enterPassthrough(step);
        return;
      }

      if (this.phase === 'server-sec-fail-reason') {
        if (this.failReasonLen === 0) {
          if (this.serverBuf.byteLength < 4) return;
          this.failReasonLen = Math.min(this.consumeServer(4).readUInt32BE(0), 2048);
        }
        if (this.serverBuf.byteLength < this.failReasonLen) return;
        const rawReason = this.consumeServer(this.failReasonLen).toString('utf8').trim();
        const reason = rawReason
          ? `Local ~/.vnc/passwd failed (${rawReason}); reconnect to enter password`
          : 'Local ~/.vnc/passwd did not match; reconnect to enter password';
        this.emitFailureToClient(step, reason);
        this.enterPassthrough(step);
        return;
      }

      if (this.phase === 'wait-client-sec-choice') {
        if (this.clientBuf.byteLength < 1) return;
        const choice = this.consumeClient(1)[0];
        if (choice !== 1) {
          this.enterPassthrough(step);
          return;
        }
        if (this.negotiatedMinor === 8) {
          // RFB 3.8 requires 4-byte SecurityResult=OK even for None
          step.toClient.push(Buffer.alloc(4));
        }
        this.enterPassthrough(step);
        return;
      }
    }
  }

  private emitFailureToClient(step: AutoAuthStep, reason: string): void {
    const msgBuf = Buffer.from(reason, 'utf8');
    if (this.negotiatedMinor === 3) {
      const hdr = Buffer.alloc(8);
      hdr.writeUInt32BE(0, 0); // Invalid security type -> failure reason follows
      hdr.writeUInt32BE(msgBuf.byteLength, 4);
      step.toClient.push(Buffer.concat([hdr, msgBuf]));
      return;
    }
    // RFB 3.7 / 3.8: count=0 + uint32 len + reason string
    const hdr = Buffer.alloc(5);
    hdr[0] = 0;
    hdr.writeUInt32BE(msgBuf.byteLength, 1);
    step.toClient.push(Buffer.concat([hdr, msgBuf]));
  }
}
