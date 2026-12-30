import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { historyLimits, type Detail, type Session } from '@ai-pier/core';
import { createPierLifecycle } from '@ai-pier/sdk/lifecycle';
import {
  SessionPrefetchScheduler,
  createLifecyclePrefetchTarget,
  useCancelStaleSessionQueries,
  useDeferredSecondaryReady,
} from '../src/session-switch-scheduler.ts';
import type { WorkspaceLifecycle } from '../src/session-thread-pane-types.ts';

declare global {
  interface Window {
    __pierSwitchMetrics?: {
      secondaryActivations: number;
      renderedHistory: Array<{ selected: string; renderedSessionId: string; text: string }>;
    };
  }
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 0 } },
});

const lifecycle = createPierLifecycle<Detail, { sessions: Session[]; issues: [] }>(
  {
    async list({ signal }) {
      const res = await fetch('/api/sessions', { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { sessions: Session[]; issues: [] };
    },
    async read(id, { signal, recentTurns, toolBodies }) {
      const params = new URLSearchParams();
      if (recentTurns !== undefined) params.set('turns', String(recentTurns));
      if (toolBodies) params.set('toolBodies', toolBodies);
      const res = await fetch(`/api/sessions/${encodeURIComponent(id)}?${params}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as Detail;
    },
  },
  queryClient,
  { scope: 'switch-bench' },
) as unknown as WorkspaceLifecycle;

window.__pierSwitchMetrics = {
  secondaryActivations: 0,
  renderedHistory: [],
};

function BenchThread({ selected }: { selected: string }) {
  const cache = useQueryClient();
  useCancelStaleSessionQueries(cache, lifecycle, selected);

  const detail = useQuery({
    ...lifecycle.detailOptions(selected, {
      recentTurns: historyLimits.recentTurns,
      toolBodies: 'on-demand',
    }),
    staleTime: 5_000,
    enabled: Boolean(selected),
  });

  const owned = detail.data && detail.data.session.id === selected ? detail.data : undefined;
  const secondaryReady = useDeferredSecondaryReady(selected, Boolean(owned));

  useEffect(() => {
    if (secondaryReady && window.__pierSwitchMetrics) {
      window.__pierSwitchMetrics.secondaryActivations += 1;
    }
  }, [secondaryReady]);

  useEffect(() => {
    if (owned && window.__pierSwitchMetrics) {
      window.__pierSwitchMetrics.renderedHistory.push({
        selected,
        renderedSessionId: owned.session.id,
        text: owned.messages[0]?.text ?? '',
      });
    }
  }, [owned, selected]);

  return (
    <main
      data-testid="active-thread"
      data-session-id={selected}
      data-rendered-session-id={owned?.session.id ?? ''}
      data-secondary-ready={secondaryReady ? 'true' : 'false'}
    >
      <h1 data-testid="thread-title">{owned?.session.title ?? 'Loading...'}</h1>
      <div data-testid="thread-messages">
        {owned ? (
          owned.messages.map((m) => (
            <p key={m.id} data-testid="thread-message" data-msg-session={owned.session.id}>
              {m.text}
            </p>
          ))
        ) : (
          <div data-testid="thread-skeleton">Loading session {selected}</div>
        )}
      </div>
    </main>
  );
}

function BenchApp() {
  const cache = useQueryClient();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selected, setSelected] = useState<string>('');
  const sidebarRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    void fetch('/api/sessions')
      .then((r) => r.json())
      .then((data: { sessions: Session[] }) => {
        setSessions(data.sessions);
        if (data.sessions[0]) setSelected(data.sessions[0].id);
      });
  }, []);

  useEffect(() => {
    const el = sidebarRef.current;
    if (!el) return;
    const scheduler = new SessionPrefetchScheduler({
      cache,
      getQueryOptions: createLifecyclePrefetchTarget(lifecycle),
      debounceMs: 30,
      staleTimeMs: 30_000,
    });
    const onHover = (e: Event) => {
      const target =
        e.target instanceof Element ? e.target.closest<HTMLElement>('[data-session-id]') : null;
      const sid = target?.dataset.sessionId;
      if (sid) scheduler.schedule(sid, selectedRef.current);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target =
        e.target instanceof Element ? e.target.closest<HTMLElement>('[data-session-id]') : null;
      const sid = target?.dataset.sessionId;
      if (sid && sid !== selectedRef.current) {
        scheduler.cancelPending();
        setSelected(sid);
      }
    };
    el.addEventListener('pointerover', onHover);
    el.addEventListener('focusin', onHover);
    el.addEventListener('pointerdown', onPointerDown);
    return () => {
      el.removeEventListener('pointerover', onHover);
      el.removeEventListener('focusin', onHover);
      el.removeEventListener('pointerdown', onPointerDown);
      scheduler.dispose();
    };
  }, [cache]);

  return (
    <div style={{ display: 'flex', height: '100vh', fontFamily: 'sans-serif' }}>
      <aside
        ref={sidebarRef}
        data-testid="sidebar"
        style={{ width: 280, overflowY: 'auto', borderRight: '1px solid #ddd' }}
      >
        {sessions.map((s) => (
          <button
            key={s.id}
            type="button"
            data-session-id={s.id}
            aria-current={selected === s.id ? 'true' : undefined}
            onClick={() => setSelected(s.id)}
            style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 10px' }}
          >
            {s.title}
          </button>
        ))}
      </aside>
      <div style={{ flex: 1, padding: 16 }}>
        <BenchThread selected={selected} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <BenchApp />
  </QueryClientProvider>,
);
