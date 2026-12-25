import type { PierEvent } from '@ai-pier/core';

export interface PluginEventListenerEntry {
  readonly filter: string;
  readonly listener: (event: PierEvent) => void;
}

export function matchesPluginEventFilter(filter: string, event: PierEvent): boolean {
  const normalized = filter.trim();
  if (!normalized) return false;
  if (normalized === '*') return true;
  if (event.pluginId && event.pluginId === normalized) return true;
  if (event.type === normalized) return true;
  if (!normalized.startsWith('plugin.') && event.type === `plugin.${normalized}`) return true;
  return false;
}

export function createWebPluginEventHub() {
  const eventListeners = new Set<(event: PierEvent) => void>();
  const pluginEventListeners = new Set<PluginEventListenerEntry>();

  function onEvent(listener: (event: PierEvent) => void): () => void {
    if (typeof listener !== 'function') throw new Error('Invalid event listener');
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  }

  function onPluginEvent(pluginIdOrType: string, listener: (event: PierEvent) => void): () => void {
    const filter = typeof pluginIdOrType === 'string' ? pluginIdOrType.trim() : '';
    if (!filter || typeof listener !== 'function') {
      throw new Error('Invalid plugin event subscription');
    }
    const entry: PluginEventListenerEntry = { filter, listener };
    pluginEventListeners.add(entry);
    return () => {
      pluginEventListeners.delete(entry);
    };
  }

  function emitEvent(event: PierEvent): void {
    if (!eventListeners.size) return;
    for (const listener of [...eventListeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('Pier web plugin event listener failed', event.type, error);
      }
    }
  }

  function emitPluginEvent(event: PierEvent): void {
    // Also deliver plugin events to generic onEvent subscribers so callers can observe a unified stream.
    emitEvent(event);
    if (!pluginEventListeners.size) return;
    for (const entry of [...pluginEventListeners]) {
      if (!matchesPluginEventFilter(entry.filter, event)) continue;
      try {
        entry.listener(event);
      } catch (error) {
        console.error('Pier web plugin event listener failed', entry.filter, error);
      }
    }
  }

  function clear(): void {
    eventListeners.clear();
    pluginEventListeners.clear();
  }

  return {
    onEvent,
    onPluginEvent,
    emitEvent,
    emitPluginEvent,
    clear,
  };
}
