export interface PierPluginWebAsset {
  entryFile: string;
  cssFile?: string;
}

export interface PierPluginWebSummary {
  entryUrl: string;
  cssUrl?: string;
  entryHash?: string;
  cssHash?: string;
  entryBytes?: number;
}

export interface PluginSqlQueryResult<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rows: readonly TRow[];
  readonly rowCount?: number | null;
}

export interface PluginSqlExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PluginSqlQueryResult<TRow>>;
}

/**
 * Controlled Hub-managed PostgreSQL execution context passed to plugins when the Hub
 * is configured with PostgreSQL storage. Undefined when the Hub uses default local SQLite.
 */
export interface PluginPostgresDatabaseContext {
  readonly driver: 'postgres';
  /** Validated PostgreSQL schema identifier (e.g. `'public'` or custom `PIER_DATABASE_SCHEMA`). */
  readonly schema: string;
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PluginSqlQueryResult<TRow>>;
  transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
}
