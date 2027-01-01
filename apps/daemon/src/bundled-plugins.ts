import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OfficialPluginId } from './plugin-management.ts';
import type { PluginManifestEntry } from './plugin-manifest.ts';
import { resolvePackageEntry, splitNpmSpec } from './runtimes.ts';

const builtinGroupingAliases = {
  matters: '@ai-pier/plugin-matters',
};

// Retire this adapter once all supported built-in versions declare session-grouping.
export function isBuiltinGroupingPlugin(id: string) {
  return Object.hasOwn(builtinGroupingAliases, id);
}

export const builtinPluginAliases = {
  ...builtinGroupingAliases,
  terminal: '@ai-pier/plugin-terminal',
  preview: '@ai-pier/plugin-preview',
  usage: '@ai-pier/plugin-usage',
  files: '@ai-pier/plugin-files',
  git: '@ai-pier/plugin-git',
  screen: '@ai-pier/plugin-screen',
  cron: '@ai-pier/plugin-cron',
  notify: '@ai-pier/plugin-notify',
  sync: '@ai-pier/plugin-sync',
  succession: '@ai-pier/plugin-succession',
  world: '@ai-pier/plugin-world',
  eval: '@ai-pier/plugin-eval',
  briefing: '@ai-pier/plugin-briefing',
  captain: '@ai-pier/plugin-captain',
  standby: '@ai-pier/plugin-standby',
};

export function expandBuiltinPluginAlias(target: string) {
  const [alias] = target.split('@');
  return Object.hasOwn(builtinPluginAliases, alias)
    ? builtinPluginAliases[alias as keyof typeof builtinPluginAliases] + target.slice(alias.length)
    : target;
}

/**
 * Resolve an unversioned official plugin target (alias like `succession` or
 * exact package name like `@ai-pier/plugin-succession`) to its OfficialPluginId.
 * Returns undefined when an explicit version/tag specifier is present (e.g. `sync@0.15.0`).
 */
export function findOfficialPluginId(
  target: string,
  aliases: Readonly<Record<OfficialPluginId, string>> = builtinPluginAliases,
): OfficialPluginId | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(aliases, trimmed)) return trimmed as OfficialPluginId;
  const parsed = splitNpmSpec(trimmed);
  if (parsed.hasVersion) return undefined;
  for (const [id, pkgName] of Object.entries(aliases) as [OfficialPluginId, string][]) {
    if (parsed.name === pkgName) return id;
  }
  return undefined;
}

/**
 * Single source of truth for resolving an official plugin bundled inside the
 * monorepo or packed `@ai-pier/cli` distribution (`package/plugins/<id>`).
 * Works from source TS, bundled `apps/daemon/src/cli.js`, and split chunks.
 */
export async function resolveBundledOfficialPluginEntry(
  id: OfficialPluginId,
  aliases: Readonly<Record<OfficialPluginId, string>> = builtinPluginAliases,
): Promise<PluginManifestEntry> {
  const candidates = [
    fileURLToPath(new URL('../../../plugins/' + id + '/', import.meta.url)),
    fileURLToPath(new URL('../../../../plugins/' + id + '/', import.meta.url)),
  ];
  const root = candidates.find((candidate) => existsSync(join(candidate, 'package.json')));
  const module = root
    ? await resolvePackageEntry(root)
    : fileURLToPath(import.meta.resolve(aliases[id]));
  return { id, module, source: module };
}

/**
 * Decide whether CLI `addPluginEntries` should install from the CLI's bundled
 * official plugin directory (offline-capable, identical to Web plugin-management)
 * instead of invoking `npm install` against a remote registry.
 */
export function shouldUseBundledOfficialPlugin(params: {
  local: boolean;
  officialId: OfficialPluginId | undefined;
  existing: PluginManifestEntry | undefined;
  registry?: string;
  upgrade?: boolean;
  hasCustomNpmRunner?: boolean;
}): boolean {
  const { local, officialId, existing, registry, upgrade, hasCustomNpmRunner } = params;
  if (local || !officialId || registry || hasCustomNpmRunner) return false;
  if (!existing) return upgrade !== true;
  // Preserve registry/npm-managed pins and `--upgrade` semantics for existing npm entries.
  const existingIsRegistryManaged =
    Boolean(existing.registry) ||
    (typeof existing.source === 'string' &&
      existing.source.length > 0 &&
      !isAbsolute(existing.source));
  return !existingIsRegistryManaged;
}
