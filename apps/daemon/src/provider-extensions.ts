import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PierError, providerIdPattern } from '@ai-pier/core';
import { providerExtensionVersion, type ProviderExtension } from '@ai-pier/core/runtime';
import { z } from 'zod';
import type { ProviderStore } from './provider-store.ts';

export interface ProviderExtensionConfigEntry {
  module: string;
  options?: Record<string, unknown>;
}

const configSchema = z
  .array(
    z.strictObject({
      module: z.string().refine(isAbsolute, 'Provider extension module paths must be absolute'),
      options: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(64);

export function providerExtensionsFile(stateDir: string, env: NodeJS.ProcessEnv = process.env) {
  const file = env.PIER_PROVIDER_EXTENSIONS ?? join(stateDir, 'provider-extensions.json');
  if (!isAbsolute(file)) throw new Error('PIER_PROVIDER_EXTENSIONS must be an absolute path');
  return file;
}

export async function readProviderExtensionEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: ProviderExtensionConfigEntry[] }> {
  const file = providerExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (!env.PIER_PROVIDER_EXTENSIONS && error.code === 'ENOENT') return '[]';
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  return { file, entries: configSchema.parse(JSON.parse(raw)) };
}

async function writeProviderExtensionEntries(
  file: string,
  entries: readonly ProviderExtensionConfigEntry[],
) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

export async function importProviderExtension(modulePath: string): Promise<ProviderExtension> {
  if (!isAbsolute(modulePath))
    throw new PierError('invalid_request', '扩展模块路径必须是绝对路径。', 400);
  const { default: extension } = (await import(pathToFileURL(modulePath).href)) as {
    default?: ProviderExtension;
  };
  if (
    extension?.protocolVersion !== providerExtensionVersion ||
    typeof extension.id !== 'string' ||
    !providerIdPattern.test(extension.id) ||
    typeof extension.create !== 'function'
  ) {
    throw new PierError(
      'invalid_extension',
      '无效的代理网关扩展模块或协议版本：' + modulePath,
      400,
    );
  }
  return extension;
}

export async function addProviderExtensionEntry(
  stateDir: string,
  modulePath: string,
  options?: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const normalizedPath = resolve(modulePath);
  const extension = await importProviderExtension(normalizedPath);
  const { file, entries } = await readProviderExtensionEntries(stateDir, env);
  const entry: ProviderExtensionConfigEntry = {
    module: normalizedPath,
    ...(options && Object.keys(options).length > 0 && { options }),
  };
  const existingIndex = entries.findIndex((item) => resolve(item.module) === normalizedPath);
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  await writeProviderExtensionEntries(file, entries);
  return {
    file,
    extensionId: extension.id,
    ...(extension.label && { label: extension.label }),
    module: normalizedPath,
    updated: existingIndex >= 0,
    restartRequired: true,
  };
}

export async function removeProviderExtensionEntry(
  stateDir: string,
  modulePath: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const { file, entries } = await readProviderExtensionEntries(stateDir, env);
  const normalizedTarget = isAbsolute(modulePath) ? resolve(modulePath) : modulePath;
  const next = entries.filter(
    (item) => resolve(item.module) !== normalizedTarget && item.module !== modulePath,
  );
  if (next.length === entries.length) {
    throw new PierError('extension_not_found', '未在扩展清单中找到该模块路径。', 404);
  }
  await writeProviderExtensionEntries(file, next);
  return {
    file,
    removed: modulePath,
    remaining: next.length,
    restartRequired: true,
  };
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
      store.registerExtension(extension.id, contribution);
      seen.add(extension.id);
      loaded.push(extension.id);
    }
    return loaded;
  } catch (error) {
    await store.close();
    throw error;
  }
}
