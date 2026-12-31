import type { FastifyRequest } from 'fastify';
import type {
  DeviceStatusChangedEvent,
  PierEvent,
  WorkspacePermissionDefaultChangedEvent,
} from '@ai-pier/core';
import { compareIsoTimestamps } from '@ai-pier/core';
import type { SseConnectionWriter } from '../event-stream-writer.ts';
import type { WorkspacePermissionSettings } from '../permission-defaults.ts';
import type { EventStorage } from '../storage/event-types.ts';
import { createSafeCursorMap, isForbiddenReadCursorKey } from '../storage/read-cursors.ts';
import type { MaybePromise } from '../storage/types.ts';
import { lookupPermissionStreamDeps } from './permission-stream-binding.ts';

export interface SseControlOptions {
  workspacePermissionSettings?: WorkspacePermissionSettings;
  isAdminRequest?: (req: FastifyRequest) => boolean;
}

export interface PendingReadCursorSlot {
  cursors: Record<string, string>;
  observedAt: string;
}

export interface PendingAttentionChangeSlot {
  principalId: string;
  observedAt: string;
  sessionIds?: string[];
  action?: 'dismiss' | 'restore';
  allSessions?: boolean;
}

export function mergeMonotonicReadCursors(
  target: Record<string, string>,
  incoming: Readonly<Record<string, string>>,
): boolean {
  let updated = false;
  for (const [sid, readAt] of Object.entries(incoming)) {
    if (isForbiddenReadCursorKey(sid) || !readAt) continue;
    const prev = target[sid];
    if (!prev || compareIsoTimestamps(readAt, prev) > 0) {
      target[sid] = readAt;
      updated = true;
    }
  }
  return updated;
}

export function resolveIsAdminRequest(
  store: EventStorage,
  options: SseControlOptions | undefined,
  readPrincipalId: ((req: FastifyRequest) => string | undefined) | undefined,
  req: FastifyRequest,
): boolean {
  const explicit = options?.isAdminRequest ?? lookupPermissionStreamDeps(store)?.isAdminRequest;
  if (explicit) return explicit(req);
  return readPrincipalId?.(req) === 'admin';
}

export async function readAdminPermissionDefaultRevision(
  store: EventStorage,
  options: SseControlOptions | undefined,
  isAdmin: boolean,
): Promise<number | undefined> {
  if (!isAdmin) return undefined;
  const settings =
    options?.workspacePermissionSettings ??
    lookupPermissionStreamDeps(store)?.workspacePermissionSettings;
  if (!settings) return undefined;
  if (typeof settings.getDefaultDispatchPermissionState === 'function') {
    const state = await settings.getDefaultDispatchPermissionState();
    return state.revision;
  }
  const mode = await settings.getDefaultDispatchPermissionMode();
  return mode ? 1 : 0;
}

export class SseControlEventQueue {
  private readonly pendingReadCursors = new Map<string, PendingReadCursorSlot>();
  private pendingAttentionChange: PendingAttentionChangeSlot | undefined;
  private pendingPermissionDefault: WorkspacePermissionDefaultChangedEvent | undefined;
  private readonly pendingDeviceStatuses = new Map<string, DeviceStatusChangedEvent>();

  hasPending(): boolean {
    return (
      this.pendingReadCursors.size > 0 ||
      this.pendingAttentionChange !== undefined ||
      this.pendingPermissionDefault !== undefined ||
      this.pendingDeviceStatuses.size > 0
    );
  }

  recordReadCursors(
    principalId: string,
    cursors: Readonly<Record<string, string>>,
    sessionFilter?: string,
  ): boolean {
    const filtered = createSafeCursorMap();
    if (sessionFilter) {
      if (!isForbiddenReadCursorKey(sessionFilter) && Object.hasOwn(cursors, sessionFilter)) {
        const match = cursors[sessionFilter];
        if (match) filtered[sessionFilter] = match;
      }
    } else {
      for (const [sid, readAt] of Object.entries(cursors)) {
        if (!isForbiddenReadCursorKey(sid) && readAt) {
          filtered[sid] = readAt;
        }
      }
    }
    if (!Object.keys(filtered).length) return false;
    let slot = this.pendingReadCursors.get(principalId);
    if (!slot) {
      slot = { cursors: createSafeCursorMap(), observedAt: new Date().toISOString() };
      this.pendingReadCursors.set(principalId, slot);
    }
    if (mergeMonotonicReadCursors(slot.cursors, filtered)) {
      slot.observedAt = new Date().toISOString();
    }
    return true;
  }

