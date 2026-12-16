import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, stat, rename, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { pluginProtocolVersion, pluginIdPattern, type PierPlugin } from '@ai-pier/core/plugin';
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
  const { entries } = await readEntries(state, env);
  const envSpecs = (env.PIER_PLUGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const allEntries: Entry[] = [...entries];
  const seenModules = new Set(entries.map((entry) => entry.module));
  for (const spec of envSpecs) {
    const modulePath = await resolveEnvPluginModule(spec);
    if (seenModules.has(modulePath)) continue;
    seenModules.add(modulePath);
    allEntries.push({ module: modulePath, source: spec });
  }
  const plugins: PierPlugin[] = [];
  for (const entry of allEntries) {
    const plugin = await load(entry);
    if (plugins.some((p) => p.id === plugin.id)) throw new Error('Duplicate plugin: ' + plugin.id);
    const options = Object.freeze(entry.options ?? {});
    plugins.push({
      ...plugin,
      server: plugin.server ? (host) => plugin.server!({ ...host, options }) : undefined,
      cli: plugin.cli ? (ctx) => plugin.cli!({ ...ctx, options }) : undefined,
    });
  }
  return plugins;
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
