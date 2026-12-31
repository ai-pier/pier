// Pure origin/protocol resolution for the daemon HTTP boundary.
//
// The daemon normally terminates plain HTTP on loopback while a local TLS
// reverse proxy (nginx/Caddy) may forward `X-Forwarded-Proto: https`. The
// forwarded protocol is only honoured when the actual TCP peer is loopback:
// header-supplied values from a remote peer must never be trusted.

export type HeaderValue = string | string[] | undefined;

/** First hop of a comma-separated header list, trimmed; undefined when absent. */
export function firstHeaderValue(value: HeaderValue): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const first = raw.split(',', 1)[0]?.trim();
  return first ? first : undefined;
}

/**
 * Whether `address` is a loopback TCP peer. Accepts the IPv4 loopback range
 * (127.0.0.0/8), IPv6 loopback (`::1`) and IPv4-mapped IPv6 forms
 * (`::ffff:127.0.0.1`, `::ffff:7f00:1`). Pass only the socket's
 * `remoteAddress`, never a request header.
 */
export function isLoopbackTcpAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  if (address === '::1') return true;
  let candidate = address;
  if (candidate.toLowerCase().startsWith('::ffff:')) {
    candidate = candidate.slice('::ffff:'.length);
    // Hexadecimal mapped form, e.g. `::ffff:7f00:1` -> `127.0.0.1`.
    if (!candidate.includes('.') && candidate.includes(':')) {
      const parts = candidate.split(':');
      if (parts.length === 2) {
        const high = Number.parseInt(parts[0] ?? '', 16);
        const low = Number.parseInt(parts[1] ?? '', 16);
        if (Number.isInteger(high) && Number.isInteger(low) && high >= 0 && low >= 0) {
          candidate = `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
        }
      }
    }
  }
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(candidate);
  if (!octets) return false;
  return octets.slice(1).every((octet) => Number(octet) <= 255);
}

export interface EffectiveProtocolInput {
  /** Fastify's already-resolved protocol (`http`/`https`). */
  protocol?: string;
  /** `socket.remoteAddress` of the real TCP peer. */
  remoteAddress?: string | null;
  /** Raw `x-forwarded-proto` header (first hop is authoritative). */
  forwardedProto?: HeaderValue;
  /** When true, explicitly trust forwarded reverse-proxy headers from non-loopback peers. */
  trustForwardedPrefix?: boolean;
}

/**
 * Effective scheme for building the server's own origin. Direct TLS wins;
 * otherwise `X-Forwarded-Proto` is honoured when the TCP peer is loopback or
 * when `trustForwardedPrefix: true` explicitly trusts the upstream proxy.
 */
export function resolveEffectiveProtocol(input: EffectiveProtocolInput): string {
  if (input.protocol === 'https') return 'https';
  const trustedProxy =
    input.trustForwardedPrefix === true || isLoopbackTcpAddress(input.remoteAddress);
  const forwarded = firstHeaderValue(input.forwardedProto)?.toLowerCase();
  if (trustedProxy && (forwarded === 'https' || forwarded === 'http')) return forwarded;
  return input.protocol ?? 'http';
}

export interface SelfOriginInput extends EffectiveProtocolInput {
  /** Raw `host` header (may be `host:port`). */
  host?: HeaderValue;
  /** Raw `x-forwarded-host` header (honoured only when `trustForwardedPrefix` is true). */
  forwardedHost?: HeaderValue;
}

const ORIGIN_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const INVALID_AUTHORITY_CHARS = /[\u0000-\u001f\u007f,/?#@\s\\]/;

/**
 * Parse and canonicalize an `http:` or `https:` origin via the WHATWG URL
 * parser (lowercasing scheme/hostname and stripping default ports 80/443).
 * Strict fail-closed: rejects `'null'`, malformed URLs, non-http(s) schemes,
 * embedded credentials, paths, queries, fragments, or multi-value headers.
 */
export function normalizeHttpOrigin(value: HeaderValue): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return undefined;
  const schemeMatch = /^https?:\/\//i.exec(trimmed);
  if (!schemeMatch) return undefined;
  const authority = trimmed.slice(schemeMatch[0].length);
  if (!authority || INVALID_AUTHORITY_CHARS.test(authority)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.origin === 'null'
  ) {
    return undefined;
  }
  return parsed.origin;
}

/**
 * Extract the canonical `http:`/`https:` origin from a `Referer` header.
 * Strict fail-closed: returns `undefined` for absent, multi-value, malformed,
 * credentialed, opaque (`null`), or non-http(s) URLs.
 */
export function extractRefererOrigin(value: HeaderValue): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || ORIGIN_CONTROL_CHARS.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.origin === 'null'
  ) {
    return undefined;
  }
  return parsed.origin;
}

/** Canonical same-origin value for this request, or undefined without a valid host. */
export function resolveSelfOrigin(input: SelfOriginInput): string | undefined {
  const hasForwardedHost =
    input.trustForwardedPrefix === true &&
    ((typeof input.forwardedHost === 'string' && input.forwardedHost.trim().length > 0) ||
      (Array.isArray(input.forwardedHost) && input.forwardedHost.length > 0));
  const host = hasForwardedHost
    ? firstHeaderValue(input.forwardedHost)
    : typeof input.host === 'string'
      ? input.host.trim()
      : undefined;
  if (!host || INVALID_AUTHORITY_CHARS.test(host)) return undefined;
  const protocol = resolveEffectiveProtocol(input);
  if (protocol !== 'http' && protocol !== 'https') return undefined;
  return normalizeHttpOrigin(`${protocol}://${host}`);
}
