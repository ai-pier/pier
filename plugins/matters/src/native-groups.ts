import {
  sanitizeNativeGroupName,
  type Agent,
  type Session,
  type SessionNativeGroupKind,
} from '@ai-pier/core';
import {
  compareMatterTimestamps,
  matterLimits,
  type Matter,
  type MatterSessionBinding,
} from './model.ts';
import type { ColdStartLocale } from './cold-start.ts';
import type { LearnMatterHabitsResult } from './habit-learning.ts';

export const nativeGroupSources = ['native', 'directory'] as const;
export type NativeGroupSource = (typeof nativeGroupSources)[number];

export const nativeGroupLimits = {
  maxSampleSessions: 5,
  minDirectorySessions: 2,
  maxImportGroupsPerRequest: 100,
  maxGroupKeyChars: 512,
} as const;

export interface NativeGroupSampleSession {
  id: string;
  title: string;
  updatedAt: string;
}

export interface NativeGroupCandidate {
  groupKey: string;
  source: NativeGroupSource;
  agent: Agent;
  kind: SessionNativeGroupKind;
  name: string;
  deviceId?: string;
  deviceName?: string;
  sessionCount: number;
  unassignedCount: number;
  alreadyImportedMatterId?: string;
  suggestedCwd?: string;
  sampleSessions: NativeGroupSampleSession[];
}

export interface DiscoveredNativeGroup extends NativeGroupCandidate {
  /** Full sorted session list for internal import orchestration (never sent verbatim over HTTP). */
  sessions: readonly Session[];
}

export interface NativeGroupsListResponse {
  groups: NativeGroupCandidate[];
  totalSessions: number;
  includeDirectories: boolean;
}

export interface ImportNativeGroupsInput {
  groupKeys?: string[];
  allNative?: boolean;
  includeDirectories?: boolean;
  agent?: Agent;
  scopeKey?: string;
  reassign?: boolean;
  dryRun?: boolean;
  learnHabits?: boolean;
  coordinatorAgent?: Agent;
  coordinatorModel?: string;
  coordinatorEffort?: string;
  coordinatorProvider?: string;
  maxHistorySessions?: number;
  locale?: ColdStartLocale;
}

export interface ImportNativeGroupItemResult {
  groupKey: string;
  source: NativeGroupSource;
  agent: Agent;
  kind: SessionNativeGroupKind;
  name: string;
  action: 'create' | 'reuse';
  matterId?: string;
  matterTitle: string;
  assignedCount: number;
  skippedCount: number;
  assignedSessionIds: string[];
  habitLearning?: LearnMatterHabitsResult;
  habitLearningError?: string;
}

export interface ImportNativeGroupsResult {
  dryRun: boolean;
  createdMatters: number;
  reusedMatters: number;
  assignedSessions: number;
  skippedSessions: number;
  startedHabitLearners: number;
  items: ImportNativeGroupItemResult[];
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]?$/;
const WINDOWS_USER_HOME_RE = /^[A-Za-z]:\\users\\[^\\]+$/i;
const WINDOWS_GENERIC_ROOT_RE = /^[A-Za-z]:\\(?:users|temp|windows|program files(?: \(x86\))?)$/i;
const POSIX_HOME_ROOT_RE = /^\/(?:home|users)\/[^/]+$/i;
const POSIX_DATA_HOME_ROOT_RE = /^\/data\d+\/home\/[^/]+$/i;

const SOURCE_PREFIX_RE = /^([a-z][a-z0-9-]{0,23}\.[a-f0-9]{24})\./;
const GENERIC_THREE_PART_SOURCE_RE = /^([a-z][a-z0-9-]{0,23}\.[A-Za-z0-9_-]{1,64})\.[^.]+$/;

function normalizeScopePart(value: string | null | undefined): string {
  return value?.trim() || '';
}

function isWindowsPath(raw: string): boolean {
  return WINDOWS_DRIVE_PATH_RE.test(raw) || WINDOWS_DRIVE_ROOT_RE.test(raw);
}

export function normalizeDirectoryPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (isWindowsPath(trimmed)) {
    const unified = trimmed.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(unified)) return unified + '\\';
    return unified;
  }
  if (!trimmed.startsWith('/')) return '';
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped || '/';
}

