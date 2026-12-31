import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { historyLimits } from '@ai-pier/core';
import { PierSessionSidebar, type PierSessionSidebarProps } from '@ai-pier/react/shell';
import { usePaletteCommands } from './CommandPalette.tsx';
import { useLocale } from './i18n.tsx';
import { requestSessionMessageJump } from './message-jump-bus.ts';
import { pierKeys } from './pier-cache.ts';
import { problem } from './environment.ts';
import { SessionPrefetchScheduler } from './session-switch-scheduler.ts';
import { useWorkspaceViewPartition } from './useWorkspaceViewPartition.ts';

export interface WorkspaceSidebarProps extends PierSessionSidebarProps {
  view: string;
  onChangeView(view: string): void;
}

export function Sidebar({
  view,
  onChangeView,
  searchCommands,
  onOpenCommandBar,
  handleSearchShortcut,
  ...props
}: WorkspaceSidebarProps) {
  const cache = useQueryClient();
  const { locale } = useLocale();
  const { secondaryPluginViews } = useWorkspaceViewPartition(view);
  const paletteCommands = usePaletteCommands(secondaryPluginViews, onChangeView);
  const containerRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef(props.selectedSessionId);
  selectedRef.current = props.selectedSessionId;
  const onSelectRef = useRef(props.onSelectSession);
  onSelectRef.current = props.onSelectSession;

  useEffect(() => {
    const el = containerRef.current;
    const readableClient = props.client as unknown as {
      read?: (
        id: string,
        options?: { signal?: AbortSignal; recentTurns?: number; toolBodies?: 'on-demand' },
      ) => Promise<unknown>;
    };
    const readDetail = readableClient.read?.bind(readableClient);
    if (!el || !readDetail) return;
    const scheduler = new SessionPrefetchScheduler({
      cache,
      getQueryOptions: (sessionId) => ({
        queryKey: pierKeys.detail(sessionId, historyLimits.recentTurns, 'on-demand'),
        queryFn: ({ signal }) =>
          readDetail(sessionId, {
            signal,
            recentTurns: historyLimits.recentTurns,
            toolBodies: 'on-demand',
          }),
      }),
      isPrimaryLoading: () => {
        const activeId = selectedRef.current;
        if (!activeId) return false;
        const state = cache.getQueryState(
          pierKeys.detail(activeId, historyLimits.recentTurns, 'on-demand'),
        );
        return state?.fetchStatus === 'fetching' && state.status === 'pending';
      },
    });

    const extractSessionId = (target: EventTarget | null): string | undefined => {
      if (!(target instanceof Element)) return undefined;
      const row = target.closest<HTMLElement>('[data-session-id]');
      return row?.dataset.sessionId || undefined;
    };

    const onHoverOrFocus = (event: Event) => {
      if (event instanceof PointerEvent && event.pointerType === 'touch') return;
      const sid = extractSessionId(event.target);
      if (sid) scheduler.schedule(sid, selectedRef.current);
    };

    const onPointerLeave = () => scheduler.cancelPending();

    const onPointerDown = (event: PointerEvent) => {
      if (
        event.pointerType !== 'mouse' ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches)
      ) {
        return;
      }
      if (!(event.target instanceof Element)) return;
      // Ignore action buttons / inputs inside the session row (rename, archive, menu, etc.).
      const interactive = event.target.closest('button, a, input, [role="menuitem"]');
      const row = event.target.closest<HTMLElement>('[data-session-id]');
      if (
        !row ||
        (interactive && interactive !== row && !interactive.hasAttribute('data-session-id'))
      ) {
        return;
      }
      const sid = row.dataset.sessionId;
      if (sid && sid !== selectedRef.current) {
        scheduler.cancelInFlight();
        onSelectRef.current(sid);
      }
    };

    el.addEventListener('pointerover', onHoverOrFocus);
    el.addEventListener('focusin', onHoverOrFocus);
    el.addEventListener('pointerleave', onPointerLeave);
    el.addEventListener('pointerdown', onPointerDown);
    return () => {
      el.removeEventListener('pointerover', onHoverOrFocus);
      el.removeEventListener('focusin', onHoverOrFocus);
      el.removeEventListener('pointerleave', onPointerLeave);
      el.removeEventListener('pointerdown', onPointerDown);
      scheduler.dispose();
    };
  }, [cache, props.client]);

  return (
    <div ref={containerRef} style={{ display: 'contents' }}>
      <PierSessionSidebar
        {...props}
        className="sidebar"
        locale={locale}
        resizable
        showPluginOverlays={false}
        searchCommands={searchCommands ?? paletteCommands}
        onOpenCommandBar={onOpenCommandBar}
        handleSearchShortcut={handleSearchShortcut ?? false}
        onSelectContentMatch={
          props.onSelectContentMatch ??
          ((sessionId, messageId) => {
            requestSessionMessageJump(sessionId, messageId);
            props.onSelectSession(sessionId);
          })
        }
        onRenameSession={async (id, title) => {
          try {
            await props.client.renameSession(id, title);
          } catch (error) {
            throw new Error(problem(error), { cause: error });
          }
          await Promise.all([
            cache.invalidateQueries({ queryKey: pierKeys.catalog }),
            cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
          ]);
        }}
        onArchiveSession={
          props.client.setSessionArchived
            ? async (id, archived) => {
                try {
                  await props.client.setSessionArchived!(id, archived);
                } catch (error) {
                  throw new Error(problem(error), { cause: error });
                }
                await Promise.all([
                  cache.invalidateQueries({ queryKey: pierKeys.catalog }),
                  cache.invalidateQueries({ queryKey: pierKeys.session(id) }),
                ]);
              }
            : undefined
        }
      />
    </div>
  );
}
