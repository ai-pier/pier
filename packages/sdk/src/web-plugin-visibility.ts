import type { HostSessionMountHandle, HostSessionMountOptions } from '@ai-pier/core/plugin';
import type { PluginScope } from './web-plugin-scope.ts';

export interface PluginViewVisibilityTracker {
  getActiveView(): string | undefined;
  isPluginVisible(pluginId: string): boolean;
  setActiveView(viewKey: string | undefined): void;
  reconcile(): void;
  subscribe(pluginId: string, listener: (visible: boolean) => void): () => void;
  clearPlugin(pluginId: string): void;
  clear(): void;
}

/**
 * Tracks active workspace view ownership and emits deduplicated boolean visibility
 * transitions to plugins subscribed via `host.onViewVisibilityChange(...)`.
 */
export function createPluginViewVisibilityTracker(
  resolveOwnerPluginId: (viewKey: string) => string | undefined,
  initialActiveView?: string,
): PluginViewVisibilityTracker {
  let activeView = initialActiveView?.trim() || undefined;
  const listenersByPlugin = new Map<string, Set<(visible: boolean) => void>>();
  const lastStateByPlugin = new Map<string, boolean>();

  function isPluginVisible(pluginId: string): boolean {
    if (!activeView) return false;
    return resolveOwnerPluginId(activeView) === pluginId;
  }

  function reconcile() {
    for (const [pluginId, listeners] of listenersByPlugin) {
      const next = isPluginVisible(pluginId);
      const prev = lastStateByPlugin.get(pluginId);
      if (prev === next) continue;
      lastStateByPlugin.set(pluginId, next);
      for (const listener of [...listeners]) {
        listener(next);
      }
    }
  }

  return {
    getActiveView: () => activeView,
    isPluginVisible,
    setActiveView(viewKey) {
      const normalized = viewKey?.trim() || undefined;
      if (normalized === activeView) return;
      activeView = normalized;
      reconcile();
    },
    reconcile,
    subscribe(pluginId, listener) {
      let bucket = listenersByPlugin.get(pluginId);
      if (!bucket) {
        bucket = new Set();
        listenersByPlugin.set(pluginId, bucket);
        lastStateByPlugin.set(pluginId, isPluginVisible(pluginId));
      }
      bucket.add(listener);
      return () => {
        const current = listenersByPlugin.get(pluginId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          listenersByPlugin.delete(pluginId);
          lastStateByPlugin.delete(pluginId);
        }
      };
    },
    clearPlugin(pluginId) {
      listenersByPlugin.delete(pluginId);
      lastStateByPlugin.delete(pluginId);
    },
    clear() {
      listenersByPlugin.clear();
      lastStateByPlugin.clear();
      activeView = undefined;
    },
  };
}

/**
 * Wraps a host-provided `mountHostSession` callback with plugin scope ownership,
 * callback error isolation, and idempotent disposal.
 */
export function createScopedHostSessionMount(
  scope: PluginScope,
  pluginId: string,
  mountImpl: (
    options: HostSessionMountOptions,
    context?: { pluginId: string },
  ) => HostSessionMountHandle,
): (options: HostSessionMountOptions) => HostSessionMountHandle {
  return (options: HostSessionMountOptions): HostSessionMountHandle => {
    scope.assertActive();
    const raw = mountImpl(options, { pluginId });
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      raw.dispose();
    };
    const release = scope.own(dispose);
    return {
      update(next) {
        if (disposed || !scope.active()) return;
        raw.update(next);
      },
      scrollToBottom(behavior) {
        if (disposed || !scope.active()) return;
        raw.scrollToBottom(behavior);
      },
      scrollToMessage(messageId, options) {
        if (disposed || !scope.active()) return false;
        return raw.scrollToMessage?.(messageId, options) ?? false;
      },
      onTranscriptScroll(listener) {
        if (disposed || !scope.active()) return () => {};
        return raw.onTranscriptScroll((metrics) => {
          if (disposed || !scope.active()) return;
          scope.guard('onTranscriptScroll', () => listener(metrics));
        });
      },
      focusComposer() {
        if (disposed || !scope.active()) return;
        raw.focusComposer();
      },
      dispose: release,
    };
  };
}
