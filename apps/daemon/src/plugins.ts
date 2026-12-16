import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, stat, rename, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { pluginProtocolVersion, pluginIdPattern, type PierPlugin } from '@ai-pier/core/plugin';
import { bundledPluginDisplay } from '../../../plugins/catalog.ts';
import { resolvePackageEntry, NPM_SPEC_PATTERN, splitNpmSpec } from './runtimes.ts';

export const builtinPluginAliases = {
  matters: '@ai-pier/plugin-matters',
  terminal: '@ai-pier/plugin-terminal',
  preview: '@ai-pier/plugin-preview',
};
const entriesSchema = z
  .array(
    z.strictObject({
      id: z.string().regex(pluginIdPattern).optional(),
      module: z.string().refine(isAbsolute),
      source: z.string().optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(64);
type Entry = z.infer<typeof entriesSchema>[number];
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
async function save(file: string, entries: Entry[]) {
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
    (plugin.web !== undefined && (!plugin.web || typeof plugin.web !== 'object')) ||
    (plugin.server !== undefined && typeof plugin.server !== 'function') ||
    (plugin.cli !== undefined && typeof plugin.cli !== 'function') ||
    (plugin.skill !== undefined && !['string', 'function'].includes(typeof plugin.skill))
  )
    throw new Error('Invalid PierPlugin v1 export');
  if (plugin.web)
    for (const file of [
      plugin.web.entryFile,
      ...(plugin.web.cssFile === undefined ? [] : [plugin.web.cssFile]),
    ]) {
      if (!isAbsolute(file) || !(await stat(file)).isFile())
        throw new Error('Invalid plugin asset: ' + plugin.id);
    }
}
async function load(entry: Entry): Promise<PierPlugin> {
  try {
    const plugin = (await import(pathToFileURL(entry.module).href)).default as PierPlugin;
    await validatePlugin(plugin);
    if (entry.id && entry.id !== plugin.id) throw new Error('Plugin identity changed');
    return plugin;
  } catch {
    throw new Error(
      'Cannot load PierPlugin v1 at ' +
        entry.module +
        '. Check module, protocol, id and compiled assets, or run pier plugin remove ' +
        (entry.id ?? entry.module),
    );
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

export async function loadServerPlugins(state: string, env = process.env) {
  return (await loadPluginHost(state, env)).plugins;
}

export async function loadPluginHost(state: string, env = process.env) {
  const { entries } = await readEntries(state, env);
  const envSpecs = (env.PIER_PLUGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const allEntries: Entry[] = [...entries];
  const envModules = new Set<string>();
  for (const spec of envSpecs) {
    const modulePath = await resolveEnvPluginModule(spec);
    envModules.add(modulePath);
    if (allEntries.some((entry) => entry.module === modulePath)) continue;
    allEntries.push({ module: modulePath, source: spec });
  }
  const plugins: PierPlugin[] = [];
  const origins = new Map<string, Entry>();
  for (const entry of allEntries) {
    const plugin = await load(entry);
    if (plugins.some((p) => p.id === plugin.id)) throw new Error('Duplicate plugin: ' + plugin.id);
    origins.set(plugin.id, entry);
    const options = Object.freeze(entry.options ?? {});
    plugins.push({
      ...plugin,
      server: plugin.server ? (host) => plugin.server!({ ...host, options }) : undefined,
      cli: plugin.cli ? (ctx) => plugin.cli!({ ...ctx, options }) : undefined,
    });
  }
  return {
    plugins,
    pluginManagement: createPluginManagement(state, env, plugins, origins, envModules, entries),
  };
}

type OfficialId = keyof typeof builtinPluginAliases;
const officialIds = Object.keys(builtinPluginAliases) as OfficialId[];

// Web installs only select packaged code from this CLI. Never resolve a request against cwd or npm.
async function bundledPlugin(id: OfficialId) {
  const root = fileURLToPath(new URL('../../../plugins/' + id + '/', import.meta.url));
  try {
    const module = existsSync(join(root, 'package.json'))
      ? await resolvePackageEntry(root)
      : fileURLToPath(import.meta.resolve(builtinPluginAliases[id]));
    const entry = { id, module, source: module };
    return { entry, plugin: await load(entry) };
  } catch {
    return undefined;
  }
}

async function isOfficialEntry(id: OfficialId, entry: Entry) {
  const name = builtinPluginAliases[id];
  if (entry.source && splitNpmSpec(entry.source).name === name) return true;
  // CLI tarball and local package registrations can have an absolute source.
  const root = dirname(dirname(entry.module));
  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    return pkg.name === name && (await resolvePackageEntry(root)) === entry.module;
  } catch {
    return false;
  }
}

type PluginChange = { action: 'install' | 'remove'; id: string };
export type PluginManagement = (change?: PluginChange) => Promise<{
  plugins: Array<
    Pick<PierPlugin, 'id' | 'name' | 'version' | 'description'> & {
      display?: (typeof bundledPluginDisplay)[OfficialId];
      installed: boolean;
      active: boolean;
      managed: boolean;
      official: boolean;
    }
  >;
  restartRequired: boolean;
}>;

function createPluginManagement(
  state: string,
  env: NodeJS.ProcessEnv,
  active: PierPlugin[],
  origins: Map<string, Entry>,
  envModules: Set<string>,
  initial: Entry[],
): PluginManagement {
  const startup = JSON.stringify(initial);
  async function run(change?: PluginChange) {
    if (change && !Object.hasOwn(builtinPluginAliases, change.id))
      throw new PierError('plugin_not_found', '未找到可管理的官方插件。', 404);
    const { file, entries } = await readEntries(state, env);
    const before = JSON.stringify(entries);
    const registered = new Map<string, Entry>();
    for (const entry of entries) {
      const id = entry.id ?? active.find((p) => origins.get(p.id)?.module === entry.module)?.id;
      if (!id || registered.has(id))
        throw new PierError('plugin_config_changed', '插件配置已变更，请重启服务后再试。', 409);
      registered.set(id, entry);
    }
    const plugins = [];
    const ids = new Set<string>([...officialIds, ...origins.keys(), ...registered.keys()]);
    for (const id of ids) {
      const current = active.find((p) => p.id === id);
      const origin = origins.get(id);
      const entry = registered.get(id);
      const source = entry ?? origin;
      const known = officialIds.find((key) => key === id);
      const official = !!known && (!source || (await isOfficialEntry(known, source)));
      const bundle = known && official && !current ? await bundledPlugin(known) : undefined;
      const available = origin ?? bundle?.entry;
      const managed =
        official && !(origin && envModules.has(origin.module)) && !!(entry || available);
      let installed = !!entry;
      if (change?.id === id) {
        if (!managed)
          throw new PierError('plugin_unavailable', '该插件由外部加载或当前安装包不可用。', 409);
        installed = change.action === 'install';
        if (installed && !entry && available) entries.push(available);
        if (!installed && entry) entries.splice(entries.indexOf(entry), 1);
      }
      const metadata = current ?? bundle?.plugin;
      plugins.push({
        id,
        name: metadata?.name ?? id,
        version: metadata?.version,
        description: metadata?.description,
        display: known && official ? bundledPluginDisplay[known] : undefined,
        installed,
        active: !!current,
        managed,
        official,
      });
    }
    const after = change ? JSON.stringify(entries) : before;
    if (before !== after) await save(file, entries);
    return { plugins, restartRequired: after !== startup };
  }
  // Serialize the complete manifest read-modify-write, including recovery after a rejected request.
  let ready = Promise.resolve();
  return (change) => {
    const result = ready.then(() => run(change));
    ready = result.then(
      () => {},
      () => {},
    );
    return result;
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
      summaries.push({ ...entry, error: (error as Error).message });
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
async function install(state: string, target: string, opts: InstallOptions): Promise<Entry> {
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
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}');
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
      { env: opts.env ?? process.env },
    );
    const names = Object.keys(
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).dependencies,
    );
    if (names.length !== 1 || !NPM_SPEC_PATTERN.test(names[0])) throw new Error();
    const entry = {
      module: await resolvePackageEntry(join(dir, 'node_modules', names[0])),
      source,
    };
    await load(entry);
    return entry;
  } catch {
    await rm(dir, { recursive: true, force: true });
    throw new Error(
      'Plugin install failed for ' + source + '. Check package, registry and PierPlugin v1 export.',
    );
  }
}
export async function addPluginEntries(
  state: string,
  targets: readonly string[],
  opts: InstallOptions = {},
) {
  if (!targets.length || (targets.length > 1 && opts.options))
    throw new Error('Specify one plugin with --options');
  const { entries, file } = await readEntries(state, opts.env, true);
  const added = [];
  for (const target of targets) {
    const existing = entries.find((e) => e.source === expand(target));
    const next =
      existing && !opts.upgrade && !isAbsolute(existing.source!)
        ? existing
        : await install(state, target, opts);
    const { id, name } = await load(next);
    const i = entries.findIndex(
      (e) => e.id === id || e.module === next.module || e.source === next.source,
    );
    const entry = { ...next, id, options: opts.options ?? entries[i]?.options };
    if (i >= 0) entries[i] = entry;
    else entries.push(entry);
    added.push({ id, name, module: entry.module, updated: i >= 0 });
  }
  await save(file, entries);
  return { file, added, restartRequired: true };
}
export async function removePluginEntry(state: string, target: string, env = process.env) {
  const { file, entries } = await readEntries(state, env);
  let index = entries.findIndex(
    (e) =>
      e.id === target ||
      e.module === resolve(target) ||
      e.source === resolve(target) ||
      e.source === expand(target) ||
      (e.source && !isAbsolute(e.source) && splitNpmSpec(e.source).name === expand(target)),
  );
  if (index < 0 && entries.some((e) => !e.id)) {
    const listed = await listPluginEntries(state, env);
    index = listed.entries.findIndex((e) => e.id === target);
  }
  if (index < 0) throw new Error('Plugin not registered: ' + target);
  entries.splice(index, 1);
  await save(file, entries);
  return { file, removed: target, remaining: entries.length, restartRequired: true };
}
