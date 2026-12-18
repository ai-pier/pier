import { useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  BubblePresentation,
  PierWebPluginHost,
  PierWebSlot,
  PierWebSlotContexts,
} from '@ai-pier/core/plugin';
import { intakePrompt, legacyIntakePrompts } from '../intake.ts';
import { matterMentionRanks } from '../../../matter-mentions.ts';
import { extractCreationPayload, isOpenDelegation, isUrgentDelegation } from './api.ts';
import { ComposerIntakeDock } from './ComposerIntakeDock.tsx';
import { HomeAttentionSlot, HomeContextPillSlot } from './HomeSlots.tsx';
import { MatterDrawer } from './MatterDrawer.tsx';
import { SessionHeaderActions } from './SessionHeaderActions.tsx';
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

const allIntakePrompts = [intakePrompt, ...legacyIntakePrompts];

const standaloneWakeupRe =
  /^\s*<pier-intake-wakeup\s+kind="(coordinator|delegated|dismiss|continue)">(?:(?!<\/pier-intake-wakeup>)[\s\S])*<\/pier-intake-wakeup>(?:\s*<pier-matter>((?:(?!<\/pier-matter>)[\s\S])*)<\/pier-matter>)?\s*$/;

function stripMatterBlocks(raw: string, store: MattersWebStore): BubblePresentation {
  const pills: NonNullable<BubblePresentation['pills']> = [];
  const matchedIntake = allIntakePrompts.find((prompt) => raw.endsWith(prompt));
  let text = matchedIntake ? raw.slice(0, -matchedIntake.length) : raw;

  const standaloneWakeup = text.match(standaloneWakeupRe);
  if (standaloneWakeup) {
    const wakeupKind = standaloneWakeup[1];
    const matterBody = standaloneWakeup[2];
    if (matterBody) {
      const matterId = matterBody.match(/matter=([^\s|]+)/)?.[1];
      const supervisor = matterBody.match(/supervisor=([^\s|]+)/)?.[1];
      const matterTitle = matterId ? store.getMatter(matterId)?.title : undefined;
      const roleLabel =
        wakeupKind === 'delegated' || supervisor ? '已确认归组 · 托管执行' : '已确认归组 · 主控';
      pills.push({
        label: matterTitle ? `${roleLabel} · ${matterTitle}` : roleLabel,
        tone: 'neutral',
      });
    } else {
      const label =
        wakeupKind === 'delegated'
          ? '已确认归组 · 托管执行'
          : wakeupKind === 'coordinator'
            ? '已确认归组 · 主控'
            : wakeupKind === 'continue'
              ? '已确认继续'
              : '已忽略归组';
      pills.push({ label, tone: 'neutral' });
    }
    return { text: '', pills };
  }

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
      const snap = store.getSnapshot();
      const seeded = extractCreationPayload(pluginData);
      const currentBinding = excludeSessionId ? store.getBinding(excludeSessionId) : undefined;
      return matterMentionRanks({
        matters: new Map(snap.matters.filter((m) => m.status === 'active').map((m) => [m.id, m])),
        bindings: snap.bindings,
        delegated: new Map(
          snap.delegations.filter(isOpenDelegation).map((d) => [d.childSessionId, d.matterId]),
        ),
        currentId: seeded?.matterId ?? currentBinding?.matterId,
        excludeSessionId,
        isEn,
      });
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
  slot('session.header.actions', (ctx) => <SessionHeaderActions store={store} context={ctx} />);
  slot('thread.top', (ctx) => <ThreadTopSlot store={store} context={ctx} />);
  slot('composer.top', (ctx) => <ComposerIntakeDock store={store} context={ctx} />);
  slot('settings.plugin', (ctx) => <PluginSettingsSlot store={store} isEn={ctx.isEn} />);
  slot('overlay', () => <OverlayHost store={store} />);

  return () => {
    for (const off of cleanups) off();
    store.dispose();
  };
}
