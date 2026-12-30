import type { PierWebPluginHost, PierWorkspaceViewContext } from '@ai-pier/core/plugin';

/**
 * Lightweight WorkspaceView shell for Part 1 (backend & packaging verification).
 * Part 2 Web implementation replaces this with the full 65/35 desktop + 390px mobile UI.
 */
export function register(host: PierWebPluginHost): () => void {
  return host.registerWorkspaceView({
    id: 'captain',
    title: { zh: '船长', en: 'Captain' },
    description: {
      zh: '单入口船长对话与外置待拍板态势栏',
      en: 'Single-entry Captain conversation and externalized decision inbox',
    },
    icon: 'compass',
    order: 15,
    placement: 'primary',
    mount(container: HTMLElement, ctx: PierWorkspaceViewContext) {
      const root = document.createElement('div');
      root.className = 'pier-captain-placeholder';
      root.dataset.testid = 'captain-view-root';
      root.textContent = ctx.isEn ? 'Captain Mode' : '船长模式';
      container.replaceChildren(root);
      return () => {
        container.replaceChildren();
      };
    },
  });
}

export default register;
