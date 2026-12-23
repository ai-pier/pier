import type { ExtensionProviderDefinition } from '@ai-pier/core/runtime';

const controlCharPattern = /[\x00-\x1f\x7f]/;

/**
 * Extracts a valid non-empty API key from an extension's resolved credentials object.
 * Returns `undefined` for missing, blank, non-string, or control-character-bearing values.
 */
export function extractValidExtensionApiKey(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = (value as { apiKey?: unknown }).apiKey;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || controlCharPattern.test(trimmed)) return undefined;
  return trimmed;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Synchronous single source of truth for checking whether an extension provider
 * currently resolves valid non-empty credentials.
 * Fail-closed: returns `false` if `resolveCredentials` is absent, throws, returns
 * empty/invalid credentials, or returns an unresolved Promise (async callers should
 * use `hasResolvedExtensionCredentialsAsync`). Never logs or exposes credential values.
 */
export function hasResolvedExtensionCredentials(definition: ExtensionProviderDefinition): boolean {
  if (typeof definition.resolveCredentials !== 'function') return false;
  try {
    const resolved = definition.resolveCredentials();
    if (isPromiseLike(resolved)) {
      resolved.then(undefined, () => {});
      return false;
    }
    return Boolean(extractValidExtensionApiKey(resolved));
  } catch {
    return false;
  }
}

/**
 * Asynchronous single source of truth for checking whether an extension provider
 * currently resolves valid non-empty credentials (supports both sync and async resolvers).
 * Fail-closed: returns `false` on missing, empty, invalid, thrown, or rejected results.
 * Never logs or exposes credential values.
 */
export async function hasResolvedExtensionCredentialsAsync(
  definition: ExtensionProviderDefinition,
): Promise<boolean> {
  if (typeof definition.resolveCredentials !== 'function') return false;
  try {
    const resolved = await definition.resolveCredentials();
    return Boolean(extractValidExtensionApiKey(resolved));
  } catch {
    return false;
  }
}
