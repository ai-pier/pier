import type { AddressInfo } from 'node:net';

export interface ListeningHttpServer {
  readonly listening: boolean;
  address(): string | AddressInfo | null;
}

/**
 * Resolve the actual loopback HTTP(S) origin of a listening Node HTTP server
 * (e.g. `http://127.0.0.1:4477` or an ephemeral `--port 0` port).
 * Wildcard bind addresses (`0.0.0.0`, `::`) are normalized to `127.0.0.1`
 * so local child processes and plugins can connect back reliably.
 * Returns `undefined` before `listen()` completes or after `close()`.
 */
export function resolveServerLoopbackOrigin(
  server: ListeningHttpServer | undefined,
  tls: boolean = false,
): string | undefined {
  if (!server || !server.listening) return undefined;
  const addr = server.address();
  if (!addr || typeof addr !== 'object' || !Number.isInteger(addr.port) || addr.port <= 0) {
    return undefined;
  }
  const protocol = tls ? 'https' : 'http';
  const rawHost = addr.address.trim();
  let host: string;
  if (!rawHost || rawHost === '0.0.0.0' || rawHost === '::') {
    host = '127.0.0.1';
  } else if (rawHost.includes(':') && !rawHost.startsWith('[')) {
    host = `[${rawHost}]`;
  } else {
    host = rawHost;
  }
  return `${protocol}://${host}:${addr.port}`;
}
