import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PierError } from '@ai-pier/core';

const execFileAsync = promisify(execFile);

export interface TailscaleCommandResult {
  stdout: string;
  stderr: string;
}

export type TailscaleCommandRunner = (
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<TailscaleCommandResult>;

export interface TailscaleServeExposure {
  origin: string;
  hostname: string;
  httpsPort: number;
  target: string;
  path: string;
}

export interface TailscaleInspection {
  available: boolean;
  running: boolean;
  loggedIn: boolean;
  backendState?: string;
  dnsName?: string;
  httpsEnabled: boolean;
  certDomains: string[];
  /** Primary HTTPS exposure forwarding to the requested local Pier port (prefers `/` handler). */
  exposure?: TailscaleServeExposure;
  /** All active HTTPS serve rules found on this Tailscale node. */
  allExposures: TailscaleServeExposure[];
}

export interface EnableTailscaleServeOptions {
  /** HTTPS port on the Tailscale hostname (defaults to 443; e.g. 443, 8443, 10000). */
  httpsPort?: number;
  /** Overwrite an existing Tailscale Serve rule on the same HTTPS port if pointing elsewhere. */
  force?: boolean;
  runner?: TailscaleCommandRunner;
  env?: NodeJS.ProcessEnv;
}

export interface EnableTailscaleServeResult {
  origin: string;
  hostname: string;
  httpsPort: number;
  target: string;
  alreadyExposed: boolean;
}

export interface DisableTailscaleServeResult {
  disabled: boolean;
  httpsPort?: number;
  origin?: string;
}

function defaultRunner(env: NodeJS.ProcessEnv = process.env): TailscaleCommandRunner {
  const binary = env.PIER_TAILSCALE_BIN?.trim() || 'tailscale';
  return async (args, { timeoutMs }) => {
    const result = await execFileAsync(binary, [...args], {
      env,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

function isCommandNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT';
}

function normalizeDnsName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\.+$/, '');
  return trimmed || undefined;
}

export function formatHttpsOrigin(hostname: string, httpsPort: number): string {
  const cleanHost = hostname.trim().replace(/\.+$/, '');
  return httpsPort === 443 ? `https://${cleanHost}` : `https://${cleanHost}:${httpsPort}`;
}

export function matchesLocalPort(proxyTarget: string, localPort: number): boolean {
  const trimmed = proxyTarget.trim();
  if (!trimmed) return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) === localPort;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    return false;
  }
  const effectivePort = parsed.port ? Number(parsed.port) : 80;
  return effectivePort === localPort;
}

interface RawServeScope {
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<
    string,
    {
      Handlers?: Record<string, { Proxy?: string }>;
    }
  >;
}

function parseHostPort(hostPort: string): { hostname: string; port: number } | undefined {
  const idx = hostPort.lastIndexOf(':');
  if (idx <= 0 || idx === hostPort.length - 1) return undefined;
  const hostname = normalizeDnsName(hostPort.slice(0, idx));
  const port = Number(hostPort.slice(idx + 1));
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { hostname, port };
}

function collectScopeExposures(scope: RawServeScope | undefined): TailscaleServeExposure[] {
  if (!scope || typeof scope !== 'object' || !scope.Web || typeof scope.Web !== 'object') {
    return [];
  }
  const tcp = scope.TCP && typeof scope.TCP === 'object' ? scope.TCP : undefined;
  const out: TailscaleServeExposure[] = [];
  for (const [hostPort, webCfg] of Object.entries(scope.Web)) {
    const parsed = parseHostPort(hostPort);
    if (!parsed) continue;
    const tcpEntry = tcp?.[String(parsed.port)];
    const isHttps = tcpEntry ? tcpEntry.HTTPS === true : parsed.port === 443;
    if (!isHttps) continue;
    const handlers = webCfg?.Handlers;
    if (!handlers || typeof handlers !== 'object') continue;
    for (const [routePath, handler] of Object.entries(handlers)) {
      if (typeof handler?.Proxy !== 'string' || !handler.Proxy.trim()) continue;
      out.push({
        origin: formatHttpsOrigin(parsed.hostname, parsed.port),
        hostname: parsed.hostname,
        httpsPort: parsed.port,
        target: handler.Proxy.trim(),
        path: routePath,
      });
    }
  }
  return out;
}

