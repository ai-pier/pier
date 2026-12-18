import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PierError, providerIdPattern } from '@ai-pier/core';
import {
  cliExtensionVersion,
  type CliExtension,
  type CliExtensionContext,
} from '@ai-pier/core/runtime';
import { z } from 'zod';
import { resolveRegisteredOptions } from './runtimes.ts';

export interface CliExtensionConfigEntry {
  module: string;
  options?: Record<string, unknown>;
}

const configSchema = z
  .array(
    z.strictObject({
      module: z.string().refine(isAbsolute, 'CLI extension module paths must be absolute'),
      options: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(64);

export function cliExtensionsFile(stateDir: string, env: NodeJS.ProcessEnv = process.env) {
  const file = env.PIER_CLI_EXTENSIONS ?? join(stateDir, 'cli-extensions.json');
  if (!isAbsolute(file)) throw new Error('PIER_CLI_EXTENSIONS must be an absolute path');
  return file;
}

export async function readCliExtensionEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: CliExtensionConfigEntry[] }> {
  const file = cliExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  return { file, entries: configSchema.parse(JSON.parse(raw)) };
}

async function writeCliExtensionEntries(file: string, entries: readonly CliExtensionConfigEntry[]) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(temp, 0o600);
  await rename(temp, file);
}

export async function importCliExtension(modulePath: string): Promise<CliExtension> {
  if (!isAbsolute(modulePath))
    throw new PierError('invalid_request', 'CLI 扩展模块路径必须是绝对路径。', 400);
  const { default: extension } = (await import(pathToFileURL(modulePath).href)) as {
    default?: CliExtension;
  };
  if (
    extension?.protocolVersion !== cliExtensionVersion ||
    typeof extension.id !== 'string' ||
    !providerIdPattern.test(extension.id) ||
    typeof extension.register !== 'function'
  ) {
    throw new PierError('invalid_extension', '无效的 CLI 扩展模块或协议版本：' + modulePath, 400);
  }
  return extension;
}

export async function addCliExtensionEntry(
  stateDir: string,
  modulePath: string,
  options?: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const normalizedPath = resolve(modulePath);
  const extension = await importCliExtension(normalizedPath);
  const { file, entries } = await readCliExtensionEntries(stateDir, env);
  let existingIndex = entries.findIndex((item) => resolve(item.module) === normalizedPath);
  if (existingIndex < 0) {
    for (let i = 0; i < entries.length; i++) {
      if (!existsSync(entries[i].module)) continue;
      try {
        if ((await importCliExtension(entries[i].module)).id === extension.id) {
          existingIndex = i;
          break;
        }
      } catch {
        /* keep broken entry untouched */
      }
    }
  }
  const prevEntry = existingIndex >= 0 ? entries[existingIndex] : undefined;
  const effectiveOptions = resolveRegisteredOptions(options, prevEntry?.options);
  const entry: CliExtensionConfigEntry = {
    module: normalizedPath,
    ...(effectiveOptions !== undefined && { options: effectiveOptions }),
  };
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  await writeCliExtensionEntries(file, entries);
  return {
    file,
    extensionId: extension.id,
    ...(extension.description && { description: extension.description }),
    module: normalizedPath,
    updated: existingIndex >= 0,
  };
}

export async function removeCliExtensionEntry(
  stateDir: string,
  modulePath: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const { file, entries } = await readCliExtensionEntries(stateDir, env);
  const normalizedTarget = isAbsolute(modulePath) ? resolve(modulePath) : modulePath;
  const next = entries.filter(
    (item) => resolve(item.module) !== normalizedTarget && item.module !== modulePath,
  );
  if (next.length === entries.length) {
    throw new PierError('extension_not_found', '未在 CLI 扩展清单中找到该模块路径。', 404);
  }
  await writeCliExtensionEntries(file, next);
  return {
    file,
    removed: modulePath,
    remaining: next.length,
  };
}

/**
 * Loads explicitly registered CLI extensions from `cli-extensions.json` or
 * `PIER_CLI_EXTENSIONS` and registers their commands onto the root CLI program.
 */
export async function loadCliExtensions(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  baseContext: Omit<CliExtensionContext, 'env' | 'options'>,
): Promise<string[]> {
  const file = cliExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (!env.PIER_CLI_EXTENSIONS && error.code === 'ENOENT') return '[]';
    throw error;
  });
  const entries = configSchema.parse(JSON.parse(raw));
  const loaded: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const extension = await importCliExtension(entry.module);
    if (seen.has(extension.id)) {
      throw new Error('Duplicate CLI extension: ' + extension.id);
    }
    await extension.register({
      ...baseContext,
      env: Object.freeze({ ...env }),
      options: Object.freeze(entry.options ?? {}),
    });
    seen.add(extension.id);
    loaded.push(extension.id);
  }
  return loaded;
}
