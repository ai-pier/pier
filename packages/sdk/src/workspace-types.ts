import type {
  Agent,
  DeviceConnectionError,
  CatalogPatchEvent,
  DeviceMaintenance,
  DeviceStatusChangedEvent,
  HubUplinkSummary,
  LanExposureStatus,
  LivePatchEvent,
  PierEvent,
  SuggestedOriginSource,
  WorkspacePermissionDefaultChangedEvent,
} from '@ai-pier/core';
import type {
  CollaborationFilter,
  Conversation,
  SessionSearchScope,
} from '@ai-pier/core/agent-view';

export type ConversationRead =
  | { changed: true; revision: string; conversation: Conversation }
  | { changed: false; revision: string };

export interface PierDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  online: boolean;
  pinOutdated?: boolean;
  /** Admin-only: origin where this device last verified its pairing/pin. */
  lastVerifiedOrigin?: string;
  maintenance?: DeviceMaintenance;
}

export interface PierWorkspace {
  maintenance?: DeviceMaintenance;
  /** Current Web asset build fingerprint served by this daemon's `index.html`. */
  webBuildId?: string;
  id: string;
  name: string;
  role: 'hub' | 'node';
  /** Auto-detected reachable HTTPS origin when running as a hub. */
  suggestedOrigin?: string;
  /** Authoritative source of `suggestedOrigin`. */
  suggestedOriginSource?: SuggestedOriginSource;
  /** Built-in LAN HTTPS exposure status (admin + hub only). */
  lanExposure?: LanExposureStatus;
  hub?: {
    id: string;
    origin: string;
    consoleUrl?: string;
    connection: 'disconnected' | 'connecting' | 'connected' | 'revoked';
    lastError?: DeviceConnectionError;
  };
  /** Configured outbound Multi-Hub uplinks (admin only). */
  uplinks?: HubUplinkSummary[];
  devices: PierDevice[];
}

export interface WorkspaceAccessInfo {
  /** Authenticated principal id (absent for scoped share credentials). */
  id?: string;
  role: 'admin' | 'user';
  isAdmin: boolean;
}

export type WebSessionAuthMethod = 'invite' | 'password' | 'local_approval' | 'migrated';

export interface WebSessionSummary {
  id: string;
  authMethod: WebSessionAuthMethod;
  deviceLabel: string;
  createdAt: string;
  lastUsedAt: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  current: boolean;
}

export interface PierHealth {
  ok: boolean;
  status: string;
  version?: string;
  /** Current Web asset build fingerprint served by this daemon's `index.html`. */
  webBuildId?: string;
}

export interface LanCaCertificateDownload {
  pem: string;
  filename: string;
  fingerprint?: string;
  expiresAt?: string;
}

export interface DeviceInvitation {
  link: string;
  expiresIn: number;
}

export interface DeviceRegistration {
  hubId: string;
  origin: string;
  consoleUrl?: string;
}

export interface WorkspacePermissionDefault {
  defaultDispatchPermissionMode: 'full-access' | 'auto' | 'ask' | 'read-only' | null;
}

export interface WorkspacePermissionDefaultSnapshot extends WorkspacePermissionDefault {
  revision: number;
}

export type { DeviceStatusChangedEvent, LivePatchEvent, WorkspacePermissionDefaultChangedEvent };

export interface WorkspaceSearchOptions {
  agent?: Agent;
  deviceId?: string;
  collaboration?: CollaborationFilter;
  scope?: SessionSearchScope;
  limit?: number;
  cursor?: string;
  ifRevision?: string;
  signal?: AbortSignal;
}

export interface PierReadyMeta {
  /** Authoritative workspace directory revision captured at the SSE ready/reset baseline. */
  catalogRevision?: number;
  /** Admin-only authoritative permission-default revision captured at the SSE ready/reset baseline. */
  permissionDefaultRevision?: number;
}

export interface PierSubscriptionOptions {
  after?: number;
  session?: string;
  onReady?: (cursor: number, reset: boolean, meta?: PierReadyMeta) => void;
  onMaintenance?: (notice?: DeviceMaintenance) => void;
  onCatalog?: (revision: number) => void;
  onCatalogPatch?: (patch: CatalogPatchEvent) => void;
  onPermissionDefaultChanged?: (event: WorkspacePermissionDefaultChangedEvent) => void;
  onDeviceStatus?: (event: DeviceStatusChangedEvent) => void;
  onLivePatch?: (patch: LivePatchEvent) => void;
  onPluginEvent?: (event: PierEvent) => void;
  onError?: (message: string, closed: boolean, status?: number) => void;
  /**
   * Optional async hook invoked once on an SSE handshake HTTP 401 before the
   * stream surfaces a terminal auth error. Returning a fresh token retries the
   * handshake transparently with the new Bearer credential.
   */
  onTokenExpired?: () =>
    | Promise<string | null | undefined | void>
    | string
    | null
    | undefined
    | void;
  /** A daemon liveness frame, independent of conversation events and replay cursors. */
  onHeartbeat?: () => void;
}
