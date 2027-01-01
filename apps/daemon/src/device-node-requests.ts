import type { ModelCatalogCache } from './model-catalog-cache.ts';
import {
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  pierMcpAccessModes,
  PierError,
  summarizeInputBinding,
} from '@ai-pier/core';
import {
  prepareNodeCreateSettings,
  resolveForkPermissionSettings,
} from './server/fork-settings.ts';
import {
  sanitizeNodeForkReplySettings,
  sanitizeNodeSendReplySettings,
} from './device-node-reply-validation.ts';
import type { PierService } from '@ai-pier/core/service';
import { z } from 'zod';
import { registerDeviceCatalogMetaHandlers } from './device-node-catalog-meta.ts';
import { registerDeviceAttachmentHandlers } from './device-attachments-rpc.ts';
import type { AttachmentUploadReceiver } from './session-attachments.ts';
import type { EventStorage } from './storage/event-types.ts';
import type { JournalStorage } from './storage/types.ts';
import type { ProviderStore } from './provider-store.ts';
import { inheritedSendMode } from './federated-send.ts';
import { prepareReplyImages } from './reply-images.ts';
import { collaborativeCreationSchema, createNativeSession } from './create-session.ts';
import { newSessionStream, sessionStream } from './stream-callback.ts';
import { answerNativeQuestion, parseQuestionSubmission } from './questions.ts';
import {
  connection,
  historyAroundTurn,
  historyCursor,
  historyTurns,
  imagesSchema,
  isolationInputSchema,
  localSessionId,
  maxPermissionModeSchema,
  requestId,
  rpcError,
  settingsSchema,
  sendPolicySchema,
  toolBodies,
  toolBodyRef,
} from './device-wire.ts';
import {
  attachReceiptAssetIds,
  commitControlledSendAssets,
  stageOperationInputBinding,
} from './input-delivery/binding-lifecycle.ts';
import { resolveJournalInputBindings } from './storage/input-binding/index.ts';
import { annotateSession } from './session-annotations.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

export function deviceRequestHandler(rpc: ReturnType<typeof connection>) {
  const serve = <T>(name: string, schema: z.ZodType<T>, handler: (args: T) => Promise<unknown>) => {
    rpc.onRequest(name, async (input: unknown) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success)
        throw rpcError(new PierError('invalid_request', '设备请求格式无效。', 400));
      try {
        return await handler(parsed.data);
      } catch (error) {
        throw rpcError(error);
      }
    });
  };

  return serve;
}
export type DeviceRequestHandler = ReturnType<typeof deviceRequestHandler>;

