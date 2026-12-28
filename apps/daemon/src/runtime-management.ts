import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeSourceIssueSeverity, PierError, type SourceIssue } from '@ai-pier/core';
import {
  addRuntimeEntries,
  listRuntimeEntries,
  readRuntimeEntries,
  removeRuntimeEntry,
  runtimePackagesDir,
  splitNpmSpec,
  type NpmRunner,
  type RuntimeEntrySummary,
} from './runtimes.ts';
import {
  readRuntimePackageMetadata,
  upsertRuntimePackage,
  type RuntimePackageMetadata,
} from './runtime-package-metadata.ts';
import {
  BUILTIN_RUNTIME_CATALOG,
  builtinRuntimeCatalogById,
  isValidNpmSpec,
  isValidRegistryUrl,
  type ActiveRuntimeSource,
  type BuiltinRuntimeCatalogItem,
  type RuntimeChange,
  type RuntimeFailure,
  type RuntimeLocalEnvironment,
  type RuntimeManagement,
  type RuntimeManagementEntry,
  type RuntimeManagementInventory,
  type RuntimeManagementIssue,
  type RuntimeRemoteIssue,
  type RuntimeSourceKind,
} from './runtime-catalog.ts';
import { createRuntimeLocalProber } from './runtime-local-probe.ts';

export type {
  RuntimeManagement,
  RuntimeManagementEntry,
  RuntimeManagementInventory,
  RuntimeLocalEnvironment,
  RuntimeRemoteIssue,
  RuntimeChange,
  RuntimeFailure,
} from './runtime-catalog.ts';

