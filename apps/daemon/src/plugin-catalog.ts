import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { PierError } from '@ai-pier/core';
import { pluginIdPattern } from '@ai-pier/core/plugin';
import { z } from 'zod';
import { NPM_SPEC_PATTERN } from './runtimes.ts';

const maxBytes = 512 * 1024;
const cacheTtl = 15 * 60 * 1000;
const forbidden = new BlockList();
forbidden.addSubnet('169.254.0.0', 16);
forbidden.addSubnet('0.0.0.0', 8);
forbidden.addAddress('100.100.100.200');
forbidden.addAddress('168.63.129.16');
forbidden.addSubnet('fe80::', 10, 'ipv6');
forbidden.addAddress('fd00:ec2::254', 'ipv6');
forbidden.addAddress('::', 'ipv6');
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');

function deniedAddress(address: string, local: boolean) {
  const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
  return forbidden.check(address, family) || local !== loopback.check(address, family);
}

function safeUrl(value: string, source = false) {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value) || /[\s\\]/.test(value)) return false;
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
  if (url.username || url.password || (source && url.hash)) return false;
  if (
    [
      'metadata',
      'metadata.google.internal',
      'metadata.goog',
      'instance-data',
      'instance-data.ec2.internal',
    ].includes(host)
  )
    return false;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (source && url.protocol !== 'https:' && !local) return false;
  return !isIP(host) || !deniedAddress(host, local);
}

export function resolveCatalogUrl(input: string): string {
  let url = input.trim();
  if (url.startsWith('github:')) {
    const match = /^github:([\w-]+)\/([\w.-]+)(?:@([\w.-]+))?(?:\/([\w./-]+))?$/.exec(url);
    if (match) {
      const [, owner, repo, ref = 'main', path = 'catalog.json'] = match;
      const segments = [owner, repo, ref, ...path.split('/')];
      if (segments.every((s) => s && s !== '.' && s !== '..')) {
        url = 'https://raw.githubusercontent.com/' + segments.join('/');
      }
    }
  }
  if (!safeUrl(url, true)) {
    throw new PierError(
      'invalid_catalog_url',
      'Use github:owner/repo or a safe HTTPS URL (HTTP only on localhost).',
      400,
    );
  }
  return new URL(url).href;
}

const label = z.string().trim().min(1);
const id = z.string().regex(pluginIdPattern);
const httpUrl = z.string().refine((url) => safeUrl(url), 'Invalid HTTP(S) URL');
const kind = z.enum(['community', 'internal', 'official']);
const packageFields = {
  // npm also recognizes bare tarball filenames as paths.
  package: z
    .string()
    .regex(NPM_SPEC_PATTERN)
    .refine((spec) => !/\.(tgz|tar\.gz)$/i.test(spec)),
  registry: httpUrl.optional(),
  homepage: httpUrl.optional(),
  author: label.optional(),
};
export const catalogSourceSchema = z.strictObject({
  id: label,
  name: label,
  kind,
  ...packageFields,
});
export type CatalogSource = z.infer<typeof catalogSourceSchema>;
const pluginSchema = z.strictObject({
  id,
  name: label,
  description: label.optional(),
  descriptionZh: label.optional(),
  version: label.optional(),
  ...packageFields,
  tags: z.array(label).optional(),
  conflicts: z.array(id).optional(),
  exclusiveCapabilities: z.array(label).optional(),
});
export const catalogSchema = z.strictObject({
  catalogVersion: z.literal(1),
  name: label,
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  plugins: z
    .array(pluginSchema)
    .refine(
      (items) => new Set(items.map((p) => p.id)).size === items.length,
      'Duplicate plugin ID',
    ),
});
export type CatalogPlugin = z.infer<typeof pluginSchema>;
export const sourceInputSchema = z.strictObject({
  url: label,
  name: label.optional(),
  kind: kind.optional(),
});
const subscriptionSchema = sourceInputSchema.extend({
  id: label,
  kind,
  enabled: z.boolean().default(true),
  url: z.string().refine((url) => safeUrl(url, true)),
});
const subscriptionsSchema = z
  .array(subscriptionSchema)
  .refine((items) => new Set(items.map((s) => s.id)).size === items.length);
const cachedSchema = z.strictObject({
  id: label,
  url: label,
  checkedAt: z.iso.datetime(),
  lastError: label.optional(),
  lastRefreshedAt: z.iso.datetime().optional(),
  catalog: catalogSchema.optional(),
});
type Cached = z.infer<typeof cachedSchema>;
export type SourceChange =
  | { action: 'addSource'; source: z.infer<typeof sourceInputSchema> }
  | { action: 'removeSource'; id: string }
  | { action: 'refreshSources' };
