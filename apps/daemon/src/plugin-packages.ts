import {
  formatNpmInstallError,
  redactSecrets,
  resolveNpmInstallTimeoutMs,
  runNpm,
  sanitizeRegistryUrl,
  type NpmRunner,
} from './npm-command.ts';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { PluginManifestEntry } from './plugins.ts';
import { NPM_SPEC_PATTERN, resolvePackageEntry, splitNpmSpec } from './runtimes.ts';

export { redactSecrets, sanitizeRegistryUrl };

async function canonicalCleanupPath(target: string): Promise<string> {
  const abs = await realpath(target).catch(() => resolve(target));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export async function cleanupUnusedInstallDirs(
  state: string,
  entries: readonly PluginManifestEntry[],
): Promise<string[]> {
  const root = join(state, 'plugin-packages');
  if (!existsSync(root)) return [];
  const rootAbs = await realpath(root).catch(() => resolve(root));
  const activeModules = await Promise.all(
    entries.map((entry) => canonicalCleanupPath(entry.module)),
  );
  const dirents = await readdir(rootAbs, { withFileTypes: true });
  const removed: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink() || !dirent.name.startsWith('install-')) {
      continue;
    }
    const installDir = resolve(rootAbs, dirent.name);
    const installCanonical = await canonicalCleanupPath(installDir);
    const inUse = activeModules.some((mod) => {
      const rel = relative(installCanonical, mod);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!inUse) {
      await rm(installDir, { recursive: true, force: true });
      removed.push(installDir);
    }
  }
  return removed;
}

export async function installPackage<T>(
  state: string,
  source: string,
  opts: {
    registry?: string;
    env?: NodeJS.ProcessEnv;
    installTimeoutMs?: number;
    npmRunner?: NpmRunner;
  },
  register: (entry: PluginManifestEntry) => Promise<T>,
): Promise<T> {
  const root = join(state, 'plugin-packages');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Isolate each install so a failed upgrade cannot replace a registered module.
  const dir = await mkdtemp(join(root, 'install-'));
  const env = opts.env ?? process.env;
  const registry = opts.registry?.trim() || undefined;
  const timeoutMs = resolveNpmInstallTimeoutMs({
    timeoutMs: opts.installTimeoutMs,
    env,
    envKeys: ['PIER_PLUGIN_INSTALL_TIMEOUT_MS'],
  });
  const runner = opts.npmRunner ?? runNpm;
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}');
    try {
      await runner(
        [
          'install',
          '--prefix',
          dir,
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--save-exact',
          ...(registry ? ['--registry', registry] : []),
          source,
        ],
        {
          cwd: dir,
          env,
          maxBuffer: 10 * 1024 * 1024,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
        },
      );
    } catch (npmError) {
      throw new Error(
        formatNpmInstallError({
          kind: 'plugin',
          source,
          registry,
          timeoutMs,
          error: npmError,
        }),
      );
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
    if (!isAbsolute(source) && names[0] !== splitNpmSpec(source).name)
      throw new Error('Installed package name does not match request');
    const pkgRoot = await realpath(join(dir, 'node_modules', names[0]));
    const module = await realpath(await resolvePackageEntry(pkgRoot));
    const rel = relative(pkgRoot, module);
    if (isAbsolute(rel) || rel.startsWith('..')) throw new Error('Plugin entry outside package');
    return await register({ module, source });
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
