import {
  DEFAULT_NPM_REGISTRY,
  discoverInstalledExtensions,
  resolvePackageRegistry,
} from './auto-update-discovery.ts';
import type { PendingExtensionUpdate } from './auto-update-config.ts';
import {
  assertSafeRegistryUrl,
  assertSafeRegistryUrlResolved,
  assertSafeTarballUrl,
  isBlockedMetadataOrLinkLocalHost,
  isLoopbackHost,
  isNonPublicOrReservedHost,
  TarballSecurityError,
  type LookupLike,
} from './auto-update-ssrf.ts';

export {
  DEFAULT_NPM_REGISTRY,
  resolvePackageRegistry,
  assertSafeRegistryUrl,
  assertSafeRegistryUrlResolved,
  assertSafeTarballUrl,
  isBlockedMetadataOrLinkLocalHost,
  isNonPublicOrReservedHost,
  type LookupLike,
};
export const CLI_PACKAGE_NAME = '@ai-pier/cli';
export const REGISTRY_QUERY_TIMEOUT_MS = 8_000;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly raw: string;
}

const STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Parses strict SemVer 2.0.0 stable versions (`major.minor.patch`, no leading zeros or prerelease). */
export function parseStableSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  const match = STABLE_SEMVER_RE.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: cleaned,
  };
}

export function compareStableSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;
  return 0;
}

/**
 * Determines whether `candidate` is a safe automatic upgrade from `current`:
 * - Both must be strict stable SemVer (skips prereleases and dev versions).
 * - Major version must match (blocks 0.x -> 1.0.0, 1.x -> 2.0.0, etc.).
 * - Candidate must be strictly greater than current.
 * - Candidate (and optional scoped key `pkg@version`) must not be blacklisted.
 */
export function isSafeAutoUpdateVersion(
  current: string | null | undefined,
  candidate: string | null | undefined,
  skippedVersions: readonly string[] = [],
  packageName?: string,
): boolean {
  const cur = parseStableSemver(current);
  const cand = parseStableSemver(candidate);
  if (!cur || !cand) return false;
  if (cand.major !== cur.major) return false;
  if (compareStableSemver(cand, cur) <= 0) return false;
  if (skippedVersions.includes(cand.raw)) return false;
  if (packageName && skippedVersions.includes(`${packageName}@${cand.raw}`)) return false;
  return true;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  json(): Promise<unknown>;
  body?: { cancel?(): Promise<unknown> | void } | null;
}>;

async function cancelResponseBody(
  response: Awaited<ReturnType<FetchLike>> | undefined,
): Promise<void> {
  if (!response?.body?.cancel) return;
  await Promise.resolve(response.body.cancel()).catch((error: unknown) => {
    // Expected when an underlying transport already closed/aborted the stream.
    if (error instanceof Error && error.name === 'AbortError') return;
    console.debug?.(
      '[ai-pier] auto-update tarball stream cancel ignored:',
      error instanceof Error ? error.message : String(error),
    );
  });
}