function directoryBasename(normalizedPath: string): string {
  if (isWindowsPath(normalizedPath)) {
    const parts = normalizedPath.split('\\').filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 1] : '';
  }
  const parts = normalizedPath.split('/').filter(Boolean);
  return parts.length >= 1 ? parts[parts.length - 1] : '';
}

export function isGenericExcludedDirectory(
  normalizedPath: string,
  options: { isRemote: boolean; localHomeDir?: string },
): boolean {
  if (!normalizedPath) return true;
  if (normalizedPath === '/' || normalizedPath === '.' || normalizedPath === '..') return true;
  if (WINDOWS_DRIVE_ROOT_RE.test(normalizedPath)) return true;

  if (isWindowsPath(normalizedPath)) {
    if (WINDOWS_USER_HOME_RE.test(normalizedPath)) return true;
    if (WINDOWS_GENERIC_ROOT_RE.test(normalizedPath)) return true;
    if (!options.isRemote && options.localHomeDir) {
      const pathLower = normalizedPath.toLowerCase();
      const homeLower = options.localHomeDir.toLowerCase();
      if (pathLower === homeLower || homeLower.startsWith(pathLower + '\\')) {
        return true;
      }
    }
    const segments = normalizedPath.split('\\').filter(Boolean);
    if (segments.length < 3) return true;
    return false;
  }

  const lower = normalizedPath.toLowerCase();
  if (
    lower === '/root' ||
    lower === '/home' ||
    lower === '/users' ||
    lower === '/tmp' ||
    lower === '/var/tmp' ||
    lower === '/private/tmp' ||
    lower === '/data00/home'
  ) {
    return true;
  }
  if (POSIX_HOME_ROOT_RE.test(lower) || POSIX_DATA_HOME_ROOT_RE.test(lower)) {
    return true;
  }

  // Only consult the daemon's local homedir for local sessions, never for remote devices.
  if (!options.isRemote && options.localHomeDir) {
    const homeLower = options.localHomeDir.toLowerCase();
    if (lower === homeLower || homeLower.startsWith(lower + '/')) {
      return true;
    }
  }

  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length < 2) return true;
  return false;
}

/**
 * Extract a stable per-profile source identity from a Pier session ID so multiple
 * profiles of the same agent on one device never collide.
 */
export function extractSessionSourceKey(session: Pick<Session, 'id' | 'agent' | 'device'>): string {
  let localPart = session.id;
  if (localPart.startsWith('device.')) {
    const firstDot = localPart.indexOf('.');
    const secondDot = firstDot >= 0 ? localPart.indexOf('.', firstDot + 1) : -1;
    if (secondDot > firstDot) {
      localPart = localPart.slice(secondDot + 1);
    }
  }
  const canonical = SOURCE_PREFIX_RE.exec(localPart);
  if (canonical) return canonical[1];
  const threePart = GENERIC_THREE_PART_SOURCE_RE.exec(localPart);
  if (threePart) return threePart[1];
  return session.agent;
}

export function buildNativeGroupKey(params: {
  sourceKey: string;
  source: NativeGroupSource;
  kind: SessionNativeGroupKind;
  id: string;
  deviceId?: string;
}): string {
  const { sourceKey, source, kind, deviceId } = params;
  const rawId = params.id.trim();
  const suffix = rawId.startsWith(`${kind}:`) ? rawId.slice(kind.length + 1) : rawId;
  const deviceSegment = deviceId ? `device:${deviceId}` : 'local';
  return `${deviceSegment}|${sourceKey}|${source}|${kind}|${suffix}`;
}

function pickMostFrequentCwd(sessions: readonly Session[]): string | undefined {
  const counts = new Map<string, { count: number; latestUpdatedAt: string }>();
  for (const session of sessions) {
    const cwd = session.cwd?.trim();
    if (!cwd) continue;
    const prev = counts.get(cwd);
    if (!prev) {
      counts.set(cwd, { count: 1, latestUpdatedAt: session.updatedAt });
    } else {
      prev.count += 1;
      if (compareMatterTimestamps(session.updatedAt, prev.latestUpdatedAt) > 0) {
        prev.latestUpdatedAt = session.updatedAt;
      }
    }
  }
  let bestCwd: string | undefined;
  let bestCount = 0;
  let bestUpdatedAt = '';
  for (const [cwd, stats] of counts) {
    if (
      stats.count > bestCount ||
      (stats.count === bestCount &&
        compareMatterTimestamps(stats.latestUpdatedAt, bestUpdatedAt) > 0)
    ) {
      bestCwd = cwd;
      bestCount = stats.count;
      bestUpdatedAt = stats.latestUpdatedAt;
    }
  }
  return bestCwd;
}