export function registerDeviceSessionHandlers(
  serve: DeviceRequestHandler,
  node: {
    service: PierService;
    journal: JournalStorage;
    attachmentReceiver?: AttachmentUploadReceiver;
    providers?: ProviderStore;
    readonly modelCatalog?: ModelCatalogCache;
    readonly events?: EventStorage;
    readonly sendPermissionPolicy?: boolean;
    readonly guard?: UplinkPolicyGuard;
  },
) {
  const session = z.object({ id: localSessionId }).strict();
  async function assertSessionCwd(id: string): Promise<void> {
    const guard = node.guard;
    if (!guard?.hasWorkspaceFilter()) return;
    const scope = await node.service.resolveObservedScope(id);
    guard.assertCwdAllowed(scope.cwd);
  }
  async function assertSessionAccess(access: 'read' | 'send' | 'write', id: string): Promise<void> {
    node.guard?.assertSessionAccess(access);
    node.guard?.assertSessionIdAllowed(id);
    await assertSessionCwd(id);
  }
  const assertReadSession = (id: string) => assertSessionAccess('read', id);
  const assertSendSession = (id: string) => assertSessionAccess('send', id);
  const assertWriteSession = (id: string) => assertSessionAccess('write', id);
  serve(
    'create',
    collaborativeCreationSchema.extend({
      session: localSessionId,
      images: imagesSchema,
      maxPermissionMode: maxPermissionModeSchema.optional(),
      isolation: isolationInputSchema,
      explicitEffort: z.boolean().optional(),
    }),
    async (input) => {
      const { session: expectedSession, ...creation } = input;
      const guard = node.guard;
      guard?.assertSessionAccess('create');
      guard?.assertCwdAllowed(creation.cwd);
      if (!node.events) throw new Error('The node event store is required');
      const rawSource = creation.sourceSessionId?.trim();
      const localSource =
        rawSource && localSessionId.safeParse(rawSource).success
          ? rawSource
          : rawSource?.startsWith('device.')
            ? rawSource.split('.').slice(2).join('.')
            : undefined;
      if (localSource && localSessionId.safeParse(localSource).success) {
        guard?.assertSessionIdAllowed(localSource);
        await assertSessionCwd(localSource);
      }
      const sourceLock =
        localSource && localSessionId.safeParse(localSource).success
          ? await node.journal.sessionPermissionLock(localSource)
          : undefined;
      let effectiveMaxMode = creation.maxPermissionMode?.trim() || undefined;
      let effectiveSettings = creation.settings;
      if (sourceLock) {
        if (
          effectiveMaxMode &&
          !isPermissionModeWithinCeiling(effectiveMaxMode, sourceLock.maxPermissionMode)
        ) {
          throw new PierError(
            'permission_locked',
            '源会话已锁定权限上限，新建接续会话不得突破该上限。',
            403,
          );
        }
        effectiveMaxMode ??= sourceLock.maxPermissionMode;
      }
      const preparedCreate = await prepareNodeCreateSettings({
        service: node.service,
        providerStore: node.providers,
        agent: creation.agent,
        cwd: creation.cwd,
        isSwitchRuntime: creation.lineageKind === 'switch-runtime',
        localSourceId:
          localSource && localSessionId.safeParse(localSource).success ? localSource : undefined,
        settings: effectiveSettings,
        explicitEffort: creation.explicitEffort,
        maxPermissionMode: effectiveMaxMode,
        assertCwdAllowed: (dir) => guard?.assertCwdAllowed(dir),
      });
      return createNativeSession(
        node.service,
        node.journal,
        node.events,
        {
          ...creation,
          cwd: preparedCreate.cwd,
          ...(preparedCreate.maxPermissionMode && {
            maxPermissionMode: preparedCreate.maxPermissionMode,
          }),
          ...(preparedCreate.settings && { settings: preparedCreate.settings }),
        },
        expectedSession,
        node.providers,
      );
    },
  );
  serve(
    'read',
    session.extend({ recentTurns: historyTurns.optional(), toolBodies: toolBodies.optional() }),
    async (p) => {
      await assertReadSession(p.id);
      if (!node.events) throw new Error('The node event store is required');
      const options = { recentTurns: p.recentTurns, toolBodies: p.toolBodies };
      const detail = await node.events.read(p.id, () => node.service.read(p.id, options));
      const [remembered, isolation] = await Promise.all([
        !detail.replySelection?.permissionMode
          ? node.journal.sessionPermissionMode(p.id)
          : undefined,
        node.journal.sessionIsolation(p.id),
      ]);
      const nextSession = annotateSession(detail.session, isolation);
      const nextReplySelection = remembered
        ? { ...detail.replySelection, permissionMode: remembered }
        : detail.replySelection;
      if (nextSession === detail.session && nextReplySelection === detail.replySelection) {
        return detail;
      }
      return {
        ...detail,
        session: nextSession,
        ...(nextReplySelection && { replySelection: nextReplySelection }),
      };
    },
  );
  serve(
    'history',
    session
      .extend({
        turns: historyTurns,
        before: historyCursor.optional(),
        aroundTurn: historyAroundTurn.optional(),
        toolBodies: toolBodies.optional(),
      })
      .refine((v) => Boolean(v.before) !== Boolean(v.aroundTurn), {
        message: 'Expected exactly one of before or aroundTurn',
      }),
    async (p) => {
      await assertReadSession(p.id);
      return node.service.readHistory(p.id, {
        ...(p.before !== undefined && { before: p.before }),
        ...(p.aroundTurn !== undefined && { aroundTurn: p.aroundTurn }),
        turns: p.turns,
        toolBodies: p.toolBodies,
      });
    },
  );
  serve('prompts', session, async (p) => {
    await assertReadSession(p.id);
    return node.service.readPrompts(p.id);
  });
  serve('toolBody', session.extend({ ref: toolBodyRef }), async (p) => {
    await assertReadSession(p.id);
    return node.service.readToolBody(p.id, p.ref);
  });
  serve('live', session, async (p) => {
    await assertReadSession(p.id);
    if (!node.events) throw new Error('The node event store is required');
    await node.service.authorize(p.id);
    return await node.events.readLive(p.id);
  });
  serve('models', session.extend({ refresh: z.boolean().optional() }), async (p) => {
    await assertReadSession(p.id);
    return node.service.replyModels(p.id, {
      refresh: p.refresh,
      catalog: node.modelCatalog?.sessionReader(p.refresh),
    });
  });
  serve('permissions', session, async (p) => {
    await assertReadSession(p.id);
    return node.service.sessionPermissionModes(p.id);
  });
  registerDeviceCatalogMetaHandlers(serve, node);
  if (node.attachmentReceiver) {
    registerDeviceAttachmentHandlers(serve, {
      stateDir: node.journal.directory,
      service: node.service,
      receiver: node.attachmentReceiver,
      get guard() {
        return node.guard;
      },
      assertSendSession,
    });
  }
  serve(
    'fork',
    session.extend({
      text: z.string().max(64000).optional(),
      requestId,
      images: imagesSchema,
      settings: settingsSchema.optional(),
      pierMcp: z.enum(pierMcpAccessModes).optional(),
      maxPermissionMode: maxPermissionModeSchema.optional(),
    }),
    async (p) => {
      const guard = node.guard;
      guard?.assertSessionAccess('fork');
      guard?.assertSessionIdAllowed(p.id);
      await assertSessionCwd(p.id);
      let requestedMaxMode = p.maxPermissionMode?.trim() || undefined;
      let effectiveSettings = p.settings;
      if (guard) {
        const availableModes = await node.service.sessionPermissionModes(p.id).catch(() => []);
        const enforced = guard.enforceForkPolicy({
          requestedMode: p.settings?.permissionMode,
          maxPermissionMode: requestedMaxMode,
          pierMcp: p.pierMcp,
          availableModes,
        });
        requestedMaxMode = enforced.maxPermissionMode;
        if (enforced.permissionMode) {
          effectiveSettings = { ...effectiveSettings, permissionMode: enforced.permissionMode };
        }
      }
      const parentLock = await node.journal.sessionPermissionLock(p.id);
      const childCeiling = requestedMaxMode || parentLock?.maxPermissionMode;
      if (
        parentLock &&
        requestedMaxMode &&
        !isPermissionModeWithinCeiling(requestedMaxMode, parentLock.maxPermissionMode)
      ) {
        throw new PierError(
          'permission_locked',
          '源会话已锁定权限上限，Fork 不得突破该上限。',
          403,
        );
      }
      if (
        childCeiling &&
        effectiveSettings?.permissionMode &&
        !isPermissionModeWithinCeiling(effectiveSettings.permissionMode, childCeiling)
      ) {
        throw new PierError(
          'permission_locked',
          '所选权限模式超出 Fork 会话的 maxPermissionMode 上限。',
          403,
        );
      }
      let effectiveMaxMode = childCeiling;
      if (childCeiling || effectiveSettings?.permissionMode) {
        const availableModes = await node.service.sessionPermissionModes(p.id);
        const resolvedPerms = resolveForkPermissionSettings({
          settings: effectiveSettings,
          requestedMode: effectiveSettings?.permissionMode,
          targetCeiling: childCeiling,
          availableModes,
          crossRuntime: false,
          authorizedViaReadOnlyFork: false,
        });
        effectiveSettings = resolvedPerms.settings;
        effectiveMaxMode = resolvedPerms.effectiveMaxPermissionMode;
      }
      effectiveSettings = await sanitizeNodeForkReplySettings({
        service: node.service,
        providers: node.providers,
        sessionId: p.id,
        settings: effectiveSettings,
      });
      const preparedImages = p.images?.length ? await prepareReplyImages(p.images) : undefined;
      const prepared = await node.service.prepareFork(p.id, {
        text: p.text,
        images: preparedImages?.images,
        settings: effectiveSettings,
        pierMcp: p.pierMcp,
        requestId: p.requestId,
      });
      const fingerprints = preparedImages?.fingerprints;
      const events = node.events;
      if (!events) throw new Error('The node event store is required');
      return node.journal.dispatch(
        prepared.session,
        p.text ?? '',
        p.requestId,
        async () => {
          await node.journal.savePendingOperationSecurity(p.requestId, {
            ...(effectiveSettings?.permissionMode && {
              permissionMode: effectiveSettings.permissionMode,
              persistPermission: true,
            }),
            maxPermissionMode: effectiveMaxMode,
            sessionCreated: {
              agent: prepared.agent,
              cwd: prepared.cwd,
              requestId: p.requestId,
              ...(p.pierMcp && { pierMcp: p.pierMcp }),
              sourceSessionId: p.id,
              lineageKind: 'fork',
            },
          });
          return prepared.deliver(newSessionStream(events, prepared, p.requestId));
        },
        {
          cwd: prepared.cwd,
          kind: 'fork',
          images: fingerprints,
          settings: effectiveSettings,
          creation: true,
          sourceSession: p.id,
          pierMcp: p.pierMcp,
        },
      );
    },
  );
  serve('html', session.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) }), async (p) => {
    await assertReadSession(p.id);
    return { html: await node.service.readHtml(p.id, p.key) };
  });
  serve('image', session.extend({ key: z.string().regex(/^[a-f0-9]{64}$/) }), async (p) => {
    await assertReadSession(p.id);
    const controlled = await resolveJournalInputBindings(node.journal)?.resolveReadableAsset(
      p.id,
      p.key,
    );
    const data = controlled ?? (await node.service.readImage(p.id, p.key));
    return { data: Buffer.from(data).toString('base64') };
  });
  serve('readArtifact', session.extend({ path: z.string().min(1).max(4096) }), async (p) => {
    await assertReadSession(p.id);
    return node.service.readArtifact(p.id, p.path);
  });
  serve(
    'send',
    session.extend({
      delivery: z
        .strictObject({
          mode: z.enum(['steer', 'queue']),
          turnId: z.string().min(1).max(256),
        })
        .optional(),
      text: z.string().max(64000),
      requestId,
      images: imagesSchema,
      settings: settingsSchema.optional(),
      sendPolicy: sendPolicySchema.optional(),
      identityDelivery: z.null().optional(),
    }),
    async (p) => {
      await assertSendSession(p.id);
      if (!p.text.trim() && !p.images?.length)
        throw new PierError('invalid_request', '请填写消息或添加图片。', 400);
      // A legacy Hub serializes its own default as an explicit choice.
      // Reject before claiming the operation until that peer is upgraded.
      if (
        (p.sendPolicy || p.settings?.permissionMode) &&
        (!node.sendPermissionPolicy || !p.sendPolicy)
      )
        throw new PierError(
          'hub_upgrade_required',
          '工作区中心不支持区分显式权限与继承权限，请升级中心的 Pier 后再发送。',
          409,
        );
      const inherited = p.sendPolicy?.inheritedPermissionMode;
      if (p.sendPolicy && !inherited && !p.settings?.permissionMode)
        throw new PierError('invalid_request', '缺少发送权限模式。', 400);
      if (inherited && (p.delivery || p.settings?.permissionMode))
        throw new PierError('invalid_request', '指定投递方式或权限时不能同时继承权限。', 400);
      const [lock, preference] = await Promise.all([
        node.journal.sessionPermissionLock(p.id),
        node.journal.sessionPermissionPreference(p.id),
      ]);
      const requested = p.settings?.permissionMode ?? inherited;
      if (lock && requested && !isPermissionModeWithinCeiling(requested, lock.maxPermissionMode)) {
        throw new PierError(
          'permission_locked',
          '该会话已锁定权限上限，禁止超出锁定权限模式。',
          403,
        );
      }
      const localMode =
        lock && !isPermissionModeWithinCeiling(preference.mode, lock.maxPermissionMode)
          ? lock.maxPermissionMode
          : preference.mode;
      const effectivePermission =
        p.settings?.permissionMode ?? inheritedSendMode(localMode, inherited);
      const permissionMergedSettings =
        !p.delivery && effectivePermission
          ? { ...p.settings, permissionMode: effectivePermission }
          : p.settings;
      const guardedSettings = node.guard
        ? node.guard.applyDisallowedTools(permissionMergedSettings)
        : permissionMergedSettings;
      const effectiveSettings = !p.delivery
        ? await sanitizeNodeSendReplySettings({
            service: node.service,
            providers: node.providers,
            sessionId: p.id,
            settings: guardedSettings,
          })
        : guardedSettings;
      const preparedImages = p.images?.length ? await prepareReplyImages(p.images) : undefined;
      const prepared = await node.service.prepareSend(
        p.id,
        p.text,
        preparedImages?.images,
        effectiveSettings,
        p.requestId,
        p.delivery,
      );
      const images = preparedImages?.fingerprints;
      if (!node.events) throw new Error('The node event store is required');
      const events = node.events;
      const inputBindings = resolveJournalInputBindings(node.journal);
      let dispatched = false;
      const receipt = await node.journal.dispatch(
        p.id,
        p.text,
        p.requestId,
        async () => {
          dispatched = true;
          const controlledAssets = await commitControlledSendAssets({
            store: inputBindings,
            sessionId: p.id,
            operationId: p.requestId,
            preparedImages,
          });
          await stageOperationInputBinding({
            store: inputBindings,
            sessionId: p.id,
            operationId: p.requestId,
            assets: controlledAssets,
            state: 'submitted',
          });
          const rawReceipt = await prepared.deliver(
            sessionStream(
              events,
              { id: p.id, cwd: prepared.cwd, agent: prepared.agent },
              p.requestId,
            ),
            controlledAssets,
          );
          return attachReceiptAssetIds(rawReceipt, controlledAssets);
        },
        {
          cwd: prepared.cwd,
          kind: 'message',
          images,
          settings: effectiveSettings,
          identitySettings: p.settings ?? null,
          ...(effectivePermission && !p.delivery && { permissionRevision: preference.revision }),
          delivery: p.delivery,
          ...(p.identityDelivery === null && { identityDelivery: null }),
        },
      );
      if (!p.sendPolicy) return receipt;
      return dispatched
        ? { receipt, dispatched, permissionMode: effectivePermission }
        : { receipt, dispatched };
    },
  );
  serve(
    'interrupt',
    session.extend({ turnId: z.string().min(1).max(256), requestId }),
    async (p) => {
      const guard = node.guard;
      guard?.assertSessionAccess('interrupt');
      guard?.assertSessionIdAllowed(p.id);
      await assertSessionCwd(p.id);
      const prepared = await node.service.prepareInterrupt(p.id, p.turnId);
      return node.journal.dispatch(p.id, p.turnId, p.requestId, prepared.deliver, {
        cwd: prepared.cwd,
        kind: 'interrupt',
      });
    },
  );
  for (const resolveMethod of ['resolve', 'session.resolve'] as const) {
    serve(resolveMethod, z.record(z.string(), z.unknown()), async () => {
      node.guard?.assertSessionAccess('resolve');
      throw new PierError('method_not_supported', '节点不支持远端会话解析操作。', 501);
    });
  }
  serve('question', z.looseObject({ id: localSessionId }), async ({ id, ...body }) => {
    await assertWriteSession(id);
    const { requestId, ...response } = parseQuestionSubmission(body);
    return answerNativeQuestion(node.service, node.journal, id, requestId, response);
  });
  serve('inspect', session, async (p) => {
    await assertReadSession(p.id);
    return node.service.inspectApprovals(p.id);
  });
  serve(
    'decision',
    session.extend({
      key: z.string().min(1).max(4096),
      decision: z.enum(['accept', 'always', 'decline']),
      requestId,
    }),
    async (p) => {
      await assertWriteSession(p.id);
      const lock = await node.journal.sessionPermissionLock(p.id);
      if (lock && isReadOnlyPermissionMode(lock.maxPermissionMode) && p.decision !== 'decline') {
        throw new PierError(
          'permission_locked',
          '该会话已锁定为只读权限上限，禁止批准提权或写入操作。',
          403,
        );
      }
      const prepared = await node.service.prepareDecision(p.id, p.key, p.decision);
      return node.journal.dispatch(
        p.id,
        JSON.stringify([p.key, p.decision]),
        p.requestId,
        prepared.deliver,
        { cwd: prepared.cwd, kind: 'approval' },
      );
    },
  );
  serve('setPermissionMode', session.extend({ mode: z.string().min(1).max(64) }), async (p) => {
    await assertWriteSession(p.id);
    const lock = await node.journal.sessionPermissionLock(p.id);
    if (lock && !isPermissionModeWithinCeiling(p.mode, lock.maxPermissionMode)) {
      throw new PierError(
        'permission_locked',
        '该会话已锁定权限上限，不能切换到更高权限模式。',
        403,
      );
    }
    const result = await node.service.setSessionPermissionMode(p.id, p.mode);
    await node.journal.rememberSessionPermissionMode(p.id, result.permissionMode);
    return result;
  });
  serve('operation', z.object({ requestId }).strict(), async (p) => {
    node.guard?.assertSessionAccess('read');
    const operation = await node.journal.operation(p.requestId, (id, cwd) => {
      node.guard?.assertSessionAccess('read');
      node.guard?.assertSessionIdAllowed(id);
      node.guard?.assertCwdAllowed(cwd);
      return node.service.authorizeRecord(id, cwd);
    });
    const binding = await resolveJournalInputBindings(node.journal)?.getByOperation(p.requestId);
    return binding ? { ...operation, binding: summarizeInputBinding(binding) } : operation;
  });
}
