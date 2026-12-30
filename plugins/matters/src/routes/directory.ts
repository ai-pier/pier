import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  disallowedToolNamePattern,
  disallowedToolsLimits,
  peerMessageReplyModes,
  peerSessionIdPattern,
  type Receipt,
} from '@ai-pier/core';
import {
  cleanDirectoryReplyMode,
  cleanDirectorySessionId,
  directoryLimits,
  formatDirectoryCallEnvelope,
  mergeDirectoryDisallowedTools,
  sanitizeDirectoryMessagePreview,
  type CallExternalCoordinatorInput,
  type CallExternalCoordinatorResult,
  type CreateExternalCoordinatorInput,
  type DirectoryCallAudit,
  type ExternalCoordinatorEntry,
  type UpdateExternalCoordinatorInput,
} from '../directory-model.ts';
import type { MatterRouteContext } from './context.ts';
import { uuidParam } from './schemas.ts';

function parseBoolQuery(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

const directoryIdParams = {
  type: 'object',
  required: ['id'],
  properties: { id: uuidParam },
};

const disallowedToolsJsonSchema = {
  type: 'array',
  maxItems: disallowedToolsLimits.maxItems,
  items: {
    type: 'string',
    minLength: 1,
    maxLength: disallowedToolsLimits.maxLength,
    pattern: disallowedToolNamePattern.source,
  },
};

export function registerDirectoryRoutes(
  api: FastifyInstance,
  { host, store, assertNoMatterGrant }: MatterRouteContext,
): void {
  // Per-unordered-pair in-process mutex to serialize check-then-send anti-loop accounting.
  const pairLocks = new Map<string, Promise<void>>();

  async function withPairRelayLock<T>(
    callerKey: string,
    targetSessionId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = [callerKey, targetSessionId].sort().join('\0');
    const previous = pairLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    pairLocks.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (pairLocks.get(key) === tail) {
        pairLocks.delete(key);
      }
    }
  }

  function assertDirectoryAdmin(req: unknown): string {
    assertNoMatterGrant(req);
    const principal = host.getRequestPrincipal(req);
    if (principal?.role !== 'admin') {
      throw new PierError('forbidden', '仅管理员可访问或操作对外应答主控名录。', 403);
    }
    return principal.id;
  }

  api.get<{ Querystring: { q?: string; enabledOnly?: string } }>(
    '/plugins/matters/directory',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            q: { type: 'string', maxLength: 256 },
            enabledOnly: { type: 'string', enum: ['0', '1', 'true', 'false'] },
          },
        },
      },
    },
    async (req): Promise<{ entries: ExternalCoordinatorEntry[] }> => {
      assertDirectoryAdmin(req);
      const entries = await store.listExternalCoordinators({
        ...(req.query.q && { q: req.query.q }),
        ...(parseBoolQuery(req.query.enabledOnly) && { enabledOnly: true }),
      });
      return { entries };
    },
  );

  api.get<{ Querystring: { directoryId?: string; limit?: string } }>(
    '/plugins/matters/directory/calls',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            directoryId: uuidParam,
            limit: { type: 'string', pattern: '^[0-9]{1,4}$' },
          },
        },
      },
    },
    async (req): Promise<{ calls: DirectoryCallAudit[] }> => {
      assertDirectoryAdmin(req);
      const rawLimit = req.query.limit ? Number(req.query.limit) : undefined;
      const calls = await store.listDirectoryCalls({
        ...(req.query.directoryId && { directoryId: req.query.directoryId }),
        ...(rawLimit !== undefined && { limit: rawLimit }),
      });
      return { calls };
    },
  );

  api.post<{ Body: CreateExternalCoordinatorInput }>(
    '/plugins/matters/directory',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'module', 'sessionId'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: directoryLimits.nameChars },
            module: { type: 'string', minLength: 1, maxLength: directoryLimits.moduleChars },
            description: { type: 'string', maxLength: directoryLimits.descriptionChars },
            sessionId: {
              type: 'string',
              minLength: 1,
              maxLength: directoryLimits.sessionIdChars,
              pattern: peerSessionIdPattern.source,
            },
            matterId: { type: 'string', minLength: 1, maxLength: directoryLimits.matterIdChars },
            ownerName: { type: 'string', minLength: 1, maxLength: directoryLimits.ownerNameChars },
            enabled: { type: 'boolean' },
            maxRelayRounds: {
              type: 'integer',
              minimum: directoryLimits.minRelayRounds,
              maximum: directoryLimits.maxRelayRounds,
            },
            defaultDisallowedTools: disallowedToolsJsonSchema,
          },
        },
      },
    },
    async (req, reply): Promise<ExternalCoordinatorEntry> => {
      assertDirectoryAdmin(req);
      const entry = await store.createExternalCoordinator(req.body);
      host.notifyWorkspaceChange();
      reply.code(201);
      return entry;
    },
  );

  api.patch<{ Params: { id: string }; Body: UpdateExternalCoordinatorInput }>(
    '/plugins/matters/directory/:id',
    {
      schema: {
        params: directoryIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', minLength: 1, maxLength: directoryLimits.nameChars },
            module: { type: 'string', minLength: 1, maxLength: directoryLimits.moduleChars },
            description: { type: 'string', maxLength: directoryLimits.descriptionChars },
            sessionId: {
              type: 'string',
              minLength: 1,
              maxLength: directoryLimits.sessionIdChars,
              pattern: peerSessionIdPattern.source,
            },
            matterId: {
              anyOf: [
                { type: 'null' },
                { type: 'string', minLength: 1, maxLength: directoryLimits.matterIdChars },
              ],
            },
            ownerName: {
              anyOf: [
                { type: 'null' },
                { type: 'string', minLength: 1, maxLength: directoryLimits.ownerNameChars },
              ],
            },
            enabled: { type: 'boolean' },
            maxRelayRounds: {
              type: 'integer',
              minimum: directoryLimits.minRelayRounds,
              maximum: directoryLimits.maxRelayRounds,
            },
            defaultDisallowedTools: {
              anyOf: [{ type: 'null' }, disallowedToolsJsonSchema],
            },
          },
        },
      },
    },
    async (req): Promise<ExternalCoordinatorEntry> => {
      assertDirectoryAdmin(req);
      const entry = await store.updateExternalCoordinator(req.params.id, req.body);
      host.notifyWorkspaceChange();
      return entry;
    },
  );

  api.delete<{ Params: { id: string } }>(
    '/plugins/matters/directory/:id',
    { schema: { params: directoryIdParams } },
    async (req): Promise<{ deleted: boolean; id: string }> => {
      assertDirectoryAdmin(req);
      const deleted = await store.deleteExternalCoordinator(req.params.id);
      if (!deleted) {
        throw new PierError('directory_entry_not_found', '对外应答主控名录项不存在。', 404);
      }
      host.notifyWorkspaceChange();
      return { deleted: true, id: req.params.id };
    },
  );

  api.post<{ Params: { id: string }; Body: CallExternalCoordinatorInput }>(
    '/plugins/matters/directory/:id/call',
    {
      schema: {
        params: directoryIdParams,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['text'],
          properties: {
            text: { type: 'string', minLength: 1, maxLength: directoryLimits.callTextChars },
            fromSessionId: {
              type: 'string',
              minLength: 1,
              maxLength: directoryLimits.sessionIdChars,
              pattern: peerSessionIdPattern.source,
            },
            replyMode: { type: 'string', enum: [...peerMessageReplyModes] },
            relayRound: { type: 'integer', minimum: 1, maximum: 100 },
            requestId: { type: 'string', format: 'uuid' },
            disallowedTools: disallowedToolsJsonSchema,
          },
        },
      },
    },
    async (req): Promise<CallExternalCoordinatorResult> => {
      const principalId = assertDirectoryAdmin(req);
      const entry = await store.getExternalCoordinator(req.params.id);
      if (!entry) {
        throw new PierError('directory_entry_not_found', '对外应答主控名录项不存在。', 404);
      }
      const rawText = req.body.text.trim();
      if (!rawText) {
        throw new PierError('invalid_request', '呼叫消息内容不能为空。', 400);
      }

      // Trusted MCP caller identity always wins; reject attempts to spoof a different fromSessionId.
      const mcpCallerSessionId = host.getMcpCaller?.(req)?.sessionId?.trim() || undefined;
      const bodyFromSessionId = req.body.fromSessionId?.trim() || undefined;
      if (mcpCallerSessionId && bodyFromSessionId && bodyFromSessionId !== mcpCallerSessionId) {
        throw new PierError(
          'caller_identity_mismatch',
          '请求体中的 fromSessionId 与当前可信 MCP 会话身份不一致，拒绝冒充来源。',
          403,
        );
      }
      const rawFrom = mcpCallerSessionId ?? bodyFromSessionId;
      const fromSessionId = rawFrom ? cleanDirectorySessionId(rawFrom, '来源会话 ID') : undefined;
      const callerKey = fromSessionId ?? `principal:${principalId}`;
      const replyMode = cleanDirectoryReplyMode(req.body.replyMode, Boolean(fromSessionId));
      const requestedRound = req.body.relayRound ?? 1;
      const requestId = req.body.requestId ?? randomUUID();
      const messagePreview = sanitizeDirectoryMessagePreview(rawText);
      const mergedTools = mergeDirectoryDisallowedTools(
        entry.defaultDisallowedTools,
        req.body.disallowedTools,
      );
      const requestFingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            directoryId: entry.id,
            targetSessionId: entry.sessionId,
            callerKey,
            replyMode,
            requestedRound: req.body.relayRound ?? null,
            text: rawText,
            disallowedTools: mergedTools ?? null,
          }),
        )
        .digest('hex');

      const matchesExistingCall = (existing: DirectoryCallAudit): boolean => {
        if (existing.requestFingerprint) {
          return existing.requestFingerprint === requestFingerprint;
        }
        return (
          existing.directoryId === entry.id &&
          existing.targetSessionId === entry.sessionId &&
          (existing.fromSessionId ?? undefined) === callerKey &&
          existing.replyMode === replyMode &&
          existing.messagePreview === messagePreview &&
          (req.body.relayRound === undefined || req.body.relayRound === existing.relayRound)
        );
      };

      const subject = host.captureSubject(req);
      if (!subject) {
        throw new PierError('unauthorized', '当前请求缺少可验证的调用主体。', 401);
      }

      const replaySentCall = async (
        existing: DirectoryCallAudit,
      ): Promise<CallExternalCoordinatorResult> => {
        const replayEnvelope = formatDirectoryCallEnvelope({
          directoryName: existing.directoryName,
          relayRound: existing.relayRound,
          maxRelayRounds: entry.maxRelayRounds,
          replyMode,
          text: rawText,
        });
        const receipt = await host.requestAs<Receipt>(subject, {
          origin: 'automation',
          method: 'POST',
          url: '/api/sessions/' + encodeURIComponent(entry.sessionId) + '/messages',
          payload: {
            text: replayEnvelope,
            requestId,
            replyMode,
            ...(fromSessionId && { fromSessionId }),
            ...(mergedTools?.length && { settings: { disallowedTools: mergedTools } }),
          },
        });
        return { entry, call: existing, receipt };
      };

      // 0. Check database-level idempotency/conflict AND atomically claim request_id
      // BEFORE any disabled/self-call audit write or message delivery so concurrent
      // conflicting requests can never race in and overwrite an in-flight valid call.
      const preExistingCall = await store.getDirectoryCallByRequestId(requestId);
      if (preExistingCall) {
        if (preExistingCall.status === 'sent' && matchesExistingCall(preExistingCall)) {
          return replaySentCall(preExistingCall);
        }
        throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
      }

      const claimResult = await store.claimDirectoryCall({
        requestId,
        directoryId: entry.id,
        requestFingerprint,
      });
      if (!claimResult.claimed) {
        if (claimResult.existing.requestFingerprint !== requestFingerprint) {
          throw new PierError('request_conflict', '该请求标识已用于不同的对外主控呼叫参数。', 409);
        }
        // Identical payload concurrent replay: wait briefly for the winning claim to settle.
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const settledCall = await store.getDirectoryCallByRequestId(requestId);
          if (settledCall) {
            if (settledCall.status === 'sent' && matchesExistingCall(settledCall)) {
              return replaySentCall(settledCall);
            }
            throw new PierError(
              'request_conflict',
              '该请求标识已用于不同的对外主控呼叫参数。',
              409,
            );
          }
          const latestClaim = await store.getDirectoryCallClaim(requestId);
          if (!latestClaim) break;
          await delay(20);
        }
        throw new PierError('request_conflict', '该请求标识正在处理中，请稍后重试。', 409);
      }

      let claimSettled = false;
      const recordAndSettle = async (
        auditInput: Parameters<typeof store.recordDirectoryCall>[0],
      ) => {
        const recorded = await store.recordDirectoryCall(auditInput);
        await store.settleDirectoryCallClaim(requestId);
        claimSettled = true;
        return recorded;
      };

      try {
        // 1. Disabled entry check (fail closed)
        if (!entry.enabled) {
          await recordAndSettle({
            directoryId: entry.id,
            directoryName: entry.name,
            fromSessionId: callerKey,
            targetSessionId: entry.sessionId,
            requestId,
            relayRound: requestedRound,
            replyMode,
            status: 'failed',
            errorCode: 'directory_entry_disabled',
            messagePreview,
            requestFingerprint,
          });
          throw new PierError('directory_entry_disabled', '该对外应答主控已停用，禁止呼叫。', 403);
        }

        // 2. Self-call loop prevention
        if (fromSessionId && fromSessionId === entry.sessionId) {
          await recordAndSettle({
            directoryId: entry.id,
            directoryName: entry.name,
            fromSessionId: callerKey,
            targetSessionId: entry.sessionId,
            requestId,
            relayRound: requestedRound,
            replyMode,
            status: 'blocked_loop',
            errorCode: 'self_call_denied',
            messagePreview,
            requestFingerprint,
          });
          throw new PierError(
            'self_call_denied',
            '来源会话与目标对外主控相同，已拦截自呼叫死循环。',
            400,
          );
        }

        // 3. Serialized anti-loop window accounting + server-derived relay round + dispatch
        return await withPairRelayLock(callerKey, entry.sessionId, async () => {
          const sinceIso = new Date(Date.now() - directoryLimits.relayWindowMs).toISOString();
          const recentPairCount = await store.countRecentPairSentCalls(
            callerKey,
            entry.sessionId,
            sinceIso,
          );
          const effectiveRelayRound = Math.max(requestedRound, recentPairCount + 1);
          if (effectiveRelayRound > entry.maxRelayRounds) {
            await recordAndSettle({
              directoryId: entry.id,
              directoryName: entry.name,
              fromSessionId: callerKey,
              targetSessionId: entry.sessionId,
              requestId,
              relayRound: effectiveRelayRound,
              replyMode,
              status: 'blocked_loop',
              errorCode: 'relay_loop_limit',
              messagePreview,
              requestFingerprint,
            });
            throw new PierError(
              'relay_loop_limit',
              `跨主控呼叫已达到防环上限（maxRelayRounds=${entry.maxRelayRounds}），已阻断本次投递。`,
              429,
            );
          }

          const envelopedText = formatDirectoryCallEnvelope({
            directoryName: entry.name,
            relayRound: effectiveRelayRound,
            maxRelayRounds: entry.maxRelayRounds,
            replyMode,
            text: rawText,
          });

          try {
            const receipt = await host.requestAs<Receipt>(subject, {
              origin: 'automation',
              method: 'POST',
              url: '/api/sessions/' + encodeURIComponent(entry.sessionId) + '/messages',
              payload: {
                text: envelopedText,
                requestId,
                replyMode,
                ...(fromSessionId && { fromSessionId }),
                ...(mergedTools?.length && { settings: { disallowedTools: mergedTools } }),
              },
            });
            const call = await recordAndSettle({
              directoryId: entry.id,
              directoryName: entry.name,
              fromSessionId: callerKey,
              targetSessionId: entry.sessionId,
              requestId,
              relayRound: effectiveRelayRound,
              replyMode,
              status: 'sent',
              messagePreview,
              requestFingerprint,
            });
            return { entry, call, receipt };
          } catch (error) {
            if (error instanceof PierError && error.code === 'request_conflict') {
              const settled = await store.getDirectoryCallByRequestId(requestId);
              if (settled && settled.status === 'sent' && matchesExistingCall(settled)) {
                await store.settleDirectoryCallClaim(requestId);
                claimSettled = true;
                return replaySentCall(settled);
              }
              throw error;
            }
            const errorCode = error instanceof PierError ? error.code : 'call_failed';
            await recordAndSettle({
              directoryId: entry.id,
              directoryName: entry.name,
              fromSessionId: callerKey,
              targetSessionId: entry.sessionId,
              requestId,
              relayRound: effectiveRelayRound,
              replyMode,
              status: 'failed',
              errorCode,
              messagePreview,
              requestFingerprint,
            });
            throw error;
          }
        });
      } finally {
        if (!claimSettled) {
          await store.releaseDirectoryCallClaim(requestId);
        }
      }
    },
  );
}
