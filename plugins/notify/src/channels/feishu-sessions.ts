import type { Session, SessionList } from '@ai-pier/core';
import type { PierPluginServerHost, PluginSubject } from '@ai-pier/core/plugin';
import type { StoredFeishuSessionSnapshotItem } from '../store.ts';
import { cleanSessionTitle, scrubSensitiveTokens, stripPierSystemTags } from './feishu-cards.ts';

export type FeishuSlashCommand =
  | { kind: 'list'; query?: string }
  | { kind: 'send'; target: string; message: string }
  | { kind: 'usage'; command: 'to' }
  | { kind: 'help' };

export function parseFeishuSlashCommand(text: string): FeishuSlashCommand | undefined {
  const match = /^\/(s|sessions|to|\d+|help)(?:\s+([\s\S]+))?$/.exec(text.trim());
  if (!match) return undefined;
  const [, command, args] = match;
  if (command === 'help') return args ? undefined : { kind: 'help' };
  if (command === 's' || command === 'sessions') {
    return args ? { kind: 'list', query: args } : { kind: 'list' };
  }
  if (command === 'to') {
    const parts = /^(\S+)\s+([\s\S]+)$/.exec(args ?? '');
    if (parts) return { kind: 'send', target: parts[1], message: parts[2] };
  } else if (args) {
    return { kind: 'send', target: command, message: args };
  }
  return { kind: 'usage', command: 'to' };
}

export function isNumericSessionTarget(rawTarget: string): boolean {
  return /^\d+$/.test(rawTarget);
}

export function parsePositiveSessionIndex(rawTarget: string): number | undefined {
  return /^[1-9]\d*$/.test(rawTarget) ? Number(rawTarget) : undefined;
}

export type ActiveFeishuSession = StoredFeishuSessionSnapshotItem & {
  rawTitle?: string;
  directoryName?: string;
};

type RoleInfo = { role?: string; delegated?: boolean };

function isSessionActive(s: Session): boolean {
  return !s.archived && !s.ephemeral && s.visibility !== 'hidden';
}

function toCandidate(s: Session): Omit<ActiveFeishuSession, 'index'> {
  const rawTitle = stripPierSystemTags(s.customTitle || s.title).trim() || s.customTitle || s.title;
  const deviceName = s.device?.name ? scrubSensitiveTokens(s.device.name) : undefined;
  return {
    sessionId: s.id,
    title: cleanSessionTitle(rawTitle),
    rawTitle,
    ...(deviceName && { deviceName }),
    activityState: s.activity.state,
    directoryName: s.cwd.split(/[/\\]/).filter(Boolean).at(-1),
  };
}

export function toSanitizedSnapshotItem(
  item: ActiveFeishuSession | StoredFeishuSessionSnapshotItem,
): StoredFeishuSessionSnapshotItem {
  const title = cleanSessionTitle(item.title);
  const deviceName = item.deviceName ? scrubSensitiveTokens(item.deviceName) : undefined;
  const directoryName = item.directoryName ? scrubSensitiveTokens(item.directoryName) : undefined;
  return {
    index: item.index,
    sessionId: item.sessionId,
    title,
    ...(deviceName && { deviceName }),
    ...(directoryName && { directoryName }),
    ...(item.role && { role: item.role }),
    ...(item.activityState && { activityState: item.activityState }),
  };
}

async function fetchRolesBatch(
  host: PierPluginServerHost,
  subject: PluginSubject,
  sessionIds: readonly string[],
  cache: Map<string, RoleInfo | undefined>,
): Promise<void> {
  const missing = sessionIds.filter((id) => !cache.has(id));
  if (!missing.length) return;
  const results = await Promise.allSettled(
    missing.map((sessionId) =>
      host.requestAs<RoleInfo>(subject, {
        origin: 'human',
        method: 'GET',
        url: `/api/matters/sessions/${encodeURIComponent(sessionId)}/role`,
      }),
    ),
  );
  for (const [i, sessionId] of missing.entries()) {
    const res = results[i];
    cache.set(sessionId, res?.status === 'fulfilled' ? res.value : undefined);
  }
}

function withRole(
  candidate: Omit<ActiveFeishuSession, 'index'>,
  info: RoleInfo | undefined,
  index: number,
): ActiveFeishuSession {
  const role = info?.role;
  return {
    ...candidate,
    ...(role === 'coordinator' || role === 'member' || role === 'standalone' ? { role } : {}),
    index,
  };
}

async function collectVisibleSessions(
  host: PierPluginServerHost,
  subject: PluginSubject,
  candidates: readonly Omit<ActiveFeishuSession, 'index'>[],
  limit: number,
  cache = new Map<string, RoleInfo | undefined>(),
): Promise<ActiveFeishuSession[]> {
  const useMatters = host.workspace().sessionGroupingPluginId === 'matters';
  const items: ActiveFeishuSession[] = [];
  for (let offset = 0; offset < candidates.length && items.length < limit; offset += 25) {
    const batch = candidates.slice(offset, offset + 25);
    if (useMatters) {
      await fetchRolesBatch(
        host,
        subject,
        batch.map((c) => c.sessionId),
        cache,
      );
    }
    for (const candidate of batch) {
      if (items.length >= limit) break;
      const info = useMatters ? cache.get(candidate.sessionId) : undefined;
      if (info?.delegated === true) continue;
      items.push(withRole(candidate, info, items.length + 1));
    }
  }
  return items;
}

