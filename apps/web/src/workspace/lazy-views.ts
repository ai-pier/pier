import { lazy, useEffect } from 'react';

export const loadSessionThreadPane = () => import('../SessionThreadPane.tsx');
export const loadNewSession = () => import('../NewSession.tsx');

export function prewarmSessionThreadPane(): void {
  void loadSessionThreadPane();
}

export function prewarmNewSession(): void {
  void loadNewSession();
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

export const SessionThreadPane = lazy(() =>
  loadSessionThreadPane().then((mod) => ({ default: mod.SessionThreadPane })),
);
export const NewSession = lazy(() => loadNewSession().then((mod) => ({ default: mod.NewSession })));
export const SidePaneHost = lazy(() =>
  import('../SidePaneHost.tsx').then((mod) => ({ default: mod.SidePaneHost })),
);
export const SettingsPage = lazy(() =>
  import('../SettingsPage.tsx').then((mod) => ({ default: mod.SettingsPage })),
);
export const ShowcaseGuide = lazy(() =>
  import('../ShowcaseGuide.tsx').then((mod) => ({ default: mod.ShowcaseGuide })),
);
export const PluginManager = lazy(() =>
  import('../PluginManager.tsx').then((mod) => ({ default: mod.PluginManager })),
);
