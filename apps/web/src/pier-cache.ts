import { pierQueryKeys } from '@ai-pier/sdk/lifecycle';

// Each credential has its own QueryClient. The namespace never includes a credential.
export const pierCacheScope = 'workspace';
export const pierKeys = pierQueryKeys(pierCacheScope);
