import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';
import { promisify } from 'node:util';
import type { LoopbackHost } from './model.ts';

const execFileAsync = promisify(execFile);

export interface PassiveLoopbackPorts {
  ipv4Ports: Set<number>;
  ipv6Ports: Set<number>;
}

function isIpv4LoopbackOrWildcardHex(hexIp: string, byteOrder: 'LE' | 'BE'): boolean {
  if (!/^[0-9a-fA-F]{8}$/.test(hexIp)) return false;
  const upper = hexIp.toUpperCase();
  // 0.0.0.0 binds all interfaces including 127.0.0.1
  if (upper === '00000000') return true;
  // On little-endian hosts, 127.x.x.x has 0x7F in the last byte (chars 6..8); on big-endian, first byte (0..2).
  const firstOctet = byteOrder === 'LE' ? upper.slice(6, 8) : upper.slice(0, 2);
  return firstOctet === '7F';
}

function isIpv6LoopbackOrWildcardHex(hexIp: string, byteOrder: 'LE' | 'BE'): boolean {
  if (!/^[0-9a-fA-F]{32}$/.test(hexIp)) return false;
  const upper = hexIp.toUpperCase();
  // :: wildcard
  if (upper === '00000000000000000000000000000000') return true;
  // ::1 loopback (Linux prints four 32-bit words in host byte order)
  if (byteOrder === 'LE' && upper === '00000000000000000000000001000000') return true;
  if (byteOrder === 'BE' && upper === '00000000000000000000000000000001') return true;
  // ::ffff:127.x.x.x IPv4-mapped loopback
  const mappedPrefix = byteOrder === 'LE' ? '0000000000000000FFFF0000' : '00000000000000000000FFFF';
  if (upper.startsWith(mappedPrefix)) {
    return isIpv4LoopbackOrWildcardHex(upper.slice(24), byteOrder);
  }
  return false;
}

/**
 * Parse Linux `/proc/net/tcp` or `/proc/net/tcp6` and collect LISTEN (`0A`) ports
 * reachable on local loopback without opening a single TCP connection.
 */
export function parseProcNetTcp(
  content: string,
  family: 'ipv4' | 'ipv6',
  byteOrder: 'LE' | 'BE' = endianness() === 'BE' ? 'BE' : 'LE',
): Set<number> {
  const ports = new Set<number>();
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 4) continue;
    // Field 3 is socket state hex; 0A = TCP_LISTEN
    if (fields[3]?.toUpperCase() !== '0A') continue;
    const localAddr = fields[1];
    if (!localAddr) continue;
    const colon = localAddr.lastIndexOf(':');
    if (colon <= 0) continue;
    const hexIp = localAddr.slice(0, colon);
    const hexPort = localAddr.slice(colon + 1);
    const port = Number.parseInt(hexPort, 16);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const isLoopback =
      family === 'ipv4'
        ? isIpv4LoopbackOrWildcardHex(hexIp, byteOrder)
        : isIpv6LoopbackOrWildcardHex(hexIp, byteOrder);
    if (isLoopback) {
      ports.add(port);
    }
  }
  return ports;
}

/**
 * Parse `lsof -nP -iTCP -sTCP:LISTEN -F n` output (macOS / BSD) into loopback LISTEN port sets
 * without opening a single TCP connection.
 */
export function parseLsofListenOutput(output: string): PassiveLoopbackPorts {
  const ipv4Ports = new Set<number>();
  const ipv6Ports = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('n')) continue;
    const addr = line.slice(1).trim();
    const colon = addr.lastIndexOf(':');
    if (colon <= 0) continue;
    const hostPart = addr.slice(0, colon);
    const port = Number.parseInt(addr.slice(colon + 1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (hostPart === '*' || hostPart === '0.0.0.0' || /^127\.\d+\.\d+\.\d+$/.test(hostPart)) {
      ipv4Ports.add(port);
    } else if (
      hostPart === '[::1]' ||
      hostPart === '[::]' ||
      hostPart === '::1' ||
      hostPart === '::'
    ) {
      ipv6Ports.add(port);
    }
  }
  return { ipv4Ports, ipv6Ports };
}

/**
 * Passively discover loopback TCP LISTEN endpoints using OS kernel tables without establishing
 * any TCP connection (avoiding TigerVNC / RealVNC / Apple Screen Sharing security failure blacklists).
 * Returns `null` if the current OS / sandbox cannot read the passive listener table.
 */
export async function detectPassiveLoopbackListeners(
  candidatePorts: readonly number[],
  opts: {
    platform?: NodeJS.Platform;
    readProcFile?: (path: string) => Promise<string>;
    runLsof?: () => Promise<string>;
    byteOrder?: 'LE' | 'BE';
  } = {},
): Promise<Map<number, LoopbackHost> | null> {
  const platform = opts.platform ?? process.platform;
  const want = new Set(candidatePorts);
  if (want.size === 0) return new Map();

  let ipv4Ports = new Set<number>();
  let ipv6Ports = new Set<number>();

  if (platform === 'linux') {
    const reader = opts.readProcFile ?? ((path: string) => readFile(path, 'utf8'));
    const byteOrder = opts.byteOrder ?? (endianness() === 'BE' ? 'BE' : 'LE');
    let readableCount = 0;
    try {
      ipv4Ports = parseProcNetTcp(await reader('/proc/net/tcp'), 'ipv4', byteOrder);
      readableCount++;
    } catch {
      /* /proc/net/tcp may be unavailable in restricted sandboxes */
    }
    try {
      ipv6Ports = parseProcNetTcp(await reader('/proc/net/tcp6'), 'ipv6', byteOrder);
      readableCount++;
    } catch {
      /* /proc/net/tcp6 may be disabled on IPv4-only kernels */
    }
    if (readableCount === 0) return null;
  } else if (platform === 'darwin') {
    try {
      const output = opts.runLsof
        ? await opts.runLsof()
        : (
            await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'n'], {
              timeout: 1_500,
              maxBuffer: 2 * 1024 * 1024,
            })
          ).stdout;
      const parsed = parseLsofListenOutput(output);
      ipv4Ports = parsed.ipv4Ports;
      ipv6Ports = parsed.ipv6Ports;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const found = new Map<number, LoopbackHost>();
  for (const port of candidatePorts) {
    if (ipv4Ports.has(port)) {
      found.set(port, '127.0.0.1');
    } else if (ipv6Ports.has(port)) {
      found.set(port, '::1');
    }
  }
  return found;
}
