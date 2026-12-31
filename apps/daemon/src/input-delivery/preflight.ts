import {
  PierError,
  type PierMcpAccess,
  type ReplyImage,
  type ReplySettings,
  type Session,
  type SessionMention,
  type TurnDelivery,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from '../device-hub.ts';
import type { SessionDirectory } from '../session-directory.ts';
import { prepareReplyImages, type PreparedReplyImages } from '../reply-images.ts';
import type { SessionQueueManager } from '../session-queue-manager.ts';
import type { StoredQueuedMessageRow } from '../session-queue-types.ts';

export interface MessagePreflightInput {
  targetSessionId: string;
  requestId: string;
  isRemoteMessage: boolean;
  isShareGrant: boolean;
  fromSessionId?: string;
  mcpCallerSessionId?: string;
  mentions?: readonly SessionMention[];
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  delivery?: TurnDelivery;
  explicitDaemonQueue: boolean;
  directory: SessionDirectory;
  service: PierService;
  hub?: DeviceHub;
  sessionQueue: SessionQueueManager;
  enforceMessagePermissionCeiling(
    sessionId: string,
    settings: ReplySettings | undefined,
    delivery?: TurnDelivery,
  ): Promise<{ settings?: ReplySettings; permissionRevision?: number }>;
  onCatalogUnavailable(code: string): void;
}

export interface SendPreflightTimings {
  catalogSkipped: boolean;
  catalogMs: number;
  permissionMs: number;
  imagesMs: number;
  queueLookupMs: number;
  preflightTotalMs: number;
}

export interface MessagePreflightResult {
  sessions: readonly Session[];
  receiver?: Session;
  receiverPierMcp?: PierMcpAccess;
  enforced: { settings?: ReplySettings; permissionRevision?: number };
  preparedImages?: PreparedReplyImages;
  existingQueued?: StoredQueuedMessageRow;
  existingRemoteRoute: boolean;
  timings: SendPreflightTimings;
}

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; durationMs: number }> {
  const start = performance.now();
  const value = await work();
  return { value, durationMs: Math.round((performance.now() - start) * 100) / 100 };
}

/**
 * Run independent read-only preflight checks in parallel before dispatch.
 *
 * Key B3 optimization: ordinary local sends without `@mention`, `fromSessionId`,
 * `mcpCallerSessionId`, or remote routing NEVER trigger a full `directory.read()`
 * catalog scan — `receiverPierMcp` is resolved via O(1) `service.sessionMcpAccess(id)`.
 */
export async function runMessagePreflight(
  input: MessagePreflightInput,
): Promise<MessagePreflightResult> {
  const totalStart = performance.now();
  const needsFullCatalog = Boolean(
    input.fromSessionId ||
    input.mcpCallerSessionId ||
    input.mentions?.length ||
    input.isRemoteMessage,
  );

  const catalogPromise = needsFullCatalog
    ? timed(async () => {
        try {
          return (await input.directory.read()).sessions;
        } catch (error) {
          input.onCatalogUnavailable(
            error instanceof PierError ? error.code : 'catalog_unavailable',
          );
          return [] as readonly Session[];
        }
      })
    : Promise.resolve({ value: [] as readonly Session[], durationMs: 0 });

  const permissionPromise = timed(() =>
    input.enforceMessagePermissionCeiling(
      input.targetSessionId,
      input.settings,
      input.explicitDaemonQueue ? undefined : input.delivery,
    ),
  );

  const imagesPromise = input.images?.length
    ? timed(() => prepareReplyImages(input.images!))
    : Promise.resolve({ value: undefined as PreparedReplyImages | undefined, durationMs: 0 });

  const queueLookupPromise =
    input.sessionQueue.enabled && !input.isShareGrant
      ? timed(() => input.sessionQueue.findByRequestId(input.requestId))
      : Promise.resolve({
          value: undefined as StoredQueuedMessageRow | undefined,
          durationMs: 0,
        });

  const remoteRoutePromise =
    !input.isRemoteMessage && input.hub
      ? input.hub.store.operationRoute(input.requestId).then((route) => Boolean(route))
      : Promise.resolve(false);

  const [catalogRes, permissionRes, imagesRes, queueRes, existingRemoteRoute] = await Promise.all([
    catalogPromise,
    permissionPromise,
    imagesPromise,
    queueLookupPromise,
    remoteRoutePromise,
  ]);

  const sessions = catalogRes.value;
  const receiver = needsFullCatalog
    ? sessions.find((s) => s.id === input.targetSessionId)
    : undefined;
  const receiverPierMcp =
    receiver?.pierMcp ??
    (!input.isRemoteMessage ? input.service.sessionMcpAccess(input.targetSessionId) : undefined);

  return {
    sessions,
    receiver,
    receiverPierMcp,
    enforced: permissionRes.value,
    preparedImages: imagesRes.value,
    existingQueued: queueRes.value,
    existingRemoteRoute,
    timings: {
      catalogSkipped: !needsFullCatalog,
      catalogMs: catalogRes.durationMs,
      permissionMs: permissionRes.durationMs,
      imagesMs: imagesRes.durationMs,
      queueLookupMs: queueRes.durationMs,
      preflightTotalMs: Math.round((performance.now() - totalStart) * 100) / 100,
    },
  };
}
