import { createRoot } from 'react-dom/client';
import type { PierSidePaneContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import { ScreenPane } from './ScreenPane.tsx';

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

function resolveScreenWsUrl(ticket: string): string {
  const qs = `ticket=${encodeURIComponent(ticket)}`;
  try {
    const httpUrl = new URL(`../ws?${qs}`, import.meta.url);
    httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    return httpUrl.href;
  } catch {
    const proto =
      typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = typeof window !== 'undefined' ? window.location.host : '127.0.0.1';
    return `${proto}//${host}/api/plugins/screen/ws?${qs}`;
  }
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();
  const isEn = initialLocale === 'en';

  const offCommand = host.registerCommand({
    id: 'open-screen-viewer',
    title: isEn ? 'Open Remote Screen (VNC)' : '打开远程屏幕 (VNC)',
    subtitle: isEn
      ? 'Observe or control loopback VNC desktops across devices and capture to Composer'
      : '跨设备观摩或交互控制环回 VNC 桌面，并支持截屏回传草稿',
    shortcut: 'Alt+Shift+V',
    group: isEn ? 'Screen' : '远程屏幕',
    when: () => Boolean(host.getState().selectedSessionId),
    run: () => {
      host.openSidePaneTab('screen');
    },
  });

  const offTab = host.registerSidePaneTab({
    id: 'screen',
    title: isEn ? 'Screen' : '屏幕',
    icon: 'preview',
    order: 28,
    keepMounted: true,
    isVisible(ctx) {
      return Boolean(ctx.sessionId);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier screen plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(<ScreenPane ctx={nextCtx} wsUrlFor={resolveScreenWsUrl} />);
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

  return () => {
    offTab();
    offCommand();
  };
}
