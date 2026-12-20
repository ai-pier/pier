import { mkdirSync } from 'node:fs';
import type { ClientConfig, PoolConfig } from 'pg';
import type { PluginPostgresDatabaseContext } from '@ai-pier/core/plugin';
import { requirePrivateStateDirectory } from '@ai-pier/core/local';
import {
  createPostgresHubEventBus,
  type DirectListenSqlExecutor,
  type HubEventBus,
  type PgListenClientLike,
} from './event-bus.ts';
import { PostgresDevicesStorage } from './postgres-devices.ts';
import {
  POSTGRES_EVENT_MIGRATION_V2,
  POSTGRES_EVENT_MIGRATION_V6,
  POSTGRES_EVENT_MIGRATION_V8,
  POSTGRES_EVENT_MIGRATION_V9,
  POSTGRES_EVENT_MIGRATION_V10,
  postgresEventTables,
} from './postgres-events-schema.ts';
import { PostgresEventStorage } from './postgres-events.ts';
import { PostgresJournalStorage } from './postgres-journal.ts';
import {
  POSTGRES_MIGRATIONS,
  postgresTables,
  runPostgresMigrations,
  validatePostgresSchema,
} from './postgres-schema.ts';
import type {
  PgPoolClientLike,
  PgPoolLike,
  PgSslOption,
  PierHubStorage,
  PostgresStorageOptions,
  SqlExecutor,
  SqlQueryResult,
} from './types.ts';

export interface PgRunner {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /**
   * Try to acquire a session-scoped advisory lock held for the duration of `fn`.
   * Returns `acquired: false` without running `fn` when another holder owns the key.
   */
  withAdvisoryLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const VALID_PG_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const VALID_SSL_MODES = new Set(['disable', 'require', 'verify-ca', 'verify-full', 'no-verify']);

export function validatePostgresConnectionString(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL connection string: malformed URL');
  }
  if (!VALID_PG_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Invalid PostgreSQL connection string: unsupported protocol "${parsed.protocol}" (expected postgres: or postgresql:)`,
    );
  }
  return parsed;
}

export function redactPostgresUrl(connectionString?: string): string {
  if (!connectionString) return 'postgres://<configured>';
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname || 'localhost';
    const port = parsed.port ? `:${parsed.port}` : '';
    const db = parsed.pathname || '';
    return `${parsed.protocol}//${host}${port}${db}`;
  } catch {
    return 'postgres://<invalid>';
  }
}

export function normalizePgSslOption(ssl: PgSslOption | undefined): PoolConfig['ssl'] | undefined {
  if (ssl === undefined) return undefined;
  if (typeof ssl === 'boolean') return ssl;
  if (typeof ssl === 'string') {
    const mode = ssl.trim().toLowerCase();
    if (!VALID_SSL_MODES.has(mode)) {
      throw new Error(
        `Invalid PostgreSQL SSL mode "${ssl}": expected disable, require, verify-ca, verify-full, or no-verify`,
      );
    }
    if (mode === 'disable') return false;
    if (mode === 'no-verify') return { rejectUnauthorized: false };
    return { rejectUnauthorized: true };
  }
  return {
    ...(ssl.rejectUnauthorized !== undefined && { rejectUnauthorized: ssl.rejectUnauthorized }),
    ...(ssl.ca !== undefined && {
      ca: Array.isArray(ssl.ca) ? Array.from(ssl.ca) : (ssl.ca as string | Buffer),
    }),
    ...(ssl.cert !== undefined && { cert: ssl.cert }),
    ...(ssl.key !== undefined && { key: ssl.key }),
    ...(ssl.servername !== undefined && { servername: ssl.servername }),
  };
}

