import type { DeviceMaintenance } from './maintenance.ts';
import type { SourceIssue } from './index.ts';

export type SuggestedOriginSource = 'configured' | 'lan-https' | 'forwarded' | 'tailscale';

export type DeviceConnectionState = 'disconnected' | 'connecting' | 'connected' | 'revoked';

export type DeviceConnectionErrorCode =
  | 'hub_pin_mismatch'
  | 'hub_tls_untrusted'
  | 'hub_revoked'
  | 'hub_unreachable'
  | 'hub_timeout'
  | 'hub_dns_failed'
  | 'hub_connect_failed';

export interface DeviceConnectionError {
  code: DeviceConnectionErrorCode;
  message: string;
  hint?: string;
  at: string;
  httpStatus?: number;
}

export const uplinkAccessLevels = [
  'catalog_only',
  'read_only_fork',
  'coordinator_inbox',
  'full',
] as const;
export type UplinkAccessLevel = (typeof uplinkAccessLevels)[number];

export interface UplinkPolicy {
  access: UplinkAccessLevel;
  allowedWorkspaces?: string[];
  excludedWorkspaces?: string[];
  allowedSessionIds?: string[];
  disallowedTools?: string[];
  allowAutoUpdate?: boolean;
  allowPlugins?: boolean;
}

export interface HubUplinkSummary {
  id: string;
  hubId: string;
  origin: string;
  deviceId: string;
  name?: string;
  consoleUrl?: string;
  enabled: boolean;
  policy: UplinkPolicy;
  connection: DeviceConnectionState;
  lastError?: DeviceConnectionError;
  createdAt: string;
  updatedAt: string;
}

export interface PairHubUplinkInput {
  origin?: string;
  code?: string;
  token?: string;
  invitation?: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
  policy?: Partial<UplinkPolicy>;
}

export interface UpdateHubUplinkInput {
  enabled?: boolean;
  name?: string | null;
  consoleUrl?: string | null;
  policy?: Partial<UplinkPolicy>;
}

/**
 * Lightweight in-memory daemon status snapshot returned by `GET /api/daemon/status`.
 * Designed for high-frequency local probes by embedded Electron desktop hosts and CLI `--fast`
 * without adapter fan-out, subprocesses, or full session catalog serialization.
 *
 * Multi-tenant isolation contract:
 * - `pid`, `maintenance`, and `uplinks` are returned only for `admin` principals (never leaked to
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
    consoleUrl?: string;
    connection: DeviceConnectionState;
    lastError?: DeviceConnectionError;
  };
  uplinks?: HubUplinkSummary[];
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
  /** Whether a managed local Root CA certificate is available for browser/OS trust installation. */
  caAvailable?: boolean;
  /** Whether the active managed HTTPS listener can issue a temporary LAN CA setup QR code. */
  caDownloadAvailable?: boolean;
  /** Colon-separated SHA-256 hex fingerprint of the managed local Root CA certificate. */
  caFingerprint?: string;
  /** Common Name of the managed local Root CA certificate. */
  caSubject?: string;
  /** ISO-8601 expiration timestamp of the managed local Root CA certificate. */
  caExpiresAt?: string;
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
  consoleUrl?: string;
}

export interface DeviceEnrollResult {
  hubId: string;
  origin: string;
  ownerId?: string;
  consoleUrl?: string;
}

export interface DevicePairCodeResult {
  code: string;
  hubId: string;
  expiresIn: number;
  origin?: string;
  originSource?: SuggestedOriginSource;
  consoleUrl?: string;
  pin?: string;
  command?: string;
  warning?: 'loopback_origin';
}

export interface DevicePairRedeemInput {
  origin: string;
  code: string;
  pin?: string;
  name?: string;
  consoleUrl?: string;
}

export type AutoUpdateMode = 'countdown' | 'idle';

export type AutoUpdatePhase =
  | 'idle'
  | 'checking'
  | 'update_available'
  | 'scheduled'
  | 'deferred_busy'
  | 'updating'
  | 'failed';

export type AutoUpdateIneligibleReason =
  | 'not_managed_daemon'
  | 'git_source_workspace'
  | 'external_database_mode'
  | 'interrupted_upgrade'
  | 'control_lock_held';

export type AutoUpdateExtensionKind = 'plugin' | 'runtime' | 'provider-extension';

export interface AutoUpdatePendingExtension {
  kind: AutoUpdateExtensionKind;
  id: string;
  packageName: string;
  currentVersion: string | null;
  latestVersion: string;
  registry?: string;
}

export interface AutoUpdateStatus {
  enabled: boolean;
  mode: AutoUpdateMode;
  countdownSec: number;
  checkIntervalMin: number;
  idleGraceSec: number;
  includeExtensions: boolean;
  lastCheckedAt: string | null;
  lastKnownLatest: string | null;
  pendingExtensions: AutoUpdatePendingExtension[];
  phase: AutoUpdatePhase;
  scheduledApplyAt: string | null;
  snoozedUntil: string | null;
  lastAttemptAt: string | null;
  lastUpgradedAt: string | null;
  lastUpgradedVersion: string | null;
  lastConsumedUpgradeKey: string | null;
  lastError: string | null;
  pausedUntil: string | null;
  skippedVersions: string[];
  currentVersion: string;
  eligible: boolean;
  ineligibleReason: AutoUpdateIneligibleReason | null;
  ineligibleMessage: string | null;
  canSelfRestart: boolean;
  hasUpdate: boolean;
  expectedReturnSec: number;
}

export type AutoUpdateApplyResponse =
  | {
      updating: true;
      expectedReturnSec: number;
      targetVersion: string | null;
      pendingExtensions: AutoUpdatePendingExtension[];
    }
  | {
      updating: false;
      reason: 'up_to_date' | 'backed_off' | 'daemon_busy';
      status: AutoUpdateStatus;
    };

export interface DeviceAutoUpdateResponse extends AutoUpdateStatus {
  deviceId: string;
  deviceName: string;
  /** Alias of `currentVersion` for compact multi-device version display. */
  version: string;
}

export type DeviceAutoUpdateApplyResponse =
  | {
      deviceId: string;
      deviceName: string;
      version: string;
      updating: true;
      expectedReturnSec: number;
      targetVersion: string | null;
      pendingExtensions: AutoUpdatePendingExtension[];
    }
  | {
      deviceId: string;
      deviceName: string;
      version: string;
      updating: false;
      reason: 'up_to_date' | 'backed_off' | 'daemon_busy';
      status: AutoUpdateStatus;
    };
