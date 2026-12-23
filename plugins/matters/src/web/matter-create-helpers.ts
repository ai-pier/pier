import { agentName, type RuntimeSource, type Session } from '@ai-pier/core';
import type { Matter, MatterDefaultPermissionMode } from '../model.ts';
import { formatStallDuration } from '../stall-watchdog-model.ts';

export interface CreateLaunchDefaults {
  currentSession?: Session;
  agentOptions: Array<{ id: string; label: string }>;
  defaultAgent: string;
  defaultCwd: string;
  recentCwds: string[];
}

export function deriveCreateLaunchDefaults(
  sessions: readonly Session[],
  selectedSessionId: string | undefined,
  runtimes: readonly RuntimeSource[],
): CreateLaunchDefaults {
  const currentSession = sessions.find((s) => s.id === selectedSessionId) ?? sessions[0];
  const creatable = runtimes.filter((r) => r.canCreate);

  const map = new Map<string, string>();
  for (const rt of creatable) {
    map.set(rt.id, rt.label || agentName(rt.id));
  }
  if (currentSession?.agent && !map.has(currentSession.agent)) {
    map.set(currentSession.agent, agentName(currentSession.agent, currentSession.agentLabel));
  }
  if (map.size === 0) {
    for (const s of sessions) {
      if (s.agent && !map.has(s.agent)) {
        map.set(s.agent, agentName(s.agent, s.agentLabel));
      }
    }
  }
  const agentOptions = [...map.entries()].map(([id, label]) => ({ id, label }));

  const defaultAgent =
    currentSession?.agent &&
    (creatable.length === 0 || creatable.some((rt) => rt.id === currentSession.agent))
      ? currentSession.agent
      : (agentOptions[0]?.id ?? '');

  const defaultCwd = currentSession?.cwd || sessions.find((s) => s.cwd)?.cwd || '';

  const recentCwds: string[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    const dir = s.cwd?.trim();
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      recentCwds.push(dir);
      if (recentCwds.length >= 8) break;
    }
  }

  return { currentSession, agentOptions, defaultAgent, defaultCwd, recentCwds };
}

export function matterTitlePath(matters: readonly Matter[], target: Matter): string {
  const byId = new Map(matters.map((item) => [item.id, item]));
  const parts = [target.title];
  let cur = target.parentId ? byId.get(target.parentId) : undefined;
  const seen = new Set([target.id]);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.title);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join(' / ');
}

function permissionShortLabel(mode: MatterDefaultPermissionMode | '', isEn: boolean): string {
  const labels = isEn
    ? {
        '': 'Default permission',
        'full-access': 'Full access',
        auto: 'Auto',
        ask: 'Ask approval',
        'read-only': 'Read only',
      }
    : {
        '': '默认权限',
        'full-access': '完全访问',
        auto: '自动',
        ask: '请求批准',
        'read-only': '只读',
      };
  return labels[mode];
}

export function formatAdvancedSummary(opts: {
  parentTitle?: string;
  permissionMode: MatterDefaultPermissionMode | '';
  maxRounds: number;
  autoWake: boolean;
  stallTimeoutMs?: number;
  isEn: boolean;
}): string {
  const { parentTitle, permissionMode, maxRounds, autoWake, stallTimeoutMs, isEn } = opts;
  const parts = [
    parentTitle || (isEn ? 'Root' : '根级'),
    permissionShortLabel(permissionMode, isEn),
    isEn ? `${maxRounds} rounds` : `${maxRounds} 轮`,
  ];
  if (stallTimeoutMs && stallTimeoutMs > 0) {
    parts.push(
      isEn
        ? `Watchdog ${formatStallDuration(stallTimeoutMs, true)}`
        : `巡检 ${formatStallDuration(stallTimeoutMs, false)}`,
    );
  }
  if (!autoWake) {
    parts.push(isEn ? 'Manual wake' : '不自动唤醒');
  }
  return parts.join(' · ');
}
