import { AsyncLocalStorage } from 'node:async_hooks';
import type { SqlExecutor } from './types.ts';

interface ActiveTransactionScope {
  readonly runner: object;
  readonly tx: SqlExecutor;
  readonly isAlive: () => boolean;
}

const activeTransactionScope = new AsyncLocalStorage<ActiveTransactionScope>();

/**
 * Expose an active PostgreSQL transaction executor to sibling stores sharing the same
 * `PgRunner` (e.g. `PostgresDevicesStorage.get` called inside `withSessionPermissionLock`)
 * so single-connection pools (`max: 1`) never self-deadlock awaiting a second checkout.
 */
export function runWithActivePgTransaction<T>(
  runner: object,
  tx: SqlExecutor,
  isAlive: () => boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return activeTransactionScope.run({ runner, tx, isAlive }, fn);
}

/**
 * Return the active transaction executor scoped to `runner` for the current async context,
 * or `undefined` outside an active transaction or after the transaction ends.
 */
export function activePgTransactionExecutor(runner: object): SqlExecutor | undefined {
  const scope = activeTransactionScope.getStore();
  if (!scope || scope.runner !== runner || !scope.isAlive()) return undefined;
  return scope.tx;
}
