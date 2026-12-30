import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sanitizeRegistryUrl } from './plugin-packages.ts';

export type LookupLike = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export class TarballSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarballSecurityError';
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
  );
}

export function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog' ||
    lower === 'instance-data' ||
    lower === 'fd00:ec2::254'
  ) {
    return true;
  }
  const mappedV4 = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
  if (mappedV4 === '0.0.0.0') return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(mappedV4)) return true;
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(lower)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true;
  return false;
}

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function extractMappedIpv4Octets(lowerHost: string): [number, number, number, number] | null {
  const direct = parseIpv4Octets(lowerHost);
  if (direct) return direct;
  if (!lowerHost.startsWith('::ffff:')) return null;
  const tail = lowerHost.slice('::ffff:'.length);
  const dotted = parseIpv4Octets(tail);
  if (dotted) return dotted;
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hexPair) return null;
  const hi = Number.parseInt(hexPair[1]!, 16);
  const lo = Number.parseInt(hexPair[2]!, 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isNonPublicIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedSameOriginIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Same-origin HTTPS tarball host/IP check: permits enterprise private registries
 * resolving to RFC1918 / CGNAT / ULA addresses while still blocking cloud metadata,
 * link-local, loopback, unspecified, multicast, and mapped IPv6 encodings thereof.
 */
export function isBlockedSameOriginTarballHost(hostname: string): boolean {
  const lower = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (isBlockedMetadataOrLinkLocalHost(lower) || isLoopbackHost(lower)) return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = extractMappedIpv4Octets(lower);
    return !mapped || isBlockedSameOriginIpv4(mapped);
  }
  const v4 = parseIpv4Octets(lower);
  if (v4) return isBlockedSameOriginIpv4(v4);
  if (isIP(lower) === 6) {
    if (/^(?:0+:){7}0*1?$/.test(lower)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}:/.test(lower)) return true; // ff00::/8 multicast
  }
  return false;
}

/**
 * Strict non-public / reserved host & IP check used for cross-origin HTTPS tarball
 * preflight URLs and redirect hops (blocks cloud metadata, link-local, loopback,
 * RFC1918 private, CGNAT, ULA, and all IPv4-mapped IPv6 encodings).
 */
export function isNonPublicOrReservedHost(hostname: string): boolean {
  const lower = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (isBlockedMetadataOrLinkLocalHost(lower) || isLoopbackHost(lower)) return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = extractMappedIpv4Octets(lower);
    return !mapped || isNonPublicIpv4(mapped);
  }
  const v4 = parseIpv4Octets(lower);
  if (v4) return isNonPublicIpv4(v4);
  if (isIP(lower) === 6) {
    if (/^(?:0+:){7}0*1?$/.test(lower)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}:/.test(lower)) return true; // ff00::/8 multicast
  }
  return false;
}

/**
 * Validates registry URLs against SSRF:
 * - Rejects link-local / cloud metadata addresses (e.g. 169.254.169.254, fe80::, ::ffff:169.254.169.254, metadata.google.internal).
 * - Requires HTTPS for remote registries; allows plain HTTP only for explicit loopback hosts.
 */
export function assertSafeRegistryUrl(raw: string): string {
  const safe = sanitizeRegistryUrl(raw);
  const parsed = new URL(safe);
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    throw new Error(`Unsafe registry host rejected: ${parsed.hostname}`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Insecure non-loopback HTTP registry rejected: ${parsed.origin}`);
  }
  return safe;
}

/**
 * Unified async registry SSRF guard shared by both version checking and extension
 * installation: validates the URL and resolves non-loopback hostnames via DNS to
 * block hostnames that resolve to cloud metadata / link-local addresses.
 */
export async function assertSafeRegistryUrlResolved(
  raw: string,
  options: { lookupImpl?: LookupLike } = {},
): Promise<string> {
  const safe = assertSafeRegistryUrl(raw);
  const parsed = new URL(safe);
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isLoopbackHost(bareHost) || isIP(bareHost) !== 0) return safe;

  const lookupFn: LookupLike =
    options.lookupImpl ?? ((host, opts) => dnsLookup(host, { all: true, verbatim: opts.verbatim }));
  const records = await lookupFn(bareHost, { all: true, verbatim: true });
  for (const record of records) {
    if (isBlockedMetadataOrLinkLocalHost(record.address)) {
      throw new Error(`Unsafe registry DNS resolution rejected for ${bareHost}: ${record.address}`);
    }
  }
  return safe;
}

/**
 * Validate a tarball URL or redirect hop for auto-update preflight:
 * - Loopback registries enforce strict same-origin (preventing local port hopping).
 * - Same-origin HTTPS tarball URLs on a configured private registry permit
 *   RFC1918 / CGNAT / ULA private IPs while still blocking protocol downgrades,
 *   embedded credentials, loopback, cloud metadata, and link-local addresses.
 * - Any cross-origin tarball URL or redirect hop strictly blocks all non-public
 *   and reserved hosts/IPs (including RFC1918 / CGNAT / ULA) via `isNonPublicOrReservedHost`.
 */
export async function assertSafeTarballUrl(
  raw: string,
  options: {
    registryOrigin: string;
    registryIsLoopback: boolean;
    shouldResolveDns: boolean;
    lookupImpl?: LookupLike;
    packageName: string;
  },
): Promise<string> {
  let safe: string;
  try {
    safe = assertSafeRegistryUrl(raw);
  } catch (error) {
    throw new TarballSecurityError(error instanceof Error ? error.message : String(error));
  }
  const parsed = new URL(safe);
  if (options.registryIsLoopback) {
    if (parsed.origin !== options.registryOrigin) {
      throw new TarballSecurityError(
        `Tarball cross-origin URL rejected for ${options.packageName}: ${parsed.origin}`,
      );
    }
    return safe;
  }
  if (parsed.protocol !== 'https:') {
    throw new TarballSecurityError(
      `Insecure non-HTTPS tarball URL rejected for ${options.packageName}: ${parsed.origin}`,
    );
  }
  const isSameOrigin = parsed.origin === options.registryOrigin;
  const isBlockedHost = isSameOrigin ? isBlockedSameOriginTarballHost : isNonPublicOrReservedHost;
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHost(bareHost)) {
    throw new TarballSecurityError(
      `Unsafe tarball host rejected for ${options.packageName}: ${parsed.hostname}`,
    );
  }
  if (options.shouldResolveDns && isIP(bareHost) === 0) {
    const lookupFn: LookupLike =
      options.lookupImpl ??
      ((host, opts) => dnsLookup(host, { all: true, verbatim: opts.verbatim }));
    const records = await lookupFn(bareHost, { all: true, verbatim: true });
    for (const record of records) {
      if (isBlockedHost(record.address)) {
        throw new TarballSecurityError(
          `Unsafe tarball DNS resolution rejected for ${bareHost}: ${record.address}`,
        );
      }
    }
  }
  return safe;
}
