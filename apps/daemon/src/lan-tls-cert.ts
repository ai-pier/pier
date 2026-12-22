import { createPrivateKey, createPublicKey, timingSafeEqual, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { generate as generateSelfSigned } from 'selfsigned';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { certificatePin } from './device-tls.ts';

const CERT_VALIDITY_DAYS = 825;
const CERT_RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const VIRTUAL_IFACE_PATTERN =
  /^(?:lo\d*|docker\d*|br-|veth|virbr|utun|tailscale|wg\d*|tun\d*|tap\d*|cni\d*|flannel|kube|podman|lxc|vmnet|vboxnet|bridge\d*|awdl|llw)/i;
const PHYSICAL_IFACE_PATTERN =
  /^(?:en\d+|eth\d+|ens\d+|enp\d+|eno\d+|wlan\d+|wlp\d+|wi-?fi|ethernet)/i;
const VALID_DNS_NAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const STRICT_IPV4_OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/;
const STRICT_IPV6_HEX_GROUP_PATTERN = /^[0-9a-fA-F]{1,4}$/;

const lanTlsConfigSchema = z
  .object({
    enabled: z.boolean(),
    bindHost: z.string().min(1).max(128).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    certPath: z.string().min(1).max(1024).optional(),
    keyPath: z.string().min(1).max(1024).optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();

export interface LanTlsConfigFile {
  enabled: boolean;
  bindHost: string;
  port: number;
  certPath: string;
  keyPath: string;
  updatedAt: string;
}

export interface EnsuredLanCertificate {
  certPath: string;
  keyPath: string;
  certPem: string;
  keyPem: string;
  pin: string;
  regenerated: boolean;
}

export function parseIpv4Bytes(
  address: string,
): readonly [number, number, number, number] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!STRICT_IPV4_OCTET_PATTERN.test(part)) return undefined;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return undefined;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Strictly parse an IPv6 literal into 8 canonical 16-bit groups (supporting `::` compression
 * and trailing IPv4-mapped/embedded dotted-quad notation such as `::ffff:0.0.0.0`).
 */
export function parseIpv6Groups(address: string): readonly number[] | undefined {
  if (!address || address.includes('%') || address.includes(':::')) return undefined;
  let working = address;
  let tailGroups: number[] = [];

  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon < 0) return undefined;
    const ipv4 = parseIpv4Bytes(working.slice(lastColon + 1));
    if (!ipv4) return undefined;
    tailGroups = [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
    const prefix = working.slice(0, lastColon);
    working = prefix.endsWith(':') ? `${prefix}:` : prefix;
  }

  const doubleColonIndex = working.indexOf('::');
  if (doubleColonIndex !== -1 && working.indexOf('::', doubleColonIndex + 2) !== -1) {
    return undefined;
  }

  const parseHexSegment = (segment: string): number[] | undefined => {
    if (!segment) return [];
    const out: number[] = [];
    for (const part of segment.split(':')) {
      if (!STRICT_IPV6_HEX_GROUP_PATTERN.test(part)) return undefined;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (doubleColonIndex === -1) {
    const head = parseHexSegment(working);
    if (!head) return undefined;
    const combined = [...head, ...tailGroups];
    return combined.length === 8 ? combined : undefined;
  }

  const left = parseHexSegment(working.slice(0, doubleColonIndex));
  const rightRaw = working.slice(doubleColonIndex + 2);
  const right = parseHexSegment(rightRaw);
  if (!left || !right) return undefined;
  const totalFixed = left.length + right.length + tailGroups.length;
  if (totalFixed >= 8) return undefined;
  const zeros = new Array<number>(8 - totalFixed).fill(0);
  return [...left, ...zeros, ...right, ...tailGroups];
}

function isDisallowedIpv4BindBytes(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified ("this network")
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255 broadcast
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  return false;
}

function isDisallowedIpv6BindGroups(groups: readonly number[]): boolean {
  if (groups.length !== 8) return true;
  if (groups.every((g) => g === 0)) return true; // :: / ::0 / 0000:...:0000 unspecified
  if ((groups[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    const g6 = groups[6]!;
    const g7 = groups[7]!;
    const mappedIpv4: readonly [number, number, number, number] = [
      (g6 >>> 8) & 0xff,
      g6 & 0xff,
      (g7 >>> 8) & 0xff,
      g7 & 0xff,
    ];
    if (isDisallowedIpv4BindBytes(mappedIpv4)) return true;
  }
  return false;
}

function isRfc1918(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Scan non-internal IPv4 interfaces and return the best RFC1918 private LAN IP.
 * Strictly limits auto-detection to RFC1918 private addresses (`10.0.0.0/8`,
 * `172.16.0.0/12`, `192.168.0.0/16`) on non-virtual interfaces so public IPs are
 * never exposed automatically without an explicit `--host <ip>` opt-in.
 */
export function detectLanIpv4(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | undefined {
  const candidates: Array<{ address: string; rank: number; order: number }> = [];
  let order = 0;
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries || VIRTUAL_IFACE_PATTERN.test(name)) continue;
    for (const info of entries) {
      const isV4 = info.family === 'IPv4' || String(info.family) === '4';
      if (!isV4 || info.internal) continue;
      const octets = parseIpv4Bytes(info.address);
      if (!octets || !isRfc1918(octets)) continue;
      const ifaceRank = PHYSICAL_IFACE_PATTERN.test(name) ? 0 : 10;
      candidates.push({ address: info.address, rank: ifaceRank, order: order++ });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return candidates[0]?.address;
}

export function normalizeLanBindHost(raw: string): string {
  const trimmed = raw.trim().replace(/^\[(.+)\]$/, '$1');
  const family = isIP(trimmed);
  if (family === 4) {
    const octets = parseIpv4Bytes(trimmed);
    if (!octets) {
      throw new PierError('invalid_lan_host', '请输入有效的本机局域网 IP 地址。', 400);
    }
    if (isDisallowedIpv4BindBytes(octets)) {
      throw new PierError(
        'invalid_lan_host',
        '局域网 HTTPS 监听地址不能使用通配、多播或广播地址。',
        400,
      );
    }
    return trimmed;
  }
  if (family === 6) {
    const groups = parseIpv6Groups(trimmed);
    if (!groups) {
      throw new PierError('invalid_lan_host', '请输入有效的本机局域网 IP 地址。', 400);
    }
    if (isDisallowedIpv6BindGroups(groups)) {
      throw new PierError(
        'invalid_lan_host',
        '局域网 HTTPS 监听地址不能使用通配、多播或广播地址。',
        400,
      );
    }
    return new URL(`https://[${trimmed}]`).hostname.slice(1, -1);
  }
  throw new PierError('invalid_lan_host', '请输入有效的本机局域网 IP 地址。', 400);
}

export function formatLanAuthority(bindHost: string, port: number): string {
  const hostPart = isIP(bindHost) === 6 ? `[${bindHost}]` : bindHost;
  return port === 443 ? hostPart : `${hostPart}:${port}`;
}

export function formatLanHttpsOrigin(bindHost: string, port: number): string {
  return `https://${formatLanAuthority(bindHost, port)}`;
}

export function readExistingLanConfig(configPath: string): Partial<LanTlsConfigFile> | undefined {
  if (!existsSync(configPath)) return undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    const parsed = lanTlsConfigSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode: number,
): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode });
  try {
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function resolveStoredPath(baseDir: string, stored: string): string {
  return isAbsolute(stored) ? stored : resolve(baseDir, stored);
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isCertificateValidForHost(certPem: string, keyPem: string, bindHost: string): boolean {
  try {
    const cert = new X509Certificate(certPem);
    const now = Date.now();
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    if (Number.isNaN(validFrom) || Number.isNaN(validTo)) return false;
    if (validFrom > now + 5 * 60 * 1000) return false;
    if (validTo <= now + CERT_RENEW_WINDOW_MS) return false;
    if (!cert.checkIP(bindHost)) return false;

    const privateKey = createPrivateKey(keyPem);
    const derivedSpki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const certSpki = cert.publicKey.export({ type: 'spki', format: 'der' });
    return derivedSpki.length === certSpki.length && timingSafeEqual(derivedSpki, certSpki);
  } catch {
    return false;
  }
}

/**
 * Load an existing valid X.509 v3 certificate covering `bindHost` or generate a fresh
 * self-signed SAN certificate via `selfsigned`. Existing custom cert/key files outside the
 * managed defaults are never overwritten, deleted, or chmodded.
 */
export async function ensureLanCertificate(
  lanTlsDir: string,
  bindHost: string,
  existing?: { certPath?: string; keyPath?: string },
): Promise<EnsuredLanCertificate> {
  await mkdir(lanTlsDir, { recursive: true, mode: 0o700 });
  await chmod(lanTlsDir, 0o700);
  const defaultCertPath = join(lanTlsDir, 'tls.crt');
  const defaultKeyPath = join(lanTlsDir, 'tls.key');

  const candidatePairs: Array<{ certPath: string; keyPath: string }> = [];
  if (existing?.certPath && existing?.keyPath) {
    candidatePairs.push({
      certPath: resolveStoredPath(lanTlsDir, existing.certPath),
      keyPath: resolveStoredPath(lanTlsDir, existing.keyPath),
    });
  }
  candidatePairs.push({ certPath: defaultCertPath, keyPath: defaultKeyPath });

  const seen = new Set<string>();
  for (const pair of candidatePairs) {
    const cacheKey = `${pair.certPath}\0${pair.keyPath}`;
    if (seen.has(cacheKey)) continue;
    seen.add(cacheKey);
    if (!isRegularFile(pair.certPath) || !isRegularFile(pair.keyPath)) continue;
    try {
      const certPem = readFileSync(pair.certPath, 'utf8');
      const keyPem = readFileSync(pair.keyPath, 'utf8');
      if (isCertificateValidForHost(certPem, keyPem, bindHost)) {
        return {
          certPath: pair.certPath,
          keyPath: pair.keyPath,
          certPem,
          keyPem,
          pin: certificatePin(certPem),
          regenerated: false,
        };
      }
    } catch {
      /* fall through to regenerate in managed paths */
    }
  }

  const now = Date.now();
  const notBeforeDate = new Date(now - 5 * 60 * 1000);
  const notAfterDate = new Date(now + CERT_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  const altNames: Array<{ type: 2; value: string } | { type: 7; ip: string }> = [
    { type: 7, ip: bindHost },
  ];
  if (bindHost !== '127.0.0.1') {
    altNames.push({ type: 7, ip: '127.0.0.1' });
  }
  altNames.push({ type: 2, value: 'localhost' });
  const localHost = hostname().trim();
  if (
    localHost &&
    localHost.toLowerCase() !== 'localhost' &&
    isIP(localHost) === 0 &&
    VALID_DNS_NAME_PATTERN.test(localHost)
  ) {
    altNames.push({ type: 2, value: localHost });
  }

  const generated = await generateSelfSigned([{ name: 'commonName', value: bindHost }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });

  await writeFileAtomic(defaultKeyPath, generated.private, 0o600);
  await writeFileAtomic(defaultCertPath, generated.cert, 0o644);
  return {
    certPath: defaultCertPath,
    keyPath: defaultKeyPath,
    certPem: generated.cert,
    keyPem: generated.private,
    pin: certificatePin(generated.cert),
    regenerated: true,
  };
}
