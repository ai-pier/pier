import type { FastifyRequest } from 'fastify';
import type { SuggestedOriginSource } from '@ai-pier/core';
import { normalizePublicBasePath } from './config.ts';
import { hubOrigin } from './device-wire.ts';
import { firstHeaderValue, isLoopbackTcpAddress } from './origin-policy.ts';

export interface SuggestedOriginResolution {
  origin: string;
  source: SuggestedOriginSource;
}

export type LegacyOrResolvedOriginSuggester = (
  req?: FastifyRequest,
) => Promise<string | SuggestedOriginResolution | undefined>;

export interface HubOriginResolverOptions {
  /** Explicit configured public origin (`PIER_PUBLIC_ORIGIN`), highest priority. */
  publicOrigin?: string;
  /** Live getter for the built-in LAN HTTPS origin when active. */
  lanHttpsOrigin?: () => string | undefined;
  /** Whether reverse-proxy forwarded headers are trusted even from non-loopback peers. */
  trustForwardedPrefix?: boolean;
  /** Optional configured reverse-proxy base path prefix (e.g. `'/pier-hub'`). */
  publicBasePath?: string;
  /** Lowest-priority fallback suggester (e.g. Tailscale Serve HTTPS). */
  fallbackSuggest?: LegacyOrResolvedOriginSuggester;
}

/** True when `hostname` refers to the local loopback interface (unreachable from other devices). */
export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.+)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true;
  }
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) <= 255);
}

/** True when a valid URL points at a loopback host (either HTTP or HTTPS). */
export function isLoopbackOriginUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function validateForwardedHost(rawHost: string): URL | undefined {
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255) return undefined;
  if (/[\s\u0000-\u001f\u007f/\\@?#;]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/'
  ) {
    return undefined;
  }
  if (isLoopbackHost(parsed.hostname)) return undefined;
  return parsed;
}

/**
 * Extract a trusted non-loopback HTTPS origin from the inbound HTTP request.
 * Only honors `X-Forwarded-Proto: https` + `X-Forwarded-Host` when `trustForwardedPrefix`
 * is enabled or the real TCP peer is loopback (local TLS reverse proxy).
 */
export function resolveForwardedHttpsOrigin(
  req: FastifyRequest | undefined,
  options: { trustForwardedPrefix?: boolean; publicBasePath?: string } = {},
): string | undefined {
  if (!req) return undefined;
  const fromLoopbackProxy = isLoopbackTcpAddress(req.raw.socket?.remoteAddress);
  const trustedProxy = options.trustForwardedPrefix === true || fromLoopbackProxy;
  const directHttps = req.protocol === 'https';
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase();
  const isHttps = directHttps || (trustedProxy && forwardedProto === 'https');
  if (!isHttps) return undefined;

  const rawHost =
    (trustedProxy ? firstHeaderValue(req.headers['x-forwarded-host']) : undefined) ??
    firstHeaderValue(req.headers.host);
  if (!rawHost) return undefined;

  const parsed = validateForwardedHost(rawHost);
  if (!parsed) return undefined;

  let prefix = options.publicBasePath ?? '';
  if (options.trustForwardedPrefix === true) {
    const rawPrefix = firstHeaderValue(req.headers['x-forwarded-prefix']);
    if (rawPrefix !== undefined) {
      try {
        prefix = normalizePublicBasePath(rawPrefix);
      } catch {
        return undefined;
      }
    }
  }
  try {
    return hubOrigin(prefix ? `${parsed.origin}${prefix}` : parsed.origin);
  } catch {
    return undefined;
  }
}

/**
 * Single source of truth for Hub pairing origin auto-resolution:
 * 1. `PIER_PUBLIC_ORIGIN` (`configured`)
 * 2. Active built-in LAN HTTPS (`lan-https`)
 * 3. Trusted non-loopback forwarded HTTPS request (`forwarded`)
 * 4. Tailscale Serve HTTPS (`tailscale`)
 */
