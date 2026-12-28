import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  timingSafeEqual,
  webcrypto,
  X509Certificate as NodeX509Certificate,
} from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  cryptoProvider,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate as PeculiarX509Certificate,
  X509CertificateGenerator,
} from '@peculiar/x509';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { certificatePin } from './device-tls.ts';

cryptoProvider.set(webcrypto as unknown as Crypto);

export const LAN_CA_DOWNLOAD_FILENAME = 'ai-pier-root-ca.crt';

const CA_CERT_VALIDITY_DAYS = 3650;
const CA_CERT_RENEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Use Apple's 398-day limit for publicly trusted TLS certificates as a browser compatibility target. */
const LEAF_CERT_VALIDITY_DAYS = 395;
const LEAF_CERT_MAX_VALIDITY_MS = 398 * 24 * 60 * 60 * 1000;
export const MANAGED_LEAF_RENEW_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const CUSTOM_CERT_RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;

const RSA_KEY_ALGORITHM = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
} as const;

const RSA_SIGN_ALGORITHM = {
  name: 'RSASSA-PKCS1-v1_5',
  hash: 'SHA-256',
} as const;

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

export interface LanCaInfo {
  certPath: string;
  certPem: string;
  fingerprint: string;
  subject: string;
  expiresAt: string;
  filename: string;
}

export interface EnsuredLanCa extends LanCaInfo {
  keyPath: string;
  keyPem: string;
  regenerated: boolean;
}