export function discoverNativeGroups(params: {
  sessions: readonly Session[];
  bindings: readonly MatterSessionBinding[];
  matters: readonly Matter[];
  includeDirectories?: boolean;
  agent?: Agent;
  ownerId?: string | null;
  scopeKey?: string | null;
  homeDir?: string;
}): DiscoveredNativeGroup[] {
  const { sessions, bindings, matters, includeDirectories = false, agent } = params;
  const normalizedHome = params.homeDir ? normalizeDirectoryPath(params.homeDir) : '';
  const targetOwner = normalizeScopePart(params.ownerId);
  const targetScope = normalizeScopePart(params.scopeKey);
  const bindingBySession = new Map(bindings.map((b) => [b.sessionId, b]));
  const importedMatterByGroupKey = new Map<string, Matter>();
  for (const matter of matters) {
    if (!matter.sourceGroupKey) continue;
    if (
      normalizeScopePart(matter.ownerId) !== targetOwner ||
      normalizeScopePart(matter.scopeKey) !== targetScope
    ) {
      continue;
    }
    const existing = importedMatterByGroupKey.get(matter.sourceGroupKey);
    if (!existing || (existing.status !== 'active' && matter.status === 'active')) {
      importedMatterByGroupKey.set(matter.sourceGroupKey, matter);
    }
  }

  interface Bucket {
    groupKey: string;
    source: NativeGroupSource;
    agent: Agent;
    kind: SessionNativeGroupKind;
    name: string;
    deviceId?: string;
    deviceName?: string;
    sessions: Map<string, Session>;
  }

  const buckets = new Map<string, Bucket>();
  const filteredSessions = agent ? sessions.filter((s) => s.agent === agent) : sessions;

  // 1. Explicit runtime-provided native groups.
  for (const session of filteredSessions) {
    const groups = session.nativeGroups;
    if (!groups?.length) continue;
    const sourceKey = extractSessionSourceKey(session);
    for (const group of groups) {
      const cleanName = sanitizeNativeGroupName(group.name, matterLimits.titleChars);
      if (!cleanName) continue;
      const groupKey = buildNativeGroupKey({
        sourceKey,
        source: 'native',
        kind: group.kind,
        id: group.id,
        deviceId: session.device?.id,
      });
      if (groupKey.length > nativeGroupLimits.maxGroupKeyChars) continue;
      let bucket = buckets.get(groupKey);
      if (!bucket) {
        bucket = {
          groupKey,
          source: 'native',
          agent: session.agent,
          kind: group.kind,
          name: cleanName,
          ...(session.device?.id && { deviceId: session.device.id }),
          ...(session.device?.name && { deviceName: session.device.name }),
          sessions: new Map(),
        };
        buckets.set(groupKey, bucket);
      }
      bucket.sessions.set(session.id, session);
    }
  }

  // 2. Optional project-directory candidates for unassigned sessions without explicit nativeGroups.
  if (includeDirectories) {
    const dirBuckets = new Map<string, Bucket>();
    for (const session of filteredSessions) {
      if (session.nativeGroups?.length) continue;
      if (bindingBySession.has(session.id)) continue;
      const normalizedCwd = normalizeDirectoryPath(session.cwd ?? '');
      const isRemote = Boolean(session.device?.id);
      if (
        isGenericExcludedDirectory(normalizedCwd, {
          isRemote,
          localHomeDir: isRemote ? undefined : normalizedHome,
        })
      ) {
        continue;
      }
      const name = sanitizeNativeGroupName(
        directoryBasename(normalizedCwd),
        matterLimits.titleChars,
      );
      if (!name) continue;
      const sourceKey = extractSessionSourceKey(session);
      const groupKey = buildNativeGroupKey({
        sourceKey,
        source: 'directory',
        kind: 'folder',
        id: normalizedCwd,
        deviceId: session.device?.id,
      });
      if (groupKey.length > nativeGroupLimits.maxGroupKeyChars) continue;
      let bucket = dirBuckets.get(groupKey);
      if (!bucket) {
        bucket = {
          groupKey,
          source: 'directory',
          agent: session.agent,
          kind: 'folder',
          name,
          ...(session.device?.id && { deviceId: session.device.id }),
          ...(session.device?.name && { deviceName: session.device.name }),
          sessions: new Map(),
        };
        dirBuckets.set(groupKey, bucket);
      }
      bucket.sessions.set(session.id, session);
    }
    for (const [key, bucket] of dirBuckets) {
      if (bucket.sessions.size < nativeGroupLimits.minDirectorySessions) continue;
      if (!buckets.has(key)) buckets.set(key, bucket);
    }
  }

  const results: DiscoveredNativeGroup[] = [];
  for (const bucket of buckets.values()) {
    const sortedSessions = [...bucket.sessions.values()].sort(
      (a, b) => compareMatterTimestamps(b.updatedAt, a.updatedAt) || a.id.localeCompare(b.id),
    );
    let unassignedCount = 0;
    for (const s of sortedSessions) {
      if (!bindingBySession.has(s.id)) unassignedCount += 1;
    }
    const importedMatter = importedMatterByGroupKey.get(bucket.groupKey);
    const suggestedCwd = pickMostFrequentCwd(sortedSessions);
    results.push({
      groupKey: bucket.groupKey,
      source: bucket.source,
      agent: bucket.agent,
      kind: bucket.kind,
      name: bucket.name,
      ...(bucket.deviceId && { deviceId: bucket.deviceId }),
      ...(bucket.deviceName && { deviceName: bucket.deviceName }),
      sessionCount: sortedSessions.length,
      unassignedCount,
      ...(importedMatter && { alreadyImportedMatterId: importedMatter.id }),
      ...(suggestedCwd && { suggestedCwd }),
      sampleSessions: sortedSessions.slice(0, nativeGroupLimits.maxSampleSessions).map((s) => ({
        id: s.id,
        title: sanitizeNativeGroupName(s.customTitle || s.title || s.id, 160) || s.id,
        updatedAt: s.updatedAt,
      })),
      sessions: sortedSessions,
    });
  }

  results.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'native' ? -1 : 1;
    const aHasNew = a.unassignedCount > 0 ? 1 : 0;
    const bHasNew = b.unassignedCount > 0 ? 1 : 0;
    if (aHasNew !== bHasNew) return bHasNew - aHasNew;
    if (a.sessionCount !== b.sessionCount) return b.sessionCount - a.sessionCount;
    return a.name.localeCompare(b.name) || a.groupKey.localeCompare(b.groupKey);
  });

  return results;
}

