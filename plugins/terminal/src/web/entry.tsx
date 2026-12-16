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

function resolveWebSocketUrl(ticket: string, wsPath?: string): string {
  let url: URL;
  try {
    url = new URL('../ws', import.meta.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Non-HTTP module origin');
    }
  } catch {
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://127.0.0.1';
    url = new URL(wsPath || '/api/plugins/terminal/ws', origin);
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = '';
  url.searchParams.set('ticket', ticket);
  return url.href;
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
      return Boolean(ctx.cwd || ctx.sessionId || ctx.deviceId);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier terminal plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(<TerminalPane ctx={nextCtx} wsUrlFor={resolveWebSocketUrl} />);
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
