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
}

/**
 * Effective scheme for building the server's own origin. Direct TLS wins;
 * otherwise `X-Forwarded-Proto: https` is accepted solely from a loopback
 * peer so a local TLS-terminating proxy can make same-origin HTTPS requests
 * match. Every other case stays `http`.
 */
export function resolveEffectiveProtocol(input: EffectiveProtocolInput): string {
  if (input.protocol === 'https') return 'https';
  const forwarded = firstHeaderValue(input.forwardedProto)?.toLowerCase();
  if (forwarded === 'https' && isLoopbackTcpAddress(input.remoteAddress)) return 'https';
  return input.protocol ?? 'http';
}

export interface SelfOriginInput extends EffectiveProtocolInput {
  /** Raw `host` header (may be `host:port`). */
  host?: HeaderValue;
}

/** Canonical same-origin value for this request, or undefined without a host. */
export function resolveSelfOrigin(input: SelfOriginInput): string | undefined {
  const host = firstHeaderValue(input.host);
  if (!host) return undefined;
  return `${resolveEffectiveProtocol(input)}://${host}`;
}
