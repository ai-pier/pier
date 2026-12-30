import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { splitReadCursorBusMessages } from '../storage/event-bus.ts';
import {
  READ_CURSOR_MAX_BATCH,
  READ_CURSOR_MAX_SESSION_ID_LENGTH,
  READ_CURSOR_MAX_TIMESTAMP_LENGTH,
  clampReadCursorTimestamp,
  createSafeCursorMap,
  isForbiddenReadCursorKey,
  normalizeReadCursorPrincipal,
  normalizeReadCursorTimestamp,
} from '../storage/read-cursors.ts';
import type { ServerContext } from '../server.ts';

const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(READ_CURSOR_MAX_SESSION_ID_LENGTH)
  .refine((value) => !isForbiddenReadCursorKey(value), {
    message: 'Forbidden sessionId key',
  });

const isoTimestampSchema = z
  .string()
  .trim()
  .min(1)
  .max(READ_CURSOR_MAX_TIMESTAMP_LENGTH)
  .refine(
    (value) => {
      try {
        normalizeReadCursorTimestamp(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'Invalid ISO-8601 timestamp' },
  );

const postReadCursorsByMapSchema = z
  .object({
    cursors: z
      .record(sessionIdSchema, isoTimestampSchema)
      .refine(
        (map) => Object.keys(map).length >= 1 && Object.keys(map).length <= READ_CURSOR_MAX_BATCH,
        {
          message: `cursors must contain between 1 and ${READ_CURSOR_MAX_BATCH} entries`,
        },
      ),
  })
  .strict();

const postReadCursorsByIdsSchema = z
  .object({
    sessionIds: z.array(sessionIdSchema).min(1).max(READ_CURSOR_MAX_BATCH),
    readAt: isoTimestampSchema.optional(),
    seenThrough: isoTimestampSchema.optional(),
  })
  .strict();

const postReadCursorsBodySchema = z.union([postReadCursorsByMapSchema, postReadCursorsByIdsSchema]);

function parseRequestedSessionIds(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parsed.length > READ_CURSOR_MAX_BATCH) {
    throw new PierError(
      'invalid_request',
      `单次最多查询 ${READ_CURSOR_MAX_BATCH} 个会话的已读游标。`,
      400,
    );
  }
  return parsed;
}

export function registerReadCursorRoutes(
  api: FastifyInstance,
  { journal, shareGrants, principals, authorizePrincipalSession, publishBusMessage }: ServerContext,
) {
  api.get<{ Querystring: { sessionIds?: string } }>(
    '/sessions/read-cursors',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionIds: { type: 'string', maxLength: 16_384 },
          },
        },
      },
    },
    async (req): Promise<{ cursors: Record<string, string> }> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权访问会话已读游标。', 403);
      }
      if (!journal.readCursors) {
        return { cursors: {} };
      }
      const principal = principals.get(req);
      const principalId = normalizeReadCursorPrincipal(principal?.id);
      const requestedIds = parseRequestedSessionIds(req.query.sessionIds);
      const cursors = await journal.readCursors.get(principalId, requestedIds);
      return { cursors };
    },
  );

  api.post(
    '/sessions/read-cursors',
    {
      bodyLimit: 128 * 1024,
    },
    async (req): Promise<{ cursors: Record<string, string>; updated: Record<string, string> }> => {
      if (shareGrants.has(req)) {
        throw new PierError('share_scope_denied', '外部分享凭证无权修改会话已读游标。', 403);
      }
      const parsed = postReadCursorsBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new PierError('invalid_request', '已读游标请求参数格式无效。', 400);
      }
      if (!journal.readCursors) {
        throw new PierError('read_cursors_unavailable', '当前存储后端不支持已读游标持久化。', 503);
      }
      const principal = principals.get(req);
      const principalId = normalizeReadCursorPrincipal(principal?.id);

      const nowMs = Date.now();
      const updates = createSafeCursorMap();
      if ('cursors' in parsed.data) {
        for (const [sessionId, readAt] of Object.entries(parsed.data.cursors)) {
          if (isForbiddenReadCursorKey(sessionId)) {
            throw new PierError('invalid_request', 'sessionId 包含非法保留键名。', 400);
          }
          updates[sessionId] = clampReadCursorTimestamp(readAt, nowMs);
        }
      } else {
        const rawStamp = parsed.data.seenThrough ?? parsed.data.readAt;
        const stamp = rawStamp
          ? clampReadCursorTimestamp(rawStamp, nowMs)
          : new Date(nowMs).toISOString();
        for (const sessionId of parsed.data.sessionIds) {
          if (isForbiddenReadCursorKey(sessionId)) {
            throw new PierError('invalid_request', 'sessionId 包含非法保留键名。', 400);
          }
          updates[sessionId] = stamp;
        }
      }

      if (principal?.role === 'user') {
        for (const sessionId of Object.keys(updates)) {
          await authorizePrincipalSession(principal, 'read', sessionId, req);
        }
      }

      const { cursors, changed } = await journal.readCursors.markRead(principalId, updates);
      if (Object.keys(changed).length > 0) {
        const frames = splitReadCursorBusMessages(principalId, changed, {
          onOversizedEntry: (sessionId, byteLength) => {
            req.log.warn(
              { principalId, sessionId, byteLength },
              'pier.read_cursors.notify_entry_oversized',
            );
          },
        });
        for (const frame of frames) {
          publishBusMessage(frame);
        }
      }
      return { cursors, updated: changed };
    },
  );
}
