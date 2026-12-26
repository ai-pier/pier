import { createRoot } from 'react-dom/client';
import type { PierWebPluginHost, PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import { EvalWorkbench } from './EvalWorkbench.tsx';

export function register(host: PierWebPluginHost) {
  const unregisterView = host.registerWorkspaceView({
    id: 'model-eval',
    title: { zh: '模型评测', en: 'Model Eval' },
    description: {
      zh: '主控 15 场景与 W1-W4 代码沙箱模型评测工作台',
      en: '15-scenario coordinator & W1-W4 worker model evaluation workbench',
    },
    icon: 'barChart',
    order: 45,
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier eval workbench render failed'),
      });
      let currentCtx: PierWorkspaceViewContext = initialCtx;
      let workspaceRevision = 0;

      const render = () => {
        root.render(
          <EvalWorkbench
            client={currentCtx.client}
            locale={currentCtx.locale}
            theme={currentCtx.theme}
            workspaceRevision={workspaceRevision}
          />,
        );
      };

      const unsubscribe = host.subscribe(() => {
        workspaceRevision += 1;
        render();
      });

      render();

      return {
        update(nextCtx) {
          currentCtx = nextCtx;
          render();
        },
        dispose() {
          unsubscribe();
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  const unregisterCommand = host.registerCommand({
    id: 'open-model-eval',
    title: 'Model Eval / 模型评测工作台',
    subtitle: 'Benchmark coordinator & worker models and generate dispatchProfiles',
    group: 'Plugins',
    run: () => host.openWorkspaceView('model-eval'),
  });

  return () => {
    unregisterCommand();
    unregisterView();
  };
}
