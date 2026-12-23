import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isRfc1918Ipv4, type LanCaInfo } from './lan-tls-cert.ts';

const EXPIRES_IN_SECONDS = 120;

export function closeLanCaDownload(server?: Server): void {
  if (!server) return;
  if (server.listening) server.close();
  server.closeAllConnections();
}

/** Serve only the managed, X.509-exported public PEM, independently of the HTTPS proxy. */
export async function startLanCaDownload(bindHost: string, ca: LanCaInfo) {
  const { filename, certPem, fingerprint } = ca;
  const path = `/${randomBytes(24).toString('base64url')}/${filename}`;
  const server = createServer((req, res) => {
    if (Date.now() >= expiresAt) {
      closeLanCaDownload(server);
      return;
    }
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    if (!server.listening || req.method !== 'GET' || req.url !== path) {
      res.writeHead(404).end();
      return;
    }

    // Consume synchronously, including for requests on already accepted sockets.
    server.close();
    res.once('close', () => server.closeAllConnections());
    res.writeHead(200, {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(certPem);
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(5_000);
  server.on('connection', (socket) => {
    if (!isRfc1918Ipv4(socket.remoteAddress)) socket.destroy();
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.listen(0, bindHost);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const expiresAt = Date.now() + EXPIRES_IN_SECONDS * 1000;
  const timer = setTimeout(() => closeLanCaDownload(server), EXPIRES_IN_SECONDS * 1000).unref();
  server.once('close', () => clearTimeout(timer));
  return {
    server,
    download: {
      url: `http://${bindHost}:${port}${path}`,
      expiresIn: EXPIRES_IN_SECONDS,
      fingerprint,
    },
  };
}
