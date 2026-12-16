import { createRoot } from 'react-dom/client';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import { NotifySettingsPanel } from './SettingsPanel.tsx';
import { createThreadPresenceSlot } from './presence-slot.ts';

function getOrCreateTabId(): string {
  try {
    const key = 'pier_notify_tab_id';
    const existing = window.sessionStorage.getItem(key);
    if (existing) return existing;
    const created =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.sessionStorage.setItem(key, created);
    return created;
  } catch {
    return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function register(host: PierWebPluginHost) {
  const tabId = getOrCreateTabId();

  // 1. Settings panel (`settings.plugin`) for personal notification channels & rules.
  const unregisterSettings = host.registerSlot('settings.plugin', (container, initialCtx) => {
    const root = createRoot(container, {
      onUncaughtError: () => console.error('Pier notify settings render failed'),
    });
    const render = (ctx: PierWebSlotContexts['settings.plugin']) => {
      root.render(<NotifySettingsPanel host={host} isEn={ctx.isEn} />);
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

  // 2. Invisible in-view presence heartbeat (`thread.top`) with unique per-mount instance IDs.
  const mountPresence = createThreadPresenceSlot(host, tabId);
  const unregisterPresence = host.registerSlot('thread.top', (container, initialCtx) => {
    const handle = mountPresence(container, initialCtx);
    return {
      update(nextCtx) {
        handle.update(nextCtx);
      },
      dispose() {
        handle.dispose();
      },
    };
  });

  return () => {
    unregisterSettings();
    unregisterPresence();
  };
}