export function createHubOriginResolver(
  options: HubOriginResolverOptions,
): (req?: FastifyRequest) => Promise<SuggestedOriginResolution | undefined> {
  const configuredOrigin = options.publicOrigin ? hubOrigin(options.publicOrigin) : undefined;
  const normalizedBasePath = normalizePublicBasePath(options.publicBasePath);

  return async (req?: FastifyRequest): Promise<SuggestedOriginResolution | undefined> => {
    if (configuredOrigin) {
      return { origin: configuredOrigin, source: 'configured' };
    }

    const lanOrigin = options.lanHttpsOrigin?.();
    if (lanOrigin) {
      try {
        return { origin: hubOrigin(lanOrigin), source: 'lan-https' };
      } catch {
        /* ignore invalid origin */
      }
    }

    const forwarded = resolveForwardedHttpsOrigin(req, {
      trustForwardedPrefix: options.trustForwardedPrefix,
      publicBasePath: normalizedBasePath,
    });
    if (forwarded) {
      return { origin: forwarded, source: 'forwarded' };
    }

    if (options.fallbackSuggest) {
      const suggested = await options.fallbackSuggest(req).catch(() => undefined);
      if (typeof suggested === 'string' && suggested.trim()) {
        try {
          return { origin: hubOrigin(suggested), source: 'tailscale' };
        } catch {
          return undefined;
        }
      }
      if (suggested && typeof suggested === 'object' && typeof suggested.origin === 'string') {
        try {
          return { origin: hubOrigin(suggested.origin), source: suggested.source };
        } catch {
          return undefined;
        }
      }
    }

    return undefined;
  };
}

export interface HubPublicPinResolverOptions {
  /** Static SPKI pin loaded from `PIER_PUBLIC_CERT`, if configured. */
  staticPublicPin?: string;
  /** Explicit configured `PIER_PUBLIC_ORIGIN`, if set. */
  publicOrigin?: string;
  /** Live built-in LAN HTTPS origin & pin getters. */
  lanTls?: {
    origin(): string | undefined;
    publicPin(): string | undefined;
  };
}

/**
 * Resolve the exact SPKI certificate pin bound to a target pairing `origin`.
 * Prevents cross-origin pin mismatches when LAN HTTPS, Tailscale Serve, and
 * `PIER_PUBLIC_CERT` / `PIER_PUBLIC_ORIGIN` are combined on the same Hub.
 */
export interface HubPublicPinResolver {
  (origin: string, originSource?: SuggestedOriginSource): string | undefined;
  activePin?: () => string | undefined;
}

export function createHubPublicPinResolver(
  options: HubPublicPinResolverOptions,
): HubPublicPinResolver {
  const normalizedPublicOrigin = options.publicOrigin ? hubOrigin(options.publicOrigin) : undefined;

  const resolve = (rawOrigin: string, originSource?: SuggestedOriginSource): string | undefined => {
    let normalized: string;
    try {
      normalized = hubOrigin(rawOrigin);
    } catch {
      return undefined;
    }
    if (!normalized.startsWith('https:')) return undefined;

    const activeLanOrigin = options.lanTls?.origin();
    if (activeLanOrigin) {
      try {
        if (hubOrigin(activeLanOrigin) === normalized) {
          return options.lanTls?.publicPin();
        }
      } catch {
        /* ignore invalid active LAN origin */
      }
    }

    let hostname = '';
    try {
      hostname = new URL(normalized).hostname.toLowerCase();
    } catch {
      return undefined;
    }
    const isTailscaleOrigin = originSource === 'tailscale' || hostname.endsWith('.ts.net');

    if (options.staticPublicPin) {
      if (normalizedPublicOrigin) {
        return normalized === normalizedPublicOrigin ? options.staticPublicPin : undefined;
      }
      if (isTailscaleOrigin) return undefined;
      return options.staticPublicPin;
    }

    return undefined;
  };

  return Object.assign(resolve, {
    activePin: () =>
      (options.lanTls?.origin() ? options.lanTls.publicPin() : undefined) ??
      options.staticPublicPin,
  });
}
