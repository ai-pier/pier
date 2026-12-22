import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { readEntriesIsolated } from './plugin-manifest.ts';
import { sanitizeRegistryUrl } from './plugin-packages.ts';
import { readRuntimePackageMetadata } from './runtime-package-metadata.ts';
import {
  NPM_SPEC_PATTERN,
  readRuntimeEntries,
  runtimePackagesDir,
  splitNpmSpec,
} from './runtimes.ts';
import type { PendingExtensionUpdate } from './auto-update-config.ts';

export const CLI_PACKAGE_NAME = '@ai-pier/cli';
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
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

function parseNpmrcRegistries(content: string): {
  defaultRegistry?: string;
  scoped: Map<string, string>;
} {
  let defaultRegistry: string | undefined;
  const scoped = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const rawValue = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (!rawValue) continue;
    try {
      if (key === 'registry') {
        defaultRegistry = sanitizeRegistryUrl(rawValue);
      } else if (key.startsWith('@') && key.endsWith(':registry')) {
        const scope = key.slice(0, -':registry'.length).toLowerCase();
        scoped.set(scope, sanitizeRegistryUrl(rawValue));
      }
    } catch {
      /* ignore invalid npmrc registry entries */
    }
  }
  return { defaultRegistry, scoped };
}

export function resolvePackageRegistry(
  packageName: string,
  explicitRegistry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  npmrcPath?: string,
): string {
  if (explicitRegistry?.trim()) {
    return sanitizeRegistryUrl(explicitRegistry.trim());
  }
  const scope = packageName.startsWith('@')
    ? packageName.slice(0, packageName.indexOf('/')).toLowerCase()
    : undefined;
  const scopedEnvKey = scope ? `npm_config_${scope.replaceAll('-', '_')}:registry` : undefined;
  if (scopedEnvKey && env[scopedEnvKey]?.trim()) {
    try {
      return sanitizeRegistryUrl(env[scopedEnvKey]!.trim());
    } catch {
      /* fall through */
    }
  }
  const candidateNpmrc =
    npmrcPath ?? env.NPM_CONFIG_USERCONFIG?.trim() ?? join(env.HOME ?? homedir(), '.npmrc');
  if (candidateNpmrc && existsSync(candidateNpmrc)) {
    try {
      const parsed = parseNpmrcRegistries(readFileSync(candidateNpmrc, 'utf8'));
      if (scope && parsed.scoped.has(scope)) return parsed.scoped.get(scope)!;
      if (parsed.defaultRegistry) return parsed.defaultRegistry;
    } catch {
      /* fall through */
    }
  }
  if (env.npm_config_registry?.trim()) {
    try {
      return sanitizeRegistryUrl(env.npm_config_registry.trim());
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_NPM_REGISTRY;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
  );
}

export type LookupLike = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog' ||
    lower === 'instance-data' ||
    lower === 'fd00:ec2::254'
  ) {
    return true;
  }
  const mappedV4 = lower.startsWith('::ffff:') ? lower.slice('::ffff:'.length) : lower;
  if (mappedV4 === '0.0.0.0') return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(mappedV4)) return true;
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(lower)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true;
  return false;
}

/**
 * Validates registry URLs against SSRF:
 * - Rejects link-local / cloud metadata addresses (e.g. 169.254.169.254, fe80::, ::ffff:169.254.169.254, metadata.google.internal).
 * - Requires HTTPS for remote registries; allows plain HTTP only for explicit loopback hosts.
 */
