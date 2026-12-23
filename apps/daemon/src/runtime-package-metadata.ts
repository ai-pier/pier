import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sanitizeRegistryUrl } from './npm-command.ts';
import { runtimePackagesDir } from './runtimes.ts';

/**
 * Persisted npm provenance for runtimes installed through the management UI/CLI.
 * The runtime module path already records the installed location, but the exact
 * package name and registry are needed to reinstall a third-party/private runtime
 * losslessly. This file is a small atomic JSON document owned by the daemon.
 */
export interface RuntimePackageRecord {
  package: string;
  registry?: string;
  updatedAt: string;
}

export type RuntimePackageMetadata = Record<string, RuntimePackageRecord>;

export function runtimePackageMetadataFile(stateDir: string): string {
  return join(runtimePackagesDir(stateDir), 'metadata.json');
}

export async function readRuntimePackageMetadata(
  stateDir: string,
): Promise<RuntimePackageMetadata> {
  const file = runtimePackageMetadataFile(stateDir);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt metadata document must not block runtime management; start fresh.
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const result: RuntimePackageMetadata = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const record = value as Record<string, unknown>;
    if (typeof record.package !== 'string' || !record.package) continue;
    result[key] = {
      package: record.package,
      ...(typeof record.registry === 'string' && record.registry
        ? { registry: record.registry }
        : {}),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    };
  }
  return result;
}

export async function upsertRuntimePackage(
  stateDir: string,
  packageName: string,
  registry: string | undefined,
): Promise<RuntimePackageMetadata> {
  const metadata = await readRuntimePackageMetadata(stateDir);
  const rawRegistry = registry?.trim() || undefined;
  const normalizedRegistry = rawRegistry ? sanitizeRegistryUrl(rawRegistry) : undefined;
  metadata[packageName] = {
    package: packageName,
    ...(normalizedRegistry ? { registry: normalizedRegistry } : {}),
    updatedAt: new Date().toISOString(),
  };
  const file = runtimePackageMetadataFile(stateDir);
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(temp, 0o600);
  await rename(temp, file);
  return metadata;
}
