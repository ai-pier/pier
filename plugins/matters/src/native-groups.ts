import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import type { Agent, Session, SessionNativeGroupKind } from '@ai-pier/core';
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

function normalizeDirectoryPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return trimmed.slice(0, 2) + '\\';
  const stripped = trimmed.replace(/[\\/]+$/, '');
  return stripped || '/';
}

function isGenericExcludedDirectory(normalizedPath: string, normalizedHome: string): boolean {
  if (!normalizedPath) return true;
  if (normalizedPath === '/' || normalizedPath === '.' || normalizedPath === '..') return true;
  if (/^[A-Za-z]:\\?$/.test(normalizedPath)) return true;
  const lower = normalizedPath.toLowerCase();
  if (normalizedHome && lower === normalizedHome.toLowerCase()) return true;
  if (
    lower === '/root' ||
    lower === '/home' ||
    lower === '/users' ||
    lower === '/tmp' ||
    lower === '/var/tmp' ||
    lower === '/private/tmp'
  ) {
    return true;
  }
  // Exclude direct parent of home (e.g. /data00/home or /Users) or single-segment top-level dirs.
  const segments = normalizedPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length < 2) return true;
  if (normalizedHome && normalizedHome.toLowerCase().startsWith(lower + '/')) return true;
  return false;
}

export function buildNativeGroupKey(params: {
  agent: Agent;
  kind: SessionNativeGroupKind;
  id: string;
  deviceId?: string;
}): string {
  const { agent, kind, deviceId } = params;
  const rawId = params.id.trim();
  const suffix = rawId.startsWith(`${kind}:`) ? rawId.slice(kind.length + 1) : rawId;
  const base = `${agent}:${kind}:${suffix}`;
  return deviceId ? `${deviceId}:${base}` : base;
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
  homeDir?: string;
}): DiscoveredNativeGroup[] {
  const { sessions, bindings, matters, includeDirectories = false, agent } = params;
  const normalizedHome = normalizeDirectoryPath(params.homeDir ?? homedir());
  const bindingBySession = new Map(bindings.map((b) => [b.sessionId, b]));
  const importedMatterByGroupKey = new Map<string, Matter>();
  for (const matter of matters) {
    if (!matter.sourceGroupKey) continue;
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
    for (const group of groups) {
      const groupKey = buildNativeGroupKey({
        agent: session.agent,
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
          name: group.name.trim(),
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
      if (!isAbsolute(normalizedCwd) && !/^[A-Za-z]:\\/.test(normalizedCwd)) continue;
      if (isGenericExcludedDirectory(normalizedCwd, normalizedHome)) continue;
      const name = basename(normalizedCwd).trim();
      if (!name) continue;
      const groupKey = buildNativeGroupKey({
        agent: session.agent,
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
      name: bucket.name.slice(0, matterLimits.titleChars),
      ...(bucket.deviceId && { deviceId: bucket.deviceId }),
      ...(bucket.deviceName && { deviceName: bucket.deviceName }),
      sessionCount: sortedSessions.length,
      unassignedCount,
      ...(importedMatter && { alreadyImportedMatterId: importedMatter.id }),
      ...(suggestedCwd && { suggestedCwd }),
      sampleSessions: sortedSessions.slice(0, nativeGroupLimits.maxSampleSessions).map((s) => ({
        id: s.id,
        title: (s.customTitle || s.title || s.id).slice(0, 160),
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
    `- Source: \`${group.source}\` (\`${group.agent}\` · \`${group.kind}\`)`,
    `- Group Key: \`${group.groupKey}\``,
    `- Original Name: ${group.name}`,
    ...(group.deviceId
      ? [
          `- Device: ${group.deviceName ? `${group.deviceName} (\`${group.deviceId}\`)` : `\`${group.deviceId}\``}`,
        ]
      : []),
    ...(group.suggestedCwd ? [`- Suggested Working Directory: \`${group.suggestedCwd}\``] : []),
    `- Last Import Sync: ${importedAt} (newly assigned ${assignedCount}, total visible in group ${totalSessionCount})`,
  ];
  return lines.join('\n');
}