export async function listActiveSessionsForFeishu(
  host: PierPluginServerHost,
  subject: PluginSubject,
  options: { query?: string; limit?: number } = {},
): Promise<ActiveFeishuSession[]> {
  const { sessions } = await host.requestAs<SessionList>(subject, {
    origin: 'human',
    method: 'GET',
    url: '/api/sessions',
  });
  const query = options.query?.trim().toLowerCase();
  const candidates = sessions
    .filter(isSessionActive)
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .map(toCandidate)
    .filter(
      (s) =>
        !query ||
        [s.rawTitle, s.title, s.sessionId, s.deviceName, s.directoryName].some((field) =>
          field?.toLowerCase().includes(query),
        ),
    );
  return collectVisibleSessions(host, subject, candidates, options.limit ?? 8);
}

export type SessionTarget =
  | { kind: 'matched'; item: StoredFeishuSessionSnapshotItem }
  | { kind: 'ambiguous'; candidates: StoredFeishuSessionSnapshotItem[] }
  | { kind: 'invalid_index' }
  | { kind: 'snapshot_missing' }
  | { kind: 'index_out_of_range'; max: number }
  | { kind: 'not_found' };

export function resolveNumericSessionTarget(
  snapshot: readonly StoredFeishuSessionSnapshotItem[] | undefined,
  rawTarget: string,
): SessionTarget {
  const index = parsePositiveSessionIndex(rawTarget);
  if (index === undefined) return { kind: 'invalid_index' };
  if (!snapshot) return { kind: 'snapshot_missing' };
  const item = snapshot.find((s) => s.index === index);
  return item ? { kind: 'matched', item } : { kind: 'index_out_of_range', max: snapshot.length };
}

export function resolveSessionTarget(
  sessions: readonly ActiveFeishuSession[],
  snapshot: readonly StoredFeishuSessionSnapshotItem[] | undefined,
  rawTarget: string,
): SessionTarget {
  if (isNumericSessionTarget(rawTarget)) {
    return resolveNumericSessionTarget(snapshot, rawTarget);
  }

  const keyword = rawTarget.toLowerCase();
  const titleOf = (s: ActiveFeishuSession) => (s.rawTitle ?? s.title).toLowerCase();
  const priorities: Array<(item: ActiveFeishuSession) => boolean> = [
    (s) => s.sessionId === rawTarget,
    (s) => titleOf(s) === keyword,
    (s) =>
      titleOf(s).includes(keyword) ||
      s.sessionId.startsWith(rawTarget) ||
      Boolean(s.directoryName?.toLowerCase().includes(keyword)),
  ];
  for (const matches of priorities) {
    const hits = sessions.filter(matches);
    if (hits.length === 1) return { kind: 'matched', item: toSanitizedSnapshotItem(hits[0]!) };
    if (hits.length > 1) {
      return { kind: 'ambiguous', candidates: hits.slice(0, 6).map(toSanitizedSnapshotItem) };
    }
  }
  return { kind: 'not_found' };
}

/**
 * Resolve a non-numeric `/to <keyword>` target across the full active session catalog,
 * bucketed by match priority so lower-priority matches never shadow higher-priority exact matches.
 * If `rawTarget` exactly equals an archived/hidden/ephemeral/delegated session ID, fails closed
 * (`not_found`) instead of falling back to prefix-matching another session.
 */
export async function findFeishuSessionByKeyword(
  host: PierPluginServerHost,
  subject: PluginSubject,
  rawTarget: string,
): Promise<SessionTarget> {
  if (isNumericSessionTarget(rawTarget)) {
    return { kind: 'invalid_index' };
  }
  const { sessions } = await host.requestAs<SessionList>(subject, {
    origin: 'human',
    method: 'GET',
    url: '/api/sessions?includeHidden=true',
  });
  const exactAny = sessions.find((s) => s.id === rawTarget);
  if (exactAny && !isSessionActive(exactAny)) {
    return { kind: 'not_found' };
  }
  const active = sessions
    .filter(isSessionActive)
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .map(toCandidate);
  const roleCache = new Map<string, RoleInfo | undefined>();

  if (exactAny) {
    const exactCandidate = active.find((s) => s.sessionId === rawTarget);
    if (!exactCandidate) return { kind: 'not_found' };
    const visible = await collectVisibleSessions(host, subject, [exactCandidate], 1, roleCache);
    return visible.length === 1
      ? { kind: 'matched', item: toSanitizedSnapshotItem(visible[0]!) }
      : { kind: 'not_found' };
  }

  const keyword = rawTarget.toLowerCase();
  const titleOf = (s: Omit<ActiveFeishuSession, 'index'>) => (s.rawTitle ?? s.title).toLowerCase();
  const buckets = [
    active.filter((s) => titleOf(s) === keyword),
    active.filter(
      (s) =>
        titleOf(s) !== keyword &&
        (titleOf(s).includes(keyword) ||
          s.sessionId.startsWith(rawTarget) ||
          Boolean(s.directoryName?.toLowerCase().includes(keyword))),
    ),
  ];

  for (const bucket of buckets) {
    if (!bucket.length) continue;
    // Need at most 6 visible candidates to display disambiguation; >1 guarantees ambiguity.
    const hits = await collectVisibleSessions(host, subject, bucket, 6, roleCache);
    if (hits.length === 1) {
      return { kind: 'matched', item: toSanitizedSnapshotItem(hits[0]!) };
    }
    if (hits.length > 1) {
      return { kind: 'ambiguous', candidates: hits.map(toSanitizedSnapshotItem) };
    }
  }
  return { kind: 'not_found' };
}
