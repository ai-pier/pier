import type { MatterWorkspaceSnapshot } from '../model.ts';
import { applyOptimisticMatterOrder } from './matter-order.ts';

export interface MatterReorderControllerDeps {
  getWorkspace(): MatterWorkspaceSnapshot | undefined;
  setWorkspace(next: MatterWorkspaceSnapshot): void;
  submit(orderedIds: readonly string[]): Promise<unknown>;
  refetchWorkspace(): Promise<void>;
  onBeforeSubmit?(): void;
  onError(error: unknown): void;
}

/**
 * Single-flight serialized matter reorder controller with latest-state coalescing.
 * - Applies optimistic `sortOrder` onto the live workspace snapshot (never restores a stale `prev`).
 * - Coalesces rapid drags while a request is in flight so at most one follow-up runs with the latest order.
 * - On error, surfaces the error and triggers a server refetch so authoritative server state wins
 *   without clobbering concurrent SSE updates.
 */
export function createMatterReorderController(deps: MatterReorderControllerDeps) {
  let inFlight: Promise<void> | null = null;
  let pendingIds: readonly string[] | null = null;
  let epoch = 0;

  async function flush() {
    let hadError = false;
    let lastBatchEpoch = epoch;
    try {
      while (pendingIds !== null) {
        const batch = pendingIds;
        pendingIds = null;
        lastBatchEpoch = epoch;
        try {
          await deps.submit(batch);
        } catch (err) {
          hadError = true;
          pendingIds = null;
          if (epoch === lastBatchEpoch) {
            deps.onError(err);
          }
          break;
        }
      }
      if (epoch === lastBatchEpoch || hadError) {
        await deps.refetchWorkspace();
      }
    } finally {
      inFlight = null;
      if (!hadError && pendingIds !== null) {
        inFlight = flush();
      }
    }
  }

  function reorder(orderedIds: readonly string[]): Promise<void> {
    const current = deps.getWorkspace();
    if (!current || orderedIds.length === 0) return Promise.resolve();
    epoch += 1;
    deps.onBeforeSubmit?.();
    deps.setWorkspace(applyOptimisticMatterOrder(current, orderedIds));
    pendingIds = [...orderedIds];
    if (!inFlight) {
      inFlight = flush();
    }
    return inFlight;
  }

  return { reorder };
}
