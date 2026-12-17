import { chmodSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import {
  pluginProtocolVersion,
  pluginIdPattern,
  pluginSkillNamePattern,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import { conflictIds, capabilityNames, type PluginManifestEntry } from './plugin-manifest.ts';

export interface ResolvedPluginSkillBundle {
  name: string;
  description: string;
  body: string;
  references: Readonly<Record<string, string>>;
}

export interface ManagedSkillMarker {
  pluginId: string;
  version: string;
  marker: string;
}

const managedSkillMarkerPattern =
  /<!--\s*pier-managed-skill:\s*plugin=([a-z0-9][a-z0-9._-]{0,63})@(\S+)\s*-->/;
export function formatManagedSkillMarker(pluginId: string, version?: string): string {
  return `<!-- pier-managed-skill: plugin=${pluginId}@${version ?? '0.0.0'} -->`;
}

export function parseManagedSkillMarker(content: string): ManagedSkillMarker | undefined {
  const match = managedSkillMarkerPattern.exec(content);
  if (!match) return undefined;
  const pluginId = match[1];
  const version = match[2];
  return {
    pluginId,
    version,
    marker: formatManagedSkillMarker(pluginId, version),
  };
}

export function validateSkillReferencePath(relPath: string): string {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.startsWith('/') ||
    relPath.endsWith('/') ||
    relPath.includes('\\') ||
    relPath.includes('\0') ||
    isAbsolute(relPath)
  ) {
    throw new Error('Invalid plugin skill reference path: ' + String(relPath));
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error('Invalid plugin skill reference path: ' + relPath);
    }
  }
  const syntheticRoot = resolve(sep, 'pier-skill-refs');
  const resolved = resolve(syntheticRoot, relPath);
  const rel = relative(syntheticRoot, resolved);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Invalid plugin skill reference path: ' + relPath);
  }
  return relPath;
}

function validateSkillBundleShape(
  bundle: unknown,
  pluginId: string,
): asserts bundle is PierPluginSkillBundle {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw new Error('Invalid plugin skill bundle in ' + pluginId);
  }
  const candidate = bundle as Record<string, unknown>;
  if (
    typeof candidate.name !== 'string' ||
    !pluginSkillNamePattern.test(candidate.name) ||
    candidate.name === 'ai-pier'
  ) {
    throw new Error(`Invalid plugin skill bundle name "${String(candidate.name)}" in ${pluginId}`);
  }
  if (typeof candidate.description !== 'string' || !candidate.description.trim()) {
    throw new Error(`Invalid plugin skill bundle description in ${pluginId}/${candidate.name}`);
  }
  if (typeof candidate.body !== 'string' && typeof candidate.body !== 'function') {
    throw new Error(`Invalid plugin skill bundle body in ${pluginId}/${candidate.name}`);
  }
  if (candidate.references !== undefined) {
    if (
      !candidate.references ||
      typeof candidate.references !== 'object' ||
      Array.isArray(candidate.references)
    ) {
      throw new Error(`Invalid plugin skill references in ${pluginId}/${candidate.name}`);
    }
    for (const [relPath, value] of Object.entries(
      candidate.references as Record<string, unknown>,
    )) {
      validateSkillReferencePath(relPath);
      if (typeof value !== 'string' && typeof value !== 'function') {
        throw new Error(
          `Invalid plugin skill reference content for "${relPath}" in ${pluginId}/${candidate.name}`,
        );
      }
    }
  }
}

export async function resolvePluginSkillBundles(
  plugin: PierPlugin,
): Promise<ResolvedPluginSkillBundle[]> {
  if (plugin.skills === undefined) return [];
  const rawBundles = typeof plugin.skills === 'function' ? await plugin.skills() : plugin.skills;
  if (!Array.isArray(rawBundles)) {
    throw new Error('Invalid plugin skills list in ' + plugin.id);
  }
  const resolved: ResolvedPluginSkillBundle[] = [];
  const seen = new Set<string>();
  for (const bundle of rawBundles) {
    validateSkillBundleShape(bundle, plugin.id);
    if (seen.has(bundle.name)) {
      throw new Error(`Duplicate plugin skill bundle "${bundle.name}" in ${plugin.id}`);
    }
    seen.add(bundle.name);
    const body = typeof bundle.body === 'function' ? await bundle.body() : bundle.body;
    if (typeof body !== 'string') {
      throw new Error(
        `Plugin skill bundle body must resolve to a string in ${plugin.id}/${bundle.name}`,
      );
    }
    const references: Record<string, string> = {};
    if (bundle.references) {
      for (const [relPath, contentOrFn] of Object.entries(bundle.references)) {
        validateSkillReferencePath(relPath);
        const content = typeof contentOrFn === 'function' ? await contentOrFn() : contentOrFn;
        if (typeof content !== 'string') {
          throw new Error(
            `Plugin skill reference "${relPath}" must resolve to a string in ${plugin.id}/${bundle.name}`,
          );
        }
        references[relPath] = content;
      }
    }
    resolved.push({
      name: bundle.name,
      description: bundle.description.trim(),
      body,
      references,
    });
  }
  return resolved;
}