export interface EnsuredLanCertificate {
  certPath: string;
  keyPath: string;
  certPem: string;
  /** Full PEM chain served in TLS handshake (`leaf + ca` for managed certs, `leaf` for custom certs). */
  chainPem: string;
  keyPem: string;
  pin: string;
  regenerated: boolean;
  ca?: LanCaInfo;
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

export function isRfc1918Ipv4(address: string | undefined): boolean {
  const octets = address && parseIpv4Bytes(address);
  if (!octets) return false;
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
      if (!isRfc1918Ipv4(info.address)) continue;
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

export function hasCustomCertificatePaths(
  lanTlsDir: string,
  stored?: { certPath?: string; keyPath?: string },
): stored is { certPath: string; keyPath: string } {
  if (!stored?.certPath || !stored.keyPath) return false;
  return (
    resolve(lanTlsDir, stored.certPath) !== resolve(lanTlsDir, 'tls.crt') ||
    resolve(lanTlsDir, stored.keyPath) !== resolve(lanTlsDir, 'tls.key')
  );
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function generatePositiveSerialHex(): string {
  const bytes = webcrypto.getRandomValues(new Uint8Array(9));
  bytes[0] = bytes[0]! & 0x7f;
  if (bytes[0] === 0) bytes[0] = 0x01;
  return Buffer.from(bytes).toString('hex');
}

function formatPemBlock(label: string, der: ArrayBuffer | Buffer): string {
  const base64 = Buffer.from(der instanceof ArrayBuffer ? new Uint8Array(der) : der).toString(
    'base64',
  );
  const lines = base64.match(/.{1,64}/g)?.join('\n') ?? base64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`;
}

function buildChainPem(leafCertPem: string, caCertPem?: string): string {
  const leaf = leafCertPem.trimEnd();
  if (!caCertPem) return `${leaf}\n`;
  return `${leaf}\n${caCertPem.trimEnd()}\n`;
}

function formatCaCommonName(keyId: string): string {
  const base = 'AI Pier Local Root CA';
  const clean = hostname()
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64 - `${base} () ${keyId}`.length);
  return clean ? `${base} (${clean}) ${keyId}` : `${base} ${keyId}`;
}

function extractCommonName(subject: string): string {
  for (const line of subject.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('CN=')) return trimmed.slice(3).trim();
  }
  return subject.trim();
}

function keyMatchesCert(privateKey: KeyObject, cert: NodeX509Certificate): boolean {
  const derivedSpki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const certSpki = cert.publicKey.export({ type: 'spki', format: 'der' });
  return derivedSpki.length === certSpki.length && timingSafeEqual(derivedSpki, certSpki);
}

function readManagedPrivateKey(keyPath: string, caPublicKey: KeyObject) {
  try {
    // Never follow a managed key symlink when reusing or repairing permissions.
    if (!lstatSync(keyPath).isFile()) return undefined;
    const keyPem = readFileSync(keyPath, 'utf8');
    const privateKey = createPrivateKey(keyPem);
    if (
      privateKey.asymmetricKeyType !== 'rsa' ||
      (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    ) {
      return undefined;
    }
    const publicKey = createPublicKey(privateKey);
    if (publicKey.equals(caPublicKey)) return undefined;
    return { keyPem, privateKey, publicKey };
  } catch {
    return undefined;
  }
}

function readManagedKeyPair(certPath: string, keyPath: string) {
  try {
    // Never follow a managed key symlink when repairing permissions.
    if (!statSync(certPath).isFile() || !lstatSync(keyPath).isFile()) return undefined;
    const certPem = readFileSync(certPath, 'utf8');
    const keyPem = readFileSync(keyPath, 'utf8');
    const cert = new NodeX509Certificate(certPem);
    const privateKey = createPrivateKey(keyPem);
    if (!keyMatchesCert(privateKey, cert)) return undefined;
    return { cert, certPem, keyPem, privateKey };
  } catch {
    return undefined;
  }
}

function toLanCaInfo(certPath: string, cert: NodeX509Certificate): LanCaInfo {
  return {
    certPath,
    certPem: `${cert.toString().trimEnd()}\n`,
    fingerprint: cert.fingerprint256,
    subject: extractCommonName(cert.subject),
    expiresAt: new Date(cert.validTo).toISOString(),
    filename: LAN_CA_DOWNLOAD_FILENAME,
  };
}

function isValidCaCertificate(cert: NodeX509Certificate): boolean {
  const now = Date.now();
  return (
    cert.ca &&
    cert.validFromDate.getTime() <= now + 5 * 60 * 1000 &&
    cert.validToDate.getTime() > now + CA_CERT_RENEW_WINDOW_MS
  );
}

function isCustomCertificateValidForHost(
  certPem: string,
  keyPem: string,
  bindHost: string,
): boolean {
  try {
    const cert = new NodeX509Certificate(certPem);
    const now = Date.now();
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    if (Number.isNaN(validFrom) || Number.isNaN(validTo)) return false;
    if (validFrom > now + 5 * 60 * 1000) return false;
    if (validTo <= now + CUSTOM_CERT_RENEW_WINDOW_MS) return false;
    if (!cert.checkIP(bindHost)) return false;
    return keyMatchesCert(createPrivateKey(keyPem), cert);
  } catch {
    return false;
  }
}

function isManagedLeafValidForHost(
  cert: NodeX509Certificate,
  bindHost: string,
  caCert: NodeX509Certificate,
): boolean {
  try {
    if (cert.ca) return false;
    const now = Date.now();
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    if (Number.isNaN(validFrom) || Number.isNaN(validTo)) return false;
    if (validFrom > now + 5 * 60 * 1000) return false;
    if (validTo <= now + MANAGED_LEAF_RENEW_WINDOW_MS) return false;
    if (validTo - validFrom > LEAF_CERT_MAX_VALIDITY_MS) return false;
    if (!cert.checkIP(bindHost)) return false;
    if (!cert.checkIssued(caCert)) return false;
    if (!cert.verify(caCert.publicKey)) return false;
    return true;
  } catch {
    return false;
  }
}

async function importRsaSigningKey(keyPem: string): Promise<CryptoKey> {
  const der = createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
  return webcrypto.subtle.importKey('pkcs8', der, RSA_SIGN_ALGORITHM, false, [
    'sign',
  ]) as unknown as Promise<CryptoKey>;
}

/**
 * Inspect the managed local Root CA public certificate (`ca.crt`) on disk without reading `ca.key`.
 * Returns `undefined` when no valid managed CA certificate exists yet.
 */
export function readExistingLanCaInfo(lanTlsDir: string): LanCaInfo | undefined {
  const caCertPath = join(lanTlsDir, 'ca.crt');
  if (!isRegularFile(caCertPath)) return undefined;
  try {
    const cert = new NodeX509Certificate(readFileSync(caCertPath));
    return isValidCaCertificate(cert) ? toLanCaInfo(caCertPath, cert) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ensure a persistent per-host X.509 v3 Local Root CA (`ca.crt` + `0600` `ca.key`) exists in
 * `lanTlsDir`. Clients trust this Root CA once per device; subsequent leaf renewals and LAN IP
 * changes remain trusted without reinstalling certificates.
 */
export async function ensureLanCa(lanTlsDir: string): Promise<EnsuredLanCa> {
  await mkdir(lanTlsDir, { recursive: true, mode: 0o700 });
  await chmod(lanTlsDir, 0o700);
  const caCertPath = join(lanTlsDir, 'ca.crt');
  const caKeyPath = join(lanTlsDir, 'ca.key');

  const existing = readManagedKeyPair(caCertPath, caKeyPath);
  if (existing && isValidCaCertificate(existing.cert)) {
    if (process.platform !== 'win32') await chmod(caKeyPath, 0o600);
    return {
      ...toLanCaInfo(caCertPath, existing.cert),
      keyPath: caKeyPath,
      keyPem: existing.keyPem,
      regenerated: false,
    };
  }

  const now = Date.now();
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + CA_CERT_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  const caKeys = (await webcrypto.subtle.generateKey(RSA_KEY_ALGORITHM, true, [
    'sign',
    'verify',
  ])) as unknown as CryptoKeyPair;

  const spki = await webcrypto.subtle.exportKey('spki', caKeys.publicKey);
  const digest = await webcrypto.subtle.digest('SHA-256', spki);
  const keyId = Buffer.from(digest).toString('hex', 0, 4).toUpperCase();
  const ski = await SubjectKeyIdentifierExtension.create(caKeys.publicKey);
  const aki = await AuthorityKeyIdentifierExtension.create(caKeys.publicKey);
  const caCert = await X509CertificateGenerator.createSelfSigned({
    serialNumber: generatePositiveSerialHex(),
    name: `O=AI Pier Local, CN=${formatCaCommonName(keyId)}`,
    notBefore,
    notAfter,
    signingAlgorithm: RSA_SIGN_ALGORITHM,
    keys: caKeys,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
      ski,
      aki,
    ],
  });

  const caCertPem = `${caCert.toString('pem').trimEnd()}\n`;
  const caKeyDer = await webcrypto.subtle.exportKey('pkcs8', caKeys.privateKey);
  const caKeyPem = formatPemBlock('PRIVATE KEY', caKeyDer);

  await writeFileAtomic(caKeyPath, caKeyPem, 0o600);
  await writeFileAtomic(caCertPath, caCertPem, 0o644);

  const parsed = new NodeX509Certificate(caCertPem);
  return {
    ...toLanCaInfo(caCertPath, parsed),
    keyPath: caKeyPath,
    keyPem: caKeyPem,
    regenerated: true,
  };
}

/**
 * Load an existing valid X.509 v3 certificate covering `bindHost` or generate a fresh
 * 395-day SAN leaf certificate signed by the persistent per-host Local Root CA (`ca.crt`).
 * Existing custom cert/key files outside the managed defaults are never overwritten, deleted,
 * or chmodded.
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

  // Preserve custom user-provided cert/key files outside managed defaults untouched.
  if (hasCustomCertificatePaths(lanTlsDir, existing)) {
    const customCertPath = resolve(lanTlsDir, existing.certPath);
    const customKeyPath = resolve(lanTlsDir, existing.keyPath);
    if (isRegularFile(customCertPath) && isRegularFile(customKeyPath)) {
      try {
        const certPem = readFileSync(customCertPath, 'utf8');
        const keyPem = readFileSync(customKeyPath, 'utf8');
        if (isCustomCertificateValidForHost(certPem, keyPem, bindHost)) {
          return {
            certPath: customCertPath,
            keyPath: customKeyPath,
            certPem,
            chainPem: buildChainPem(certPem),
            keyPem,
            pin: certificatePin(certPem),
            regenerated: false,
          };
        }
      } catch {
        /* fall through to managed Root CA + leaf generation */
      }
    }
  }

  const ca = await ensureLanCa(lanTlsDir);
  const caInfo: LanCaInfo = {
    certPath: ca.certPath,
    certPem: ca.certPem,
    fingerprint: ca.fingerprint,
    subject: ca.subject,
    expiresAt: ca.expiresAt,
    filename: ca.filename,
  };

  const parsedCa = new NodeX509Certificate(ca.certPem);
  const managed = readManagedKeyPair(defaultCertPath, defaultKeyPath);
  // Both certificates have been matched to their private keys. Never serve the CA key as a leaf.
  const safeKey =
    managed?.privateKey.asymmetricKeyType === 'rsa' &&
    (managed.privateKey.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 &&
    !managed.cert.publicKey.equals(parsedCa.publicKey);
  if (safeKey && isManagedLeafValidForHost(managed.cert, bindHost, parsedCa)) {
    if (process.platform !== 'win32') await chmod(defaultKeyPath, 0o600);
    return {
      certPath: defaultCertPath,
      keyPath: defaultKeyPath,
      certPem: managed.certPem,
      chainPem: buildChainPem(managed.certPem, ca.certPem),
      keyPem: managed.keyPem,
      pin: certificatePin(managed.certPem),
      regenerated: false,
      ca: caInfo,
    };
  }

  const now = Date.now();
  const notBefore = new Date(now - 5 * 60 * 1000);
  const notAfter = new Date(now + LEAF_CERT_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  const sanEntries: Array<{ type: 'dns' | 'ip'; value: string }> = [
    { type: 'ip', value: bindHost },
  ];
  if (bindHost !== '127.0.0.1') {
    sanEntries.push({ type: 'ip', value: '127.0.0.1' });
  }
  sanEntries.push({ type: 'dns', value: 'localhost' });
  const localHost = hostname().trim();
  if (
    localHost &&
    localHost.toLowerCase() !== 'localhost' &&
    isIP(localHost) === 0 &&
    VALID_DNS_NAME_PATTERN.test(localHost)
  ) {
    sanEntries.push({ type: 'dns', value: localHost });
  }

  // Pairing pins the SPKI, so keep reusing any valid non-CA managed RSA leaf key even if
  // tls.crt was missing, corrupted, expired, or bindHost changed.
  const reusableKey = readManagedPrivateKey(defaultKeyPath, parsedCa.publicKey);
  const leafKeys = (reusableKey
    ? {
        publicKey: reusableKey.publicKey.toCryptoKey(RSA_SIGN_ALGORITHM, true, ['verify']),
        privateKey: reusableKey.privateKey.toCryptoKey(RSA_SIGN_ALGORITHM, false, ['sign']),
      }
    : await webcrypto.subtle.generateKey(RSA_KEY_ALGORITHM, true, [
        'sign',
        'verify',
      ])) as unknown as CryptoKeyPair;
  const caPeculiarCert = new PeculiarX509Certificate(ca.certPem);
  const caSigningKey = await importRsaSigningKey(ca.keyPem);
  const leafSki = await SubjectKeyIdentifierExtension.create(leafKeys.publicKey);
  const leafAki = await AuthorityKeyIdentifierExtension.create(caPeculiarCert);

  const leafCert = await X509CertificateGenerator.create({
    serialNumber: generatePositiveSerialHex(),
    subject: `O=AI Pier Local, CN=${bindHost}`,
    issuer: caPeculiarCert.subject,
    notBefore,
    notAfter,
    signingAlgorithm: RSA_SIGN_ALGORITHM,
    publicKey: leafKeys.publicKey,
    signingKey: caSigningKey,
    extensions: [
      new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature | KeyUsageFlags.keyEncipherment, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth], false),
      new SubjectAlternativeNameExtension(sanEntries, false),
      leafSki,
      leafAki,
    ],
  });

  const leafCertPem = `${leafCert.toString('pem').trimEnd()}\n`;
  const leafKeyPem = reusableKey
    ? reusableKey.keyPem
    : formatPemBlock('PRIVATE KEY', await webcrypto.subtle.exportKey('pkcs8', leafKeys.privateKey));

  const verifiedLeaf = new NodeX509Certificate(leafCertPem);
  if (!verifiedLeaf.verify(parsedCa.publicKey)) {
    throw new PierError('lan_tls_cert_invalid', '本地局域网证书链校验失败。', 500);
  }

  if (reusableKey) {
    if (process.platform !== 'win32') await chmod(defaultKeyPath, 0o600);
  } else {
    await writeFileAtomic(defaultKeyPath, leafKeyPem, 0o600);
  }
  await writeFileAtomic(defaultCertPath, leafCertPem, 0o644);
  return {
    certPath: defaultCertPath,
    keyPath: defaultKeyPath,
    certPem: leafCertPem,
    chainPem: buildChainPem(leafCertPem, ca.certPem),
    keyPem: leafKeyPem,
    pin: certificatePin(leafCertPem),
    regenerated: true,
    ca: caInfo,
  };
}
