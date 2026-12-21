import {
  agentIdPattern,
  isReadOnlyPermissionMode,
  nativeProviderId,
  type Agent,
  type PierMcpAccess,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { RecentDirectory } from './DirectoryPicker.tsx';
import type { DraftImage } from './draft-images.ts';
import {
  DRAFT_PREFIX,
  defaultDraftStore,
  parseDraftImages,
  parseFailedSend,
  saveDraft,
  type FailedSendRecord,
} from './draft-persistence.ts';

export const draftKey = 'ai-pier.draft.new-session';
const lastAgentKey = 'ai-pier.last-agent';
const lastPermissionPrefix = 'ai-pier.last-permission.';
const lastCwdPrefix = 'ai-pier.last-cwd';

export interface CreatedSessionHandoff {
  sessionId: string;
  nativeId?: string;
  requestId: string;
  text: string;
  at: string;
  agent: Agent;
  agentLabel?: string;
  cwd: string;
  mentions?: readonly SessionMention[];
}

export function readLastUsedCwd(deviceId: string): string | undefined {
  try {
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    const value = localStorage.getItem(key)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedCwd(deviceId: string, cwd: string) {
  try {
    const trimmed = cwd.trim();
    if (!trimmed) return;
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    localStorage.setItem(key, trimmed);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

export function readLastUsedAgent(): Agent | undefined {
  try {
    const value = localStorage.getItem(lastAgentKey)?.trim();
    return value && agentIdPattern.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedAgent(agent: Agent) {
  try {
    if (agent && agentIdPattern.test(agent)) localStorage.setItem(lastAgentKey, agent);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

export function readLastUsedPermission(agent: Agent): string | undefined {
  if (!agent || !agentIdPattern.test(agent)) return undefined;
  try {
    const value = localStorage.getItem(lastPermissionPrefix + agent)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedPermission(agent: Agent, mode?: string) {
  if (!agent || !agentIdPattern.test(agent)) return;
  try {
    const storageKey = lastPermissionPrefix + agent;
    const trimmed = mode?.trim();
    if (trimmed) localStorage.setItem(storageKey, trimmed);
    else localStorage.removeItem(storageKey);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

export type CreationPreset = 'standard' | 'mesh';

export interface PendingCreation {
  deviceId?: string;
  agent: Agent;
  cwd: string;
  text: string;
  images: DraftImage[];
  requestId: string;
  permissionMode?: string;
  modelSettings?: ReplySettings;
  providerId?: string;
  proxyModel?: string;
  pierMcp?: boolean;
  mentions?: SessionMention[];
  pluginData?: Record<string, unknown>;
  failedSend?: FailedSendRecord;
  updatedAt?: number;
}

function logicalPendingId(key: string): string {
  return key.startsWith(DRAFT_PREFIX) ? key.slice(DRAFT_PREFIX.length) : key;
}

export function pendingCreation(key: string): PendingCreation | undefined {
  try {
    const raw = defaultDraftStore.readScopedRaw(logicalPendingId(key));
    if (!raw) return;
    const draft = JSON.parse(raw) as PendingCreation;
    if (
      typeof draft.agent === 'string' &&
      agentIdPattern.test(draft.agent) &&
      typeof draft.cwd === 'string' &&
      typeof draft.text === 'string' &&
      Array.isArray(draft.images) &&
      typeof draft.requestId === 'string'
    ) {
      return {
        ...draft,
        images: parseDraftImages(draft.images) ?? [],
        failedSend: parseFailedSend(draft.failedSend),
        updatedAt:
          typeof draft.updatedAt === 'number' && Number.isFinite(draft.updatedAt)
            ? draft.updatedAt
            : undefined,
      };
    }
  } catch {
    /* A malformed local draft cannot be submitted. */
  }
}

export function savePendingCreation(key: string, draft: PendingCreation): void {
  try {
    const stamped: PendingCreation = { ...draft, updatedAt: Date.now() };
    defaultDraftStore.writeScopedRaw(logicalPendingId(key), JSON.stringify(stamped));
  } catch (storageError) {
    console.warn('[ai-pier] Failed to persist pending session creation draft:', storageError);
  }
}

export function clearPendingCreation(key: string): void {
  defaultDraftStore.removeScopedRaw(logicalPendingId(key));
}

export function hasPendingCreation(demo = false) {
  return !!pendingCreation(demo ? draftKey + '.demo' : draftKey);
}

export function resolveCreationExecutionOptions(input: {
  usingProxy: boolean;
  defaultCompatibleProvider: boolean;
  activeProviderId: string;
  proxyModel: string;
  modelSettings?: ReplySettings;
  effectivePermissionMode?: string;
  effectivePierMcp: boolean;
}): {
  effectiveSettings?: ReplySettings;
  localMcpAccess?: PierMcpAccess;
  remoteMcpAccess: PierMcpAccess;
} {
  const {
    usingProxy,
    defaultCompatibleProvider,
    activeProviderId,
    proxyModel,
    modelSettings,
    effectivePermissionMode,
    effectivePierMcp,
  } = input;
  const explicitNative = !usingProxy && defaultCompatibleProvider;
  const effectiveSettings: ReplySettings | undefined = usingProxy
    ? {
        provider: activeProviderId,
        ...(proxyModel.trim() && { model: proxyModel.trim() }),
        ...(modelSettings?.effort && { effort: modelSettings.effort }),
        ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
      }
    : explicitNative || effectivePermissionMode || modelSettings
      ? {
          ...modelSettings,
          ...(explicitNative && { provider: nativeProviderId }),
          ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
        }
      : undefined;
  const readOnlyPermission = isReadOnlyPermissionMode(effectivePermissionMode);
  const localMcpAccess: PierMcpAccess | undefined = effectivePierMcp
    ? readOnlyPermission
      ? 'read'
      : 'read-write'
    : undefined;
  const remoteMcpAccess: PierMcpAccess = readOnlyPermission
    ? 'read'
    : (localMcpAccess ?? 'read-write');
  return { effectiveSettings, localMcpAccess, remoteMcpAccess };
}

export function rememberCreatedSessionDefaults(input: {
  demo: boolean;
  agent: Agent;
  deviceId: string;
  cwd: string;
  effectivePermissionMode?: string;
  permissionTouched: boolean;
  sessionId: string;
  effectiveSettings?: ReplySettings;
  usingProxy: boolean;
}): void {
  if (!input.demo) {
    saveLastUsedAgent(input.agent);
    saveLastUsedCwd(input.deviceId, input.cwd);
    if (input.effectivePermissionMode) {
      saveLastUsedPermission(input.agent, input.effectivePermissionMode);
    } else if (input.permissionTouched) {
      saveLastUsedPermission(input.agent, undefined);
    }
  }
  if (input.effectiveSettings && !input.usingProxy) {
    const { provider: _omitProvider, ...replyDraftSettings } = input.effectiveSettings;
    if (Object.keys(replyDraftSettings).length > 0) {
      saveDraft(input.sessionId, {
        text: '',
        settings: replyDraftSettings,
      });
    }
  }
}

export function aggregateRecentDirs(
  sessions: readonly Session[],
  deviceId: string,
): RecentDirectory[] {
  const map = new Map<string, RecentDirectory>();
  for (const session of sessions) {
    const matchesDevice = deviceId ? session.device?.id === deviceId : !session.device;
    if (!matchesDevice || !session.cwd) continue;
    const cwd = session.cwd.trim();
    if (!cwd) continue;
    const existing = map.get(cwd);
    if (!existing) {
      map.set(cwd, { path: cwd, count: 1, updatedAt: session.updatedAt });
    } else {
      existing.count += 1;
      if (session.updatedAt > existing.updatedAt) existing.updatedAt = session.updatedAt;
    }
  }
  return [...map.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