/** Parse JSON returned by `tailscale serve status --json` across Tailscale 1.52+ and Services schemas. */
export function parseTailscaleServeStatus(rawJson: string): TailscaleServeExposure[] {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === '{}' || trimmed === 'null') return [];
  let parsed: (RawServeScope & { Services?: Record<string, RawServeScope> }) | null = null;
  try {
    parsed = JSON.parse(trimmed) as RawServeScope & { Services?: Record<string, RawServeScope> };
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const exposures = collectScopeExposures(parsed);
  if (parsed.Services && typeof parsed.Services === 'object') {
    for (const serviceScope of Object.values(parsed.Services)) {
      exposures.push(...collectScopeExposures(serviceScope));
    }
  }
  return exposures;
}

/** Inspect local Tailscale availability, HTTPS capability, and active Serve exposure for `localPort`. */
export async function inspectTailscale(
  localPort: number,
  options: { runner?: TailscaleCommandRunner; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<TailscaleInspection> {
  const runner = options.runner ?? defaultRunner(options.env);
  const timeoutMs = options.timeoutMs ?? 2000;

  let statusRaw: string;
  try {
    statusRaw = (await runner(['status', '--json'], { timeoutMs })).stdout;
  } catch (error) {
    if (isCommandNotFound(error)) {
      return {
        available: false,
        running: false,
        loggedIn: false,
        httpsEnabled: false,
        certDomains: [],
        allExposures: [],
      };
    }
    // Tailscale CLI exists, but daemon may be stopped or unreachable.
    return {
      available: true,
      running: false,
      loggedIn: false,
      httpsEnabled: false,
      certDomains: [],
      allExposures: [],
    };
  }

  let statusData: {
    BackendState?: unknown;
    Self?: { DNSName?: unknown };
    CertDomains?: unknown;
  } = {};
  try {
    statusData = JSON.parse(statusRaw) as typeof statusData;
  } catch {
    return {
      available: true,
      running: false,
      loggedIn: false,
      httpsEnabled: false,
      certDomains: [],
      allExposures: [],
    };
  }

  const backendState =
    typeof statusData.BackendState === 'string' ? statusData.BackendState : undefined;
  const running = backendState === 'Running';
  const loggedIn = running;
  const dnsName = normalizeDnsName(statusData.Self?.DNSName);
  const certDomains = Array.isArray(statusData.CertDomains)
    ? statusData.CertDomains.map((d) => normalizeDnsName(d)).filter((d): d is string => Boolean(d))
    : [];
  const httpsEnabled = certDomains.length > 0;

  let allExposures: TailscaleServeExposure[] = [];
  if (running) {
    try {
      const serveOut = await runner(['serve', 'status', '--json'], { timeoutMs });
      allExposures = parseTailscaleServeStatus(serveOut.stdout);
    } catch {
      allExposures = [];
    }
  }

  const matching = allExposures.filter((item) => matchesLocalPort(item.target, localPort));
  const exposure = matching.find((item) => item.path === '/') ?? matching[0];

  return {
    available: true,
    running,
    loggedIn,
    ...(backendState && { backendState }),
    ...(dnsName && { dnsName }),
    httpsEnabled,
    certDomains,
    ...(exposure && { exposure }),
    allExposures,
  };
}

/** Convenience helper returning the active Tailscale HTTPS origin for `localPort`, or `undefined`. */
export async function detectTailscaleServeOrigin(
  localPort: number,
  options: { runner?: TailscaleCommandRunner; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const status = await inspectTailscale(localPort, options);
  return status.exposure?.origin;
}

/** Create a short-TTL cached origin suggester suitable for fast `GET /api/devices` responses. */
export function createTailscaleOriginSuggester(
  localPort: number,
  options: { ttlMs?: number; runner?: TailscaleCommandRunner; env?: NodeJS.ProcessEnv } = {},
): () => Promise<string | undefined> {
  const ttlMs = options.ttlMs ?? 15_000;
  let cached: { value: string | undefined; expiresAt: number } | undefined;
  let inFlight: Promise<string | undefined> | undefined;
  return async () => {
    const now = Date.now();
    if (cached && now < cached.expiresAt) return cached.value;
    if (!inFlight) {
      inFlight = detectTailscaleServeOrigin(localPort, {
        runner: options.runner,
        env: options.env,
        timeoutMs: 800,
      })
        .catch(() => undefined)
        .then((value) => {
          cached = { value, expiresAt: Date.now() + ttlMs };
          inFlight = undefined;
          return value;
        });
    }
    return inFlight;
  };
}

/** Expose `http://127.0.0.1:<localPort>` privately to the user's Tailnet via `tailscale serve`. */
export async function enableTailscaleServe(
  localPort: number,
  options: EnableTailscaleServeOptions = {},
): Promise<EnableTailscaleServeResult> {
  const httpsPort = options.httpsPort ?? 443;
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
    throw new PierError('invalid_port', 'HTTPS 端口必须是 1 到 65535 的整数。', 400);
  }
  const runner = options.runner ?? defaultRunner(options.env);
  const status = await inspectTailscale(localPort, { runner, timeoutMs: 3000 });
  if (!status.available) {
    throw new PierError(
      'tailscale_unavailable',
      '未检测到 tailscale 命令。请先安装 Tailscale：https://tailscale.com/download',
      400,
    );
  }
  if (!status.running || !status.loggedIn) {
    throw new PierError(
      'tailscale_not_running',
      '本机 Tailscale 尚未运行或未登录，请先执行 tailscale up 完成登录后重试。',
      409,
    );
  }
  if (!status.httpsEnabled) {
    throw new PierError(
      'tailscale_https_disabled',
      '当前 Tailnet 尚未开启 MagicDNS 与 HTTPS 证书，请先在 Tailscale 控制台 DNS 页面开启 MagicDNS 和 Enable HTTPS。',
      409,
    );
  }
  const target = `http://127.0.0.1:${localPort}`;
  const existingOnPort = status.allExposures.find(
    (item) => item.httpsPort === httpsPort && item.path === '/',
  );
  if (existingOnPort && matchesLocalPort(existingOnPort.target, localPort)) {
    return {
      origin: existingOnPort.origin,
      hostname: existingOnPort.hostname,
      httpsPort: existingOnPort.httpsPort,
      target: existingOnPort.target,
      alreadyExposed: true,
    };
  }
  if (existingOnPort && !options.force) {
    throw new PierError(
      'tailscale_port_in_use',
      `Tailscale HTTPS 端口 ${httpsPort} 当前已指向 ${existingOnPort.target}。请改用 --https-port <端口>（如 8443）或传 --force 覆盖。`,
      409,
    );
  }

  try {
    await runner(['serve', '--bg', `--https=${httpsPort}`, target], { timeoutMs: 15_000 });
  } catch (error) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.trim()
        : error instanceof Error
          ? error.message
          : String(error);
    throw new PierError(
      'tailscale_serve_failed',
      `开启 Tailscale Serve 失败：${detail || '请检查本机 tailscale 权限或 Serve 是否已在控制台启用。'}`,
      502,
    );
  }

  const after = await inspectTailscale(localPort, { runner, timeoutMs: 3000 });
  const exposed =
    after.allExposures.find(
      (item) => item.httpsPort === httpsPort && matchesLocalPort(item.target, localPort),
    ) ?? after.exposure;
  const hostname = exposed?.hostname ?? status.dnsName ?? status.certDomains[0];
  if (!hostname) {
    throw new PierError('tailscale_no_dns', '未能获取本机 Tailscale MagicDNS 域名。', 502);
  }
  return {
    origin: exposed?.origin ?? formatHttpsOrigin(hostname, httpsPort),
    hostname,
    httpsPort,
    target: exposed?.target ?? target,
    alreadyExposed: false,
  };
}

/** Turn off the Tailscale Serve HTTPS exposure for Pier without clearing unrelated serve rules. */
export async function disableTailscaleServe(
  localPort: number,
  options: { httpsPort?: number; runner?: TailscaleCommandRunner; env?: NodeJS.ProcessEnv } = {},
): Promise<DisableTailscaleServeResult> {
  const runner = options.runner ?? defaultRunner(options.env);
  const status = await inspectTailscale(localPort, { runner, timeoutMs: 3000 });
  if (!status.available || !status.running) {
    return { disabled: false };
  }
  const targetExposure =
    options.httpsPort !== undefined
      ? status.allExposures.find((item) => item.httpsPort === options.httpsPort)
      : status.exposure;
  const portToDisable = options.httpsPort ?? targetExposure?.httpsPort;
  if (!portToDisable) {
    return { disabled: false };
  }
  try {
    await runner(['serve', `--https=${portToDisable}`, 'off'], { timeoutMs: 10_000 });
  } catch (error) {
    const detail =
      error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
        ? error.stderr.trim()
        : error instanceof Error
          ? error.message
          : String(error);
    throw new PierError(
      'tailscale_serve_failed',
      `关闭 Tailscale Serve 失败：${detail || '未知错误'}`,
      502,
    );
  }
  return {
    disabled: true,
    httpsPort: portToDisable,
    ...(targetExposure && { origin: targetExposure.origin }),
  };
}
