import type { FastifyRequest } from 'fastify';
import type { DeviceHub } from '../device-hub.ts';
import { hubOrigin } from '../device-wire.ts';
import { resolveForwardedHttpsOrigin } from '../hub-origin-suggest.ts';
import { firstHeaderValue, isLoopbackTcpAddress } from '../origin-policy.ts';
import type { VerifiedDeviceEndpoint } from '../storage/devices-types.ts';

export interface RequestEndpointContext {
  hub: DeviceHub;
  lanTls?: { origin(): string | undefined };
  trustForwardedPrefix?: boolean;
  publicBasePath?: string;
}

function parseDirectHostOrigin(
  protocol: 'http:' | 'https:',
  rawHost: string | undefined,
  publicBasePath?: string,
): string | undefined {
  const host = rawHost?.trim();
  if (!host || host.length > 255 || /[\s\u0000-\u001f\u007f/\\@?#;]/.test(host)) {
    return undefined;
  }
  try {
    const parsed = new URL(`${protocol}//${host}`);
    if (
      parsed.protocol !== protocol ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      parsed.pathname !== '/'
    ) {
      return undefined;
    }
    const base = publicBasePath ? `${parsed.origin}${publicBasePath}` : parsed.origin;
    return hubOrigin(base);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the exact origin and matching SPKI pin for an inbound HTTP/WS request.
 * Checks the built-in LAN HTTPS listener first (without appending any public proxy
 * `publicBasePath`), then public/Tailscale forwarded HTTPS, then direct HTTPS/HTTP.
 * Returns `undefined` when the inbound entry point cannot be determined reliably.
 */
export function resolveRequestVerifiedEndpoint(
  req: FastifyRequest,
  { hub, lanTls, trustForwardedPrefix, publicBasePath }: RequestEndpointContext,
): VerifiedDeviceEndpoint | undefined {
  const activeLanOrigin = lanTls?.origin();
  if (activeLanOrigin) {
    try {
      const canonicalLanOrigin = hubOrigin(activeLanOrigin);
      // LanTlsManager proxies from loopback with X-Forwarded-Proto: https and X-Forwarded-Host
      // equal to its LAN authority, never carrying a public reverse-proxy base path.
      const bareForwardedHttps = resolveForwardedHttpsOrigin(req, {
        trustForwardedPrefix: false,
        publicBasePath: '',
      });
      if (bareForwardedHttps === canonicalLanOrigin) {
        const pin = hub.publicPinForOrigin(canonicalLanOrigin);
        return { origin: canonicalLanOrigin, pin: pin ?? null };
      }
    } catch {
      /* ignore invalid active LAN origin */
    }
  }

  const forwardedHttps = resolveForwardedHttpsOrigin(req, {
    trustForwardedPrefix,
    publicBasePath,
  });
  if (forwardedHttps) {
    const pin = hub.publicPinForOrigin(forwardedHttps);
    return { origin: forwardedHttps, pin: pin ?? null };
  }

  const rawHost = firstHeaderValue(req.headers.host);
  if (req.protocol === 'https') {
    const directHttps = parseDirectHostOrigin('https:', rawHost, publicBasePath);
    if (!directHttps) return undefined;
    const pin = hub.publicPinForOrigin(directHttps);
    return { origin: directHttps, pin: pin ?? null };
  }

  const fromLoopbackProxy = isLoopbackTcpAddress(req.raw.socket?.remoteAddress);
  const trustedProxy = trustForwardedPrefix === true || fromLoopbackProxy;
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase();
  if (trustedProxy && forwardedProto === 'https') {
    // Trusted proxy reported HTTPS, but forwarded host was invalid/loopback — do not guess.
    return undefined;
  }

  const directHttp = parseDirectHostOrigin('http:', rawHost);
  if (!directHttp) return undefined;
  return { origin: directHttp, pin: null };
}
