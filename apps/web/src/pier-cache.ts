import { createContext, useContext } from 'react';
import { pierQueryKeys } from '@ai-pier/sdk/lifecycle';

// Each credential has its own QueryClient. The namespace never includes a credential.
export const pierCacheScope = 'workspace';
export const pierKeys = pierQueryKeys(pierCacheScope);
export type PierKeys = ReturnType<typeof pierQueryKeys>;

/** Active query-key namespace for the mounted QueryClient (workspace or scoped share page). */
export const PierKeysContext = createContext<PierKeys>(pierKeys);

export function usePierKeys(): PierKeys {
  return useContext(PierKeysContext);
}
