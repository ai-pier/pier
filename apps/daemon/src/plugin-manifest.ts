import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { pluginIdPattern } from '@ai-pier/core/plugin';
import { catalogSourceSchema } from './plugin-catalog.ts';

const registryUrlSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Registry must be an http(s) URL');

export const conflictIds = z.array(z.string().regex(pluginIdPattern));
export const capabilityNames = z.array(z.string().trim().min(1));
export const pluginScopeSchema = z.enum(['any', 'hub-only']);
const entrySchema = z.strictObject({
  id: z.string().regex(pluginIdPattern).optional(),
  module: z.string().refine(isAbsolute),
  enabled: z.boolean().optional(),
  catalogSource: catalogSourceSchema.optional(),
  details: z
    .strictObject({
      name: z.string(),
      version: z.string().optional(),
      description: z.string().optional(),
    })
    .optional(),
  source: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  registry: registryUrlSchema.optional(),
  commands: z.array(z.string().min(1).max(64)).max(64).optional(),
  conflicts: conflictIds.optional(),
  exclusiveCapabilities: capabilityNames.optional(),
  scope: pluginScopeSchema.optional(),
  hasServer: z.boolean().optional(),
  hasWeb: z.boolean().optional(),
  hasNode: z.boolean().optional(),
});

const entriesSchema = z.array(entrySchema).max(64);
export type PluginManifestEntry = z.infer<typeof entriesSchema>[number];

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

export function pluginsFile(state: string, env = process.env) {
  const file = env.PIER_PLUGINS_CONFIG ?? join(state, 'plugins.json');
  if (!isAbsolute(file)) throw new Error('PIER_PLUGINS_CONFIG must be absolute');
  return file;
}

export async function readEntries(state: string, env = process.env, install = false) {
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

export async function readEntriesIsolated(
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

export async function saveEntries(file: string, entries: PluginManifestEntry[]) {
  entriesSchema.parse(entries);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
}
