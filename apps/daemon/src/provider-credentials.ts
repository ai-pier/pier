import type {
  ExtensionProviderDefinition,
  ProviderExtensionCallContext,
} from '@ai-pier/core/runtime';

const controlCharPattern = /[\x00-\x1f\x7f]/;

export const DEFAULT_CREDENTIAL_RESOLVE_TIMEOUT_MS = 5_000;

/**
 * Returns `true` when an extension provider declares dynamic credential resolution
 * (`resolveCredentials`), meaning empty/missing credentials mark the channel unconfigured.
 * Extensions omitting `resolveCredentials` are unauthenticated proxies (like local keyless gateways).
 */
export function extensionRequiresCredentials(definition: ExtensionProviderDefinition): boolean {
  return typeof definition.resolveCredentials === 'function';
}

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
export function hasResolvedExtensionCredentials(
  definition: ExtensionProviderDefinition,
  ctx?: ProviderExtensionCallContext,
): boolean {
  if (typeof definition.resolveCredentials !== 'function') return false;
  try {
    const resolved = definition.resolveCredentials(ctx);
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
 * Bounded by `timeoutMs` (default 5s) so a stalled extension never blocks provider listing
 * or routing. Fail-closed on missing, empty, invalid, thrown, rejected, or timed-out results.
 * Never logs or exposes credential values.
 */
export async function hasResolvedExtensionCredentialsAsync(
  definition: ExtensionProviderDefinition,
  timeoutMs: number = DEFAULT_CREDENTIAL_RESOLVE_TIMEOUT_MS,
  ctx?: ProviderExtensionCallContext,
): Promise<boolean> {
  if (typeof definition.resolveCredentials !== 'function') return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = Promise.resolve().then(() => definition.resolveCredentials!(ctx));
    pending.then(undefined, () => {});
    const resolved = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return Boolean(extractValidExtensionApiKey(resolved));
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
