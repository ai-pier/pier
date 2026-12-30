import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileLinkRef } from '@ai-pier/react';
import type { Session } from '@ai-pier/core';
import type { SidePaneEntry } from './SidePaneHost.tsx';

interface SidePaneTabsState {
  entries: SidePaneEntry[];
  activeTabId: string;
  visitOrder: string[];
}

const EMPTY_STATE: SidePaneTabsState = {
  entries: [],
  activeTabId: '',
  visitOrder: [],
};

function pushVisitOrder(prev: readonly string[], tabId: string): string[] {
  if (!tabId) return [...prev];
  if (prev[prev.length - 1] === tabId) return [...prev];
  return [...prev.filter((id) => id !== tabId), tabId];
}

export function useSidePaneTabs(sessions: readonly Session[]) {
  const [state, setState] = useState<SidePaneTabsState>(EMPTY_STATE);
  const stateRef = useRef<SidePaneTabsState>(state);
  stateRef.current = state;
  const knownSessionIdsRef = useRef<Set<string>>(new Set());
  const [activePane, setActivePane] = useState<'main' | 'side-pane'>('main');

  // Track catalog sessions, prune tabs whose target disappeared from catalog, and keep
  // cached tab titles aligned when a session is renamed in the sidebar or another client.
  useEffect(() => {
    const byId = new Map(sessions.map((item) => [item.id, item]));
    for (const id of byId.keys()) knownSessionIdsRef.current.add(id);
    const removedIds = new Set<string>();
    let titleChanged = false;
    for (const entry of stateRef.current.entries) {
      if (entry.kind !== 'session') continue;
      const live = byId.get(entry.sessionId);
      if (!live) {
        if (knownSessionIdsRef.current.has(entry.sessionId)) {
          removedIds.add(entry.id);
        }
      } else if (live.title && live.title !== entry.title) {
        titleChanged = true;
      }
    }
    if (removedIds.size === 0 && !titleChanged) return;
    let becameEmpty = false;
    setState((prev) => {
      const nextEntries: SidePaneEntry[] = [];
      let changed = false;
      for (const item of prev.entries) {
        if (removedIds.has(item.id)) {
          changed = true;
          continue;
        }
        if (item.kind === 'session') {
          const live = byId.get(item.sessionId);
          if (live?.title && live.title !== item.title) {
            changed = true;
            nextEntries.push({ ...item, title: live.title });
            continue;
          }
        }
        nextEntries.push(item);
      }
      if (!changed) return prev;
      if (!nextEntries.length) {
        becameEmpty = true;
        return EMPTY_STATE;
      }
      const nextVisitOrder = prev.visitOrder.filter((id) => !removedIds.has(id));
      const nextActiveId = removedIds.has(prev.activeTabId)
        ? (nextVisitOrder[nextVisitOrder.length - 1] ?? nextEntries[0].id)
        : prev.activeTabId;
      return {
        entries: nextEntries,
        activeTabId: nextActiveId,
        visitOrder: pushVisitOrder(nextVisitOrder, nextActiveId),
      };
    });
    if (becameEmpty) setActivePane('main');
  }, [sessions]);

  const selectSideTab = useCallback((tabId: string) => {
    if (!tabId) return;
    setState((prev) => {
      if (!prev.entries.some((item) => item.id === tabId)) return prev;
      if (prev.activeTabId === tabId) return prev;
      return {
        ...prev,
        activeTabId: tabId,
        visitOrder: pushVisitOrder(prev.visitOrder, tabId),
      };
    });
    setActivePane('side-pane');
  }, []);

  const openArtifactTab = useCallback((sourceSessionId: string, ref: FileLinkRef) => {
    const matchesRef = (item: SidePaneEntry) =>
      item.kind === 'artifact' &&
      item.sessionId === sourceSessionId &&
      (item.path === ref.path || item.resolvedPath === ref.path);
    setState((prev) => {
      const existingByPath = prev.entries.find(matchesRef);
      const id = existingByPath?.id ?? `artifact:${sourceSessionId}:${ref.path}`;
      const match =
        prev.entries.find(matchesRef) ??
        prev.entries.find((item) => item.id === id && item.kind === 'artifact');
      let entries: SidePaneEntry[];
      if (match && match.kind === 'artifact') {
        const sameTarget = match.path === ref.path || match.resolvedPath === ref.path;
        entries = prev.entries.map((item) =>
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
      } else {
        entries = [
          ...prev.entries,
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
      }
      return {
        entries,
        activeTabId: id,
        visitOrder: pushVisitOrder(prev.visitOrder, id),
      };
    });
    setActivePane('side-pane');
  }, []);

  const openSessionSideTab = useCallback(
    (targetSessionId: string) => {
      if (!targetSessionId) return;
      const id = `session:${targetSessionId}`;
      const match = sessions.find((item) => item.id === targetSessionId);
      setState((prev) => {
        const exists = prev.entries.some((item) => item.id === id);
        const entries = exists
          ? prev.entries
          : [
              ...prev.entries,
              { id, kind: 'session' as const, sessionId: targetSessionId, title: match?.title },
            ];
        return {
          entries,
          activeTabId: id,
          visitOrder: pushVisitOrder(prev.visitOrder, id),
        };
      });
      setActivePane('side-pane');
    },
    [sessions],
  );

  const openPluginSideTab = useCallback((pluginTabKey: string) => {
    if (!pluginTabKey) return;
    const id = `plugin:${pluginTabKey}`;
    setState((prev) => {
      const exists = prev.entries.some((item) => item.id === id);
      const entries = exists
        ? prev.entries
        : [...prev.entries, { id, kind: 'plugin' as const, pluginTabKey }];
      return {
        entries,
        activeTabId: id,
        visitOrder: pushVisitOrder(prev.visitOrder, id),
      };
    });
    setActivePane('side-pane');
  }, []);

  const closeSideTab = useCallback((tabId: string) => {
    let becameEmpty = false;
    setState((prev) => {
      const idx = prev.entries.findIndex((item) => item.id === tabId);
      if (idx < 0) return prev;
      const nextEntries = prev.entries.filter((item) => item.id !== tabId);
      if (!nextEntries.length) {
        becameEmpty = true;
        return EMPTY_STATE;
      }
      const nextVisitOrder = prev.visitOrder.filter((id) => id !== tabId);
      let nextActiveId = prev.activeTabId;
      if (prev.activeTabId === tabId) {
        const lastVisited = nextVisitOrder[nextVisitOrder.length - 1];
        nextActiveId =
          lastVisited && nextEntries.some((item) => item.id === lastVisited)
            ? lastVisited
            : nextEntries[Math.min(idx, nextEntries.length - 1)].id;
      }
      return {
        entries: nextEntries,
        activeTabId: nextActiveId,
        visitOrder: pushVisitOrder(nextVisitOrder, nextActiveId),
      };
    });
    if (becameEmpty) setActivePane('main');
  }, []);

  const closeSidePane = useCallback(() => {
    setState(EMPTY_STATE);
    setActivePane('main');
  }, []);

  const stepBackSidePane = useCallback(() => {
    let closedAll = false;
    setState((prev) => {
      if (!prev.entries.length) {
        closedAll = true;
        return EMPTY_STATE;
      }
      const validIds = new Set(prev.entries.map((item) => item.id));
      const validOrder = prev.visitOrder.filter((id) => validIds.has(id));
      if (validOrder.length <= 1) {
        closedAll = true;
        return EMPTY_STATE;
      }
      const nextOrder = validOrder.slice(0, -1);
      const nextActiveId = nextOrder[nextOrder.length - 1];
      return {
        entries: prev.entries,
        activeTabId: nextActiveId,
        visitOrder: nextOrder,
      };
    });
    if (closedAll) setActivePane('main');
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
      setState((prev) => ({
        ...prev,
        entries: prev.entries.map((item) =>
          item.id === tabId && item.kind === 'artifact' ? { ...item, ...patch } : item,
        ),
      }));
    },
    [],
  );

  const sidePaneEntries = state.entries;
  const activeSideTabId = state.activeTabId;
  const sidePaneOpen = sidePaneEntries.length > 0;
  const activeSideEntry =
    sidePaneEntries.find((item) => item.id === activeSideTabId) ?? sidePaneEntries[0];
  const sidePaneHasActiveSession = sidePaneOpen && activeSideEntry?.kind === 'session';
  const mainShortcutsActive = !sidePaneHasActiveSession || activePane === 'main';
  return {
    sidePaneEntries,
    activeSideTabId,
    visitOrder: state.visitOrder,
    setActiveSideTabId: selectSideTab,
    selectSideTab,
    activePane,
    setActivePane,
    openArtifactTab,
    openSessionSideTab,
    openPluginSideTab,
    closeSideTab,
    closeSidePane,
    stepBackSidePane,
    updateArtifactTab,
    sidePaneOpen,
    mainShortcutsActive,
  };
}