export function renderManagedSkillMarkdown(
  pluginId: string,
  version: string | undefined,
  bundle: Pick<ResolvedPluginSkillBundle, 'name' | 'description' | 'body'>,
): string {
  const marker = formatManagedSkillMarker(pluginId, version);
  const body = bundle.body.replace(/^\r?\n+/, '').replace(/\r?\n*$/, '');
  const parts = [
    '---',
    `name: ${bundle.name}`,
    `description: ${JSON.stringify(bundle.description.trim())}`,
    '---',
    '',
    marker,
  ];
  if (body) parts.push('', body);
  return parts.join('\n') + '\n';
}

export function ensurePluginDataDir(stateDir: string, pluginId: string): string {
  if (
    typeof pluginId !== 'string' ||
    !pluginIdPattern.test(pluginId) ||
    pluginId === '.' ||
    pluginId === '..' ||
    pluginId.includes('/') ||
    pluginId.includes('\\')
  ) {
    throw new Error('Invalid plugin ID for pluginDataDir: ' + String(pluginId));
  }
  const root = resolve(stateDir, 'plugin-data');
  const dir = resolve(root, pluginId);
  const rel = relative(root, dir);
  if (!rel || rel !== pluginId || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) {
    throw new Error('Invalid plugin data directory path: ' + pluginId);
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export async function validatePlugin(plugin: PierPlugin) {
  if (
    plugin?.protocolVersion !== pluginProtocolVersion ||
    typeof plugin.id !== 'string' ||
    !pluginIdPattern.test(plugin.id) ||
    typeof plugin.name !== 'string' ||
    !plugin.name.trim() ||
    (plugin.version !== undefined && typeof plugin.version !== 'string') ||
    (plugin.description !== undefined && typeof plugin.description !== 'string') ||
    (plugin.conflicts !== undefined && !conflictIds.safeParse(plugin.conflicts).success) ||
    (plugin.exclusiveCapabilities !== undefined &&
      !capabilityNames.safeParse(plugin.exclusiveCapabilities).success) ||
    (plugin.web !== undefined && (!plugin.web || typeof plugin.web !== 'object')) ||
    (plugin.server !== undefined && typeof plugin.server !== 'function') ||
    (plugin.node !== undefined && typeof plugin.node !== 'function') ||
    (plugin.cli !== undefined && typeof plugin.cli !== 'function') ||
    (plugin.skill !== undefined && !['string', 'function'].includes(typeof plugin.skill)) ||
    (plugin.skillSummary !== undefined && typeof plugin.skillSummary !== 'string') ||
    (plugin.skills !== undefined &&
      !Array.isArray(plugin.skills) &&
      typeof plugin.skills !== 'function')
  )
    throw new Error('Invalid PierPlugin v1 export');
  if (Array.isArray(plugin.skills)) {
    const seen = new Set<string>();
    for (const bundle of plugin.skills) {
      validateSkillBundleShape(bundle, plugin.id);
      if (seen.has(bundle.name)) {
        throw new Error(`Duplicate plugin skill bundle "${bundle.name}" in ${plugin.id}`);
      }
      seen.add(bundle.name);
    }
  }
  if (plugin.web)
    for (const file of [
      plugin.web.entryFile,
      ...(plugin.web.cssFile === undefined ? [] : [plugin.web.cssFile]),
    ]) {
      if (!isAbsolute(file) || !(await stat(file)).isFile())
        throw new Error('Invalid plugin asset: ' + plugin.id);
    }
}

export class PluginLoadError extends Error {
  readonly pluginId?: string;
  constructor(message: string, pluginId?: string) {
    super(message);
    this.name = 'PluginLoadError';
    this.pluginId = pluginId;
  }
}

export async function loadPluginModule(entry: PluginManifestEntry): Promise<PierPlugin> {
  let detectedId = entry.id;
  try {
    const plugin = (await import(pathToFileURL(entry.module).href)).default as PierPlugin;
    if (!detectedId && typeof plugin?.id === 'string' && pluginIdPattern.test(plugin.id)) {
      detectedId = plugin.id;
    }
    await validatePlugin(plugin);
    if (entry.id && entry.id !== plugin.id) throw new Error('Plugin identity changed');
    return plugin;
  } catch (error) {
    const reason = error instanceof Error && error.message ? ` (${error.message})` : '';
    const target = detectedId ?? entry.module;
    throw new PluginLoadError(
      'Cannot load PierPlugin v1 at ' +
        entry.module +
        reason +
        '. Check module, protocol, id and compiled assets, or run pier plugin remove ' +
        target,
      detectedId,
    );
  }
}

export async function probePluginCommands(
  plugin: PierPlugin,
  state: string,
  options: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string[] | undefined> {
  if (!plugin.cli) return [];
  const probeProgram = new Command('pier');
  try {
    await plugin.cli({
      program: probeProgram,
      client() {
        throw new Error('Pier client is unavailable during CLI command probe');
      },
      config: Object.freeze({
        port: 0,
        state,
        baseUrl: 'http://127.0.0.1:0',
      }),
      output() {},
      pluginDataDir: (id: string) => ensurePluginDataDir(state, id),
      env: Object.freeze({ ...env }),
      options: Object.freeze(options ?? {}),
    });
    const names = new Set<string>();
    for (const cmd of probeProgram.commands) {
      const name = cmd.name();
      if (name) names.add(name);
      for (const alias of cmd.aliases()) {
        if (alias) names.add(alias);
      }
    }
    return [...names].sort();
  } catch {
    return undefined;
  }
}
