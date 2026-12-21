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
import type { PierClient } from '@ai-pier/sdk';
import { discardImages, encodeImages, type DraftImage } from './draft-images.ts';
import {
  DRAFT_PREFIX,
  defaultDraftStore,
  loadDraft,
  parseDraftImages,
  parseFailedSend,
  saveDraft,
  type Draft,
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
  draftVersion?: string;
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

export interface CreationDraftOwnership {
  requestId?: string;
  draftVersion?: string;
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
        draftVersion:
          typeof draft.draftVersion === 'string' && draft.draftVersion.trim()
            ? draft.draftVersion
            : undefined,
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

function matchesPendingOwnership(
  stored: PendingCreation,
  expected?: CreationDraftOwnership,
): boolean {
  if (!expected) return false;
  if (expected.requestId && stored.requestId === expected.requestId) return true;
  if (expected.draftVersion && stored.draftVersion && stored.draftVersion === expected.draftVersion)
    return true;
  return false;
}

/**
 * Remove the shared PendingCreation only if it belongs to the expected request
 * or draft version, so typing in another tab never wipes an in-flight submit.
 */
export function clearPendingCreationIfOwned(
  key: string,
  expected?: CreationDraftOwnership,
): boolean {
  const stored = pendingCreation(key);
  if (!stored || !matchesPendingOwnership(stored, expected)) return false;
  clearPendingCreation(key);
  return true;
}

/**
 * Persist an updated PendingCreation (e.g. failure recovery or banner dismissal)
 * only if no unrelated tab has taken over with a different requestId.
 */
export function savePendingCreationIfOwned(
  key: string,
  draft: PendingCreation,
  expected?: CreationDraftOwnership,
): boolean {
  const stored = pendingCreation(key);
  if (
    stored &&
    stored.requestId !== draft.requestId &&
    !matchesPendingOwnership(stored, expected)
  ) {
    return false;
  }
  savePendingCreation(key, draft);
  return true;
}

function matchesHomeDraftOwnership(current: Draft, expected: CreationDraftOwnership): boolean {
  if (current.draftVersion) {
    if (expected.draftVersion && current.draftVersion === expected.draftVersion) return true;
    if (expected.requestId && current.requestId === expected.requestId) return true;
    return false;
  }
  if (current.requestId) {
    return Boolean(expected.requestId && current.requestId === expected.requestId);
  }
  if (current.failedSend?.requestId) {
    return Boolean(expected.requestId && current.failedSend.requestId === expected.requestId);
  }
  return false;
}

/**
 * Clear the shared home composer draft only when storage still holds the draft
 * version / requestId submitted by this tab.
 */
export function clearHomeDraftIfOwned(
  homeDraftId: string,
  expected: CreationDraftOwnership,
): boolean {
  const current = loadDraft(homeDraftId);
  if (!matchesHomeDraftOwnership(current, expected)) return false;
  saveDraft(homeDraftId, { text: '' });
  return true;
}

/**
 * Update the shared home composer draft with failure metadata only when no
 * other tab has edited it to a newer draftVersion.
 */
export function saveHomeDraftIfOwned(
  homeDraftId: string,
  draft: Draft,
  expected: CreationDraftOwnership,
): boolean {
  const current = loadDraft(homeDraftId);
  const empty =
    !current.text && !current.images?.length && !current.mentions?.length && !current.failedSend;
  if (!empty && !matchesHomeDraftOwnership(current, expected)) return false;
  saveDraft(homeDraftId, draft);
  return true;
}

export function filterUnreferencedHomeImages(
  homeDraftId: string,
  pendingKey: string,
  candidates: readonly DraftImage[],
): DraftImage[] {
  if (!candidates.length) return [];
  const referenced = new Set<string>();
  for (const image of loadDraft(homeDraftId).images ?? []) referenced.add(image.key);
  for (const image of pendingCreation(pendingKey)?.images ?? []) referenced.add(image.key);
  return candidates.filter((image) => !referenced.has(image.key));
}

export function stageHomeCreationSubmission(
  pendingKey: string,
  homeDraftId: string,
  snapshot: PendingCreation,
): void {
  savePendingCreation(pendingKey, snapshot);
  try {
    saveDraft(homeDraftId, {
      text: snapshot.text,
      requestId: snapshot.requestId,
      draftVersion: snapshot.draftVersion,
      ...(snapshot.images.length ? { images: snapshot.images } : {}),
      ...(snapshot.mentions?.length ? { mentions: snapshot.mentions } : {}),
    });
  } catch (storageError) {
    console.warn('[ai-pier] Failed to stamp home composer draft version:', storageError);
  }
}

export async function dispatchNewSessionCreation(input: {
  client: PierClient;
  deviceId: string;
  agent: Agent;
  cwd: string;
  text: string;
  requestId: string;
  photos: readonly DraftImage[];
  mentions?: readonly SessionMention[];
  pluginData: Record<string, unknown>;
  effectiveSettings?: ReplySettings;
  localMcpAccess?: PierMcpAccess;
  remoteMcpAccess: PierMcpAccess;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
}) {
  const {
    client,
    deviceId,
    agent,
    cwd,
    text,
    requestId,
    photos,
    mentions,
    pluginData,
    effectiveSettings,
    localMcpAccess,
    remoteMcpAccess,
    sourceSessionId,
    lineageKind,
  } = input;
  const receipt = deviceId
    ? await client.createWorkspaceSession({
        deviceId,
        agent,
        cwd,
        text,
        requestId,
        pierMcp: remoteMcpAccess,
        ...(effectiveSettings && { settings: effectiveSettings }),
        ...(mentions && { mentions }),
        pluginData,
        ...(sourceSessionId && { sourceSessionId }),
        ...(lineageKind && { lineageKind }),
      })
    : await client.create(agent, cwd, text, requestId, {
        images: await encodeImages(photos),
        settings: effectiveSettings,
        ...(mentions && { mentions }),
        ...(localMcpAccess && { pierMcp: localMcpAccess }),
        pluginData,
        ...(sourceSessionId && { sourceSessionId }),
        ...(lineageKind && { lineageKind }),
      });
  if (!receipt.sessionId) throw new Error('原生会话已创建，但回执缺少会话地址，请刷新列表查找。');
  return { ...receipt, sessionId: receipt.sessionId };
}

export async function finalizeHomeCreationSuccess(
  pendingKey: string,
  homeDraftId: string,
  ownership: CreationDraftOwnership,
  photos: readonly DraftImage[],
): Promise<{ clearedHome: boolean }> {
  clearPendingCreationIfOwned(pendingKey, ownership);
  const clearedHome = clearHomeDraftIfOwned(homeDraftId, ownership);
  const orphanPhotos = filterUnreferencedHomeImages(homeDraftId, pendingKey, photos);
  if (orphanPhotos.length) await discardImages(orphanPhotos);
  return { clearedHome };
}

export function persistHomeCreationFailure(
  pendingKey: string,
  homeDraftId: string,
  persistedFailure: PendingCreation,
  ownership: CreationDraftOwnership,
): boolean {
  savePendingCreationIfOwned(pendingKey, persistedFailure, ownership);
  try {
    return saveHomeDraftIfOwned(
      homeDraftId,
      {
        text: persistedFailure.text,
        requestId: persistedFailure.requestId,
        draftVersion: persistedFailure.draftVersion,
        ...(persistedFailure.images.length ? { images: persistedFailure.images } : {}),
        ...(persistedFailure.mentions?.length ? { mentions: persistedFailure.mentions } : {}),
        ...(persistedFailure.failedSend ? { failedSend: persistedFailure.failedSend } : {}),
      },
      ownership,
    );
  } catch (storageError) {
    console.warn('[ai-pier] Failed to persist home composer failure state:', storageError);
    return false;
  }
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
