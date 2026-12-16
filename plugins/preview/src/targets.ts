import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { promisify } from 'node:util';
import { previewLimits, type PreviewTarget } from './model.ts';

const execFileAsync = promisify(execFile);

const WELL_KNOWN_DEV_PORTS: Record<number, string> = {
  3000: 'Dev Server',
  3001: 'Dev Server',
  3002: 'Dev Server',
  4173: 'Vite Preview',
  4200: 'Angular',
  4321: 'Astro',
  5000: 'Web App',
  5173: 'Vite',
  5174: 'Vite',
  5175: 'Vite',
  5500: 'Live Server',
  6006: 'Storybook',
  8000: 'HTTP Server',
  8080: 'HTTP Server',
  8081: 'HTTP Server',
  8787: 'Wrangler',
  8888: 'Web Server',
  9000: 'Web Server',
};

const FALLBACK_PROBE_PORTS = Object.keys(WELL_KNOWN_DEV_PORTS).map(Number);

interface ListeningSocketInfo {
  port: number;
  uid?: number;
}

function parseProcNetTcpEntries(content: string, ipv6: boolean): ListeningSocketInfo[] {
  const byPort = new Map<number, ListeningSocketInfo>();
  const lines = content.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length < 4) continue;
    const state = cols[3];
    if (state !== '0A') continue; // 0A = TCP_LISTEN
    const local = cols[1];
    const colon = local.indexOf(':');
    if (colon < 0) continue;
    const addrHex = local.slice(0, colon).toUpperCase();
    const portHex = local.slice(colon + 1);
    const port = Number.parseInt(portHex, 16);
    if (!Number.isInteger(port) || port < previewLimits.minPort || port > previewLimits.maxPort) {
      continue;
    }
    const isLocalOrAny = ipv6
      ? addrHex === '00000000000000000000000000000000' ||
        addrHex === '00000000000000000000000001000000' ||
        addrHex === '0000000000000000FFFF00000100007F'
      : addrHex === '0100007F' || addrHex === '00000000';
    if (!isLocalOrAny) continue;
    const uid = cols.length > 7 ? Number.parseInt(cols[7], 10) : NaN;
    byPort.set(port, { port, ...(Number.isInteger(uid) ? { uid } : {}) });
  }
  return [...byPort.values()];
}

/**
 * Parse Linux `/proc/net/tcp` or `/proc/net/tcp6` to find TCP sockets in `LISTEN` state (`0A`)
 * bound to loopback (`127.0.0.1` / `::1`) or wildcard (`0.0.0.0` / `::`).
 */
export function parseProcNetTcp(content: string, ipv6: boolean): number[] {
  return parseProcNetTcpEntries(content, ipv6).map((item) => item.port);
}

async function discoverListeningPortsLinux(): Promise<ListeningSocketInfo[] | null> {
  const byPort = new Map<number, ListeningSocketInfo>();
  let anyRead = false;
  for (const [path, ipv6] of [
    ['/proc/net/tcp', false],
    ['/proc/net/tcp6', true],
  ] as const) {
    try {
      const content = await readFile(path, 'utf8');
      anyRead = true;
      for (const entry of parseProcNetTcpEntries(content, ipv6)) {
        if (!byPort.has(entry.port) || entry.uid !== undefined) {
          byPort.set(entry.port, entry);
        }
      }
    } catch {
      /* /proc/net/tcp* unavailable on non-Linux or restricted environments */
    }
  }
  return anyRead ? [...byPort.values()] : null;
}

async function discoverListeningPortsLsof(): Promise<number[] | null> {
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      timeout: 1500,
      maxBuffer: 1024 * 1024,
    });
    const ports = new Set<number>();
    for (const line of stdout.split('\n')) {
      const match = /(?:127\.0\.0\.1|localhost|\[::1\]|\*):(\d+)\s+\(LISTEN\)/i.exec(line);
      if (!match) continue;
      const port = Number(match[1]);
      if (
        Number.isInteger(port) &&
        port >= previewLimits.minPort &&
        port <= previewLimits.maxPort
      ) {
        ports.add(port);
      }
    }
    return [...ports];
  } catch {
    return null;
  }
}

function isLoopbackPortOpen(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeHttpTarget(port: number, timeoutMs = 280): Promise<PreviewTarget | null> {
  const url = `http://127.0.0.1:${port}/`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    let response = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status === 405 || response.status === 501) {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
    }
    // Consume nothing — close body promptly so dev servers don't hang.
    await response.body?.cancel().catch(() => {});
    const poweredBy = response.headers.get('x-powered-by')?.trim();
    const serverHeader = response.headers.get('server')?.trim();
    const known = WELL_KNOWN_DEV_PORTS[port];
    const hint = known || poweredBy || (serverHeader ? serverHeader.split('/')[0] : '') || 'HTTP';
    return {
      host: '127.0.0.1',
      port,
      protocol: 'http',
      url,
      label: `${hint} · :${port}`,
      httpStatus: response.status,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverLocalTargets(options: {
  excludedPorts: ReadonlySet<number>;
  maxTargets?: number;
}): Promise<PreviewTarget[]> {
  const { excludedPorts, maxTargets = 128 } = options;
  let entries: ListeningSocketInfo[] | null = await discoverListeningPortsLinux();
  if (entries === null) {
    const lsofPorts = await discoverListeningPortsLsof();
    if (lsofPorts !== null) entries = lsofPorts.map((port) => ({ port }));
  }
  if (entries === null) {
    const checks = await Promise.all(
      FALLBACK_PROBE_PORTS.filter((port) => !excludedPorts.has(port)).map(async (port) =>
        (await isLoopbackPortOpen(port)) ? { port } : null,
      ),
    );
    entries = checks.filter((item): item is ListeningSocketInfo => item !== null);
  }

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;

  // Filter out Pier's own ports; prioritize well-known dev ports & current user's sockets first.
  const filtered = entries
    .filter(
      (entry) =>
        entry.port >= previewLimits.minPort &&
        entry.port <= previewLimits.maxPort &&
        !excludedPorts.has(entry.port),
    )
    .sort((a, b) => {
      const aKnown = Object.hasOwn(WELL_KNOWN_DEV_PORTS, a.port) ? 0 : 1;
      const bKnown = Object.hasOwn(WELL_KNOWN_DEV_PORTS, b.port) ? 0 : 1;
      const aOwn = currentUid !== undefined && a.uid === currentUid ? 0 : 1;
      const bOwn = currentUid !== undefined && b.uid === currentUid ? 0 : 1;
      return aKnown - bKnown || aOwn - bOwn || a.port - b.port;
    })
    .slice(0, 256);

  const results: PreviewTarget[] = [];
  const batchSize = 32;
  for (let i = 0; i < filtered.length; i += batchSize) {
    const batch = filtered.slice(i, i + batchSize);
    const probed = await Promise.all(batch.map((item) => probeHttpTarget(item.port, 220)));
    for (const target of probed) {
      if (target) results.push(target);
    }
    if (results.length >= maxTargets) break;
  }
  return results.slice(0, maxTargets);
}
