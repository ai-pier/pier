import type {
  Agent,
  CatalogChangeEntry,
  CatalogPatchEvent,
  SourceIssueSeverity,
} from '../index.ts';

export const WORKSPACE_PERMISSION_MODES = ['full-access', 'auto', 'ask', 'read-only'] as const;
export type WorkspacePermissionModeTier = (typeof WORKSPACE_PERMISSION_MODES)[number];
export type WorkspacePermissionDefaultModeValue = WorkspacePermissionModeTier | null;

export interface WorkspacePermissionDefaultChangedEvent {
  revision: number;
  defaultDispatchPermissionMode: WorkspacePermissionDefaultModeValue;
}

export interface DeviceStatusChangedEvent {
  deviceId: string;
  online: boolean;
}

export type CatalogSourceHealthState = 'healthy' | 'degraded' | 'unavailable';

export interface CatalogSourceStatusChange {
  revision: number;
  op: 'source.status';
  source: string;
  agent: Agent;
  state: CatalogSourceHealthState;
  code?: string;
  severity?: SourceIssueSeverity;
  statusVersion: number;
  recordedAt: string;
}

export type LivePatchOperation = 'append' | 'replace' | 'complete';

export interface LivePatchEvent {
  sessionId: string;
  turnId?: string;
  itemId: string;
  streamId?: string;
  baseVersion: number;
  version: number;
  offset?: number;
  op: LivePatchOperation;
  delta?: string;
  text?: string;
  terminal?: boolean;
  observedAt?: string;
}

export function isValidWorkspacePermissionDefaultMode(
  value: unknown,
): value is WorkspacePermissionDefaultModeValue {
  return (
    value === null ||
    (typeof value === 'string' && (WORKSPACE_PERMISSION_MODES as readonly string[]).includes(value))
  );
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Strictly validate an incoming `workspace.permission-default.changed` wire payload.
 * Rejects malformed revisions or unknown permission tiers without advancing client state.
 */
export function parseWorkspacePermissionDefaultChangedEvent(
  raw: unknown,
): WorkspacePermissionDefaultChangedEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isNonNegativeSafeInt(rec.revision)) return undefined;
  if (!isValidWorkspacePermissionDefaultMode(rec.defaultDispatchPermissionMode)) return undefined;
  return {
    revision: rec.revision,
    defaultDispatchPermissionMode: rec.defaultDispatchPermissionMode,
  };
}

/** Strictly validate an incoming `device.status` SSE wire payload. */
export function parseDeviceStatusChangedEvent(raw: unknown): DeviceStatusChangedEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.deviceId !== 'string' || !rec.deviceId.trim()) return undefined;
  if (typeof rec.online !== 'boolean') return undefined;
  return { deviceId: rec.deviceId, online: rec.online };
}

/**
 * Strictly validate an incoming `live.patch` wire frame.
 * Rejects out-of-contract operations, negative offsets, or invalid monotonic versions.
 */
export function parseLivePatchEvent(raw: unknown): LivePatchEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.sessionId !== 'string' || !rec.sessionId.trim()) return undefined;
  if (typeof rec.itemId !== 'string' || !rec.itemId.trim()) return undefined;
  if (!isNonNegativeSafeInt(rec.baseVersion) || !isNonNegativeSafeInt(rec.version)) {
    return undefined;
  }
  if (rec.version < rec.baseVersion) return undefined;
  if (rec.op !== 'append' && rec.op !== 'replace' && rec.op !== 'complete') return undefined;
  if (rec.offset !== undefined && !isNonNegativeSafeInt(rec.offset)) return undefined;
  if (rec.delta !== undefined && typeof rec.delta !== 'string') return undefined;
  if (rec.text !== undefined && typeof rec.text !== 'string') return undefined;
  if (rec.turnId !== undefined && typeof rec.turnId !== 'string') return undefined;
  if (rec.streamId !== undefined && typeof rec.streamId !== 'string') return undefined;
  if (rec.terminal !== undefined && typeof rec.terminal !== 'boolean') return undefined;
  if (rec.observedAt !== undefined && typeof rec.observedAt !== 'string') return undefined;
  if (rec.op === 'append' && typeof rec.delta !== 'string') return undefined;
  if (rec.op === 'replace' && typeof rec.text !== 'string') return undefined;
  return {
    sessionId: rec.sessionId,
    itemId: rec.itemId,
    baseVersion: rec.baseVersion,
    version: rec.version,
    op: rec.op,
    ...(rec.turnId !== undefined ? { turnId: rec.turnId } : {}),
    ...(rec.streamId !== undefined ? { streamId: rec.streamId } : {}),
    ...(rec.offset !== undefined ? { offset: rec.offset } : {}),
    ...(rec.delta !== undefined ? { delta: rec.delta } : {}),
    ...(rec.text !== undefined ? { text: rec.text } : {}),
    ...(rec.terminal !== undefined ? { terminal: rec.terminal } : {}),
    ...(rec.observedAt !== undefined ? { observedAt: rec.observedAt } : {}),
  };
}

function isValidCatalogChangeEntry(raw: unknown): raw is CatalogChangeEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (!isNonNegativeSafeInt(rec.revision)) return false;
  if (typeof rec.sessionId !== 'string' || !rec.sessionId) return false;
  if (typeof rec.recordedAt !== 'string') return false;
  if (rec.op === 'remove') return true;
  if (rec.op === 'upsert') {
    if (!rec.session || typeof rec.session !== 'object' || Array.isArray(rec.session)) return false;
    const sess = rec.session as Record<string, unknown>;
    return typeof sess.id === 'string' && sess.id.length > 0;
  }
  return false;
}

/**
 * Strictly validate an incoming `catalog.patch` wire event.
 * Any unknown `op` inside `changes` causes the entire patch to be rejected so older or strict
 * consumers never silently drop an unfamiliar mutation while advancing their catalog revision.
 */
export function parseCatalogPatchEvent(raw: unknown): CatalogPatchEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isNonNegativeSafeInt(rec.revision)) return undefined;
  if (rec.fullSyncRequired === true) {
    return {
      baseRevision: isNonNegativeSafeInt(rec.baseRevision) ? rec.baseRevision : 0,
      revision: rec.revision,
      changes: [],
      fullSyncRequired: true,
      ...(typeof rec.reason === 'string'
        ? { reason: rec.reason as CatalogPatchEvent['reason'] }
        : {}),
    };
  }
  if (!isNonNegativeSafeInt(rec.baseRevision)) return undefined;
  if (!Array.isArray(rec.changes)) return undefined;
  const changes: CatalogChangeEntry[] = [];
  for (const item of rec.changes) {
    if (!isValidCatalogChangeEntry(item)) return undefined;
    changes.push(item);
  }
  return {
    baseRevision: rec.baseRevision,
    revision: rec.revision,
    changes,
    ...(typeof rec.fullSyncRequired === 'boolean'
      ? { fullSyncRequired: rec.fullSyncRequired }
      : {}),
    ...(typeof rec.reason === 'string'
      ? { reason: rec.reason as CatalogPatchEvent['reason'] }
      : {}),
  };
}