async function fetchRegistryWithSafeRedirects(input: {
  initialUrl: string;
  allowedOrigin: string;
  packageName: string;
  headers?: Record<string, string>;
  fetchImpl: FetchLike;
  shouldResolveDns: boolean;
  lookupImpl?: LookupLike;
  signal: AbortSignal;
}): Promise<Awaited<ReturnType<FetchLike>>> {
  let url = input.initialUrl;
  let response: Awaited<ReturnType<FetchLike>> | undefined;
  for (let hop = 0; hop <= 2; hop++) {
    response = await input.fetchImpl(url, {
      ...(input.headers ? { headers: input.headers } : {}),
      redirect: 'manual',
      signal: input.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await cancelResponseBody(response);
      const location = response.headers?.get?.('location');
      if (!location || hop === 2) {
        throw new Error(
          `Registry redirect rejected for ${input.packageName}: HTTP ${response.status}`,
        );
      }
      const nextUrl = new URL(location, url);
      if (input.shouldResolveDns) {
        await assertSafeRegistryUrlResolved(nextUrl.href, { lookupImpl: input.lookupImpl });
      } else {
        assertSafeRegistryUrl(nextUrl.href);
      }
      if (nextUrl.origin !== input.allowedOrigin) {
        throw new Error(
          `Registry cross-origin redirect rejected for ${input.packageName}: ${nextUrl.origin}`,
        );
      }
      url = nextUrl.href;
      continue;
    }
    return response;
  }
  throw new Error(
    `Registry redirect rejected for ${input.packageName}: HTTP ${response?.status ?? 0}`,
  );
}

async function fetchTarballWithSafeRedirects(input: {
  initialUrl: string;
  registryOrigin: string;
  registryIsLoopback: boolean;
  packageName: string;
  method: 'HEAD' | 'GET';
  headers?: Record<string, string>;
  fetchImpl: FetchLike;
  shouldResolveDns: boolean;
  lookupImpl?: LookupLike;
  signal: AbortSignal;
}): Promise<Awaited<ReturnType<FetchLike>>> {
  let url = input.initialUrl;
  let response: Awaited<ReturnType<FetchLike>> | undefined;
  for (let hop = 0; hop <= 2; hop++) {
    // Never attach Authorization/Cookie headers to tarball preflight probes.
    response = await input.fetchImpl(url, {
      method: input.method,
      ...(input.headers ? { headers: input.headers } : {}),
      redirect: 'manual',
      signal: input.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      await cancelResponseBody(response);
      const location = response.headers?.get?.('location');
      if (!location || hop === 2) {
        throw new TarballSecurityError(
          `Tarball redirect rejected for ${input.packageName}: HTTP ${response.status}`,
        );
      }
      const nextUrl = new URL(location, url);
      url = await assertSafeTarballUrl(nextUrl.href, {
        registryOrigin: input.registryOrigin,
        registryIsLoopback: input.registryIsLoopback,
        shouldResolveDns: input.shouldResolveDns,
        lookupImpl: input.lookupImpl,
        packageName: input.packageName,
      });
      continue;
    }
    return response;
  }
  throw new TarballSecurityError(
    `Tarball redirect rejected for ${input.packageName}: HTTP ${response?.status ?? 0}`,
  );
}

/**
 * Preflight a packument's `dist.tarball` URL with SSRF & redirect guards:
 * - Loopback registries enforce strict same-origin.
 * - Remote HTTPS registries permit same-origin or external HTTPS CDN targets
 *   while blocking protocol downgrades and any loopback/RFC1918/metadata/link-local
 *   IPs on both initial URL and every redirect hop.
 * - `HEAD` requires HTTP `200`; `405`/`501` falls back to `GET` with `Range: bytes=0-0`
 *   (accepting `200`/`206`) and immediately cancels the response body stream.
 */
async function verifyTarballAvailable(input: {
  tarballUrl: string;
  registryOrigin: string;
  registryIsLoopback: boolean;
  packageName: string;
  fetchImpl: FetchLike;
  shouldResolveDns: boolean;
  lookupImpl?: LookupLike;
  signal: AbortSignal;
  outerSignal?: AbortSignal;
}): Promise<boolean> {
  const safeTarball = await assertSafeTarballUrl(input.tarballUrl, {
    registryOrigin: input.registryOrigin,
    registryIsLoopback: input.registryIsLoopback,
    shouldResolveDns: input.shouldResolveDns,
    lookupImpl: input.lookupImpl,
    packageName: input.packageName,
  });

  const probe = async (
    method: 'HEAD' | 'GET',
    headers?: Record<string, string>,
  ): Promise<number | null> => {
    let response: Awaited<ReturnType<FetchLike>> | undefined;
    try {
      response = await fetchTarballWithSafeRedirects({
        initialUrl: safeTarball,
        registryOrigin: input.registryOrigin,
        registryIsLoopback: input.registryIsLoopback,
        packageName: input.packageName,
        method,
        headers,
        fetchImpl: input.fetchImpl,
        shouldResolveDns: input.shouldResolveDns,
        lookupImpl: input.lookupImpl,
        signal: input.signal,
      });
      return response.status;
    } catch (error) {
      if (error instanceof TarballSecurityError) throw error;
      if (input.outerSignal?.aborted) throw error;
      return null;
    } finally {
      await cancelResponseBody(response);
    }
  };

  const headStatus = await probe('HEAD');
  if (headStatus === null) return false;
  if (headStatus === 200) return true;
  if (headStatus === 405 || headStatus === 501) {
    const rangeStatus = await probe('GET', { range: 'bytes=0-0' });
    return rangeStatus === 200 || rangeStatus === 206;
  }
  return false;
}

export async function fetchLatestRegistryVersion(
  packageName: string,
  registry: string,
  options: {
    fetchImpl?: FetchLike;
    lookupImpl?: LookupLike;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string | null> {
  const shouldResolveDns = Boolean(options.lookupImpl) || !options.fetchImpl;
  const safeRegistry = (
    shouldResolveDns
      ? await assertSafeRegistryUrlResolved(registry, { lookupImpl: options.lookupImpl })
      : assertSafeRegistryUrl(registry)
  ).replace(/\/+$/, '');
  const parsedRegistry = new URL(safeRegistry);
  const initialOrigin = parsedRegistry.origin;
  const registryIsLoopback = isLoopbackHost(parsedRegistry.hostname);
  const encoded = encodeURIComponent(packageName);
  const url = `${safeRegistry}/${encoded}/latest`;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? REGISTRY_QUERY_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  const response = await fetchRegistryWithSafeRedirects({
    initialUrl: url,
    allowedOrigin: initialOrigin,
    packageName,
    headers: { accept: 'application/json' },
    fetchImpl,
    shouldResolveDns,
    lookupImpl: options.lookupImpl,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Registry query failed for ${packageName}: HTTP ${response.status}`);
  }
  const body = (await response.json()) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return null;

  let version: string | null = null;
  if (typeof body.version === 'string' && body.version.trim()) {
    version = body.version.trim();
  } else {
    const distTags = body['dist-tags'];
    if (distTags && typeof distTags === 'object' && !Array.isArray(distTags)) {
      const latest = (distTags as Record<string, unknown>).latest;
      if (typeof latest === 'string' && latest.trim()) version = latest.trim();
    }
  }
  if (!version) return null;

  const dist =
    body.dist && typeof body.dist === 'object' && !Array.isArray(body.dist)
      ? (body.dist as Record<string, unknown>)
      : null;
  const tarballRaw = typeof dist?.tarball === 'string' ? dist.tarball.trim() : '';
  if (tarballRaw) {
    const available = await verifyTarballAvailable({
      tarballUrl: tarballRaw,
      registryOrigin: initialOrigin,
      registryIsLoopback,
      packageName,
      fetchImpl,
      shouldResolveDns,
      lookupImpl: options.lookupImpl,
      signal,
      outerSignal: options.signal,
    });
    if (!available) return null;
  }

  return version;
}

export interface CheckUpdatesOptions {
  stateDir: string;
  currentVersion: string;
  includeExtensions: boolean;
  skippedVersions?: readonly string[];
  cliRegistry?: string;
  env?: NodeJS.ProcessEnv;
  npmrcPath?: string;
  fetchImpl?: FetchLike;
  lookupImpl?: LookupLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CheckUpdatesResult {
  checkedAt: string;
  cliLatest: string | null;
  cliUpdateAvailable: boolean;
  pendingExtensions: PendingExtensionUpdate[];
  hasUpdate: boolean;
  errors: string[];
}

export function dedupeErrorMessages(errors: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of errors) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

export async function checkForUpdates(options: CheckUpdatesOptions): Promise<CheckUpdatesResult> {
  const env = options.env ?? process.env;
  const skipped = options.skippedVersions ?? [];
  const checkedAt = new Date().toISOString();
  const errors: string[] = [];

  const cliRegistry = resolvePackageRegistry(
    CLI_PACKAGE_NAME,
    options.cliRegistry,
    env,
    options.npmrcPath,
  );

  let cliLatestRaw: string | null = null;
  try {
    cliLatestRaw = await fetchLatestRegistryVersion(CLI_PACKAGE_NAME, cliRegistry, {
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const cliUpdateAvailable = isSafeAutoUpdateVersion(
    options.currentVersion,
    cliLatestRaw,
    skipped,
    CLI_PACKAGE_NAME,
  );
  const cliLatest = cliUpdateAvailable ? cliLatestRaw : null;

  const pendingExtensions: PendingExtensionUpdate[] = [];
  if (options.includeExtensions) {
    const extensionTargets = await discoverInstalledExtensions(
      options.stateDir,
      env,
      options.npmrcPath,
    );
    const settled = await Promise.all(
      extensionTargets.map(async (target) => {
        try {
          const latest = await fetchLatestRegistryVersion(target.packageName, target.registry, {
            fetchImpl: options.fetchImpl,
            lookupImpl: options.lookupImpl,
            timeoutMs: options.timeoutMs,
            signal: options.signal,
          });
          if (
            latest &&
            isSafeAutoUpdateVersion(target.currentVersion, latest, skipped, target.packageName)
          ) {
            return {
              kind: target.kind,
              id: target.id,
              packageName: target.packageName,
              currentVersion: target.currentVersion,
              latestVersion: latest,
              ...(target.recordedRegistry ? { registry: target.recordedRegistry } : {}),
            } satisfies PendingExtensionUpdate;
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
        return null;
      }),
    );
    for (const item of settled) {
      if (item) pendingExtensions.push(item);
    }
  }

  return {
    checkedAt,
    cliLatest,
    cliUpdateAvailable,
    pendingExtensions,
    hasUpdate: cliUpdateAvailable || pendingExtensions.length > 0,
    errors: dedupeErrorMessages(errors),
  };
}
