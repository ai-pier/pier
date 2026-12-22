import { PGlite } from '@electric-sql/pglite';
import type {
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  PierPlugin,
} from '../../packages/core/src/plugin.ts';

export function makeDirectPluginDb(db: PGlite, schema: string): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await db.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query.bind(exec),
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return db.transaction((pgTx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await pgTx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await db.query('SELECT 1');
      return true;
    },
  };
}

export function withPluginDatabase(
  plugin: PierPlugin,
  database?: PluginPostgresDatabaseContext,
): PierPlugin {
  if (!database) return plugin;
  return { ...plugin, server: (host) => plugin.server!({ ...host, database }) };
}
