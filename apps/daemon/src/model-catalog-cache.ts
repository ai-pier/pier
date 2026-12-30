import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeProviderId, type ModelCatalogRead, type ReplyModels } from '@ai-pier/core';
import { effortKindsSchema, modelDefaultSourceSchema } from '@ai-pier/core/routing';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';

export const modelCatalogCacheSchemaVersion = 2;
export const modelCatalogFreshMs = 10 * 60_000;
export const modelCatalogMaxAgeMs = 24 * 60 * 60_000;
export const modelCatalogNoEffortFreshMs = 2 * 60_000;
export const modelCatalogNoEffortMaxAgeMs = modelCatalogFreshMs;
const maxEntries = 256;
const maxBytes = 8 * 1024 * 1024;
const text = z.string();
export const replyModelsCatalogSchema = z.object({
  models: z.array(
    z.object({
      id: text,
      name: text,
      description: text.optional(),
      aliases: z.array(text).optional(),
      isDefault: z.boolean().optional(),
      defaultEffort: text.optional(),
      acceptsImages: z.boolean().optional(),
      efforts: z.array(z.object({ id: text, description: text })),
      effortKinds: effortKindsSchema.optional(),
      serviceTiers: z
        .array(
          z.object({
            id: text,
            name: text.optional(),
            description: text.optional(),
          }),
        )
        .optional(),
      defaultServiceTier: text.optional(),
      defaultSource: modelDefaultSourceSchema.optional(),
      quotaGroupRef: text.optional(),
    }),
  ),
  controls: z
    .object({
      model: z.boolean(),
      effort: z.boolean(),
      serviceTier: z.boolean().optional(),
    })
    .optional(),
});
const catalogSchema = replyModelsCatalogSchema;
const snapshotSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  updatedAt: z.number().nonnegative(),
  catalog: catalogSchema,
});
const snapshotFileSchema = z.object({
  schemaVersion: z.literal(modelCatalogCacheSchemaVersion),
  entries: z.array(snapshotSchema).max(maxEntries),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type Entry = Snapshot & { revision?: string; current?: ReplyModels['current'] };
type Issue =
  | 'snapshot_read_failed'
  | 'snapshot_schema_invalidated'
  | 'snapshot_write_failed'
  | 'refresh_failed';

function digest(parts: readonly string[]) {
  // Scope may contain a local path or public session ID. Keep scope text off disk.
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function catalogFreshMs(catalog: z.infer<typeof catalogSchema>): number {
  return catalog.controls?.effort === false ? modelCatalogNoEffortFreshMs : modelCatalogFreshMs;
}

function catalogMaxAgeMs(
  catalog: z.infer<typeof catalogSchema>,
  allowEmptyWithCurrent = false,
): number {
  if (catalog.models.length === 0 && !allowEmptyWithCurrent) return 0;
  return catalog.controls?.effort === false ? modelCatalogNoEffortMaxAgeMs : modelCatalogMaxAgeMs;
}

export class ModelCatalogCache {
  private readonly file: string;
  private readonly entries = new LRUCache<string, Entry>({ max: maxEntries, maxSize: maxBytes });
  private readonly inFlight = new Map<string, { revision?: string; task: Promise<ReplyModels> }>();
  private write: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly issue: (code: Issue) => void;
  private readonly clock: () => number;

  constructor(directory: string, issue: (code: Issue) => void, clock: () => number = Date.now) {
    this.file = join(directory, 'model-catalog-cache.json');
    this.issue = issue;
    this.clock = clock;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (
        Array.isArray(parsed) ||
        (parsed !== null &&
          typeof parsed === 'object' &&
          'schemaVersion' in parsed &&
          (parsed as { schemaVersion?: unknown }).schemaVersion !== modelCatalogCacheSchemaVersion)
      ) {
        // Legacy unversioned array or incompatible schema version: invalidate once and refresh on read.
        this.issue('snapshot_schema_invalidated');
      } else {
        const container = snapshotFileSchema.parse(parsed);
        for (const snapshot of [...container.entries].reverse()) {
          if (this.age(snapshot) < catalogMaxAgeMs(snapshot.catalog)) this.store(snapshot);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.issue('snapshot_read_failed');
    }
  }

  private age(entry: Snapshot) {
    return Math.max(0, this.clock() - entry.updatedAt);
  }

  private store(entry: Entry) {
    const size = Buffer.byteLength(JSON.stringify(entry.catalog)) + 256;
    this.entries.set(entry.key, entry, { size });
  }

  createReader(refresh?: boolean) {
    return this.reader(['local', 'create', nativeProviderId], refresh);
  }

  providerReader(id: string, refresh?: boolean, principalId?: string) {
    const prefix = principalId
      ? ['local', 'provider', id, 'principal', principalId]
      : ['local', 'provider', id];
    return this.reader(prefix, refresh);
  }

  sessionReader(refresh?: boolean) {
    return this.reader(['reply'], refresh);
  }

  private reader(prefix: readonly string[], refresh = false): ModelCatalogRead {
    return (scope, load, revision) => this.read([...prefix, ...scope], load, refresh, revision);
  }

  async read(
    scope: readonly string[],
    load: () => Promise<ReplyModels>,
    refresh = false,
    revision?: string,
  ): Promise<ReplyModels> {
    const key = digest(scope);
    const entry = this.entries.get(key);
    if (!refresh && entry) {
      const age = this.age(entry);
      const currentMatches = revision === entry.revision && entry.current !== undefined;
      const maxAge = catalogMaxAgeMs(entry.catalog, currentMatches);
      if (age < maxAge) {
        if (
          age >= catalogFreshMs(entry.catalog) ||
          (revision !== undefined && entry.revision !== revision)
        ) {
          void this.refresh(key, load, revision).catch(() => undefined);
        }
        return { ...entry.catalog, ...(currentMatches && { current: entry.current }) };
      }
    }
    return this.refresh(key, load, revision);
  }

  private refresh(
    key: string,
    load: () => Promise<ReplyModels>,
    revision?: string,
  ): Promise<ReplyModels> {
    const active = this.inFlight.get(key);
    if (active) {
      // A changed selection must be read after the request for the earlier revision settles.
      if (active.revision === revision) return active.task;
      return active.task.then(
        () => this.refresh(key, load, revision),
        () => this.refresh(key, load, revision),
      );
    }
    const task = Promise.resolve()
      .then(load)
      .then((result) => {
        if (!this.closed) {
          this.store({
            key,
            revision,
            updatedAt: this.clock(),
            catalog: catalogSchema.parse(result),
            ...(result.current && { current: result.current }),
          });
          this.scheduleWrite();
        }
        return result;
      })
      .catch((error: unknown) => {
        this.issue('refresh_failed');
        throw error;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, { revision, task });
    return task;
  }

  private scheduleWrite() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 100);
    this.timer.unref();
  }

  private flush() {
    this.write = this.write.then(async () => {
      const temporary = this.file + '.' + randomUUID() + '.tmp';
      try {
        const snapshots: Snapshot[] = [...this.entries.values()]
          .filter((entry) => this.age(entry) < catalogMaxAgeMs(entry.catalog))
          .map(({ key, updatedAt, catalog }) => ({ key, updatedAt, catalog }));
        await writeFile(
          temporary,
          JSON.stringify({ schemaVersion: modelCatalogCacheSchemaVersion, entries: snapshots }),
          { mode: 0o600 },
        );
        await rename(temporary, this.file);
      } catch {
        this.issue('snapshot_write_failed');
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    });
  }

  async close() {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.flush();
    }
    await this.write;
  }
}
