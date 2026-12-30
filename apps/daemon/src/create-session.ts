import { nativeProviderId, PierError } from '@ai-pier/core';
import type { PierMcpAccess, ReplyImage, ReplySettings } from '@ai-pier/core';
import type { PluginPrincipal } from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';
import { newSessionStream } from './stream-callback.ts';
import type { JournalStoreInput, SetSessionIsolationInput } from './storage/types.ts';
import { normalizeSessionTitleInput } from './storage/journal-logic.ts';
import type { ProviderStore } from './provider-store.ts';
import { prepareReplyImages } from './reply-images.ts';
import { collaborativeCreationSchema, type CollaborativeCreation } from './reply-schemas.ts';

export { collaborativeCreationSchema, type CollaborativeCreation };

/** Security intent carried on the hub-to-node create wire, validated at the node boundary. */
export type RemoteCreationSecurity = {
  images?: ReplyImage[];
  maxPermissionMode?: string;
  isolation?: SetSessionIsolationInput;
  /** Preserves whether `settings.effort` was explicitly supplied by the caller vs inherited. */
  explicitEffort?: boolean;
};

type CreateSession = Omit<CollaborativeCreation, 'pierMcp'> & {
  pierMcp?: PierMcpAccess;
  restrictedPluginId?: string;
  images?: ReplyImage[];
  settings?: ReplySettings;
  maxPermissionMode?: string;
  isolation?: SetSessionIsolationInput;
  pluginData?: Record<string, unknown>;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime' | 'create';
  principal?: PluginPrincipal;
};

export async function createNativeSession(
  service: PierService,
  journal: JournalStoreInput,
  eventsInput: EventStoreInput,
  request: CreateSession,
  expectedSession?: string,
  providers?: ProviderStore,
) {
  const events = asEventStorage(eventsInput);
  const { agent, cwd, text, requestId, images, settings, pierMcp } = request;
  if (!text.trim() && !images?.length)
    throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
  // Apply the same title rule as rename before any native creation side effect.
  const requestedTitle =
    request.title === undefined
      ? undefined
      : normalizeSessionTitleInput(requestId, request.title).title;
  let effectiveSettings = settings;
  if (effectiveSettings?.provider === undefined && providers) {
    const runtime = service.runtimeSources().find((rt) => rt.id === agent && rt.canCreate);
    const defaultProvider = providers.defaultForWireApis(runtime?.supportedWireApis, agent);
    if (defaultProvider) {
      effectiveSettings = { ...effectiveSettings, provider: defaultProvider };
    }
  }
  if (effectiveSettings?.effort || effectiveSettings?.serviceTier) {
    if (providers) {
      effectiveSettings = await providers.sanitizeProxySettings(
        effectiveSettings.provider,
        effectiveSettings,
        undefined,
        request.principal ? { principal: request.principal } : undefined,
      );
    } else if (
      effectiveSettings.serviceTier &&
      effectiveSettings.provider &&
      effectiveSettings.provider !== nativeProviderId
    ) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取代理通道模型目录，已拒绝未校验的速度档位设置。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: effectiveSettings },
      );
    }
  }
  const preparedImages = images?.length ? await prepareReplyImages(images) : undefined;
  const prepared = await service.prepareCreate(
    agent,
    cwd,
    requestId,
    text,
    preparedImages?.images,
    effectiveSettings,
    pierMcp,
  );
  if (expectedSession && prepared.session !== expectedSession)
    throw new PierError('source_identity_mismatch', '设备的会话来源已变化。', 409);
  const receipt = await journal.dispatch(
    prepared.session,
    text,
    requestId,
    async () => {
      // Only the dispatch owner may bind permissions and plugin metadata to this request ID.
      const { maxPermissionMode, isolation, pluginData, sourceSessionId, lineageKind } = request;
      const permissionMode = effectiveSettings?.permissionMode;
      // Lineage must survive delivery_unknown reconciliation even without pluginData,
      // so the sessionCreated record exists whenever either plugin data or lineage is present.
      const sessionCreated =
        pluginData || sourceSessionId
          ? {
              agent,
              cwd: prepared.cwd,
              requestId,
              ...(pierMcp && { pierMcp }),
              ...(pluginData && { pluginData }),
              ...(sourceSessionId && { sourceSessionId }),
              ...(lineageKind && { lineageKind }),
            }
          : undefined;
      if (permissionMode || maxPermissionMode || isolation || sessionCreated)
        await journal.savePendingOperationSecurity(requestId, {
          ...(permissionMode && { permissionMode, persistPermission: true }),
          maxPermissionMode,
          isolation,
          sessionCreated,
        });
      return prepared.deliver(newSessionStream(events, { cwd: prepared.cwd, agent }, requestId));
    },
    {
      cwd: prepared.cwd,
      kind: 'message',
      images: preparedImages?.fingerprints,
      settings: effectiveSettings,
      creation: true,
      pierMcp,
      restrictedPluginId: request.restrictedPluginId,
    },
  );
  // Persist the requested title under the final public session id (source.nativeId),
  // not the provisional request id used before delivery.
  if (request.title !== undefined && receipt.sessionId) {
    await journal.setSessionTitle(receipt.sessionId, requestedTitle ?? null);
  }
  return receipt;
}
