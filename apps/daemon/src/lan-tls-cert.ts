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

function parseIpv4Octets(address: string): readonly [number, number, number, number] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isRfc1918(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isSkippedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

/**
 * Scan non-internal IPv4 interfaces and return the best reachable LAN IP.
 * Prefers RFC1918 private addresses on physical interfaces, skipping loopback,
 * link-local, CGNAT/Tailscale, and virtual/container/tunnel bridges.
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
      const octets = parseIpv4Octets(info.address);
      if (!octets || isSkippedIpv4(octets)) continue;
      const privateBonus = isRfc1918(octets) ? 0 : 100;
      const ifaceBonus = PHYSICAL_IFACE_PATTERN.test(name) ? 0 : 10;
      candidates.push({ address: info.address, rank: privateBonus + ifaceBonus, order: order++ });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return candidates[0]?.address;
}

export function normalizeLanBindHost(raw: string): string {
  const trimmed = raw.trim().replace(/^\[(.+)\]$/, '$1');
  const family = isIP(trimmed);
  if (family !== 4 && family !== 6) {
    throw new PierError('invalid_lan_host', '请输入有效的本机局域网 IP 地址。', 400);
  }
  if (trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '0:0:0:0:0:0:0:0') {
    throw new PierError('invalid_lan_host', '局域网 HTTPS 监听地址不能使用通配地址。', 400);
  }
  return trimmed;
}

export function formatLanHttpsOrigin(bindHost: string, port: number): string {
  const hostPart = isIP(bindHost) === 6 ? `[${bindHost}]` : bindHost;
  return port === 443 ? `https://${hostPart}` : `https://${hostPart}:${port}`;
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
 * managed defaults are never overwritten or deleted.
 */
export async function ensureLanCertificate(
  lanTlsDir: string,
  bindHost: string,
  existing?: { certPath?: string; keyPath?: string },
): Promise<EnsuredLanCertificate> {
  await mkdir(lanTlsDir, { recursive: true, mode: 0o700 });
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
