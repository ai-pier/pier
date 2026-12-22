import type { DeviceMaintenance } from './maintenance.ts';
import type { SourceIssue } from './index.ts';

export type SuggestedOriginSource = 'configured' | 'lan-https' | 'forwarded' | 'tailscale';

export type DeviceConnectionState = 'disconnected' | 'connecting' | 'connected' | 'revoked';

/**
 * Lightweight in-memory daemon status snapshot returned by `GET /api/daemon/status`.
 * Designed for high-frequency local probes by embedded Electron desktop hosts and CLI `--fast`
 * without adapter fan-out, subprocesses, or full session catalog serialization.
 *
 * Multi-tenant isolation contract:
 * - `pid` and `maintenance` are returned only for `admin` principals (never leaked to
 *   non-admin `user` principals).
 * - `deviceCount` and `onlineDeviceCount` are scoped to the caller's owned devices for
 *   non-admin `user` principals.
 * - `sessionCount` is omitted for non-admin `user` principals so unfiltered global session
 *   totals are never exposed across tenants; `issues` are strictly filtered to owned devices.
 */
export interface DaemonStatus {
  running: true;
  version: string;
  pid?: number;
  deviceId: string;
  deviceName: string;
  role: 'hub' | 'node';
  paired: boolean;
  hub?: {
    id: string;
    origin: string;
    connection: DeviceConnectionState;
  };
  hubOnline: boolean;
  deviceCount: number;
  onlineDeviceCount: number;
  sessionCount?: number;
  catalogCached: boolean;
  issues: SourceIssue[];
  maintenance?: DeviceMaintenance;
}

export interface LanExposureStatus {
  enabled: boolean;
  active: boolean;
  origin?: string;
  bindHost?: string;
  port?: number;
  pin?: string;
  detectedLanIp?: string;
  error?: string;
}

export interface EnableLanExposureInput {
  host?: string;
  port?: number;
}

export interface DeviceEnrollInput {
  origin: string;
  authToken: string;
  pin?: string;
  name?: string;
}

export interface DeviceEnrollResult {
  hubId: string;
  origin: string;
  ownerId?: string;
}

export interface DevicePairCodeResult {
  code: string;
  hubId: string;
  expiresIn: number;
  origin?: string;
  originSource?: SuggestedOriginSource;
  pin?: string;
  command?: string;
  warning?: 'loopback_origin';
}

export interface DevicePairRedeemInput {
  origin: string;
  code: string;
  pin?: string;
  name?: string;
}