  recordAttentionChange(
    principalId: string,
    sessionIds?: readonly string[],
    action?: 'dismiss' | 'restore',
  ): void {
    const observedAt = new Date().toISOString();
    if (!this.pendingAttentionChange) {
      this.pendingAttentionChange = {
        principalId,
        observedAt,
        ...(sessionIds?.length ? { sessionIds: [...sessionIds] } : { allSessions: true }),
        ...(action ? { action } : {}),
      };
      return;
    }
    this.pendingAttentionChange.observedAt = observedAt;
    if (action) this.pendingAttentionChange.action = action;
    if (!sessionIds?.length || this.pendingAttentionChange.allSessions) {
      this.pendingAttentionChange.allSessions = true;
      this.pendingAttentionChange.sessionIds = undefined;
    } else {
      const mergedIds = new Set([...(this.pendingAttentionChange.sessionIds ?? []), ...sessionIds]);
      this.pendingAttentionChange.sessionIds = [...mergedIds];
    }
  }

  recordPermissionDefault(event: WorkspacePermissionDefaultChangedEvent): boolean {
    if (this.pendingPermissionDefault && event.revision < this.pendingPermissionDefault.revision) {
      return false;
    }
    this.pendingPermissionDefault = event;
    return true;
  }

  recordDeviceStatus(event: DeviceStatusChangedEvent): void {
    this.pendingDeviceStatuses.set(event.deviceId, event);
  }

  clear(): void {
    this.pendingReadCursors.clear();
    this.pendingAttentionChange = undefined;
    this.pendingPermissionDefault = undefined;
    this.pendingDeviceStatuses.clear();
  }

  async flush(params: {
    writer: SseConnectionWriter;
    isAdmin: () => boolean;
    signal: AbortSignal;
    isConnected: () => boolean;
    readAttentionDismissalState?: (
      principalId: string,
    ) => MaybePromise<{ dismissals: Record<string, string>; revision: number }>;
  }): Promise<boolean> {
    const { writer, isAdmin, signal, isConnected, readAttentionDismissalState } = params;
    while (this.pendingReadCursors.size > 0 && !signal.aborted && isConnected()) {
      const firstEntry = this.pendingReadCursors.entries().next().value as
        | [string, PendingReadCursorSlot]
        | undefined;
      if (!firstEntry) break;
      const [principalId, slot] = firstEntry;
      this.pendingReadCursors.delete(principalId);
      const sessionIds = Object.keys(slot.cursors);
      if (!sessionIds.length) continue;
      const cursorEvent: PierEvent = {
        cursor: 0,
        type: 'session.read_cursors.updated',
        sessionId: sessionIds[0]!,
        agent: 'pier',
        source: 'snapshot',
        observedAt: slot.observedAt,
        payload: { principalId, cursors: slot.cursors },
      };
      if (!(await writer.send({ event: 'pier', data: cursorEvent }))) return false;
    }
    if (this.pendingAttentionChange && !signal.aborted && isConnected()) {
      const slot = this.pendingAttentionChange;
      this.pendingAttentionChange = undefined;
      const attentionState = readAttentionDismissalState
        ? await readAttentionDismissalState(slot.principalId)
        : { dismissals: {}, revision: 0 };
      if (!signal.aborted && isConnected()) {
        const attentionEvent: PierEvent = {
          cursor: 0,
          type: 'attention.changed',
          sessionId: slot.sessionIds?.[0] ?? '',
          agent: 'pier',
          source: 'snapshot',
          observedAt: slot.observedAt,
          payload: {
            principalId: slot.principalId,
            revision: attentionState.revision,
            dismissals: attentionState.dismissals,
            ...(slot.sessionIds?.length ? { sessionIds: slot.sessionIds } : {}),
            ...(slot.action ? { action: slot.action } : {}),
          },
        };
        if (!(await writer.send({ event: 'pier', data: attentionEvent }))) return false;
      }
    }
    if (this.pendingPermissionDefault && !signal.aborted && isConnected()) {
      const event = this.pendingPermissionDefault;
      this.pendingPermissionDefault = undefined;
      if (isAdmin()) {
        if (!(await writer.send({ event: 'workspace.permission-default.changed', data: event }))) {
          return false;
        }
      }
    }
    while (this.pendingDeviceStatuses.size > 0 && !signal.aborted && isConnected()) {
      const first = this.pendingDeviceStatuses.entries().next().value as
        | [string, DeviceStatusChangedEvent]
        | undefined;
      if (!first) break;
      const [deviceId, event] = first;
      this.pendingDeviceStatuses.delete(deviceId);
      if (!(await writer.send({ event: 'device.status', data: event }))) {
        return false;
      }
    }
    return true;
  }
}
