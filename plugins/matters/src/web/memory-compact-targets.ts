import type { Session } from '@ai-pier/core';
import type { GlobalMemoryCoordinatorSyncStatus } from '../global-memory-model.ts';
import {
  compareMatterTimestamps,
  type MatterMemberSummary,
  type MatterWorkspaceSnapshot,
} from '../model.ts';

export interface MemoryCompactTarget {
  sessionId: string;
  label: string;
}

function isLiveEligibleSession(session: Session | undefined): session is Session {
  if (!session) return false;
  return !session.archived && session.visibility !== 'hidden' && session.device?.online !== false;
}

export function buildMatterCompactTargets(
  coordinators: readonly MatterMemberSummary[],
  sessionsById: ReadonlyMap<string, Session>,
): MemoryCompactTarget[] {
  const result: MemoryCompactTarget[] = [];
  for (const coord of coordinators) {
    const live = sessionsById.get(coord.sessionId);
    if (live && !isLiveEligibleSession(live)) continue;
    result.push({
      sessionId: coord.sessionId,
      label: coord.title || live?.title || coord.sessionId.slice(-12),
    });
  }
  return result;
}

export function buildGlobalCompactTargets(options: {
  sessions: readonly Session[];
  selectedSessionId?: string;
  preferredCoordinatorId?: string;
  workspace?: MatterWorkspaceSnapshot;
  syncStatuses?: readonly GlobalMemoryCoordinatorSyncStatus[];
  isEn: boolean;
}): { targets: MemoryCompactTarget[]; defaultTargetId: string } {
  const { sessions, selectedSessionId, preferredCoordinatorId, workspace, syncStatuses, isEn } =
    options;
  const eligible = sessions.filter(isLiveEligibleSession);
  const eligibleById = new Map(eligible.map((s) => [s.id, s]));

  const matterTitleById = new Map((workspace?.matters ?? []).map((m) => [m.id, m.title]));
  const activeMatterIds = new Set(
    (workspace?.matters ?? []).filter((m) => m.status === 'active').map((m) => m.id),
  );
  const coordMatterBySession = new Map<string, { matterTitle: string; running: boolean }>();

  for (const status of syncStatuses ?? []) {
    if (status.role !== 'coordinator') continue;
    if (!eligibleById.has(status.sessionId)) continue;
    coordMatterBySession.set(status.sessionId, {
      matterTitle: status.matterTitle,
      running: status.running,
    });
  }

  for (const binding of workspace?.bindings ?? []) {
    if (binding.role !== 'coordinator' || binding.workState === 'archived') continue;
    if (!activeMatterIds.has(binding.matterId)) continue;
    if (!eligibleById.has(binding.sessionId)) continue;
    if (!coordMatterBySession.has(binding.sessionId)) {
      coordMatterBySession.set(binding.sessionId, {
        matterTitle: matterTitleById.get(binding.matterId) ?? '',
        running: false,
      });
    }
  }

  const formatTargetLabel = (session: Session): string => {
    const title = session.title || session.nativeId || session.id.slice(-12);
    const coord = coordMatterBySession.get(session.id);
    if (coord) {
      const prefix = isEn ? 'Coordinator' : '主控';
      return coord.matterTitle
        ? `${prefix} · ${title} (${coord.matterTitle})`
        : `${prefix} · ${title}`;
    }
    if (session.id === selectedSessionId) {
      return isEn ? `Current · ${title}` : `当前会话 · ${title}`;
    }
    return title;
  };

  const ordered: MemoryCompactTarget[] = [];
  const seen = new Set<string>();
  const pushSession = (sessionId: string | undefined) => {
    if (!sessionId || seen.has(sessionId)) return;
    const session = eligibleById.get(sessionId);
    if (!session) return;
    seen.add(sessionId);
    ordered.push({ sessionId: session.id, label: formatTargetLabel(session) });
  };

  pushSession(preferredCoordinatorId);
  pushSession(selectedSessionId);

  const otherCoords = [...coordMatterBySession.entries()]
    .filter(([id]) => !seen.has(id))
    .map(([id, meta]) => ({ session: eligibleById.get(id)!, meta }))
    .sort(
      (a, b) =>
        Number(b.meta.running) - Number(a.meta.running) ||
        compareMatterTimestamps(b.session.updatedAt || '', a.session.updatedAt || '') ||
        a.session.id.localeCompare(b.session.id),
    );
  for (const item of otherCoords) pushSession(item.session.id);

  const otherSessions = eligible
    .filter((s) => !seen.has(s.id))
    .sort(
      (a, b) =>
        compareMatterTimestamps(b.updatedAt || '', a.updatedAt || '') || a.id.localeCompare(b.id),
    )
    .slice(0, 40);
  for (const session of otherSessions) pushSession(session.id);

  return { targets: ordered, defaultTargetId: ordered[0]?.sessionId ?? '' };
}

export async function copyPromptToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy below.
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}
