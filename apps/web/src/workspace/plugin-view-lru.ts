export const PLUGIN_VIEW_LRU_CAPACITY = 3;

export interface PluginViewLruState {
  /** Stable slot render order — existing keys keep their exact DOM index to avoid reparenting. */
  readonly slots: readonly string[];
  /** Access recency order — index 0 is least recently used, last element is most recently used. */
  readonly recency: readonly string[];
}

export const EMPTY_PLUGIN_VIEW_LRU: PluginViewLruState = Object.freeze({
  slots: [],
  recency: [],
});

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Updates the bounded LRU keep-alive cache for plugin workspace views.
 *
 * - Prunes keys whose plugins/views are no longer registered.
 * - Promotes `activeKey` to MRU without reordering existing DOM slots.
 * - Evicts the least-recently-used non-active view once `capacity` is exceeded.
 * - Preserves all cached entries while `activeKey` is `undefined` (e.g. when viewing Console).
 */
export function touchPluginViewLru(
  state: PluginViewLruState,
  activeKey: string | undefined,
  availableKeys: ReadonlySet<string>,
  capacity = PLUGIN_VIEW_LRU_CAPACITY,
): PluginViewLruState {
  const maxEntries = Math.max(1, Math.trunc(capacity));
  let slots = state.slots.filter((key) => availableKeys.has(key));
  let recency = state.recency.filter((key) => availableKeys.has(key));

  if (activeKey && availableKeys.has(activeKey)) {
    recency = [...recency.filter((key) => key !== activeKey), activeKey];
    if (!slots.includes(activeKey)) {
      slots = [...slots, activeKey];
    }
    while (recency.length > maxEntries) {
      const evictIndex = recency.findIndex((key) => key !== activeKey);
      if (evictIndex < 0) break;
      const [evicted] = recency.splice(evictIndex, 1);
      slots = slots.filter((key) => key !== evicted);
    }
  } else if (recency.length > maxEntries) {
    const evicted = new Set(recency.slice(0, recency.length - maxEntries));
    recency = recency.slice(recency.length - maxEntries);
    slots = slots.filter((key) => !evicted.has(key));
  }

  if (sameStringArray(state.slots, slots) && sameStringArray(state.recency, recency)) {
    return state;
  }
  return { slots, recency };
}