export function assertSafeRegistryUrl(raw: string): string {
  const safe = sanitizeRegistryUrl(raw);
  const parsed = new URL(safe);
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    throw new Error(`Unsafe registry host rejected: ${parsed.hostname}`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Insecure non-loopback HTTP registry rejected: ${parsed.origin}`);
  }
  return safe;
}

/**
 * Unified async registry SSRF guard shared by both version checking and extension
 * installation: validates the URL and resolves non-loopback hostnames via DNS to
 * block hostnames that resolve to cloud metadata / link-local addresses.
 */
export async function assertSafeRegistryUrlResolved(
  raw: string,
  options: { lookupImpl?: LookupLike } = {},
): Promise<string> {
  const safe = assertSafeRegistryUrl(raw);
  const parsed = new URL(safe);
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isLoopbackHost(bareHost) || isIP(bareHost) !== 0) return safe;

  const lookupFn: LookupLike =
    options.lookupImpl ?? ((host, opts) => dnsLookup(host, { all: true, verbatim: opts.verbatim }));
  const records = await lookupFn(bareHost, { all: true, verbatim: true });
  for (const record of records) {
    if (isBlockedMetadataOrLinkLocalHost(record.address)) {
      throw new Error(`Unsafe registry DNS resolution rejected for ${bareHost}: ${record.address}`);
    }
  }
  return safe;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get?(name: string): string | null };
  json(): Promise<unknown>;
}>;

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
  const initialOrigin = new URL(safeRegistry).origin;
  const encoded = encodeURIComponent(packageName);
  let url = `${safeRegistry}/${encoded}/latest`;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? REGISTRY_QUERY_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  let response: Awaited<ReturnType<FetchLike>> | undefined;
  for (let hop = 0; hop <= 2; hop++) {
    response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location || hop === 2) {
        throw new Error(`Registry redirect rejected for ${packageName}: HTTP ${response.status}`);
      }
      const nextUrl = new URL(location, url);
      if (shouldResolveDns) {
        await assertSafeRegistryUrlResolved(nextUrl.href, { lookupImpl: options.lookupImpl });
      } else {
        assertSafeRegistryUrl(nextUrl.href);
      }
      if (nextUrl.origin !== initialOrigin) {
        throw new Error(
          `Registry cross-origin redirect rejected for ${packageName}: ${nextUrl.origin}`,
        );
      }
      url = nextUrl.href;
      continue;
    }
    break;
  }
  if (!response || !response.ok) {
    throw new Error(`Registry query failed for ${packageName}: HTTP ${response?.status ?? 0}`);
  }
  const body = (await response.json()) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return null;
  if (typeof body.version === 'string' && body.version.trim()) {
    return body.version.trim();
  }
  const distTags = body['dist-tags'];
  if (distTags && typeof distTags === 'object' && !Array.isArray(distTags)) {
    const latest = (distTags as Record<string, unknown>).latest;
    if (typeof latest === 'string' && latest.trim()) return latest.trim();
  }
  return null;
}

async function readInstalledPackageVersionNear(
  modulePath: string,
  expectedName?: string,
): Promise<string | null> {
  let dir = dirname(modulePath);
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = join(dir, 'package.json');
    try {
      const parsed = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (
        typeof parsed.version === 'string' &&
        parsed.version.trim() &&
        (!expectedName || parsed.name === expectedName)
      ) {
        return parsed.version.trim();
      }
    } catch {
      /* walk upward */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

interface ExtensionProbeTarget {
  kind: 'plugin' | 'runtime';
  id: string;
  packageName: string;
  currentVersion: string | null;
  registry: string;
  recordedRegistry?: string;
}

async function discoverInstalledExtensions(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  npmrcPath?: string,
): Promise<ExtensionProbeTarget[]> {
  const targets: ExtensionProbeTarget[] = [];
  const seenKeys = new Set<string>();

  // 1. Installed plugins from plugins.json with npm package source.
  const { entries: pluginEntries } = await readEntriesIsolated(stateDir, env);
  for (const entry of pluginEntries) {
    if (entry.enabled === false) continue;
    if (!entry.source || isAbsolute(entry.source) || !NPM_SPEC_PATTERN.test(entry.source)) {
      continue;
    }
    const { name: packageName } = splitNpmSpec(entry.source);
    let recordedRegistry: string | undefined;
    if (entry.registry) {
      try {
        recordedRegistry = sanitizeRegistryUrl(entry.registry);
      } catch {
        continue;
      }
    }
    const registry = resolvePackageRegistry(packageName, recordedRegistry, env, npmrcPath);
    const id = entry.id ?? packageName;
    const key = `plugin:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const diskVersion = await readInstalledPackageVersionNear(entry.module, packageName);
    const currentVersion = diskVersion ?? entry.details?.version ?? null;
    targets.push({
      kind: 'plugin',
      id,
      packageName,
      currentVersion,
      registry,
      ...(recordedRegistry ? { recordedRegistry } : {}),
    });
  }

  // 2. Installed runtimes backed by runtime-package-metadata and active in runtimes.json.
  const [runtimeConfig, metadata] = await Promise.all([
    readRuntimeEntries(stateDir, env).catch(() => ({ file: '', entries: [] })),
    readRuntimePackageMetadata(stateDir).catch(() => ({})),
  ]);
  const packagesRoot = runtimePackagesDir(stateDir).replaceAll('\\', '/');
  for (const record of Object.values(metadata)) {
    const packageName = record.package;
    if (!packageName || !NPM_SPEC_PATTERN.test(packageName)) continue;
    const marker = `/node_modules/${packageName}/`;
    const activeEntry = runtimeConfig.entries.find((item) => {
      const normalized = item.module.replaceAll('\\', '/');
      return (
        normalized.includes(marker) ||
        normalized.startsWith(`${packagesRoot}/node_modules/${packageName}/`)
      );
    });
    if (!activeEntry) continue;

    let recordedRegistry: string | undefined;
    if (record.registry) {
      try {
        recordedRegistry = sanitizeRegistryUrl(record.registry);
      } catch {
        continue;
      }
    }
    const registry = resolvePackageRegistry(packageName, recordedRegistry, env, npmrcPath);
    const key = `runtime:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const pkgDir = join(runtimePackagesDir(stateDir), 'node_modules', ...packageName.split('/'));
    const diskVersion = await readInstalledPackageVersionNear(
      join(pkgDir, 'index.js'),
      packageName,
    );
    targets.push({
      kind: 'runtime',
      id: packageName,
      packageName,
      currentVersion: diskVersion,
      registry,
      ...(recordedRegistry ? { recordedRegistry } : {}),
    });
  }

  // 3. Fallback discovery for legacy CLI-installed runtimes under runtime-packages/node_modules/
  //    that predate metadata.json recording.
  const runtimeNodeModulesPrefix = `${packagesRoot}/node_modules/`;
  for (const entry of runtimeConfig.entries) {
    const normalized = entry.module.replaceAll('\\', '/');
    const idx = normalized.indexOf(runtimeNodeModulesPrefix);
    if (idx < 0) continue;
    const rest = normalized.slice(idx + runtimeNodeModulesPrefix.length);
    const parts = rest.split('/').filter(Boolean);
    const packageName = rest.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (!packageName || !NPM_SPEC_PATTERN.test(packageName)) continue;
    const key = `runtime:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const registry = resolvePackageRegistry(packageName, undefined, env, npmrcPath);
    const pkgDir = join(runtimePackagesDir(stateDir), 'node_modules', ...packageName.split('/'));
    const diskVersion = await readInstalledPackageVersionNear(
      join(pkgDir, 'index.js'),
      packageName,
    );
    targets.push({
      kind: 'runtime',
      id: packageName,
      packageName,
      currentVersion: diskVersion,
      registry,
    });
  }

  return targets;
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
    errors,
  };
}
