import { useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  BubblePresentation,
  MentionRank,
  PierWebPluginHost,
  PierWebSlot,
  PierWebSlotContexts,
} from '@ai-pier/core/plugin';
import { intakePrompt } from '../intake.ts';
import { extractCreationPayload, isUrgentDelegation } from './api.ts';
import { HomeAttentionSlot, HomeContextPillSlot } from './HomeSlots.tsx';
import { MatterDrawer } from './MatterDrawer.tsx';
import { PluginSettingsSlot } from './SettingsPanel.tsx';
import { buildSessionMenuItems, SidebarMattersSlot } from './SidebarTree.tsx';
import { MattersWebStore } from './store.ts';
import { ThreadTopSlot } from './ThreadBanner.tsx';

function mountReact<C>(container: HTMLElement, render: (ctx: C) => ReactNode, initial: C) {
  const root = createRoot(container);
  let disposed = false;
  root.render(render(initial));
  return {
    update(next: C) {
      if (!disposed) root.render(render(next));
    },
    dispose() {
      disposed = true;
      queueMicrotask(() => root.unmount());
    },
  };
}

function stripMatterBlocks(raw: string, store: MattersWebStore): BubblePresentation {
  const pills: NonNullable<BubblePresentation['pills']> = [];
  let text = raw.endsWith(intakePrompt) ? raw.slice(0, -intakePrompt.length) : raw;

  const eventMatch = text.match(/<pier-matter-events>[\s\S]*?<\/pier-matter-events>/);
  if (eventMatch) {
    text = text.replace(eventMatch[0], '').trim();
    pills.push({ label: '验收回调', tone: 'neutral' });
  }

  const matterMatch = text.match(/<pier-matter>([\s\S]*?)<\/pier-matter>/);
  if (matterMatch) {
    text = text.replace(matterMatch[0], '').trim();
    const body = matterMatch[1];
    const matterId = body.match(/matter=([^\s|]+)/)?.[1];
    const role = body.match(/role=([^\s|]+)/)?.[1];
    const supervisor = body.match(/supervisor=([^\s|]+)/)?.[1];
    const matterTitle = matterId ? store.getMatter(matterId)?.title : undefined;
    const roleLabel = role === 'coordinator' ? '主控' : supervisor ? '托管执行' : '事项协作';
    pills.push({
      label: matterTitle ? `${matterTitle} · ${roleLabel}` : roleLabel,
      tone: 'neutral',
    });
  }

  return { text, ...(pills.length > 0 && { pills }) };
}

function OverlayHost({ store }: { store: MattersWebStore }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const isEn = typeof document !== 'undefined' && document.documentElement.lang.startsWith('en');
  return (
    <>
      <MatterDrawer store={store} isEn={isEn} />
      {snap.error && (
        <div className="mn-toast" role="alert" data-testid="mn-toast-error">
          <span>{snap.error}</span>
          <button type="button" onClick={() => store.clearError()}>
            ×
          </button>
        </div>
      )}
    </>
  );
}

export function register(host: PierWebPluginHost) {
  const store = new MattersWebStore(host);
  const cleanups: Array<() => void> = [];

  cleanups.push(host.registerBubbleTransformer((text) => stripMatterBlocks(text, store)));

  cleanups.push(
    host.registerMentionRanker(({ pluginData, excludeSessionId, isEn }) => {
      const ranks = new Map<string, MentionRank>();
      const snap = store.getSnapshot();
      const seeded = extractCreationPayload(pluginData);
      const currentBinding = excludeSessionId ? store.getBinding(excludeSessionId) : undefined;
      const focusMatterId = seeded?.matterId ?? currentBinding?.matterId;
      if (!focusMatterId) return ranks;

      const matter = store.getMatter(focusMatterId);
      for (const b of snap.bindings) {
        if (b.matterId !== focusMatterId || b.sessionId === excludeSessionId) continue;
        const roleTag =
          b.role === 'coordinator'
            ? isEn
              ? 'Lead'
              : '主控'
            : store.getOpenDelegationForChild(b.sessionId)
              ? isEn
                ? 'Delegated'
                : '托管中'
              : isEn
                ? 'Filed'
                : '仅归类';
        ranks.set(b.sessionId, {
          score: b.role === 'coordinator' ? 300 : 200,
          label: matter ? `${matter.title} · ${roleTag}` : roleTag,
          search: matter?.title,
          highlight: true,
        });
      }
      return ranks;
    }),
  );

  cleanups.push(
    host.registerSidebarPartitioner((allSessions) => {
      const snap = store.getSnapshot();
      const activeMatterIds = new Set(
        snap.matters.filter((m) => m.status === 'active').map((m) => m.id),
      );
      const hiddenSessionIds: string[] = [];
      const attentionSessionIds: string[] = [];
      const searchLabels = new Map<string, string>();
      const sessionIds = new Set(allSessions.map((s) => s.id));

      for (const b of snap.bindings) {
        if (!sessionIds.has(b.sessionId)) continue;
        if (activeMatterIds.has(b.matterId)) {
          hiddenSessionIds.push(b.sessionId);
          const matter = store.getMatter(b.matterId);
          const del = store.getDelegationForChild(b.sessionId, b.matterId);
          const roleWord =
            b.role === 'coordinator' ? '主控 lead' : del ? '托管 delegated' : '仅归类 filed';
          searchLabels.set(b.sessionId, `${matter?.title ?? ''} ${roleWord}`.trim());
        }
      }
      for (const d of snap.delegations) {
        if (sessionIds.has(d.childSessionId) && isUrgentDelegation(d)) {
          attentionSessionIds.push(d.childSessionId);
        }
      }

      return {
        hiddenSessionIds,
        attentionSessionIds,
        searchLabels,
        hasGroups: activeMatterIds.size > 0,
      };
    }),
  );

  cleanups.push(
    host.registerSidebarSessionMenuProvider((session, { isEn }) =>
      buildSessionMenuItems({ store, session, isEn }),
    ),
  );

  function slot<K extends PierWebSlot>(
    name: K,
    render: (ctx: PierWebSlotContexts[K]) => ReactNode,
  ) {
    cleanups.push(host.registerSlot(name, (el, ctx) => mountReact(el, render, ctx)));
  }

  slot('home.attention', (ctx) => <HomeAttentionSlot store={store} context={ctx} />);
  slot('home.context-pills', (ctx) => <HomeContextPillSlot store={store} context={ctx} />);
  slot('sidebar.top', (ctx) => <SidebarMattersSlot store={store} context={ctx} />);
  slot('thread.top', (ctx) => <ThreadTopSlot store={store} context={ctx} />);
  slot('settings.plugin', (ctx) => <PluginSettingsSlot store={store} isEn={ctx.isEn} />);
  slot('overlay', () => <OverlayHost store={store} />);

  return () => {
    for (const off of cleanups) off();
    store.dispose();
  };
}
