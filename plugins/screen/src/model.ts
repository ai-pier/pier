import { PierError } from '@ai-pier/core';

export type LoopbackHost = '127.0.0.1' | '::1';

export type ScreenPortSpec = number | readonly [number, number];

export const screenLimits = {
  defaultMinPort: 5900,
  defaultMaxPort: 5999,
  defaultDetectPorts: [5900, 5901, 5902, 5903, 5904, 5905, 5906, 5907, 5908, 5909] as const,
  defaultDetectTimeoutMs: 250,
  maxDetectTimeoutMs: 300,
  defaultDetectCacheTtlMs: 10_000,
  maxDetectCacheTtlMs: 60_000,
  defaultConnectTimeoutMs: 5_000,
  defaultRpcTimeoutMs: 10_000,
  defaultMaxBufferedBytes: 512 * 1024,
  defaultIdleTimeoutMs: 300_000,
  ticketTtlMs: 30_000,
  maxClientCutTextBytes: 4 * 1024 * 1024,
  maxEarlyClientBytes: 64 * 1024,
  maxDetectPortsPerCall: 32,
} as const;

export interface ScreenPluginOptions {
  /** Allowed loopback ports or inclusive [min, max] ranges (defaults to [[5900, 5999]]). */
  allowedPorts?: readonly ScreenPortSpec[];
  /** Loopback ports scanned by screen.detect (defaults to 5900..5909). */
  detectPorts?: readonly number[];
  /** Per-port TCP probe timeout in ms (capped at 300ms). */
  detectTimeoutMs?: number;
  /** Short in-memory TTL cache for detect results in ms (default 10s, 0 disables). */
  detectCacheTtlMs?: number;
  /** Port discovery mode: 'passive' reads OS listening tables with 0 TCP handshakes (default); 'tcp' probes RFB banners directly. */
  detectMode?: 'passive' | 'tcp';
  /** Automatically answer local VNC Auth using same-UID 0600 `~/.vnc/passwd` on the target host (default true; pass false to disable or a file path to override). */
  autoVncPasswd?: boolean | string;
  /** TCP connect timeout to loopback VNC server in ms. */
  connectTimeoutMs?: number;
  /** Hub -> DeviceNode RPC timeout in ms. */
  rpcTimeoutMs?: number;
  /** Stream idle timeout in ms (0 disables). */
  idleTimeoutMs?: number;
  /** Backpressure high-water mark in bytes (default 512 KiB). */
  maxBufferedBytes?: number;
}

export interface ScreenTarget {
  id: string;
  host: LoopbackHost;
  port: number;
  display?: string;
  rfbVersion?: string;
  isRfb: boolean;
  /** How this target was discovered: passive OS socket table (0 TCP probes) or active RFB banner probe. */
  discovery?: 'passive' | 'probe';
  label: string;
}

export interface ScreenDetectParams {
  ports?: readonly number[];
  timeoutMs?: number;
  /** Bypass the short TTL detect cache and perform a fresh loopback probe. */
  refresh?: boolean;
}

export interface ScreenDetectResult {
  deviceId: string;
  deviceName: string;
  targets: ScreenTarget[];
  scannedPorts: number[];
  detectedAt: string;
}

export interface ScreenTargetsResponse {
  deviceId: string;
  deviceName: string;
  local: boolean;
  online: boolean;
  sessionId?: string;
  canControl: boolean;
  pluginAvailable: boolean;
  targets: ScreenTarget[];
  scannedPorts: number[];
  detectedAt: string;
}

export interface ScreenDeviceStatusEntry {
  deviceId: string;
  deviceName: string;
  local: boolean;
  online: boolean;
  pluginAvailable: boolean;
  targets: ScreenTarget[];
  error?: string;
}

export interface ScreenStatusResponse {
  devices: ScreenDeviceStatusEntry[];
  checkedAt: string;
}

export interface ScreenTicketRequestBody {
  sessionId?: string;
  deviceId?: string;
  host?: string;
  port: number;
  readOnly?: boolean;
}

export interface ScreenTicketResponse {
  ticket: string;
  expiresAt: string;
  ttlMs: number;
  deviceId: string;
  host: LoopbackHost;
  port: number;
  readOnly: boolean;
  wsPath: string;
}