export function toPublicNativeGroupCandidate(group: DiscoveredNativeGroup): NativeGroupCandidate {
  const { sessions: _sessions, ...candidate } = group;
  return candidate;
}

function escapeInlineMemoryValue(value: string, maxLength = 256): string {
  return sanitizeNativeGroupName(value, maxLength).replace(/`/g, "'");
}

export function formatImportedGroupSourceMemory(params: {
  group: Pick<
    NativeGroupCandidate,
    'groupKey' | 'source' | 'agent' | 'kind' | 'name' | 'deviceId' | 'deviceName' | 'suggestedCwd'
  >;
  assignedCount: number;
  totalSessionCount: number;
  importedAt: string;
}): string {
  const { group, assignedCount, totalSessionCount, importedAt } = params;
  const lines = [
    `- Source: \`${escapeInlineMemoryValue(group.source, 32)}\` (\`${escapeInlineMemoryValue(group.agent, 48)}\` · \`${escapeInlineMemoryValue(group.kind, 32)}\`)`,
    `- Group Key: \`${escapeInlineMemoryValue(group.groupKey, nativeGroupLimits.maxGroupKeyChars)}\``,
    `- Original Name: ${escapeInlineMemoryValue(group.name, matterLimits.titleChars)}`,
    ...(group.deviceId
      ? [
          `- Device: ${
            group.deviceName
              ? `${escapeInlineMemoryValue(group.deviceName, 120)} (\`${escapeInlineMemoryValue(group.deviceId, 128)}\`)`
              : `\`${escapeInlineMemoryValue(group.deviceId, 128)}\``
          }`,
        ]
      : []),
    ...(group.suggestedCwd
      ? [`- Suggested Working Directory: \`${escapeInlineMemoryValue(group.suggestedCwd, 512)}\``]
      : []),
    `- Last Import Sync: ${escapeInlineMemoryValue(importedAt, 64)} (newly assigned ${assignedCount}, total visible in group ${totalSessionCount})`,
  ];
  return lines.join('\n');
}
