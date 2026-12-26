import { lstatSync, readFileSync, rmSync, type BigIntStats } from 'node:fs';

export const DEFAULT_ORPHAN_IN_FLIGHT_MAX_WAIT_MS = 60_000;
const MIN_INTERVAL_MS = 500;
const MAX_INTERVAL_MS = 5_000;

export type BrokerEndpointMeta = { pid: number; epoch: string };
export interface BrokerEndpointIdentity extends BrokerEndpointMeta {
  socketPath: string;
  metaFile: string;
  dev?: bigint;
  ino?: bigint;
  platform: NodeJS.Platform;
}
export type BrokerOrphanReason = 'socket_missing' | 'socket_replaced' | 'meta_replaced';
export type BrokerOrphanCheckResult =
  | { orphaned: false }
  | { orphaned: true; reason: BrokerOrphanReason };
export interface BrokerOrphanState {
  consecutiveMetaParseFailures: number;
}
type LstatFn = (path: string, options: { bigint: true }) => Pick<BigIntStats, 'dev' | 'ino'>;
type ReadFn = (path: string, encoding: BufferEncoding) => string;
export type BrokerOrphanFsDeps = { lstatSync?: LstatFn; readFileSync?: ReadFn };

export const createBrokerOrphanState = (): BrokerOrphanState => ({
  consecutiveMetaParseFailures: 0,
});
export const resetBrokerOrphanState = (state: BrokerOrphanState): void => {
  state.consecutiveMetaParseFailures = 0;
};

const isMissing = (err: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException | null)?.code ?? '');
const isPosix = (
  id: BrokerEndpointIdentity,
): id is BrokerEndpointIdentity & { dev: bigint; ino: bigint } =>
  id.platform !== 'win32' && id.dev !== undefined && id.ino !== undefined;
const safeRm = (target: string) => {
  try {
    rmSync(target, { force: true });
  } catch {
    /* isolate cleanup failure */
  }
};

export function resolveOrphanCheckIntervalMs(idleMs: number, overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0)
    return Math.max(1, Math.floor(overrideMs));
  const safe = Number.isFinite(idleMs) && idleMs > 0 ? idleMs : MAX_INTERVAL_MS;
  return Math.min(Math.max(Math.floor(safe), MIN_INTERVAL_MS), MAX_INTERVAL_MS);
}

export function captureBrokerEndpointIdentity(
  socketPath: string,
  metaFile: string,
  expectedMeta: BrokerEndpointMeta,
  options: { platform?: NodeJS.Platform; lstatSync?: LstatFn } = {},
): BrokerEndpointIdentity {
  const platform = options.platform ?? process.platform;
  const base: BrokerEndpointIdentity = { socketPath, metaFile, ...expectedMeta, platform };
  if (platform === 'win32') return base;
  const { dev, ino } = (options.lstatSync ?? lstatSync)(socketPath, { bigint: true });
  return { ...base, dev, ino };
}

function inspectMeta(
  metaFile: string,
  expected: BrokerEndpointMeta,
  readFile: ReadFn = readFileSync,
): 'self' | 'other' | 'missing' | 'parse_error' | 'io_error' {
  let raw: string;
  try {
    raw = readFile(metaFile, 'utf8');
  } catch (error) {
    return isMissing(error) ? 'missing' : 'io_error';
  }
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; epoch?: unknown } | null;
    if (!parsed || typeof parsed.pid !== 'number' || typeof parsed.epoch !== 'string')
      return 'parse_error';
    return parsed.pid === expected.pid && parsed.epoch === expected.epoch ? 'self' : 'other';
  } catch {
    return 'parse_error';
  }
}

export function isOwnedBrokerSocket(
  id: BrokerEndpointIdentity,
  lstat: LstatFn = lstatSync,
): boolean {
  if (!isPosix(id)) return false;
  try {
    const { dev, ino } = lstat(id.socketPath, { bigint: true });
    return dev === id.dev && ino === id.ino;
  } catch {
    return false;
  }
}

export function isBrokerEndpointOrphaned(
  identity: BrokerEndpointIdentity,
  state: BrokerOrphanState = createBrokerOrphanState(),
  fsDeps: BrokerOrphanFsDeps = {},
): BrokerOrphanCheckResult {
  if (isPosix(identity)) {
    try {
      const { dev, ino } = (fsDeps.lstatSync ?? lstatSync)(identity.socketPath, { bigint: true });
      if (dev !== identity.dev || ino !== identity.ino)
        return { orphaned: true, reason: 'socket_replaced' };
    } catch (error) {
      if (isMissing(error)) return { orphaned: true, reason: 'socket_missing' };
    }
  }
  const meta = inspectMeta(identity.metaFile, identity, fsDeps.readFileSync);
  if (meta === 'missing' || meta === 'other') {
    resetBrokerOrphanState(state);
    return { orphaned: true, reason: 'meta_replaced' };
  }
  if (meta === 'parse_error') {
    state.consecutiveMetaParseFailures += 1;
    return state.consecutiveMetaParseFailures >= 2
      ? { orphaned: true, reason: 'meta_replaced' }
      : { orphaned: false };
  }
  resetBrokerOrphanState(state);
  return { orphaned: false };
}

/** Skip `server.close()` when socket is missing/replaced so libuv cannot unlink a successor's UDS. */
export function shouldPreserveBrokerSocketOnClose(
  identity: BrokerEndpointIdentity | undefined,
  orphanReason?: BrokerOrphanReason,
  fsDeps: BrokerOrphanFsDeps = {},
): boolean {
  if (!identity) return false;
  if (orphanReason === 'socket_replaced' || orphanReason === 'socket_missing') return true;
  if (inspectMeta(identity.metaFile, identity, fsDeps.readFileSync) === 'other') return true;
  return isPosix(identity) ? !isOwnedBrokerSocket(identity, fsDeps.lstatSync) : false;
}

export function cleanupOwnedBrokerFiles(
  paths: { pidFile: string; metaFile: string; socketPath: string },
  identity: BrokerEndpointIdentity | undefined,
  expectedMeta: BrokerEndpointMeta,
  orphanReason?: BrokerOrphanReason,
): void {
  if (orphanReason === 'socket_replaced') return;
  const meta = inspectMeta(paths.metaFile, expectedMeta);
  if (meta === 'other' || (orphanReason === 'meta_replaced' && meta !== 'missing')) return;
  try {
    if (readFileSync(paths.pidFile, 'utf8').trim() === String(expectedMeta.pid))
      safeRm(paths.pidFile);
  } catch {
    /* missing or unreadable pidFile */
  }
  if (meta === 'self') safeRm(paths.metaFile);
  if (!identity || (isPosix(identity) ? isOwnedBrokerSocket(identity) : meta === 'self'))
    safeRm(paths.socketPath);
}