function buildPoolConfig(options: PostgresStorageOptions): PoolConfig {
  const ssl = normalizePgSslOption(options.ssl);
  const base: PoolConfig = {
    max: options.max ?? 10,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    application_name: options.applicationName ?? 'ai-pier-hub',
  };

  const hasExplicitOverrides =
    options.host !== undefined ||
    options.port !== undefined ||
    options.database !== undefined ||
    options.user !== undefined ||
    options.password !== undefined ||
    ssl !== undefined;

  if (options.connectionString && !hasExplicitOverrides) {
    return {
      ...base,
      connectionString: options.connectionString,
    };
  }

  // Note: pg's ConnectionParameters does `Object.assign({}, config, parse(connectionString))`,
  // which overwrites an explicit async `password()` callback or `ssl` option with the URL's
  // empty `password: ''` or `sslmode`. Expand the URL into discrete fields before applying
  // explicit overrides so dynamic IAM token callbacks and SSL overrides always take precedence.
  const config: PoolConfig = { ...base };
  if (options.connectionString) {
    const url = validatePostgresConnectionString(options.connectionString);
    const queryHost = url.searchParams.get('host');
    if (url.hostname) config.host = decodeURIComponent(url.hostname);
    else if (queryHost) config.host = queryHost;
    if (url.port) config.port = Number(url.port);
    const rawPath = url.pathname.replace(/^\/+/, '');
    if (rawPath) config.database = decodeURIComponent(rawPath);
    if (url.username) config.user = decodeURIComponent(url.username);
    if (url.password) config.password = decodeURIComponent(url.password);
    const urlSslMode = url.searchParams.get('sslmode');
    if (urlSslMode && ssl === undefined) {
      config.ssl = normalizePgSslOption(
        (urlSslMode.toLowerCase() === 'prefer' ? 'require' : urlSslMode) as PgSslOption,
      );
    }
    const urlAppName = url.searchParams.get('application_name');
    if (urlAppName && !options.applicationName) {
      config.application_name = urlAppName;
    }
  }

  if (options.host !== undefined) config.host = options.host;
  if (options.port !== undefined) config.port = options.port;
  if (options.database !== undefined) config.database = options.database;
  if (options.user !== undefined) config.user = options.user;
  if (options.password !== undefined) config.password = options.password;
  if (ssl !== undefined) config.ssl = ssl;

  return config;
}

class PoolPgRunner implements PgRunner {
  private readonly pool: PgPoolLike;
  private readonly closeOwnedPool: boolean;
  private closed = false;

  constructor(pool: PgPoolLike, closeOwnedPool: boolean) {
    this.pool = pool;
    this.closeOwnedPool = closeOwnedPool;
  }

  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>> {
    return this.pool.query<TRow>(sql, params);
  }

  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client: PgPoolClientLike = await this.pool.connect();
    let failed = false;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      failed = true;
      try {
        await client.query('ROLLBACK');
      } catch {
        // Prefer propagating the original transaction error.
      }
      throw error;
    } finally {
      client.release(failed);
    }
  }

  async withAdvisoryLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const client: PgPoolClientLike = await this.pool.connect();
    let locked = false;
    let broken = false;
    try {
      const res = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [key],
      );
      locked = res.rows[0]?.locked === true;
      if (!locked) return { acquired: false };
      const value = await fn();
      return { acquired: true, value };
    } catch (error) {
      broken = true;
      throw error;
    } finally {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
        } catch {
          // The lock is released automatically when the session/connection ends.
          broken = true;
        }
      }
      client.release(broken);
    }
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    try {
      const res = await this.pool.query<{ ok: number }>('SELECT 1 AS ok');
      return res.rows.length > 0;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.closeOwnedPool) {
      await this.pool.end();
    }
  }
}

