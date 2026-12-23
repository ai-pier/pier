import { useMemo } from 'react';
import type { RegisteredWorkspaceView } from '@ai-pier/sdk/plugins';
import { usePlugins } from './plugin-host.ts';

/** Rail tabs beyond this count move to the secondary "More views" surface. */
export const MAX_PRIMARY_PLUGIN_VIEWS = 3;

export interface WorkspaceViewPartition {
  /** Plugin views rendered as top-level navigation tabs, in registry order. */
  primaryPluginViews: readonly RegisteredWorkspaceView[];
  /** Overflow and explicitly secondary plugin views (More menu + command palette). */
  secondaryPluginViews: readonly RegisteredWorkspaceView[];
  /** Whether the current view is one of the secondary views. */
  isSecondaryViewActive: boolean;
}

export function localizedText(value: string | { zh: string; en: string }, isEn: boolean): string {
  return typeof value === 'string' ? value : isEn ? value.en : value.zh;
}

/**
 * Single source of truth for splitting registered plugin workspace views into
 * primary navigation tabs and secondary overflow entries. Every navigation
 * surface (desktop rail, mobile tab bar, palette) must consume this partition
 * instead of re-deriving placement rules.
 */
export function useWorkspaceViewPartition(view: string): WorkspaceViewPartition {
  const plugins = usePlugins();
  const pluginViews = plugins.listWorkspaceViews();
  const { primaryPluginViews, secondaryPluginViews } = useMemo(() => {
    const visibleViews = pluginViews.filter(
      (entry) => entry.view.isVisible?.() !== false || entry.key === view,
    );
    const primaryCandidates = visibleViews.filter((entry) => entry.view.placement !== 'secondary');
    return {
      primaryPluginViews: primaryCandidates.slice(0, MAX_PRIMARY_PLUGIN_VIEWS),
      secondaryPluginViews: [
        ...primaryCandidates.slice(MAX_PRIMARY_PLUGIN_VIEWS),
        ...visibleViews.filter((entry) => entry.view.placement === 'secondary'),
      ],
    };
  }, [pluginViews, view]);
  const isSecondaryViewActive = secondaryPluginViews.some((entry) => entry.key === view);
  return { primaryPluginViews, secondaryPluginViews, isSecondaryViewActive };
}
