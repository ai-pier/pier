import { z } from 'zod';
import type { Activity, SessionList } from '@ai-pier/core';
import { PierError } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import WebSocket from 'ws';
import type { AgentToolCall } from './agent-tools.ts';
import type { DevicesStorage } from './storage/types.ts';
import {
  fromRpc,
  localSessionId,
  normalizeWireActivity,
  normalizeWireNativeGroups,
} from './device-wire.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

export interface DeviceLinkTarget {
  readonly hubId: string;
  readonly origin: string;
  readonly token: string;
  readonly deviceId: string;
  readonly pin?: string;
}

export interface DeviceLinkBinding {
  readonly deviceId: string;
  getTarget(): Promise<DeviceLinkTarget | undefined>;
  eventCursor(hubId: string, epoch: string, initial: number): Promise<number>;
  saveEventCursor(hubId: string, epoch: string, cursor: number): Promise<void>;
  readonly policyGuard?: UplinkPolicyGuard;
}

export function createPrimaryNodeBinding(store: DevicesStorage): DeviceLinkBinding {
  return {
    get deviceId() {
      return store.id;
    },
    async getTarget() {
      const hub = await store.joined();
      if (!hub) return undefined;
      return {
        hubId: hub.id,
        origin: hub.origin,
        token: hub.token,
        deviceId: store.id,
        ...(hub.pin && { pin: hub.pin }),
      };
    },
    eventCursor(hubId, epoch, initial) {
      return store.eventCursor(hubId, epoch, initial);
    },
    saveEventCursor(hubId, epoch, cursor) {
      return store.saveEventCursor(hubId, epoch, cursor);
    },
  };
}

export function normalizeListForWire(
  list: SessionList,
  guard?: UplinkPolicyGuard,
  cwdCache?: Map<string, string>,
): SessionList {
  const localOnly = list.sessions.filter((session) => {
    if (session.device) return false;
    if (!localSessionId.safeParse(session.id).success) return false;
    if (cwdCache && session.cwd) cwdCache.set(session.id, session.cwd);
    return guard ? guard.allowsOutboundSession(session) : true;
  });
  return {
    ...list,
    sessions: localOnly.map((session) => {
      const nativeGroups = normalizeWireNativeGroups(session.nativeGroups);
      const { nativeGroups: _rawGroups, ...rest } = session;
      return {
        ...rest,
        ...(nativeGroups && { nativeGroups }),
        ...(session.activity && { activity: normalizeWireActivity(session.activity) }),
      };
    }),
  };
}

export function normalizeRowsForWire<R extends { event: { activity?: Activity } }>(
  rows: readonly R[],
): R[] {
  return rows.map((row) =>
    row.event.activity
      ? { ...row, event: { ...row.event, activity: normalizeWireActivity(row.event.activity) } }
      : row,
  );
}

export async function filterRowsForPolicy<
  R extends { event: { source?: string; sessionId: string; activity?: Activity } },
>(
  rows: readonly R[],
  service: PierService,
  guard: UplinkPolicyGuard | undefined,
  cwdCache: Map<string, string>,
): Promise<R[]> {
  const localRows = rows.filter(
    (row) => row.event.source !== 'plugin' && localSessionId.safeParse(row.event.sessionId).success,
  );
  if (
    !guard ||
    (!guard.hasWorkspaceFilter() && !guard.hasSessionFilter()) ||
    localRows.length === 0
  ) {
    return normalizeRowsForWire(localRows);
  }
  const allowed: R[] = [];
  for (const row of localRows) {
    const sid = row.event.sessionId;
    if (!guard.allowsSessionId(sid)) continue;
    if (!guard.hasWorkspaceFilter()) {
      allowed.push(row);
      continue;
    }
    let cwd = cwdCache.get(sid);
    if (!cwd) {
      try {
        const scope = await service.resolveObservedScope(sid);
        cwd = scope.cwd;
        if (cwd) cwdCache.set(sid, cwd);
      } catch {
        cwd = undefined;
      }
    }
    if (guard.allowsCwd(cwd)) {
      allowed.push(row);
    }
  }
  return normalizeRowsForWire(allowed);
}

/** Attach a silence watchdog that terminates half-open sockets past `timeoutMs`. */
export function attachSilenceWatchdog(
  socket: WebSocket,
  options: {
    timeoutMs: number;
    minTimeoutMs: number;
    isCurrent: () => boolean;
    onTimeout: () => void;
  },
): NodeJS.Timeout {
  let lastActivityAt = Date.now();
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };
  socket.on('ping', noteActivity);
  socket.on('message', noteActivity);
  const intervalMs = Math.min(
    5000,
    Math.max(options.minTimeoutMs, Math.floor(options.timeoutMs / 2)),
  );
  const watchdog = setInterval(() => {
    if (!options.isCurrent()) {
      clearInterval(watchdog);
      return;
    }
    if (Date.now() - lastActivityAt < options.timeoutMs) return;
    clearInterval(watchdog);
    options.onTimeout();
    try {
      socket.terminate();
    } catch {
      /* The socket is already gone; its close handler drives reconnect. */
    }
  }, intervalMs);
  watchdog.unref();
  return watchdog;
}

export async function invokeHubAgentTool(
  rpc: MessageConnection | undefined,
  socket: WebSocket | undefined,
  flags: {
    ready: boolean;
    agentTools: boolean;
    workspaceDiscovery: boolean;
    workspaceSessionCreation: boolean;
  },
  call: AgentToolCall,
): Promise<object> {
  if (!flags.ready || !rpc || socket?.readyState !== WebSocket.OPEN) {
    throw new PierError('hub_unreachable', '汇总中心未连接。', 503);
  }
  if (!flags.agentTools) {
    throw new PierError(
      'workspace_mcp_unavailable',
      '汇总中心版本暂不支持设备发起会话工具调用。',
      409,
    );
  }
  if (
    !flags.workspaceDiscovery &&
    (call.tool === 'workspace_devices' ||
      (call.tool === 'sessions_find' &&
        (call.args.deviceId || call.args.cursor || call.args.ifRevision)))
  ) {
    throw new PierError(
      'workspace_discovery_unavailable',
      '汇总中心版本暂不支持设备筛选、目录分页或版本查询。',
      409,
    );
  }
  if (call.tool === 'workspace_session_create' && !flags.workspaceSessionCreation) {
    throw new PierError('create_unavailable', '汇总中心版本暂不支持跨设备新建会话。', 409);
  }
  try {
    return await rpc.sendRequest<object>('agent.call', call);
  } catch (error) {
    return fromRpc(
      error,
      call.tool === 'session_send' ||
        call.tool === 'session_fork' ||
        call.tool === 'workspace_session_create',
    );
  }
}

export const hubReadyPayloadSchema = z.object({
  hubId: z.string().uuid(),
  agentTools: z.boolean().optional(),
  workspaceDiscovery: z.boolean().optional(),
  workspaceSessionCreation: z.boolean().optional(),
  maintenance: z.boolean().optional(),
  maintenanceKind: z.boolean().optional(),
  deviceStreams: z.boolean().optional(),
});

/** Close a WebSocket gracefully and await its close frame (with bounded terminate fallback). */
export async function closeSocketCleanly(
  socket: WebSocket | undefined,
  code = 1001,
  reason = 'node stopping',
  timeoutMs = 500,
): Promise<void> {
  if (!socket || socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        socket.terminate();
      } catch {
        /* ignore */
      }
      finish();
    }, timeoutMs);
    timer.unref();
    socket.once('close', finish);
    try {
      socket.close(code, reason);
    } catch {
      finish();
    }
  });
}
