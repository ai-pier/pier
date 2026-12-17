import { createRoot } from 'react-dom/client';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { SyncPanel } from './SyncPanel.tsx';

export function register(host: PierWebPluginHost) {
  return host.registerSlot('settings.plugin', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier sync plugin render failed'),
    });
    const render = (ctx: { isEn: boolean }) => {
      root.render(<SyncPanel host={host} isEn={ctx.isEn} />);
    };
    render(initialCtx);
    return {
      update(nextCtx) {
        render(nextCtx);
      },
      dispose() {
        queueMicrotask(() => root.unmount());
      },
    };
  });
}
