import { agentIdPattern, pierMcpAccessModes, PierError } from '@ai-pier/core';
import type { PierMcpAccess, ReplyImage, ReplySettings } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { z } from 'zod';
import type { EventStoreInput } from './storage/event-types.ts';
import { asEventStorage } from './storage/sqlite.ts';
import { newSessionStream } from './stream-callback.ts';
import type { JournalStoreInput, SetSessionIsolationInput } from './storage/types.ts';
import { normalizeSessionTitleInput } from './storage/journal-logic.ts';
import type { ProviderStore } from './provider-store.ts';
import { prepareReplyImages } from './reply-images.ts';
import { settingsSchema } from './device-wire.ts';

export const collaborativeCreationSchema = z.strictObject({
  agent: z.string().regex(agentIdPattern),
  cwd: z.string().min(1).max(4096),
  text: z
    .string()
    .max(64_000)
    .refine((text) => text.trim().length > 0),
  requestId: z.uuid(),
  title: z
    .string()
    .max(2000)
    .optional()
    .describe('可选短标题，最多 160 个字符；省略或留空时使用运行时生成的原始标题。'),
  pierMcp: z.enum(pierMcpAccessModes).optional(),
  settings: settingsSchema.optional(),
  sourceSessionId: z.string().min(1).max(200).optional(),
  lineageKind: z.enum(['fork', 'switch-runtime']).optional(),
});

export type CollaborativeCreation = z.infer<typeof collaborativeCreationSchema>;

/** Security intent carried on the hub-to-node create wire, validated at the node boundary. */
export type RemoteCreationSecurity = {
  maxPermissionMode?: string;
  isolation?: SetSessionIsolationInput;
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
  if (effectiveSettings?.effort && providers) {
    effectiveSettings = await providers.sanitizeProxySettings(
      effectiveSettings.provider,
      effectiveSettings,
    );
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
          permissionMode,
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
