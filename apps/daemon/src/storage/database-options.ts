import type { HubEventBus } from './event-bus.ts';

/** Minimal SQL query result shape compatible with `pg` (`QueryResult`) and embedded PG drivers. */
export interface SqlQueryResult<TRow extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount?: number | null;
}

/** Parameterized SQL executor (`$1, $2, ...`) compatible with `pg.Pool`, `pg.PoolClient`, and custom queryables. */
export interface SqlExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
}

/** Checked-out pooled client compatible with `pg.PoolClient`. */
export interface PgPoolClientLike extends SqlExecutor {
  release(err?: Error | boolean): void;
}

/** Connection pool interface structurally compatible with `pg.Pool`. */
export interface PgPoolLike extends SqlExecutor {
  connect(): Promise<PgPoolClientLike>;
  end(): Promise<void>;
}

export type PgSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full' | 'no-verify';

export interface PgTlsOptions {
  rejectUnauthorized?: boolean;
  ca?: string | Buffer | readonly (string | Buffer)[];
  cert?: string | Buffer;
  key?: string | Buffer;
  servername?: string;
}

export type PgSslOption = boolean | PgSslMode | PgTlsOptions;

export interface SqliteStorageOptions {
  /** Local state directory for `devices.sqlite`, `journal.sqlite`, and session lock files. */
  stateDir: string;
  /** Optional Hub display name (defaults to machine hostname). */
  name?: string;
}

/**
 * Vendor-neutral PostgreSQL connection & pool options for `createPostgresHubStorage`.
 * Supports standard `connectionString`, TLS/SSL, custom `schema`, dynamic short-lived token
 * callbacks (`password: () => Promise<string>`), and externally managed `pool` / `executor`.
 */
export interface PostgresStorageOptions {
  /** Local state directory for local-only files (`providers.sqlite`, local locks). */
  stateDir: string;
  /** Optional Hub display name (defaults to machine hostname). */
  name?: string;
  /** Standard PostgreSQL connection URI (`postgres://...` or `postgresql://...`). */
  connectionString?: string;
  /** Discrete connection fields (override corresponding parts of `connectionString`). */
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  /** Static password or async callback for cloud IAM short-lived tokens (`pg.PoolConfig.password`). */
  password?: string | (() => string | Promise<string>);
  /** TLS/SSL mode or Node TLS options (overrides `sslmode` in `connectionString` when set). */
  ssl?: PgSslOption;
  /** Target PostgreSQL schema name (default `'public'`; validated SQL identifier). */
  schema?: string;
  /** Externally managed `pg.Pool` (or compatible pool) provided by the host application. */
  pool?: PgPoolLike;
  /** Externally managed single `SqlExecutor` (e.g., custom queryable or embedded Postgres). */
  executor?: SqlExecutor;
  /** Whether `storage.close()` should call `pool.end()` for an externally provided `pool` (default `false`). */
  closePoolOnClose?: boolean;
  /** Pool size / timeout tuning when Hub creates its own internal `pg.Pool`. */
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  applicationName?: string;
  /** Optional custom `HubEventBus` override (defaults to PostgreSQL `LISTEN`/`NOTIFY`). */
  eventBus?: HubEventBus;
  /** Optional validated PostgreSQL `LISTEN`/`NOTIFY` channel name. */
  eventBusChannel?: string;
  /** Optional unique Hub replica/instance ID used for cross-replica echo suppression. */
  instanceId?: string;
  /**
   * Journal send-claim lease duration in milliseconds for multi-replica deployments.
   * Defaults to 30s; the owner renews roughly every third of the duration while a send runs.
   */
  journalLeaseDurationMs?: number;
}

/** Database options passed via `createPierHub({ database })` without duplicating `stateDir` / `name`. */
export type HubDatabaseOptions = Omit<PostgresStorageOptions, 'stateDir' | 'name'>;
