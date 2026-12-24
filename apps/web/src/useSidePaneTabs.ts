import { useCallback, useRef, useState } from 'react';
import type { FileLinkRef } from '@ai-pier/react';
import type { Session } from '@ai-pier/core';
import type { SidePaneEntry } from './SidePaneHost.tsx';

export function useSidePaneTabs(sessions: readonly Session[]) {
  const [sidePaneEntries, setSidePaneEntries] = useState<SidePaneEntry[]>([]);
  const entriesRef = useRef<SidePaneEntry[]>(sidePaneEntries);
  entriesRef.current = sidePaneEntries;
  const [activeSideTabId, setActiveSideTabId] = useState<string>('');
  const [activePane, setActivePane] = useState<'main' | 'side-pane'>('main');

  const openArtifactTab = useCallback((sourceSessionId: string, ref: FileLinkRef) => {
    const matchesRef = (item: SidePaneEntry) =>
      item.kind === 'artifact' &&
      item.sessionId === sourceSessionId &&
      (item.path === ref.path || item.resolvedPath === ref.path);
    const existingByPath = entriesRef.current.find(matchesRef);
    const id = existingByPath?.id ?? `artifact:${sourceSessionId}:${ref.path}`;
    setSidePaneEntries((prev) => {
      const match =
        prev.find(matchesRef) ?? prev.find((item) => item.id === id && item.kind === 'artifact');
      if (match && match.kind === 'artifact') {
        const sameTarget = match.path === ref.path || match.resolvedPath === ref.path;
        return prev.map((item) =>
          item.id === match.id && item.kind === 'artifact'
            ? {
                ...item,
                ...(sameTarget ? {} : { path: ref.path, resolvedPath: undefined }),
                name: ref.name,
                startLine: ref.startLine,
                endLine: ref.endLine,
                ...(sameTarget ? {} : { artifactKind: undefined, viewMode: 'preview' }),
              }
            : item,
        );
      }
      return [
        ...prev,
        {
          id,
          kind: 'artifact',
          sessionId: sourceSessionId,
          path: ref.path,
          name: ref.name,
          startLine: ref.startLine,
          endLine: ref.endLine,
          viewMode: 'preview',
          refreshKey: 0,
        },
      ];
    });
    setActiveSideTabId(id);
    setActivePane('side-pane');
  }, []);

  const openSessionSideTab = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      const id = `session:${targetSessionId}`;
      const match = sessions.find((item) => item.id === targetSessionId);
      setSidePaneEntries((prev) => {
        if (prev.some((item) => item.id === id)) return prev;
        return [...prev, { id, kind: 'session', sessionId: targetSessionId, title: match?.title }];
      });
      setActiveSideTabId(id);
      setActivePane('side-pane');
    },
    [sessions],
  );

  const openPluginSideTab = useCallback((pluginTabKey: string) => {
    if (!pluginTabKey) return;
    const id = `plugin:${pluginTabKey}`;
    setSidePaneEntries((prev) => {
      if (prev.some((item) => item.id === id)) return prev;
      return [...prev, { id, kind: 'plugin', pluginTabKey }];
    });
    setActiveSideTabId(id);
    setActivePane('side-pane');
  }, []);

  const closeSideTab = useCallback((tabId: string) => {
    setSidePaneEntries((prev) => {
      const idx = prev.findIndex((item) => item.id === tabId);
      if (idx < 0) return prev;
      const next = prev.filter((item) => item.id !== tabId);
      setActiveSideTabId((current) => {
        if (current !== tabId) return current;
        if (!next.length) return '';
        return next[Math.min(idx, next.length - 1)].id;
      });
      if (!next.length) setActivePane('main');
      return next;
    });
  }, []);

  const closeSidePane = useCallback(() => {
    setSidePaneEntries([]);
    setActiveSideTabId('');
    setActivePane('main');
  }, []);

  const updateArtifactTab = useCallback(
    (
      tabId: string,
      patch: Partial<
        Pick<
          Extract<SidePaneEntry, { kind: 'artifact' }>,
          | 'path'
          | 'resolvedPath'
          | 'knownRoots'
          | 'startLine'
          | 'endLine'
          | 'viewMode'
          | 'refreshKey'
          | 'artifactKind'
          | 'name'
        >
      >,
    ) => {
      setSidePaneEntries((prev) =>
        prev.map((item) =>
          item.id === tabId && item.kind === 'artifact' ? { ...item, ...patch } : item,
        ),
      );
    },
    [],
  );

  const sidePaneOpen = sidePaneEntries.length > 0;
  const activeSideEntry =
    sidePaneEntries.find((item) => item.id === activeSideTabId) ?? sidePaneEntries[0];
  const sidePaneHasActiveSession = sidePaneOpen && activeSideEntry?.kind === 'session';
  const mainShortcutsActive = !sidePaneHasActiveSession || activePane === 'main';
  return {
    sidePaneEntries,
    activeSideTabId,
    setActiveSideTabId,
    activePane,
    setActivePane,
    openArtifactTab,
    openSessionSideTab,
    openPluginSideTab,
    closeSideTab,
    closeSidePane,
    updateArtifactTab,
    sidePaneOpen,
    mainShortcutsActive,
  };
}
