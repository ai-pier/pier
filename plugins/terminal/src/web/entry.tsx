import { createRoot } from 'react-dom/client';
import type { PierSidePaneContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import { TerminalPane } from './TerminalPane.tsx';

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

function resolveStreamUrl(termId: string): string {
  const path = '../sessions/' + encodeURIComponent(termId) + '/stream';
  try {
    return new URL(path, import.meta.url).href;
  } catch {
    return '/api/plugins/terminal/sessions/' + encodeURIComponent(termId) + '/stream';
  }
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();

  return host.registerSidePaneTab({
    id: 'terminal',
    title: initialLocale === 'en' ? 'Terminal' : '终端',
    icon: 'terminal',
    order: 20,
    keepMounted: true,
    isVisible(ctx) {
      return Boolean(ctx.cwd || ctx.sessionId);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier terminal plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(<TerminalPane ctx={nextCtx} streamUrlFor={resolveStreamUrl} />);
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
    },
  });
}
