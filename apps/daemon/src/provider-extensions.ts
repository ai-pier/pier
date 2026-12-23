import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PierError, providerIdPattern } from '@ai-pier/core';
import { providerExtensionVersion, type ProviderExtension } from '@ai-pier/core/runtime';
import { z } from 'zod';
import { hashProviderScopeValue } from './provider-models.ts';
import type { ExtensionRegistrationMetadata, ProviderStore } from './provider-store.ts';

export {
  addProviderExtensionEntries,
  addProviderExtensionEntry,
  cleanupUnusedProviderExtensionInstallDirs,
  listProviderExtensionEntries,
  removeProviderExtensionEntry,
  type AddProviderExtensionItem,
  type AddProviderExtensionOptions,
  type AddProviderExtensionsResult,
  type ProviderExtensionEntrySummary,
  type RemoveProviderExtensionResult,
} from './provider-extension-manage.ts';

export interface ProviderExtensionConfigEntry {
  module: string;
  options?: Record<string, unknown>;
  id?: string;
  label?: string;
  package?: string;
  version?: string;
  registry?: string;
  installDir?: string;
}

const registryUrlSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Registry must be an http(s) URL');

const configSchema = z
  .array(
    z.strictObject({
      module: z.string().refine(isAbsolute, 'Provider extension module paths must be absolute'),
      options: z.record(z.string(), z.unknown()).optional(),
      id: z.string().regex(providerIdPattern).optional(),
      label: z.string().min(1).max(256).optional(),
      package: z.string().min(1).max(214).optional(),
      version: z.string().min(1).max(128).optional(),
      registry: registryUrlSchema.optional(),
      installDir: z
        .string()
        .refine(isAbsolute, 'Provider extension installDir must be absolute')
        .optional(),
    }),
  )
  .max(64);

export function providerExtensionsFile(stateDir: string, env: NodeJS.ProcessEnv = process.env) {
  const file = env.PIER_PROVIDER_EXTENSIONS ?? join(stateDir, 'provider-extensions.json');
  if (!isAbsolute(file)) throw new Error('PIER_PROVIDER_EXTENSIONS must be an absolute path');
  return file;
}

export function providerExtensionsDir(stateDir: string): string {
  return join(stateDir, 'provider-extensions');
}

export async function readPackageMetadata(
  pkgDir: string,
): Promise<{ name?: string; version?: string }> {
  try {
    const raw = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    const name =
      typeof raw.name === 'string' && raw.name.trim().length > 0 && raw.name.trim().length <= 214
        ? raw.name.trim()
        : undefined;
    const version =
      typeof raw.version === 'string' &&
      raw.version.trim().length > 0 &&
      raw.version.trim().length <= 128
        ? raw.version.trim()
        : undefined;
    return { ...(name && { name }), ...(version && { version }) };
  } catch {
    return {};
  }
}

async function resolveModulePackageVersion(modulePath: string): Promise<string | undefined> {
  let currentDir = dirname(modulePath);
  for (let depth = 0; depth < 4; depth++) {
    const meta = await readPackageMetadata(currentDir);
    if (meta.version) return meta.version;
    const parent = dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }
  return undefined;
}

function canonicalizeOptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeOptions);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeOptions((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export async function readProviderExtensionEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: ProviderExtensionConfigEntry[] }> {
  const file = providerExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  return { file, entries: configSchema.parse(JSON.parse(raw)) };
}

export async function writeProviderExtensionEntries(
  file: string,
  entries: readonly ProviderExtensionConfigEntry[],
) {
  configSchema.parse(entries);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(temp, 0o600);
  await rename(temp, file);
}

export async function importProviderExtension(modulePath: string): Promise<ProviderExtension> {
  if (!isAbsolute(modulePath))
    throw new PierError('invalid_request', '扩展模块路径必须是绝对路径。', 400);
  const imported = (await import(pathToFileURL(modulePath).href)) as {
    default?: ProviderExtension | { default?: ProviderExtension; protocolVersion?: unknown };
  };
  const candidate =
    imported.default &&
    typeof imported.default === 'object' &&
    imported.default.protocolVersion === undefined &&
    'default' in imported.default
      ? imported.default.default
      : (imported.default as ProviderExtension | undefined);
  if (
    candidate?.protocolVersion !== providerExtensionVersion ||
    typeof candidate.id !== 'string' ||
    !providerIdPattern.test(candidate.id) ||
    (candidate.label !== undefined && typeof candidate.label !== 'string') ||
    typeof candidate.create !== 'function'
  ) {
    throw new PierError(
      'invalid_extension',
      '无效的代理网关扩展模块或协议版本：' + modulePath,
      400,
    );
  }
  return candidate;
}

/**
 * Loads explicitly configured gateway/provider extensions from
 * `PIER_PROVIDER_EXTENSIONS` or `<stateDir>/provider-extensions.json`.
 * Mirrors `runtimes.json` so internal or third-party gateways stay cleanly isolated from core.
 */
export async function loadProviderExtensions(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  store: ProviderStore,
): Promise<string[]> {
  const file = providerExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (!env.PIER_PROVIDER_EXTENSIONS && error.code === 'ENOENT') return '[]';
    throw error;
  });
  const entries = configSchema.parse(JSON.parse(raw));
  const loaded: string[] = [];
  const seen = new Set<string>();
  try {
    for (const entry of entries) {
      const extension = await importProviderExtension(entry.module);
      if (seen.has(extension.id)) {
        throw new Error('Duplicate provider extension: ' + extension.id);
      }
      const contribution = await extension.create({
        env: Object.freeze({ ...env }),
        stateDir,
        options: Object.freeze(entry.options ?? {}),
      });
      const version = entry.version ?? (await resolveModulePackageVersion(entry.module));
      const moduleMtimeNs = await stat(entry.module, { bigint: true })
        .then((st) => st.mtimeNs.toString())
        .catch(() => undefined);
      const optionsDigest = entry.options
        ? hashProviderScopeValue(canonicalizeOptions(entry.options))
        : undefined;
      const metadata: ExtensionRegistrationMetadata = {
        modulePath: entry.module,
        extensionsFile: file,
        ...(version && { version }),
        ...(moduleMtimeNs && { moduleMtimeNs }),
        ...(optionsDigest && { optionsDigest }),
      };
      store.registerExtension(extension.id, contribution, metadata);
      seen.add(extension.id);
      loaded.push(extension.id);
    }
    return loaded;
  } catch (error) {
    await store.close();
    throw error;
  }
}