class SingleExecutorPgRunner implements PgRunner {
  private readonly executor: SqlExecutor;
  private txTail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>> {
    return this.executor.query<TRow>(sql, params);
  }

  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const previous = this.txTail;
    let releaseQueue!: () => void;
    this.txTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous;
    try {
      await this.executor.query('BEGIN');
      try {
        const result = await fn(this.executor);
        await this.executor.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await this.executor.query('ROLLBACK');
        } catch {
          // Prefer propagating the original transaction error.
        }
        throw error;
      }
    } finally {
      releaseQueue();
    }
  }

  async withAdvisoryLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const res = await this.executor.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [key],
    );
    if (res.rows[0]?.locked !== true) return { acquired: false };
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      try {
        await this.executor.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      } catch {
        // Session lock releases when the embedded executor closes.
      }
    }
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    try {
      const res = await this.executor.query<{ ok: number }>('SELECT 1 AS ok');
      return res.rows.length > 0;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export function createPostgresHubStorage(options: PostgresStorageOptions): PierHubStorage {
  const schema = validatePostgresSchema(options.schema);
  if (options.connectionString) {
    validatePostgresConnectionString(options.connectionString);
  }
  if (options.ssl !== undefined) {
    normalizePgSslOption(options.ssl);
  }
  if (!options.pool && !options.executor && !options.connectionString && !options.host) {
    throw new Error(
      'Invalid PostgreSQL storage configuration: provide connectionString, host, pool, or executor',
    );
  }
  if (options.pool && options.executor) {
    throw new Error(
      'Invalid PostgreSQL storage configuration: cannot specify both pool and executor',
    );
  }

  const tables = postgresTables(schema);
  const eventTables = postgresEventTables(schema);
  let runner: PgRunner | undefined;
  let devicesImpl: PostgresDevicesStorage | undefined;
  let journalImpl: PostgresJournalStorage | undefined;
  let eventsImpl: PostgresEventStorage | undefined;
  let eventBusImpl: HubEventBus | undefined;
  let ownsEventBus = false;
  let initPromise: Promise<void> | undefined;
  let closed = false;

  const requireRunner = (): PgRunner => {
    if (!runner) {
      throw new Error('PostgresHubStorage has not been initialized; call await storage.init()');
    }
    return runner;
  };
  const requireDevices = (): PostgresDevicesStorage => {
    if (!devicesImpl) {
      throw new Error('PostgresHubStorage has not been initialized; call await storage.init()');
    }
    return devicesImpl;
  };
  const requireJournal = (): PostgresJournalStorage => {
    if (!journalImpl) {
      throw new Error('PostgresHubStorage has not been initialized; call await storage.init()');
    }
    return journalImpl;
  };
  const requireEvents = (): PostgresEventStorage => {
    if (!eventsImpl) {
      throw new Error('PostgresHubStorage has not been initialized; call await storage.init()');
    }
    return eventsImpl;
  };
  const requireEventBus = (): HubEventBus => {
    if (!eventBusImpl) {
      throw new Error('PostgresHubStorage has not been initialized; call await storage.init()');
    }
    return eventBusImpl;
  };

  // Stable proxy delegates so `storage.*` references remain valid before/after init.
  const devicesProxy = new Proxy({} as PostgresDevicesStorage, {
    get(_target, prop) {
      const target = requireDevices();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const journalProxy = new Proxy({} as PostgresJournalStorage, {
    get(_target, prop) {
      const target = requireJournal();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const eventsProxy = new Proxy({} as PostgresEventStorage, {
    get(_target, prop) {
      const target = requireEvents();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const eventBusProxy = new Proxy({} as HubEventBus, {
    get(_target, prop) {
      const target = requireEventBus();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const pluginDatabase: PluginPostgresDatabaseContext = {
    driver: 'postgres',
    schema,
    query(sql, params) {
      return requireRunner().query(sql, params);
    },
    transaction(fn) {
      return requireRunner().transaction(fn);
    },
    ping() {
      if (closed || !runner) return Promise.resolve(false);
      return runner.ping();
    },
  };

  return {
    driver: 'postgres',
    devices: devicesProxy,
    journal: journalProxy,
    events: eventsProxy,
    eventBus: eventBusProxy,
    pluginDatabase,
    async init() {
      if (closed) {
        throw new Error('Cannot initialize PostgresHubStorage after close()');
      }
      if (!initPromise) {
        initPromise = (async () => {
          mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
          requirePrivateStateDirectory(options.stateDir);

          let createdRunner: PgRunner;
          let createdInternalPool = false;
          let connectListener: (() => Promise<PgListenClientLike>) | undefined;
          let directListener: DirectListenSqlExecutor | undefined;

          if (options.pool) {
            createdRunner = new PoolPgRunner(options.pool, options.closePoolOnClose === true);
            const poolWithOpts = options.pool as PgPoolLike & { options?: ClientConfig };
            if (
              poolWithOpts.options &&
              (poolWithOpts.options.connectionString || poolWithOpts.options.host)
            ) {
              const clientConfig = poolWithOpts.options;
              connectListener = async () => {
                const pgMod = await import('pg');
                const ClientCtor = pgMod.Client ?? pgMod.default?.Client;
                if (!ClientCtor) {
                  throw new Error('Failed to load pg.Client from the installed "pg" package');
                }
                const client = new ClientCtor(clientConfig);
                await client.connect();
                return client as unknown as PgListenClientLike;
              };
            }
          } else if (options.executor) {
            createdRunner = new SingleExecutorPgRunner(options.executor);
            directListener = options.executor as DirectListenSqlExecutor;
          } else {
            const pgMod = await import('pg');
            const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool;
            const ClientCtor = pgMod.Client ?? pgMod.default?.Client;
            if (!PoolCtor || !ClientCtor) {
              throw new Error('Failed to load pg.Pool/pg.Client from the installed "pg" package');
            }
            const poolConfig = buildPoolConfig(options);
            const pool = new PoolCtor(poolConfig);
            pool.on('error', () => {
              // Prevent unhandled error events on idle pooled clients; active queries surface errors directly.
            });
            createdRunner = new PoolPgRunner(pool as unknown as PgPoolLike, true);
            createdInternalPool = true;
            connectListener = async () => {
              const client = new ClientCtor(poolConfig);
              await client.connect();
              return client as unknown as PgListenClientLike;
            };
          }

          let createdBus: HubEventBus | undefined;
          let createdOwnsBus = false;
          try {
            // Fail-fast connectivity & authentication probe before running migrations.
            await createdRunner.query('SELECT 1 AS ok');
            await runPostgresMigrations((fn) => createdRunner.transaction(fn), schema, [
              ...POSTGRES_MIGRATIONS,
              POSTGRES_EVENT_MIGRATION_V2,
              POSTGRES_EVENT_MIGRATION_V6,
              POSTGRES_EVENT_MIGRATION_V8,
              POSTGRES_EVENT_MIGRATION_V9,
              POSTGRES_EVENT_MIGRATION_V10,
            ]);
            const devices = new PostgresDevicesStorage(createdRunner, tables, options.name);
            const journal = new PostgresJournalStorage(createdRunner, tables, options.stateDir, {
              ...(options.instanceId ? { instanceId: options.instanceId } : {}),
              ...(options.journalLeaseDurationMs !== undefined
                ? { leaseDurationMs: options.journalLeaseDurationMs }
                : {}),
            });
            const events = new PostgresEventStorage(createdRunner, eventTables);
            await devices.init();
            await journal.init();
            await events.init();

            if (options.eventBus) {
              createdBus = options.eventBus;
              createdOwnsBus = false;
              await createdBus.init();
            } else {
              createdBus = createPostgresHubEventBus({
                schema,
                channel: options.eventBusChannel,
                instanceId: options.instanceId,
                publisher: createdRunner,
                connectListener,
                directListener,
              });
              createdOwnsBus = true;
              await createdBus.init();
            }

            runner = createdRunner;
            devicesImpl = devices;
            journalImpl = journal;
            eventsImpl = events;
            eventBusImpl = createdBus;
            ownsEventBus = createdOwnsBus;
          } catch (error) {
            if (createdOwnsBus && createdBus) {
              await createdBus.close().catch(() => {});
            }
            if (createdInternalPool) {
              await createdRunner.close().catch(() => {});
            }
            initPromise = undefined;
            const target = options.pool
              ? 'injected pool'
              : options.executor
                ? 'injected executor'
                : redactPostgresUrl(
                    options.connectionString ??
                      (options.host
                        ? `postgres://${options.host}:${options.port ?? 5432}/${options.database ?? ''}`
                        : undefined),
                  );
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Failed to initialize PostgreSQL storage (${target}): ${detail}`, {
              cause: error,
            });
          }
        })();
      }
      await initPromise;
    },
    async ping() {
      if (closed || !runner || !eventsImpl || !eventBusImpl) return false;
      return (await runner.ping()) && (await eventsImpl.ping()) && (await eventBusImpl.ping());
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (ownsEventBus) {
          await eventBusImpl?.close();
        }
      } finally {
        try {
          await eventsImpl?.close();
          await journalImpl?.close();
          await devicesImpl?.close();
        } finally {
          await runner?.close();
        }
      }
    },
  };
}