export function assertLoopbackHost(rawHost: unknown): LoopbackHost {
  if (rawHost === undefined || rawHost === null) return '127.0.0.1';
  if (typeof rawHost !== 'string') {
    throw new PierError(
      'screen_host_forbidden',
      '目标地址必须为本机环回地址 127.0.0.1 或 ::1。',
      403,
    );
  }
  const host = rawHost.trim();
  if (host === '127.0.0.1' || host === '::1') {
    return host;
  }
  throw new PierError(
    'screen_host_forbidden',
    '仅允许连接本机环回地址 127.0.0.1 或 ::1，已拦截非环回目标。',
    403,
  );
}

export function isValidTcpPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function resolveAllowedPortSpecs(
  optionVal: unknown,
  configVal: unknown,
): readonly ScreenPortSpec[] {
  const candidate = optionVal ?? configVal;
  if (candidate === undefined) {
    return [[screenLimits.defaultMinPort, screenLimits.defaultMaxPort]];
  }
  if (!Array.isArray(candidate) || candidate.length === 0) {
    throw new Error('Invalid screen plugin option: allowedPorts');
  }
  const specs: ScreenPortSpec[] = [];
  for (const item of candidate) {
    if (isValidTcpPort(item)) {
      specs.push(item);
      continue;
    }
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      isValidTcpPort(item[0]) &&
      isValidTcpPort(item[1]) &&
      item[0] <= item[1]
    ) {
      specs.push([item[0], item[1]]);
      continue;
    }
    throw new Error('Invalid screen plugin option: allowedPorts');
  }
  return specs;
}

export function resolveDetectPorts(
  optionVal: unknown,
  configVal: unknown,
  allowedSpecs: readonly ScreenPortSpec[],
): number[] {
  const candidate = optionVal ?? configVal;
  if (candidate === undefined) {
    return screenLimits.defaultDetectPorts.filter((port) => isPortAllowed(port, allowedSpecs));
  }
  if (!Array.isArray(candidate) || candidate.length > screenLimits.maxDetectPortsPerCall) {
    throw new Error('Invalid screen plugin option: detectPorts');
  }
  const seen = new Set<number>();
  const ports: number[] = [];
  for (const item of candidate) {
    if (!isValidTcpPort(item)) {
      throw new Error('Invalid screen plugin option: detectPorts');
    }
    if (!seen.has(item)) {
      seen.add(item);
      ports.push(item);
    }
  }
  return ports;
}

export function isPortAllowed(port: number, specs: readonly ScreenPortSpec[]): boolean {
  if (!isValidTcpPort(port)) return false;
  for (const spec of specs) {
    if (typeof spec === 'number') {
      if (port === spec) return true;
    } else if (port >= spec[0] && port <= spec[1]) {
      return true;
    }
  }
  return false;
}

export function assertAllowedPort(rawPort: unknown, specs: readonly ScreenPortSpec[]): number {
  if (!isValidTcpPort(rawPort)) {
    throw new PierError('invalid_port', '端口号必须为 1 至 65535 之间的整数。', 400);
  }
  if (!isPortAllowed(rawPort, specs)) {
    throw new PierError(
      'screen_port_forbidden',
      `端口 ${rawPort} 不在允许的 VNC 环回端口白名单范围内。`,
      403,
    );
  }
  return rawPort;
}

export function resolveBoundedIntOption(
  optionVal: unknown,
  configVal: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const candidate = optionVal ?? configVal;
  if (candidate === undefined) return fallback;
  if (
    typeof candidate !== 'number' ||
    !Number.isFinite(candidate) ||
    candidate < min ||
    candidate > max
  ) {
    throw new Error(`Invalid screen plugin option: ${name}`);
  }
  return Math.floor(candidate);
}

export function formatDisplayName(port: number): string | undefined {
  if (port >= 5900 && port <= 5999) {
    return `:${port - 5900}`;
  }
  return undefined;
}

export function formatTargetLabel(host: LoopbackHost, port: number, display?: string): string {
  const endpoint = host === '::1' ? `[::1]:${port}` : `${host}:${port}`;
  return display ? `Display ${display} (${endpoint})` : endpoint;
}

export function normalizeWsCloseCode(code?: number): number {
  if (code === undefined || !Number.isInteger(code)) return 1000;
  if (code === 1000 || code === 1001 || code === 1008 || code === 1011) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1000;
}
