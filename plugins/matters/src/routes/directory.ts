import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PierError,
  disallowedToolNamePattern,
  disallowedToolsLimits,
  normalizeDisallowedTools,
  peerMessageReplyModes,
  peerSessionIdPattern,
} from '@ai-pier/core';
import {
  cleanDirectoryReplyMode,
  cleanDirectorySessionId,
  directoryLimits,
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
import { createDirectoryCallCoordinator } from './directory-call-coordinator.ts';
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
  const callCoordinator = createDirectoryCallCoordinator(store, host);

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
      const callerDisallowedTools = normalizeDisallowedTools(req.body.disallowedTools);
      const mergedTools = mergeDirectoryDisallowedTools(
        entry.defaultDisallowedTools,
        callerDisallowedTools,
      );
      // Hash only caller-supplied parameters (not mutable directory defaults like
      // defaultDisallowedTools / name / maxRelayRounds) so config edits during a
      // crash window never break idempotent replay or recovery for an identical call.
      const requestFingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            directoryId: entry.id,
            targetSessionId: entry.sessionId,
            callerKey,
            replyMode,
            requestedRound: req.body.relayRound ?? null,
            text: rawText,
            disallowedTools: callerDisallowedTools ?? null,
          }),
        )
        .digest('hex');

      const subject = host.captureSubject(req);
      if (!subject) {
        throw new PierError('unauthorized', '当前请求缺少可验证的调用主体。', 401);
      }

      return callCoordinator.execute({
        entry,
        rawText,
        fromSessionId,
        callerKey,
        replyMode,
        requestedRound,
        explicitRelayRound: req.body.relayRound,
        requestId,
        messagePreview,
        mergedTools,
        requestFingerprint,
        subject,
        withPairRelayLock,
      });
    },
  );
}
