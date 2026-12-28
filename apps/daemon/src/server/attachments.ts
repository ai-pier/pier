import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, attachmentLimits } from '@ai-pier/core';
import { parseRemote } from '../device-hub.ts';
import { uploadAttachmentToRemoteDevice } from '../device-attachments-rpc.ts';
import { FederatedService } from '../federated-service.ts';
import {
  cleanupExpiredAttachments,
  normalizeAttachmentMediaType,
  writeAttachmentStream,
} from '../session-attachments.ts';
import { params } from './schemas.ts';
import type { ServerContext } from '../server.ts';

const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

function decodeHeaderFilename(raw: string | string[] | undefined): string | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function resolveMediaType(req: FastifyRequest): string {
  const explicit = req.headers['x-pier-media-type'];
  if (typeof explicit === 'string' && explicit.trim()) {
    return normalizeAttachmentMediaType(explicit);
  }
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType.trim()) {
    return normalizeAttachmentMediaType(contentType);
  }
  return 'application/octet-stream';
}

function parseContentLength(req: FastifyRequest): number | undefined {
  const raw = req.headers['content-length'];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function createRequestAbortSignal(raw: IncomingMessage): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = () => {
    if (!raw.complete) controller.abort();
  };
  raw.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => raw.off('close', onClose),
  };
}

function assertBodyStream(body: unknown): AsyncIterable<unknown> {
  if (body && typeof body === 'object' && Symbol.asyncIterator in body) {
    return body as AsyncIterable<unknown>;
  }
  throw new PierError('invalid_attachment', '请以二进制流上传附件内容。', 400);
}

export function registerAttachmentRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    principals,
    shareGrants,
    requireAdmin,
    isRemoteDevice,
    assertDeviceOwner,
    app,
  }: ServerContext,
) {
  let cleanupTimer: NodeJS.Timeout | undefined;
  const runCleanup = () => {
    void cleanupExpiredAttachments(journal.directory, {
      log: (msg, fields) => app.log.warn(fields, msg),
    }).catch((error) => {
      app.log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'pier.attachments.cleanup_failed',
      );
    });
  };
  app.addHook('onReady', () => {
    runCleanup();
    cleanupTimer = setInterval(runCleanup, CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
  });
  app.addHook('onClose', () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = undefined;
    }
  });

  return api.register(async (scoped) => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', (_req, payload, done) => {
      done(null, payload);
    });

    scoped.post<{ Params: { id: string } }>(
      '/sessions/:id/attachments',
      {
        bodyLimit: attachmentLimits.maxBytesPerFile,
        schema: { params },
      },
      async (req) => {
        const grant = shareGrants.get(req);
        if (grant && grant.mode !== 'reply') {
          throw new PierError('share_scope_denied', '只读分享会话不允许上传附件。', 403);
        }
        const totalBytes = parseContentLength(req);
        if (totalBytes !== undefined && totalBytes > attachmentLimits.maxBytesPerFile) {
          req.raw.resume();
          throw new PierError(
            'attachment_too_large',
            `附件大小超过 ${Math.round(attachmentLimits.maxBytesPerFile / (1024 * 1024))} MiB 上限。`,
            413,
          );
        }
        const filename = decodeHeaderFilename(req.headers['x-pier-filename']);
        const mediaType = resolveMediaType(req);
        const stream = assertBodyStream(req.body);
        const { signal, cleanup } = createRequestAbortSignal(req.raw);
        try {
          const remote =
            service instanceof FederatedService ? parseRemote(req.params.id) : undefined;
          if (remote) {
            if (!hub) throw new PierError('device_not_found', '目标设备不存在。', 404);
            return await uploadAttachmentToRemoteDevice({
              hub,
              deviceId: remote.device,
              sessionId: remote.session,
              filename,
              mediaType,
              totalBytes,
              stream,
              signal,
              log: (msg, fields) => app.log.warn(fields, msg),
            });
          }
          await service.authorize(req.params.id, true);
          return await writeAttachmentStream({
            stateDir: journal.directory,
            scopeId: `session:${req.params.id}`,
            filename,
            mediaType,
            stream,
            signal,
            log: (msg, fields) => app.log.warn(fields, msg),
          });
        } finally {
          cleanup();
        }
      },
    );

    scoped.post<{ Querystring: { deviceId?: string } }>(
      '/attachments',
      {
        bodyLimit: attachmentLimits.maxBytesPerFile,
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              deviceId: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
      },
      async (req) => {
        const deviceId = req.query.deviceId?.trim() || undefined;
        const remote = isRemoteDevice(deviceId);
        if (remote && deviceId) {
          await assertDeviceOwner(req, deviceId);
        } else {
          requireAdmin(req);
        }
        const totalBytes = parseContentLength(req);
        if (totalBytes !== undefined && totalBytes > attachmentLimits.maxBytesPerFile) {
          req.raw.resume();
          throw new PierError(
            'attachment_too_large',
            `附件大小超过 ${Math.round(attachmentLimits.maxBytesPerFile / (1024 * 1024))} MiB 上限。`,
            413,
          );
        }
        const filename = decodeHeaderFilename(req.headers['x-pier-filename']);
        const mediaType = resolveMediaType(req);
        const stream = assertBodyStream(req.body);
        const principal = principals.get(req);
        const scopeHint = principal?.id ?? 'admin';
        const { signal, cleanup } = createRequestAbortSignal(req.raw);
        try {
          if (remote && deviceId) {
            if (!hub) throw new PierError('device_not_found', '目标设备不存在。', 404);
            return await uploadAttachmentToRemoteDevice({
              hub,
              deviceId,
              scopeHint,
              filename,
              mediaType,
              totalBytes,
              stream,
              signal,
              log: (msg, fields) => app.log.warn(fields, msg),
            });
          }
          return await writeAttachmentStream({
            stateDir: journal.directory,
            scopeId: `new-session:${scopeHint}`,
            filename,
            mediaType,
            stream,
            signal,
            log: (msg, fields) => app.log.warn(fields, msg),
          });
        } finally {
          cleanup();
        }
      },
    );
  });
}
