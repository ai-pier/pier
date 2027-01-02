import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainRouteReceipt } from './model.ts';
import type { CaptainStore } from './store/contract.ts';
import { buildRouteWatchMergeKey } from './store/route-watch.ts';

/**
 * Crash recovery: reconciles in-flight (`claimed` / `dispatching`) routes strictly by
 * inspecting durable host Journal operations (`host.readOperation(requestId)`).
 * NEVER auto-resends messages or auto-creates new matters on recovery.
 */
export async function reconcileCaptainInflightRoutes(
  host: PierPluginServerHost,
  store: CaptainStore,
): Promise<{ reconciled: number; uncertain: number }> {
  const inflight = await store.listRoutes({
    states: ['claimed', 'dispatching'],
    limit: 100,
  });
  let reconciled = 0;
  let uncertain = 0;
  for (const route of inflight) {
    if (!route.requestId) {
      await store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'uncertain',
        errorCode: 'missing_request_id',
        errorMessage: '恢复时缺少操作 requestId，请人工核对。',
      });
      uncertain += 1;
      continue;
    }
    const op = await host.readOperation(route.requestId);
    if (op?.state === 'completed') {
      const targetSessionId = op.receipt?.sessionId ?? route.targetSessionId ?? '';
      const receipt: CaptainRouteReceipt = route.receipt ?? {
        id: route.id,
        captainId: route.captainId,
        sourceTurnId: route.sourceTurnId,
        action: route.action === 'create_matter' ? 'created' : 'existing',
        targetMatterId: route.targetMatterId ?? '',
        targetSessionId,
        label: route.targetMatterId ?? 'Recovered route',
        status: 'queued',
        worktreeManaged: false,
        ts: new Date().toISOString(),
      };
      const delivered = await store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'delivered',
        targetSessionId,
        receipt,
      });
      if (
        delivered &&
        !delivered.watchState &&
        delivered.targetMatterId &&
        (delivered.action === 'dispatch_existing' || delivered.action === 'create_matter')
      ) {
        await store.armRouteWatch({
          routeId: delivered.id,
          watchMergeKey: buildRouteWatchMergeKey(delivered.captainId, delivered.targetMatterId),
          watchBaselineAt: delivered.createdAt,
        });
      }
      reconciled += 1;
    } else if (op?.state === 'failed') {
      await store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'failed',
        errorCode: op.error?.code ?? 'operation_failed',
        errorMessage: op.error?.message ?? '关联操作执行失败。',
      });
      reconciled += 1;
    } else {
      await store.updateRoute(route.id, {
        expectedVersion: route.version,
        state: 'uncertain',
        errorCode: 'delivery_uncertain',
        errorMessage: '重启前投递状态未知，已禁止自动重发，请核对目标会话。',
      });
      uncertain += 1;
    }
  }
  return { reconciled, uncertain };
}
