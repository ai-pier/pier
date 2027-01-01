import { useEffect } from 'react';
import { lazyWithChunkRecovery, prewarmSafe } from '../chunk-recovery.ts';

export const loadSessionThreadPane = () => import('../SessionThreadPane.tsx');
export const loadNewSession = () => import('../NewSession.tsx');

export function prewarmSessionThreadPane(): void {
  prewarmSafe(loadSessionThreadPane);
}

export function prewarmNewSession(): void {
  prewarmSafe(loadNewSession);
}

/** Prewarm the lazy thread bundle during browser idle time once the first screen is interactive. */
export function useIdleThreadPrewarm(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(prewarmSessionThreadPane, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(prewarmSessionThreadPane, 600);
    return () => window.clearTimeout(timer);
  }, [enabled]);
}

export const SessionThreadPane = lazyWithChunkRecovery(() =>
  loadSessionThreadPane().then((mod) => ({ default: mod.SessionThreadPane })),
);
export const NewSession = lazyWithChunkRecovery(() =>
  loadNewSession().then((mod) => ({ default: mod.NewSession })),
);
export const SidePaneHost = lazyWithChunkRecovery(() =>
  import('../SidePaneHost.tsx').then((mod) => ({ default: mod.SidePaneHost })),
);
export const SettingsPage = lazyWithChunkRecovery(() =>
  import('../SettingsPage.tsx').then((mod) => ({ default: mod.SettingsPage })),
);
export const QuickConfigPage = lazyWithChunkRecovery(() =>
  import('../QuickConfigPage.tsx').then((mod) => ({ default: mod.QuickConfigPage })),
);
export const ShowcaseGuide = lazyWithChunkRecovery(() =>
  import('../ShowcaseGuide.tsx').then((mod) => ({ default: mod.ShowcaseGuide })),
);
export const PluginManager = lazyWithChunkRecovery(() =>
  import('../PluginManager.tsx').then((mod) => ({ default: mod.PluginManager })),
);
