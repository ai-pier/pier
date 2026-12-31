import type { DaemonInputBindingStore } from './types.ts';

const bindingsByOwner = new WeakMap<object, DaemonInputBindingStore>();

/**
 * Associate a persistent `DaemonInputBindingStore` with a journal instance and its
 * shared `sessionCredentials` handle so async journal wrappers preserve the same owner
 * without requiring cross-shard changes to storage wrapper files.
 */
export function registerJournalInputBindings(
  journal: object,
  sessionCredentials: object | undefined,
  store: DaemonInputBindingStore,
): void {
  bindingsByOwner.set(journal, store);
  if (sessionCredentials) {
    bindingsByOwner.set(sessionCredentials, store);
  }
}

export function resolveJournalInputBindings(journal: unknown): DaemonInputBindingStore | undefined {
  if (!journal || typeof journal !== 'object') return undefined;
  const candidate = journal as {
    inputBindings?: DaemonInputBindingStore;
    sessionCredentials?: object;
  };
  if (candidate.inputBindings) return candidate.inputBindings;
  const direct = bindingsByOwner.get(journal);
  if (direct) return direct;
  if (candidate.sessionCredentials && typeof candidate.sessionCredentials === 'object') {
    return bindingsByOwner.get(candidate.sessionCredentials);
  }
  return undefined;
}
