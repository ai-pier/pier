import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile, stat, rename, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Command } from 'commander';
import { z } from 'zod';
import {
  pluginProtocolVersion,
  pluginIdPattern,
  pluginSkillNamePattern,
  type PierPlugin,
  type PierPluginSkillBundle,
} from '@ai-pier/core/plugin';
import {
  createPluginManagement,
  pluginDeclarations,
  pluginsConflict,
  type PluginManagement,
  type PluginManagementEntry,
  type PluginManagementInventory,
  type PluginManagementIssue,
} from './plugin-management.ts';

export type {
  PluginManagement,
  PluginManagementEntry,
  PluginManagementInventory,
  PluginManagementIssue,
};
import {
  resolvePackageEntry,
  resolveRegisteredOptions,
  NPM_SPEC_PATTERN,
  splitNpmSpec,
} from './runtimes.ts';

export const builtinPluginAliases = {
  matters: '@ai-pier/plugin-matters',
  'matters-next': '@ai-pier/plugin-matters-next',
  terminal: '@ai-pier/plugin-terminal',
  preview: '@ai-pier/plugin-preview',
  usage: '@ai-pier/plugin-usage',
  files: '@ai-pier/plugin-files',
  git: '@ai-pier/plugin-git',
  screen: '@ai-pier/plugin-screen',
  cron: '@ai-pier/plugin-cron',
  notify: '@ai-pier/plugin-notify',
  sync: '@ai-pier/plugin-sync',
};

const registryUrlSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Registry must be an http(s) URL');

const conflictIds = z.array(z.string().regex(pluginIdPattern));
const capabilityNames = z.array(z.string().trim().min(1));
const entrySchema = z.strictObject({
  id: z.string().regex(pluginIdPattern).optional(),
  module: z.string().refine(isAbsolute),
  source: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  registry: registryUrlSchema.optional(),
  commands: z.array(z.string().min(1).max(64)).max(64).optional(),
  conflicts: conflictIds.optional(),
  exclusiveCapabilities: capabilityNames.optional(),
  hasServer: z.boolean().optional(),
  hasWeb: z.boolean().optional(),
  hasNode: z.boolean().optional(),
});

const entriesSchema = z.array(entrySchema).max(64);
export type PluginManifestEntry = z.infer<typeof entriesSchema>[number];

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

export type PluginFailureStage = 'resolve' | 'load' | 'server' | 'node' | 'cli';

export interface PluginLoadFailure {
  id?: string;
  module: string;
  commands?: readonly string[];
  error: string;
  hint?: string;
  stage?: PluginFailureStage;
}

export function formatPluginRemediationHint(target: string): string {
  return `Run \`pier plugin remove ${target}\` or upgrade the plugin to a compatible PierPlugin v1 release.`;
}

export interface LoadedPluginsResult {
  plugins: PierPlugin[];
  pluginCommands: ReadonlyMap<string, readonly string[]>;
  failures: PluginLoadFailure[];
  lazy: boolean;
  skippedCount: number;
}

const managedSkillMarkerPattern =
  /<!--\s*pier-managed-skill:\s*plugin=([a-z0-9][a-z0-9._-]{0,63})@(\S+)\s*-->/;
const defaultInstallTimeoutMs = 120_000;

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