export interface CatalogOffer {
  plugin: CatalogPlugin;
  catalogSource: CatalogSource;
  revision: string;
  stale: boolean;
}
export interface PluginSource extends z.infer<typeof subscriptionSchema> {
  name: string;
  lastRefreshedAt?: string;
  lastError?: string;
}

function requestCatalog(url: URL) {
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  return new Promise<IncomingMessage>((resolve, reject) => {
    // Check the address used by this socket. No second lookup, redirects or pooled connections.
    get(
      url,
      {
        agent: false,
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json' },
        lookup(host, options, callback) {
          const local = host.replace(/\.$/, '') === 'localhost';
          lookup(host, { family: local ? 4 : options.family, all: true }, (error, addresses) => {
            if (error) return callback(error, '');
            if (
              !addresses.length ||
              addresses.some(({ address }) => deniedAddress(address, local))
            ) {
              return callback(new Error('Blocked catalog address'), '');
            }
            if (options.all) callback(null, addresses);
            else callback(null, addresses[0].address, addresses[0].family);
          });
        },
      },
      resolve,
    ).on('error', reject);
  });
}

async function fetchCatalog(url: string) {
  const response = await requestCatalog(new URL(url));
  try {
    if (response.statusCode !== 200) throw new Error('Catalog HTTP ' + response.statusCode);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('Catalog exceeds 512 KiB');
      chunks.push(chunk);
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw new Error('Invalid catalog JSON');
    }
    const parsed = catalogSchema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error('Invalid catalog v1 (' + issue.path.join('.') + '): ' + issue.code);
    }
    return parsed.data;
  } finally {
    response.destroy();
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function persist(file: string, value: unknown) {
  const tmp = file + '.' + randomUUID();
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
}

export async function pluginCatalog(state: string, change?: SourceChange, cachedOnly = false) {
  const file = join(state, 'plugin-sources.json');
  const cacheFile = join(state, 'plugin-catalog-cache.json');
  const subscriptions = subscriptionsSchema.parse(await readJson(file));
  if (change?.action === 'addSource') {
    const input = sourceInputSchema.parse(change.source);
    const url = resolveCatalogUrl(input.url);
    if (subscriptions.some((item) => item.url === url))
      throw new PierError('duplicate_source', 'Catalog already subscribed', 409);
    subscriptions.push({
      id: randomUUID(),
      url,
      name: input.name,
      kind: input.kind ?? 'community',
      enabled: true,
    });
    await mkdir(state, { recursive: true, mode: 0o700 });
    await persist(file, subscriptions);
  }
  if (change?.action === 'removeSource') {
    const target = /^(github:|https?:)/i.test(change.id) ? resolveCatalogUrl(change.id) : change.id;
    const index = subscriptions.findIndex((item) => item.id === target || item.url === target);
    if (index < 0) throw new PierError('unknown_source', 'Catalog not found', 404);
    subscriptions.splice(index, 1);
    await persist(file, subscriptions);
  }

  const previous = z.array(cachedSchema).parse(await readJson(cacheFile));
  let changed = change?.action === 'removeSource';
  const results = await Promise.all(
    subscriptions.map(async (sub): Promise<Cached | undefined> => {
      const existing = previous.find((v) => v.id === sub.id && v.url === sub.url);
      if (!sub.enabled || cachedOnly) return existing;
      if (
        change?.action !== 'refreshSources' &&
        existing &&
        Date.now() - Date.parse(existing.checkedAt) < cacheTtl
      )
        return existing;
      changed = true;
      const checkedAt = new Date().toISOString();
      try {
        const catalog = await fetchCatalog(sub.url);
        return {
          id: sub.id,
          url: sub.url,
          checkedAt,
          lastRefreshedAt: new Date().toISOString(),
          catalog,
        };
      } catch (error) {
        const lastError = error instanceof Error ? error.message : String(error);
        return { ...existing, id: sub.id, url: sub.url, checkedAt, lastError };
      }
    }),
  );
  if (changed)
    await persist(
      cacheFile,
      results.filter((item) => item !== undefined),
    );

  const offers: CatalogOffer[] = [];
  const sources: PluginSource[] = subscriptions.map((sub, index) => {
    const cached = results[index];
    const { id, kind } = sub;
    const name = sub.name ?? cached?.catalog?.name ?? new URL(sub.url).hostname;
    if (sub.enabled && cached?.catalog) {
      for (const plugin of cached.catalog.plugins) {
        const { package: spec, registry, homepage, author } = plugin;
        const catalogSource = { id, kind, name, package: spec, registry, homepage, author };
        const revision = createHash('sha256')
          .update(JSON.stringify([catalogSource, plugin]))
          .digest('hex');
        offers.push({ plugin, catalogSource, revision, stale: Boolean(cached.lastError) });
      }
    }
    return { ...sub, name, lastRefreshedAt: cached?.lastRefreshedAt, lastError: cached?.lastError };
  });
  return { sources, offers };
}
