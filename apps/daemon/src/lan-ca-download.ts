import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  buildLanCaMobileConfig,
  LAN_CA_CER_FILENAME,
  LAN_CA_MOBILE_GUIDE_SCRIPT,
  LAN_CA_MOBILECONFIG_FILENAME,
  renderLanCaMobileGuideHtml,
} from './lan-ca-mobile-guide.ts';
import { isRfc1918Ipv4, LAN_CA_DOWNLOAD_FILENAME, type LanCaInfo } from './lan-tls-cert.ts';

const EXPIRES_IN_SECONDS = 180;
const SCRIPT_HASH = createHash('sha256').update(LAN_CA_MOBILE_GUIDE_SCRIPT).digest('base64');
const GUIDE_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SCRIPT_HASH}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export function lanCaFile(ca: LanCaInfo, filename: string) {
  switch (filename) {
    case LAN_CA_DOWNLOAD_FILENAME:
      return { type: 'application/x-x509-ca-cert', body: ca.certPem };
    case LAN_CA_CER_FILENAME:
      return { type: 'application/pkix-cert', body: new X509Certificate(ca.certPem).raw };
    case LAN_CA_MOBILECONFIG_FILENAME:
      return { type: 'application/x-apple-aspen-config', body: buildLanCaMobileConfig(ca) };
  }
}

export function closeLanCaDownload(server?: Server): void {
  if (!server) return;
  if (server.listening) server.close();
  server.closeAllConnections();
}

export async function startLanCaDownload(
  bindHost: string,
  ca: LanCaInfo,
  { workspaceOrigin }: { workspaceOrigin?: string },
) {
  const path = `/${randomBytes(24).toString('base64url')}`;
  const html = renderLanCaMobileGuideHtml(ca, { path, workspaceOrigin });
  let requests = 0;
  let reads = 0;
  let downloads = 0;
  const server = createServer((req, res) => {
    if (!server.listening || Date.now() >= expiresAt) {
      closeLanCaDownload(server);
      return;
    }
    // Stop accepting synchronously but let the final response flush.
    if (++requests === 32) {
      server.close();
      res.once('close', () => server.closeAllConnections());
    }
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method !== 'GET') return res.writeHead(404).end();
    if (req.url === path || req.url === path + '/') {
      if (++reads > 20) return res.writeHead(410).end();
      return res
        .writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': GUIDE_CSP,
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        })
        .end(html);
    }
    if (!req.url?.startsWith(path + '/')) return res.writeHead(404).end();
    const filename = req.url.slice(path.length + 1);
    const file = lanCaFile(ca, filename);
    if (!file) return res.writeHead(404).end();
    if (++downloads > 6) return res.writeHead(410).end();
    res
      .writeHead(200, {
        'Content-Type': file.type,
        'Content-Disposition': `attachment; filename="${filename}"`,
      })
      .end(file.body);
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
  const url = `http://${bindHost}:${port}${path}`;
  return {
    server,
    download: {
      url,
      certUrl: `${url}/${LAN_CA_DOWNLOAD_FILENAME}`,
      cerUrl: `${url}/${LAN_CA_CER_FILENAME}`,
      mobileConfigUrl: `${url}/${LAN_CA_MOBILECONFIG_FILENAME}`,
      expiresIn: EXPIRES_IN_SECONDS,
      fingerprint: ca.fingerprint,
    },
  };
}