export function sanitizeRegistryUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid registry URL: ' + redactSecrets(raw));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Registry URL must use http:// or https://');
  }
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s'",;]+/gi, '$1<redacted>')
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>')
    .replace(
      /((?:_authToken|_auth|_password|password|passwd|auth_token|access_token|token|secret|api[_-]?key)\s*[:=]\s*)[^\s'",;&]+/gi,
      '$1<redacted>',
    )
    .replace(
      /([?&](?:token|access_token|auth|key|password|secret|sig|signature)=)[^&\s'"]+/gi,
      '$1<redacted>',
    )
    .replace(
      /\b(?:npm_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      '<redacted>',
    );
}

function summarizeNpmStderr(raw: string): string {
  const redacted = redactSecrets(raw);
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^npm (?:notice|warn)\b/i.test(line) &&
        !/^A complete log of this run can be found in:/i.test(line),
    );
  const errorLines = lines.filter((line) => /^npm (?:error|ERR!)\b/i.test(line));
  const selected = (errorLines.length ? errorLines : lines).slice(0, 6);
  const joined = selected.join(' | ');
  return joined.length > 420 ? joined.slice(0, 417) + '...' : joined;
}

function formatNpmInstallError(
  source: string,
  registry: string | undefined,
  error: unknown,
): string {
  const errObj = error as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
    code?: unknown;
    killed?: unknown;
  };
  const stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : '';
  const stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : '';
  const message = typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const combined = `${stderr}\n${stdout}\n${message}`;
  const summary = summarizeNpmStderr(stderr || stdout || message);
  const safeSource = redactSecrets(source);
  const safeRegistry = registry ? sanitizeRegistryUrl(registry) : undefined;
  const regSuffix = safeRegistry ? ` (${safeRegistry})` : '';

  if (
    /\bE401\b|\bE403\b|401 Unauthorized|403 Forbidden|Unable to authenticate|\bENEEDAUTH\b|need auth/i.test(
      combined,
    )
  ) {
    return (
      `Plugin install failed for ${safeSource}: private registry authentication failed (401/403)${regSuffix}. ` +
      `Check npm login / .npmrc credentials.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  if (/\bE404\b|404 Not Found|is not in this registry/i.test(combined)) {
    return (
      `Plugin install failed for ${safeSource}: package not found (404)${regSuffix}. ` +
      `Check package name, version, and --registry.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  if (
    Boolean(errObj?.killed) ||
    errObj?.code === 'ETIMEDOUT' ||
    /\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNRESET\b|\bERR_SOCKET_TIMEOUT\b|network timeout|fetch failed|timed out/i.test(
      combined,
    )
  ) {
    return (
      `Plugin install failed for ${safeSource}: network timeout or registry unreachable${regSuffix}. ` +
      `Check network connectivity and proxy settings.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  return (
    `Plugin install failed for ${safeSource}${regSuffix}. Check package, registry and PierPlugin v1 export.` +
    (summary ? ` Details: ${summary}` : '')
  );
}

export function pluginsFile(state: string, env = process.env) {
  const file = env.PIER_PLUGINS_CONFIG ?? join(state, 'plugins.json');
  if (!isAbsolute(file)) throw new Error('PIER_PLUGINS_CONFIG must be absolute');
  return file;
}

async function readEntries(state: string, env = process.env, install = false) {
  const file = pluginsFile(state, env);
  const raw = await readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT' && (install || !env.PIER_PLUGINS_CONFIG)) return '[]';
    throw e;
  });
  try {
    return { file, entries: entriesSchema.parse(JSON.parse(raw)) };
  } catch {
    throw new Error('Invalid plugin manifest: ' + file);
  }
}

async function readEntriesIsolated(
  state: string,
  env = process.env,
): Promise<{ file: string; entries: PluginManifestEntry[]; failures: PluginLoadFailure[] }> {
  let file: string;
  try {
    file = pluginsFile(state, env);
  } catch (error) {
    const rawFile = env.PIER_PLUGINS_CONFIG ?? join(state, 'plugins.json');
    return {
      file: rawFile,
      entries: [],
      failures: [
        {
          module: rawFile,
          error: error instanceof Error ? error.message : String(error),
          stage: 'load',
        },
      ],
    };
  }
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !env.PIER_PLUGINS_CONFIG) {
      return { file, entries: [], failures: [] };
    }
    return {
      file,
      entries: [],
      failures: [
        {
          module: file,
          error: error instanceof Error ? error.message : String(error),
          stage: 'load',
        },
      ],
    };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return {
      file,
      entries: [],
      failures: [
        {
          module: file,
          error: 'Invalid plugin manifest: ' + file,
          stage: 'load',
        },
      ],
    };
  }
  if (!Array.isArray(parsedJson) || parsedJson.length > 64) {
    return {
      file,
      entries: [],
      failures: [
        {
          module: file,
          error: 'Invalid plugin manifest: ' + file,
          stage: 'load',
        },
      ],
    };
  }
  const entries: PluginManifestEntry[] = [];
  const failures: PluginLoadFailure[] = [];
  for (const item of parsedJson) {
    const parsed = entrySchema.safeParse(item);
    if (parsed.success) {
      entries.push(parsed.data);
      continue;
    }
    const rawObj =
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : undefined;
    const rawId = typeof rawObj?.id === 'string' && rawObj.id.trim() ? rawObj.id.trim() : undefined;
    const rawModule =
      typeof rawObj?.module === 'string' && rawObj.module.trim() ? rawObj.module.trim() : file;
    const target = rawId ?? rawModule;
    failures.push({
      ...(rawId && { id: rawId }),
      module: rawModule,
      error: `Invalid plugin manifest entry in ${file}: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
      hint: formatPluginRemediationHint(target),
      stage: 'load',
    });
  }
  return { file, entries, failures };
}

async function save(file: string, entries: PluginManifestEntry[]) {
  entriesSchema.parse(entries);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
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

class PluginLoadError extends Error {
  readonly pluginId?: string;
  constructor(message: string, pluginId?: string) {
    super(message);
    this.name = 'PluginLoadError';
    this.pluginId = pluginId;
  }
}

async function load(entry: PluginManifestEntry): Promise<PierPlugin> {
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

async function probePluginCommands(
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

async function resolveEnvPluginModule(rawSpec: string): Promise<string> {
  const expanded = expand(rawSpec.trim());
  if (!expanded) throw new Error('Empty plugin specifier in PIER_PLUGINS');
  if (isAbsolute(expanded)) {
    if (!existsSync(expanded)) {
      throw new Error('Missing plugin path from PIER_PLUGINS: ' + expanded);
    }
    return (await stat(expanded)).isDirectory() ? await resolvePackageEntry(expanded) : expanded;
  }
  const pkgName = NPM_SPEC_PATTERN.test(expanded) ? splitNpmSpec(expanded).name : expanded;
  const localDir = join(process.cwd(), 'node_modules', pkgName);
  if (existsSync(localDir) && (await stat(localDir)).isDirectory()) {
    return await resolvePackageEntry(localDir);
  }
  for (const anchor of [join(process.cwd(), 'package.json'), import.meta.url]) {
    try {
      const req = createRequire(anchor);
      return req.resolve(pkgName);
    } catch {
      /* try next resolver */
    }
  }
  throw new Error(
    `Cannot resolve plugin "${rawSpec}" from PIER_PLUGINS. Ensure it is installed (e.g. npm install ${pkgName}) or pass an absolute module path.`,
  );
}

interface LoadedPluginsDetailed extends LoadedPluginsResult {
  entries: PluginManifestEntry[];
  origins: Map<string, PluginManifestEntry>;
  envModules: Set<string>;
  blocked: Map<string, PierPlugin>;
}

export function pluginConflictFailure(
  active: readonly PierPlugin[],
  plugin: PierPlugin,
  entry?: PluginManifestEntry,
): PluginLoadFailure | undefined {
  const other = active.find((p) => pluginsConflict(plugin, p));
  if (!other) return;
  return {
    id: plugin.id,
    module: entry?.module ?? plugin.id,
    commands: entry?.commands,
    error: `Plugin ${plugin.id} conflicts with ${other.id}`,
    hint: `Run \`pier plugin remove ${plugin.id}\` or \`pier plugin remove ${other.id}\` and restart Pier.`,
    stage: 'load',
  };
}

export async function loadServerPluginsIsolated(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedPluginsResult> {
  return loadPluginsIsolated(state, env);
}

export async function loadServerPlugins(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { onFailure?: (failure: PluginLoadFailure) => void } = {},
): Promise<PierPlugin[]> {
  const { plugins, failures } = await loadServerPluginsIsolated(state, env);
  for (const failure of failures) {
    if (opts.onFailure) {
      opts.onFailure(failure);
    } else {
      const target = failure.id ?? failure.module;
      const suffix =
        failure.hint && !failure.error.includes('pier plugin remove') ? ` ${failure.hint}` : '';
      console.error(`[pier] Warning: skipping plugin "${target}": ${failure.error}${suffix}`);
    }
  }
  return plugins;
}

export async function loadPluginsIsolated(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { command?: string } = {},
): Promise<LoadedPluginsResult> {
  const { plugins, pluginCommands, failures, lazy, skippedCount } = await loadPluginsDetailed(
    state,
    env,
    opts,
  );
  return { plugins, pluginCommands, failures, lazy, skippedCount };
}

export async function loadPluginHost(state: string, env: NodeJS.ProcessEnv = process.env) {
  const { plugins, failures, entries, origins, envModules, blocked } = await loadPluginsDetailed(
    state,
    env,
  );
  return {
    plugins,
    pluginFailures: failures,
    pluginManagement: createPluginManagement({
      state,
      env,
      aliases: builtinPluginAliases,
      active: plugins,
      blocked,
      origins,
      envModules,
      initial: entries,
      startupFailures: failures,
      readEntries,
      readEntriesIsolated,
      saveEntries: save,
      loadEntry: load,
      probeCommands: probePluginCommands,
      redactSecrets,
    }),
  };
}

async function loadPluginsDetailed(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { command?: string } = {},
): Promise<LoadedPluginsDetailed> {
  const { entries, failures } = await readEntriesIsolated(state, env);
  const envSpecs = (env.PIER_PLUGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const canLazy =
    Boolean(opts.command) &&
    envSpecs.length === 0 &&
    entries.every((entry) => Array.isArray(entry.commands)) &&
    // A command in a blocked plugin must not bypass an earlier, unrelated command's declaration.
    !entries.some((a) => entries.some((b) => pluginsConflict(a, b)));

  let selectedEntries: PluginManifestEntry[];
  let skippedCount = 0;
  const envModules = new Set<string>();
  if (canLazy && opts.command) {
    selectedEntries = entries.filter((entry) => entry.commands!.includes(opts.command!));
    skippedCount = entries.length - selectedEntries.length;
  } else {
    selectedEntries = [...entries];
    const seenModules = new Set(entries.map((entry) => entry.module));
    for (const spec of envSpecs) {
      try {
        const modulePath = await resolveEnvPluginModule(spec);
        envModules.add(modulePath);
        if (seenModules.has(modulePath)) continue;
        seenModules.add(modulePath);
        selectedEntries.push({ module: modulePath, source: spec });
      } catch (error) {
        failures.push({
          module: spec,
          error: error instanceof Error ? error.message : String(error),
          hint: formatPluginRemediationHint(spec),
          stage: 'resolve',
        });
      }
    }
  }

  const plugins: PierPlugin[] = [];
  const pluginCommands = new Map<string, readonly string[]>();
  const origins = new Map<string, PluginManifestEntry>();
  const blocked = new Map<string, PierPlugin>();
  for (const entry of selectedEntries) {
    try {
      const plugin = await load(entry);
      if (plugins.some((p) => p.id === plugin.id)) {
        failures.push({
          id: plugin.id,
          module: entry.module,
          commands: entry.commands,
          error: 'Duplicate plugin: ' + plugin.id,
          hint: formatPluginRemediationHint(plugin.id),
          stage: 'load',
        });
        continue;
      }
      const conflict = pluginConflictFailure(plugins, plugin, entry);
      if (conflict) {
        failures.push(conflict);
        blocked.set(plugin.id, plugin);
        continue;
      }
      origins.set(plugin.id, entry);
      if (entry.commands) pluginCommands.set(plugin.id, entry.commands);
      const options = Object.freeze(entry.options ?? {});
      plugins.push({
        ...plugin,
        server: plugin.server ? (host) => plugin.server!({ ...host, options }) : undefined,
        cli: plugin.cli ? (ctx) => plugin.cli!({ ...ctx, options }) : undefined,
      });
    } catch (error) {
      const pluginId = error instanceof PluginLoadError ? (error.pluginId ?? entry.id) : entry.id;
      const target = pluginId ?? entry.module;
      failures.push({
        ...(pluginId && { id: pluginId }),
        module: entry.module,
        ...(entry.commands && { commands: entry.commands }),
        error: error instanceof Error ? error.message : String(error),
        hint: formatPluginRemediationHint(target),
        stage: 'load',
      });
    }
  }
  return {
    plugins,
    pluginCommands,
    failures,
    lazy: canLazy,
    skippedCount,
    entries,
    origins,
    envModules,
    blocked,
  };
}

export async function listPluginEntries(state: string, env = process.env) {
  const { file, entries } = await readEntries(state, env);
  const summaries = [];
  for (const { options, ...entry } of entries) {
    try {
      const { name, id, version } = await load(entry);
      summaries.push({ ...entry, name, id, version });
    } catch (error) {
      const detectedId = error instanceof PluginLoadError ? error.pluginId : undefined;
      summaries.push({
        ...entry,
        ...(detectedId && !entry.id && { id: detectedId }),
        error: (error as Error).message,
      });
    }
  }
  return { file, entries: summaries };
}

function expand(target: string) {
  const [alias] = target.split('@');
  return Object.hasOwn(builtinPluginAliases, alias)
    ? builtinPluginAliases[alias as keyof typeof builtinPluginAliases] + target.slice(alias.length)
    : target;
}

type InstallOptions = {
  options?: Record<string, unknown>;
  upgrade?: boolean;
  registry?: string;
  env?: NodeJS.ProcessEnv;
};

function resolveInstallTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PIER_PLUGIN_INSTALL_TIMEOUT_MS?.trim();
  if (!raw) return defaultInstallTimeoutMs;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 600_000) return parsed;
  return defaultInstallTimeoutMs;
}

export async function cleanupUnusedInstallDirs(
  state: string,
  entries: readonly PluginManifestEntry[],
): Promise<string[]> {
  const root = join(state, 'plugin-packages');
  if (!existsSync(root)) return [];
  const rootAbs = resolve(root);
  const activeModules = entries.map((entry) => resolve(entry.module));
  let dirents;
  try {
    dirents = await readdir(rootAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink() || !dirent.name.startsWith('install-')) {
      continue;
    }
    const installDir = resolve(rootAbs, dirent.name);
    const inUse = activeModules.some((mod) => {
      const rel = relative(installDir, mod);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!inUse) {
      await rm(installDir, { recursive: true, force: true });
      removed.push(installDir);
    }
  }
  return removed;
}

async function install(
  state: string,
  target: string,
  opts: InstallOptions,
): Promise<PluginManifestEntry> {
  const local = existsSync(target);
  const source = local ? resolve(target) : expand(target);
  if (local && !/\.(tgz|tar\.gz)$/.test(source))
    return {
      module: (await stat(source)).isDirectory() ? await resolvePackageEntry(source) : source,
      source,
    };
  if (!local && !NPM_SPEC_PATTERN.test(source))
    throw new Error('Invalid plugin package or missing local module');
  const root = join(state, 'plugin-packages');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Isolate each install so a failed upgrade cannot replace a registered module.
  const dir = await mkdtemp(join(root, 'install-'));
  const env = opts.env ?? process.env;
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}');
    try {
      await promisify(execFile)(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        [
          'install',
          '--prefix',
          dir,
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--save-exact',
          ...(opts.registry ? ['--registry', opts.registry] : []),
          source,
        ],
        {
          env,
          maxBuffer: 10 * 1024 * 1024,
          timeout: resolveInstallTimeoutMs(env),
        },
      );
    } catch (npmError) {
      throw new Error(formatNpmInstallError(source, opts.registry, npmError));
    }
    const names = Object.keys(
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).dependencies ?? {},
    );
    if (names.length !== 1 || !NPM_SPEC_PATTERN.test(names[0])) {
      throw new Error(
        'Plugin install failed for ' +
          redactSecrets(source) +
          '. Installed package manifest must declare a single valid dependency.',
      );
    }
    const entry: PluginManifestEntry = {
      module: await resolvePackageEntry(join(dir, 'node_modules', names[0])),
      source,
    };
    const plugin = await load(entry);
    await resolvePluginSkillBundles(plugin);
    return entry;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error instanceof Error
      ? error
      : new Error(
          'Plugin install failed for ' +
            redactSecrets(source) +
            '. Check package, registry and PierPlugin v1 export.',
        );
  }
}

export async function addPluginEntries(
  state: string,
  targets: readonly string[],
  opts: InstallOptions = {},
) {
  if (!targets.length || (targets.length > 1 && opts.options !== undefined))
    throw new Error('Specify one plugin with --options');
  const explicitSavedRegistry = opts.registry ? sanitizeRegistryUrl(opts.registry) : undefined;
  const env = opts.env ?? process.env;
  const { entries, file } = await readEntries(state, env, true);
  const added = [];
  let restartRequired = false;
  for (const target of targets) {
    const isLocalPath = existsSync(target);
    const expandedTarget = isLocalPath ? resolve(target) : expand(target);
    const targetPkgName =
      !isLocalPath && NPM_SPEC_PATTERN.test(expandedTarget)
        ? splitNpmSpec(expandedTarget).name
        : undefined;
    const existing = entries.find(
      (e) =>
        e.source === expandedTarget ||
        e.id === target ||
        (targetPkgName !== undefined &&
          e.source !== undefined &&
          !isAbsolute(e.source) &&
          NPM_SPEC_PATTERN.test(e.source) &&
          splitNpmSpec(e.source).name === targetPkgName),
    );
    const installTarget =
      !isLocalPath &&
      existing &&
      existing.id === target &&
      existing.source &&
      !isAbsolute(existing.source)
        ? existing.source
        : target;
    const effectiveRegistry = opts.registry ?? existing?.registry;
    const savedRegistry =
      explicitSavedRegistry ??
      (effectiveRegistry ? sanitizeRegistryUrl(effectiveRegistry) : undefined);
    const reuseExisting = Boolean(
      existing &&
      !opts.upgrade &&
      existing.source &&
      !isAbsolute(existing.source) &&
      existing.source === expandedTarget &&
      (!explicitSavedRegistry || explicitSavedRegistry === existing.registry) &&
      existsSync(existing.module),
    );
    const next = reuseExisting
      ? existing!
      : await install(state, installTarget, {
          ...opts,
          ...(effectiveRegistry ? { registry: effectiveRegistry } : {}),
        });
    const plugin = await load(next);
    await resolvePluginSkillBundles(plugin);
    const { id, name } = plugin;
    const i = entries.findIndex(
      (e) =>
        e.id === id ||
        e.module === next.module ||
        (next.source !== undefined && e.source === next.source) ||
        (existing !== undefined && e === existing && (!e.id || e.id === id)),
    );
    const prevEntry = i >= 0 ? entries[i] : undefined;
    const effectiveOptions = resolveRegisteredOptions(opts.options, prevEntry?.options);
    const commands = await probePluginCommands(plugin, state, effectiveOptions, env);
    const hasServer = typeof plugin.server === 'function';
    const hasWeb = Boolean(plugin.web);
    const hasNode = typeof plugin.node === 'function';
    if (
      hasServer ||
      hasWeb ||
      hasNode ||
      prevEntry?.hasServer ||
      prevEntry?.hasWeb ||
      prevEntry?.hasNode
    ) {
      restartRequired = true;
    }
    const entryRegistry =
      savedRegistry ?? (prevEntry?.registry && !isLocalPath ? prevEntry.registry : undefined);
    const entry: PluginManifestEntry = {
      id,
      module: next.module,
      ...pluginDeclarations(plugin),
      ...(next.source !== undefined && { source: next.source }),
      ...(effectiveOptions !== undefined && { options: effectiveOptions }),
      ...(entryRegistry !== undefined && { registry: entryRegistry }),
      ...(commands !== undefined && { commands }),
      hasServer,
      hasWeb,
      hasNode,
    };
    if (i >= 0) entries[i] = entry;
    else entries.push(entry);
    added.push({
      id,
      name,
      module: entry.module,
      updated: i >= 0,
      hasServer,
      hasWeb,
      hasNode,
      ...(commands !== undefined && { commands }),
      ...(entryRegistry !== undefined && { registry: entryRegistry }),
    });
  }
  await save(file, entries);
  const cleanedInstallDirs = await cleanupUnusedInstallDirs(state, entries);
  return {
    file,
    added,
    restartRequired,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
  };
}

export async function removePluginEntry(state: string, target: string, env = process.env) {
  const { file, entries } = await readEntries(state, env);
  const expanded = expand(target);
  let index = entries.findIndex(
    (e) =>
      e.id === target ||
      e.module === resolve(target) ||
      e.source === resolve(target) ||
      e.source === expanded ||
      (e.source &&
        !isAbsolute(e.source) &&
        NPM_SPEC_PATTERN.test(e.source) &&
        splitNpmSpec(e.source).name === expanded),
  );
  let detectedId: string | undefined;
  if (index < 0 && entries.some((e) => !e.id)) {
    const listed = await listPluginEntries(state, env);
    index = listed.entries.findIndex((e) => e.id === target);
    if (index >= 0) detectedId = listed.entries[index]?.id;
  }
  if (index < 0) throw new Error('Plugin not registered: ' + target);
  const removedEntry = entries[index];
  let removedId = removedEntry.id ?? detectedId;
  let restartRequired: boolean;
  if (
    removedEntry.hasServer !== undefined ||
    removedEntry.hasWeb !== undefined ||
    removedEntry.hasNode !== undefined
  ) {
    restartRequired = Boolean(
      removedEntry.hasServer || removedEntry.hasWeb || removedEntry.hasNode,
    );
  } else {
    try {
      const loaded = await load(removedEntry);
      removedId ??= loaded.id;
      restartRequired = Boolean(loaded.server || loaded.web || loaded.node);
    } catch (error) {
      if (!removedId && error instanceof PluginLoadError) removedId = error.pluginId;
      restartRequired = true;
    }
  }
  if (!removedId) {
    try {
      removedId = (await load(removedEntry)).id;
    } catch (error) {
      if (error instanceof PluginLoadError) removedId = error.pluginId;
    }
  }
  entries.splice(index, 1);
  await save(file, entries);
  const cleanedInstallDirs = await cleanupUnusedInstallDirs(state, entries);
  return {
    file,
    removed: target,
    ...(removedId && { id: removedId }),
    remaining: entries.length,
    restartRequired,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
  };
}
