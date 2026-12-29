import type { Session } from '@ai-pier/core';
import type { MatterWorkspaceSnapshot } from '../model.ts';

export interface CandidateSession {
  id: string;
  title: string;
  cwd: string;
  agent: string;
  updatedAt: string;
  activityState: string;
  active: boolean;
  deviceId: string;
  sameDevice: boolean;
  sameProject: boolean;
  boundMatterId?: string;
  boundMatterTitle?: string;
}

export function isActiveActivity(state: string | undefined): boolean {
  return state === 'running' || state === 'waiting-approval';
}

function sameProjectCwd(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(b + '/') || b.startsWith(a + '/');
}

function deviceKey(session: Session): string {
  return session.device?.id ?? 'local';
}

/**
 * Builds the retroactive candidate list. Sessions already bound to another matter
 * stay visible (with their matter label) but are not selectable here: moving them
 * would strand their existing delegations, so reassignment belongs in the drawer.
 * Ranking: unassigned first, then same project/device, then most recently updated.
 */
export function buildCandidates(
  sessions: readonly Session[],
  current: Session,
  workspace: MatterWorkspaceSnapshot,
): CandidateSession[] {
  const matterById = new Map(workspace.matters.map((m) => [m.id, m]));
  const bindingBySession = new Map(
    workspace.bindings.filter((b) => b.focused !== false).map((b) => [b.sessionId, b]),
  );
  const currentDevice = deviceKey(current);
  return sessions
    .filter((s) => s.id !== current.id && !s.archived)
    .map((s) => {
      const binding = bindingBySession.get(s.id);
      const boundMatter = binding ? matterById.get(binding.matterId) : undefined;
      return {
        id: s.id,
        title: s.title || s.customTitle || s.id,
        cwd: s.cwd ?? '',
        agent: s.agentLabel || s.agent,
        updatedAt: s.updatedAt ?? '',
        activityState: s.activity?.state ?? 'unknown',
        active: isActiveActivity(s.activity?.state),
        deviceId: deviceKey(s),
        sameDevice: deviceKey(s) === currentDevice,
        sameProject: sameProjectCwd(s.cwd ?? '', current.cwd ?? ''),
        boundMatterId: binding?.matterId,
        boundMatterTitle: boundMatter?.title,
      } satisfies CandidateSession;
    })
    .sort((a, b) => {
      if (Boolean(a.boundMatterId) !== Boolean(b.boundMatterId)) {
        return a.boundMatterId ? 1 : -1;
      }
      const affinity =
        Number(b.sameProject) +
        Number(b.sameDevice) -
        (Number(a.sameProject) + Number(a.sameDevice));
      if (affinity !== 0) return affinity;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
}

export function filterCandidates(
  candidates: readonly CandidateSession[],
  query: string,
): CandidateSession[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...candidates];
  return candidates.filter((c) =>
    [c.title, c.cwd, c.agent, c.boundMatterTitle ?? ''].join(' ').toLowerCase().includes(q),
  );
}
