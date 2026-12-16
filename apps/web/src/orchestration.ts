import { useCallback, useEffect, useState } from 'react';
import type { Session, TurnDelivery } from '@ai-pier/core';

export type WorkspaceView = 'console' | 'mesh';
export type ThemeMode = 'light' | 'dark';

const THEME_KEY = 'ai-pier.theme';
const SEND_MODE_KEY = 'ai-pier.send-mode';
const MESH_KEY = 'ai-pier.mesh-edges.v1';
const ATTENTION_DISMISSALS_KEY = 'ai-pier.attention-dismissals.v1';

export function useSendMode() {
  const [mode, setMode] = useState<TurnDelivery['mode']>(() => {
    try {
      if (localStorage.getItem(SEND_MODE_KEY) === 'queue') return 'queue';
    } catch {
      /* Browser storage may be restricted. */
    }
    return 'steer';
  });
  function change(next: TurnDelivery['mode']) {
    setMode(next);
    try {
      localStorage.setItem(SEND_MODE_KEY, next);
    } catch {
      /* Keep the preference for this page. */
    }
  }
  return { mode, change };
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      /* Storage may be restricted in private browsing. */
    }
    return 'light';
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', theme);
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme]);
  const toggle = useCallback(() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')), []);
  return { theme, setTheme, toggle };
}

export type MeshEdgeKind = 'query' | 'dispatch' | 'review' | 'negotiate';

export interface MeshEdge {
  id: string;
  from: string;
  to: string;
  kind: MeshEdgeKind;
  label: string;
  at: string;
  status?: 'active' | 'done' | 'pending';
}

export function loadMeshEdges(): MeshEdge[] {
  try {
    const raw = localStorage.getItem(MESH_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveMeshEdges(edges: MeshEdge[]) {
  try {
    localStorage.setItem(MESH_KEY, JSON.stringify(edges.slice(0, 80)));
  } catch {
    /* ignore */
  }
}

export function loadAttentionDismissals(): Record<string, string> {
  try {
    const raw = localStorage.getItem(ATTENTION_DISMISSALS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string' && k && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveAttentionDismissals(dismissals: Readonly<Record<string, string>>) {
  try {
    localStorage.setItem(ATTENTION_DISMISSALS_KEY, JSON.stringify(dismissals));
  } catch {
    /* ignore */
  }
}

/** Failed turns older than 72 hours stop triggering the "待介入" triage queue. */
export const FAILED_ATTENTION_WINDOW_MS = 72 * 60 * 60 * 1000;

/**
 * Watermark of the failure/interruption event itself.
 * Prefer `activity.since` over `session.updatedAt` so subsequent non-turn metadata writes
 * (e.g. Codex `thread_settings_applied`) do not resurrect an already-dismissed failure.
 */
export function attentionEventStamp(session: Session): string {
  const since =
    session.activity.state === 'failed' || session.activity.state === 'interrupted'
      ? session.activity.since
      : undefined;
  return since || session.updatedAt || '';
}

export function isRecentFailedSession(session: Session, now = Date.now()): boolean {
  if (session.activity.state !== 'failed') return false;
  const stamp = attentionEventStamp(session);
  if (!stamp) return true;
  const at = Date.parse(stamp);
  if (!Number.isFinite(at)) return true;
  return now - at <= FAILED_ATTENTION_WINDOW_MS;
}

export function isDismissibleAttention(session: Session): boolean {
  const s = session.activity.state;
  return s === 'failed' || s === 'interrupted';
}

export function isSessionAttentionDismissed(
  session: Session,
  dismissals?: Readonly<Record<string, string>>,
): boolean {
  if (!dismissals || !isDismissibleAttention(session)) return false;
  const stamp = dismissals[session.id];
  if (!stamp) return false;
  const eventStamp = attentionEventStamp(session);
  if (!eventStamp) return true;
  return stamp >= eventStamp;
}

export function isAttentionSession(
  session: Session,
  dismissals?: Readonly<Record<string, string>>,
  now = Date.now(),
): boolean {
  const s = session.activity.state;
  if (s === 'waiting-approval' || s === 'waiting-input') return true;
  // Manually paused / interrupted turns and stale (>72h) failures stay visible on their own row,
  // but do not clutter the active "待介入" triage queue or badge.
  if (s === 'failed') {
    return isRecentFailedSession(session, now) && !isSessionAttentionDismissed(session, dismissals);
  }
  return false;
}

export function isRunningSession(session: Session): boolean {
  return session.activity.state === 'running';
}

export function projectBasename(cwd: string): string {
  if (!cwd) return '未指定目录';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cwd;
}