export interface RuntimeManagementDeps {
  state: string;
  env?: NodeJS.ProcessEnv;
  /** Live runtimes loaded by this process (id + optional label). */
  active?: () => ActiveRuntimeSource[] | Promise<ActiveRuntimeSource[]>;
  /**
   * Latest catalog source issues from the local daemon (including P2
   * `cli_not_installed` warnings and P1 partial degradation). Used to decorate
   * the matching runtime row without confusing optional-CLI gaps with load faults.
   */
  liveIssues?: () => readonly SourceIssue[] | Promise<readonly SourceIssue[]>;
  /** Optional remote paired-device runtime issues surfaced on Hub management views. */
  remoteIssues?: () => readonly RuntimeRemoteIssue[] | Promise<readonly RuntimeRemoteIssue[]>;
  /** Optional diagnostic logger for local probe or remote-issue read failures. */
  log?: (level: 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Test seam: replace the local environment prober for deterministic unit tests. */
  probeLocalEnvironment?: (runtimeId: string) => Promise<RuntimeLocalEnvironment | undefined>;
  /** Test seam: replace the npm executor without touching the network. */
  npmRunner?: NpmRunner;
}

interface ModuleProvenance {
  sourceKind: RuntimeSourceKind;
  packageName?: string;
  registry?: string;
  version?: string;
}

function stableHandle(module: string): string {
  return 'unresolved-' + createHash('sha1').update(module).digest('hex').slice(0, 12);
}

function entryHandle(entry: RuntimeEntrySummary): string {
  return entry.id ?? stableHandle(entry.module);
}

async function configFingerprint(state: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { entries } = await readRuntimeEntries(state, env);
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

async function readPackageVersion(pkgDir: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

function extractNpmPackage(normalizedModule: string, marker: string): string | undefined {
  const idx = normalizedModule.indexOf(marker);
  if (idx < 0) return undefined;
  const rest = normalizedModule.slice(idx + marker.length);
  if (!rest) return undefined;
  const parts = rest.split('/');
  if (rest.startsWith('@')) return parts.slice(0, 2).join('/');
  return parts[0];
}

export async function createRuntimeManagement(
  deps: RuntimeManagementDeps,
): Promise<RuntimeManagement> {
  const env = deps.env ?? process.env;
  const { state } = deps;
  const npmRunner = deps.npmRunner;
  const localProber = deps.probeLocalEnvironment
    ? undefined
    : createRuntimeLocalProber({
        env,
        onDiagnostic: (event, fields) =>
          deps.log?.('warn', 'pier.runtime.local_probe', { event, ...fields }),
      });
  const probeLocal = deps.probeLocalEnvironment ?? ((id: string) => localProber!.probe(id));
  const packagesRoot = runtimePackagesDir(state).replaceAll('\\', '/');
  const npmMarker = packagesRoot + '/node_modules/';
  const baseline = await configFingerprint(state, env);

  async function provenance(
    module: string,
    metadata: RuntimePackageMetadata,
  ): Promise<ModuleProvenance> {
    const normalized = module.replaceAll('\\', '/');
    const packageName = extractNpmPackage(normalized, npmMarker);
    if (packageName) {
      const pkgDir = join(runtimePackagesDir(state), 'node_modules', ...packageName.split('/'));
      const version = await readPackageVersion(pkgDir);
      const recorded = metadata[packageName];
      return {
        sourceKind: 'npm',
        packageName,
        ...(recorded?.registry ? { registry: recorded.registry } : {}),
        ...(version ? { version } : {}),
      };
    }
    // A package recorded in metadata but resolved outside the managed prefix is still npm.
    const recorded = Object.values(metadata).find((record) => normalized.includes(record.package));
    if (recorded) {
      return {
        sourceKind: 'npm',
        packageName: recorded.package,
        ...(recorded.registry ? { registry: recorded.registry } : {}),
      };
    }
    return { sourceKind: 'local' };
  }

  function catalogFor(
    summary: RuntimeEntrySummary,
    info: ModuleProvenance,
  ): BuiltinRuntimeCatalogItem | undefined {
    const byIdentity = BUILTIN_RUNTIME_CATALOG.find(
      (item) => item.identityId === summary.id || item.id === summary.id,
    );
    if (byIdentity) return byIdentity;
    if (info.packageName) {
      return BUILTIN_RUNTIME_CATALOG.find((item) => {
        if (item.package !== info.packageName) return false;
        const preset = item.installOptions?.preset;
        return preset === undefined || summary.options?.preset === preset;
      });
    }
    return undefined;
  }

  async function applyInstall(
    change: Extract<RuntimeChange, { action: 'install' }>,
  ): Promise<void> {
    const registry = change.registry?.trim() || undefined;
    if (registry && !isValidRegistryUrl(registry)) {
      throw new PierError('invalid_request', 'Registry 地址必须是 http(s):// URL。', 400);
    }
    let target: string;
    let options: Record<string, unknown> | undefined;
    if (change.package !== undefined) {
      const spec = change.package.trim();
      if (!isValidNpmSpec(spec)) {
        throw new PierError('invalid_request', `无法识别的 npm 包名："${change.package}"。`, 400);
      }
      target = spec;
    } else {
      const key = (change.id ?? '').trim();
      const catalogItem = builtinRuntimeCatalogById.get(key);
      if (catalogItem) {
        target = catalogItem.id;
        options = catalogItem.installOptions ? { ...catalogItem.installOptions } : undefined;
      } else if (isValidNpmSpec(key)) {
        target = key;
      } else {
        throw new PierError(
          'invalid_request',
          `不支持的运行时标识 "${key}"，请选择内置运行时或填写合法 npm 包名。`,
          400,
        );
      }
    }
    const result = await addRuntimeEntries(state, [target], {
      ...(options && { options }),
      ...(registry && { registry }),
      env,
      ...(npmRunner && { npmRunner }),
    });
    const added = result.added[0];
    const packageName = added?.packageName ?? splitNpmSpec(target).name;
    if (packageName) await upsertRuntimePackage(state, packageName, registry);
  }

  async function applyReinstall(id: string): Promise<void> {
    const { entries } = await listRuntimeEntries(state, env);
    const summary = entries.find((item) => entryHandle(item) === id);
    if (!summary) {
      throw new PierError('runtime_not_found', `未在运行时清单中找到 "${id}"。`, 404);
    }
    const metadata = await readRuntimePackageMetadata(state);
    const info = await provenance(summary.module, metadata);
    if (info.sourceKind !== 'npm' || !info.packageName) {
      throw new PierError(
        'runtime_reinstall_unavailable',
        '本地路径注册的运行时无法按 npm 包重新安装，请更新本地文件或改用包安装。',
        409,
      );
    }
    const existingOptions =
      summary.options && Object.keys(summary.options).length > 0 ? summary.options : undefined;
    await addRuntimeEntries(state, [info.packageName], {
      upgrade: true,
      ...(existingOptions && { options: existingOptions }),
      ...(info.registry && { registry: info.registry }),
      env,
      ...(npmRunner && { npmRunner }),
    });
    await upsertRuntimePackage(state, info.packageName, info.registry);
  }

  async function applyRemove(id: string): Promise<void> {
    const { entries } = await listRuntimeEntries(state, env);
    const summary = entries.find((item) => entryHandle(item) === id);
    if (summary) {
      await removeRuntimeEntry(state, summary.module, env);
      return;
    }
    // Fall back to the existing selector semantics (shorthand / package / id).
    await removeRuntimeEntry(state, id, env);
  }

  async function run(
    change: RuntimeChange | undefined,
    runtimeFailures: readonly RuntimeFailure[],
  ): Promise<RuntimeManagementInventory> {
    if (change?.action === 'install') {
      await applyInstall(change);
      localProber?.invalidate();
    } else if (change?.action === 'reinstall') {
      await applyReinstall(change.id);
      localProber?.invalidate();
    } else if (change?.action === 'remove') {
      await applyRemove(change.id);
      localProber?.invalidate();
    }

    const { entries: summaries } = await listRuntimeEntries(state, env);
    const metadata = await readRuntimePackageMetadata(state);
    const activeSources = (await deps.active?.()) ?? [];
    const activeById = new Map(activeSources.map((item) => [item.id, item]));

    const result: RuntimeManagementEntry[] = [];
    const seen = new Set<string>();
    const matchedCatalog = new Set<string>();
    const issues: RuntimeManagementIssue[] = [];
    // Agent / identity aliases → row, so catalog `issues[].agent` (adapter id)
    // resolves to the matching management card regardless of config handle.
    const aliasToEntry = new Map<string, RuntimeManagementEntry>();
    const indexAliases = (entry: RuntimeManagementEntry, aliases: Array<string | undefined>) => {
      for (const alias of aliases) if (alias) aliasToEntry.set(alias, entry);
    };
    const liveIssues = (await deps.liveIssues?.()) ?? [];

    for (const summary of summaries) {
      const id = entryHandle(summary);
      seen.add(id);
      const info = await provenance(summary.module, metadata);
      const catalogItem = catalogFor(summary, info);
      if (catalogItem) matchedCatalog.add(catalogItem.id);
      const active = summary.id ? activeById.has(summary.id) : false;
      const canReinstall = info.sourceKind === 'npm' && Boolean(info.packageName);
      const entry: RuntimeManagementEntry = {
        id,
        label: catalogItem?.label.en ?? summary.label ?? info.packageName ?? id,
        ...(catalogItem && { labelZh: catalogItem.label.zh }),
        ...(catalogItem && { description: catalogItem.description.en }),
        ...(catalogItem && { descriptionZh: catalogItem.description.zh }),
        ...(info.packageName && { packageSpec: info.packageName }),
        ...(info.registry && { registry: info.registry }),
        ...(info.version && { version: info.version }),
        module: summary.module,
        builtin: Boolean(catalogItem),
        installed: true,
        active,
        managed: true,
        canReinstall,
        sourceKind: info.sourceKind,
        ...(!canReinstall && info.sourceKind === 'local' && { reinstallReason: 'local-path' }),
        ...(summary.error && {
          issue: { error: summary.error, severity: 'error', origin: 'load' as const },
        }),
      };
      result.push(entry);
      indexAliases(entry, [id, summary.id, catalogItem?.id, catalogItem?.identityId]);
    }

    const uninstalledBuiltins = BUILTIN_RUNTIME_CATALOG.filter(
      (catalogItem) => !matchedCatalog.has(catalogItem.id),
    );
    const localEnvs = await Promise.all(
      uninstalledBuiltins.map(async (catalogItem): Promise<RuntimeLocalEnvironment | undefined> => {
        try {
          return await probeLocal(catalogItem.id);
        } catch (error) {
          deps.log?.('warn', 'pier.runtime.local_probe_failed', {
            runtimeId: catalogItem.id,
            error: error instanceof Error ? error.message : String(error),
          });
          return {
            status: 'unknown',
            summary: 'Local environment probe failed',
            summaryZh: '本机环境探测异常',
            hint: 'Check local environment permissions and try again.',
            hintZh: '请检查本机环境权限后重试',
          };
        }
      }),
    );
    for (let i = 0; i < uninstalledBuiltins.length; i += 1) {
      const catalogItem = uninstalledBuiltins[i]!;
      const localEnvironment = localEnvs[i];
      const entry: RuntimeManagementEntry = {
        id: catalogItem.id,
        label: catalogItem.label.en,
        labelZh: catalogItem.label.zh,
        description: catalogItem.description.en,
        descriptionZh: catalogItem.description.zh,
        packageSpec: catalogItem.package,
        builtin: true,
        installed: false,
        active: false,
        managed: false,
        canReinstall: false,
        sourceKind: 'builtin',
        ...(localEnvironment && { localEnvironment }),
      };
      result.push(entry);
      indexAliases(entry, [catalogItem.id, catalogItem.identityId]);
    }

    for (const [id, source] of activeById) {
      if (seen.has(id)) continue;
      const catalogItem = BUILTIN_RUNTIME_CATALOG.find(
        (item) => item.id === id || item.identityId === id,
      );
      seen.add(id);
      const entry: RuntimeManagementEntry = {
        id,
        label: source.label ?? catalogItem?.label.en ?? id,
        ...(catalogItem && { labelZh: catalogItem.label.zh }),
        ...(catalogItem && { description: catalogItem.description.en }),
        ...(catalogItem && { descriptionZh: catalogItem.description.zh }),
        ...(catalogItem && { packageSpec: catalogItem.package }),
        builtin: Boolean(catalogItem),
        installed: false,
        active: true,
        managed: false,
        canReinstall: false,
        sourceKind: catalogItem ? 'builtin' : 'npm',
        reinstallReason: 'unknown-source',
      };
      result.push(entry);
      indexAliases(entry, [id, source.id, catalogItem?.id, catalogItem?.identityId]);
    }

    // Attach live catalog source issues (P2 CLI-missing warnings and P1 partial
    // degradation) to their runtime row. Load failures below take precedence.
    // Remote device issues carry `deviceId` and are surfaced separately in `remoteIssues`.
    const liveByEntry = new Map<RuntimeManagementEntry, SourceIssue[]>();
    for (const live of liveIssues) {
      if (live.deviceId) continue;
      const target = aliasToEntry.get(live.agent);
      if (!target) continue;
      const bucket = liveByEntry.get(target) ?? [];
      bucket.push(live);
      liveByEntry.set(target, bucket);
    }
    for (const [entry, bucket] of liveByEntry) {
      // A concrete load failure (missing/broken extension module) stays red and
      // must not be softened by a live catalog observation for the same row.
      if (entry.issue?.origin === 'load') continue;
      const chosen =
        bucket.find((item) => normalizeSourceIssueSeverity(item.code, item.severity) === 'error') ??
        bucket[0];
      const severity = normalizeSourceIssueSeverity(chosen.code, chosen.severity);
      entry.issue = {
        error: chosen.message,
        code: chosen.code,
        severity,
        origin: 'catalog',
      };
    }

    for (const failure of runtimeFailures) {
      const target =
        result.find(
          (entry) =>
            (failure.id && entry.id === failure.id) ||
            (failure.module && entry.module === failure.module),
        ) ?? (failure.id ? aliasToEntry.get(failure.id) : undefined);
      const code = failure.code ?? 'runtime_load_failed';
      const severity = normalizeSourceIssueSeverity(code);
      const issue: RuntimeManagementIssue = {
        error: failure.error,
        code,
        severity,
        origin: 'load',
        ...(failure.hint && { hint: failure.hint }),
      };
      if (target) {
        target.issue = issue;
      } else {
        const id = failure.id ?? stableHandle(failure.module ?? failure.error);
        if (!seen.has(id)) {
          seen.add(id);
          result.push({
            id,
            label: failure.id ?? 'Runtime',
            builtin: false,
            installed: true,
            active: false,
            managed: true,
            canReinstall: false,
            sourceKind: 'local',
            issue,
          });
        }
      }
      issues.push(issue);
    }

    result.sort((a, b) => {
      const rank = (entry: RuntimeManagementEntry): number =>
        entry.issue ? 0 : entry.active ? 1 : entry.installed ? 2 : 3;
      return rank(a) - rank(b) || a.label.localeCompare(b.label);
    });

    let remoteIssues: RuntimeRemoteIssue[] = [];
    if (deps.remoteIssues) {
      try {
        remoteIssues = [...(await deps.remoteIssues())];
      } catch (error) {
        deps.log?.('warn', 'pier.runtime.remote_issues_failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const current = await configFingerprint(state, env);
    return {
      entries: result,
      restartRequired: current !== baseline,
      ...(issues.length > 0 && { issues }),
      ...(remoteIssues.length > 0 && { remoteIssues }),
    };
  }

  let chain = Promise.resolve();
  return (change, runtimeFailures) => {
    const outcome = chain.then(() => run(change, runtimeFailures ?? []));
    chain = outcome.then(
      () => undefined,
      () => undefined,
    );
    return outcome;
  };
}
