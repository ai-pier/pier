import {
  agentIdPattern,
  type Agent,
  type ReplySettings,
  type Session,
  type SessionMention,
} from '@ai-pier/core';
import type { RecentDirectory } from './DirectoryPicker.tsx';
import type { DraftImage } from './draft-images.ts';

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
}

export function pendingCreation(key: string): PendingCreation | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return;
    const draft = JSON.parse(raw) as PendingCreation;
    if (
      typeof draft.agent === 'string' &&
      agentIdPattern.test(draft.agent) &&
      typeof draft.cwd === 'string' &&
      typeof draft.text === 'string' &&
      Array.isArray(draft.images) &&
      typeof draft.requestId === 'string'
    )
      return draft;
  } catch {
    /* A malformed local draft cannot be submitted. */
  }
}

export function hasPendingCreation(demo = false) {
  return !!pendingCreation(demo ? draftKey + '.demo' : draftKey);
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
