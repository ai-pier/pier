import { createRoot } from 'react-dom/client';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { ComposerBanner } from './ComposerBanner.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';

export function register(host: PierWebPluginHost) {
  const disposeComposer = host.registerSlot('composer.top', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier succession composer banner render failed'),
    });
    let ctx: PierWebSlotContexts['composer.top'] = initialCtx;
    let catalogRevision = host.getState().catalogRevision;

    const render = () => {
      root.render(
        <ComposerBanner
          host={host}
          sessionId={ctx.session.id}
          isEn={ctx.isEn}
          catalogRevision={catalogRevision}
        />,
      );
    };

    const unsub = host.subscribe(() => {
      const nextRev = host.getState().catalogRevision;
      if (nextRev !== catalogRevision) {
        catalogRevision = nextRev;
        render();
      }
    });

    render();

    return {
      update(nextCtx) {
        ctx = nextCtx;
        render();
      },
      dispose() {
        unsub();
        queueMicrotask(() => root.unmount());
      },
    };
  });

  const disposeSettings = host.registerSlot('settings.plugin', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier succession settings render failed'),
    });
    let ctx: PierWebSlotContexts['settings.plugin'] = initialCtx;

    const render = () => {
      root.render(<SettingsPanel host={host} isEn={ctx.isEn} />);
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
    disposeComposer();
    disposeSettings();
  };
}
