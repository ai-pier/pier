import { useCallback, useEffect, useState } from 'react';
import type { Session, TurnDelivery } from '@ai-pier/core';

export type WorkspaceView = 'console' | 'mesh';
export type WorkspacePage = WorkspaceView | 'plugins' | 'settings';
export type ThemeMode = 'light' | 'dark';

const THEME_KEY = 'ai-pier.theme';
const SEND_MODE_KEY = 'ai-pier.send-mode';
const EDITOR_MARKDOWN_KEY = 'ai-pier.editor-markdown';
const MESH_KEY = 'ai-pier.mesh-edges.v1';
const ATTENTION_DISMISSALS_KEY = 'ai-pier.attention-dismissals.v1';

export function useEditorMarkdown() {
  const [enabled, setEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(EDITOR_MARKDOWN_KEY);
      if (saved === 'false' || saved === '0') return false;
      if (saved === 'true' || saved === '1') return true;
    } catch {
      /* Browser storage may be restricted. */
    }
    return true;
  });
  const change = useCallback((next: boolean) => {
    setEnabled(next);
    try {
      localStorage.setItem(EDITOR_MARKDOWN_KEY, String(next));
    } catch {
      /* Keep the preference for this page. */
    }
  }, []);
  const toggle = useCallback(() => {
    setEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(EDITOR_MARKDOWN_KEY, String(next));
      } catch {
        /* Keep the preference for this page. */
      }
      return next;
    });
  }, []);
  return { enabled, change, toggle };
}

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

export {
  FAILED_ATTENTION_WINDOW_MS,
  attentionEventStamp,
  isAttentionSession,
  isDismissibleAttention,
  isRecentFailedSession,
  isSessionAttentionDismissed,
} from '@ai-pier/core';

export function isRunningSession(session: Session): boolean {
  return session.activity.state === 'running';
}

export function projectBasename(cwd: string): string {
  if (!cwd) return '未指定目录';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cwd;
}
