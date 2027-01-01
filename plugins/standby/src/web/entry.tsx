import { createRoot } from 'react-dom/client';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { EscapeAction } from './EscapeAction.tsx';
import { HeaderCapsule } from './HeaderCapsule.tsx';
import { QuickConfigBanner } from './QuickConfigBanner.tsx';
import { RecipeStandbyFooter } from './RecipeStandbyFooter.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import { StandbyWebStore } from './store.ts';
import { ThreadBanner } from './ThreadBanner.tsx';

export function register(host: PierWebPluginHost) {
  const store = new StandbyWebStore(host);
  store.start();

  const disposeQuickConfigBanner = host.registerSlot(
    'quick-config.banner',
    (container, initialCtx) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier standby quick-config banner render failed'),
      });
      let ctx: PierWebSlotContexts['quick-config.banner'] = initialCtx;
      const render = () => {
        root.render(<QuickConfigBanner store={store} isEn={ctx.isEn} />);
      };
      render();
      return {
        update(nextCtx) {
          ctx = nextCtx;
          render();
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  );

  const disposeRecipeFooter = host.registerSlot(
    'collaboration-recipe.footer',
    (container, initialCtx) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier standby recipe footer render failed'),
      });
      let ctx: PierWebSlotContexts['collaboration-recipe.footer'] = initialCtx;
      const render = () => {
        root.render(<RecipeStandbyFooter host={host} store={store} ctx={ctx} />);
      };
      render();
      return {
        update(nextCtx) {
          ctx = nextCtx;
          render();
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  );

  const disposeMemberBadge = host.registerSessionGroupMemberBadgeProvider?.((ctx) => {
    if (ctx.isActive) return undefined;
    const recovered = store
      .getSnapshot()
      .activeDuties.some(
        (d) =>
          d.status === 'origin_recovered' &&
          !d.dismissedReturnAt &&
          d.originSessionId === ctx.sessionId,
      );
    if (!recovered) return undefined;
    return {
      label: ctx.isEn ? 'Recovered' : '已恢复',
      tone: 'active',
    };
  });

  const disposeSettings = host.registerSlot('settings.plugin', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier standby settings render failed'),
    });
    let ctx: PierWebSlotContexts['settings.plugin'] = initialCtx;
    const render = () => {
      root.render(<SettingsPanel store={store} isEn={ctx.isEn} />);
    };
    render();
    return {
      update(nextCtx) {
        ctx = nextCtx;
        render();
      },
      dispose() {
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const disposeHeaderActions = host.registerSlot(
    'session.header.actions',
    (container, initialCtx) => {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier standby header action render failed'),
      });
      let ctx: PierWebSlotContexts['session.header.actions'] = initialCtx;
      const render = () => {
        root.render(
          <HeaderCapsule
            host={host}
            store={store}
            session={ctx.session}
            isEn={ctx.isEn}
            compact={false}
          />,
        );
      };
      render();
      return {
        update(nextCtx) {
          ctx = nextCtx;
          render();
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  );

  const disposeThreadTop = host.registerSlot('thread.top', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier standby thread banner render failed'),
    });
    let ctx: PierWebSlotContexts['thread.top'] = initialCtx;
    const render = () => {
      root.render(<ThreadBanner host={host} store={store} session={ctx.session} isEn={ctx.isEn} />);
    };
    render();
    return {
      update(nextCtx) {
        ctx = nextCtx;
        render();
      },
      dispose() {
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const disposeEscape = host.registerSlot('session-escape-actions', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier standby escape action render failed'),
    });
    let ctx: PierWebSlotContexts['session-escape-actions'] = initialCtx;
    const render = () => {
      root.render(<EscapeAction host={host} store={store} ctx={ctx} />);
    };
    render();
    return {
      update(nextCtx) {
        ctx = nextCtx;
        render();
      },
      dispose() {
        queueMicrotask(() => root.unmount());
      },
    };
  });

  return () => {
    disposeQuickConfigBanner();
    disposeRecipeFooter();
    disposeMemberBadge?.();
    disposeSettings();
    disposeHeaderActions();
    disposeThreadTop();
    disposeEscape();
    store.dispose();
  };
}
