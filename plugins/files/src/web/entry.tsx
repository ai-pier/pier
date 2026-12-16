import { createRoot } from 'react-dom/client';
import type { PierSidePaneContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import { FilesPane } from './FilesPane.tsx';

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();

  const disposeTab = host.registerSidePaneTab({
    id: 'files',
    title: initialLocale === 'en' ? 'Files' : '文件',
    icon: 'file',
    order: 15,
    keepMounted: true,
    isVisible(ctx) {
      return Boolean(ctx.sessionId || ctx.cwd);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier files plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(<FilesPane ctx={nextCtx} />);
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

  const disposeCommand = host.registerCommand({
    id: 'open-files',
    title: initialLocale === 'en' ? 'Open Workspace Files' : '打开工作区文件浏览器',
    subtitle:
      initialLocale === 'en'
        ? 'Browse, quote, and edit session files in the right workbench'
        : '在右侧工作台浏览、引用与编辑当前会话工作区文件',
    group: initialLocale === 'en' ? 'Workbench' : '工作台',
    when: () => Boolean(host.getState().selectedSessionId),
    run: () => {
      host.openSidePaneTab('files');
    },
  });

  return () => {
    disposeCommand();
    disposeTab();
  };
}
