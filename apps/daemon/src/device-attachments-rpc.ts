import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PierError, attachmentLimits, type UploadedAttachment } from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { DeviceHub } from './device-hub.ts';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import { localSessionId, uuid } from './device-wire.ts';
import { AttachmentUploadReceiver, type AttachmentLogFn } from './session-attachments.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

/**
 * 512 KiB raw chunk -> ~683 KiB base64, safely below maxRpcFrame (1 MiB)
 * while keeping round-trip overhead low for files up to 50 MiB.
 */
export const ATTACHMENT_RPC_CHUNK_BYTES = 512 * 1024;
const MAX_CHUNK_BASE64_LENGTH = 4 * Math.ceil(ATTACHMENT_RPC_CHUNK_BYTES / 3);

export const attachmentBeginSchema = z.strictObject({
  uploadId: uuid,
  sessionId: localSessionId.optional(),
  scopeHint: z.string().min(1).max(128).optional(),
  filename: z.string().max(512).optional(),
  mediaType: z.string().max(128).optional(),
  totalBytes: z.number().int().nonnegative().max(attachmentLimits.maxBytesPerFile).optional(),
});

export const attachmentChunkSchema = z.strictObject({
  uploadId: uuid,
  seq: z
    .number()
    .int()
    .nonnegative()
    .max(Math.ceil(attachmentLimits.maxBytesPerFile / ATTACHMENT_RPC_CHUNK_BYTES) + 1),
  dataBase64: z.string().min(1).max(MAX_CHUNK_BASE64_LENGTH),
});

export const attachmentFinishSchema = z.strictObject({
  uploadId: uuid,
});

export const attachmentAbortSchema = z.strictObject({
  uploadId: uuid,
});

export const uploadedAttachmentSchema = z.strictObject({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  path: z.string().min(1).max(4096),
  size: z.number().int().positive().max(attachmentLimits.maxBytesPerFile),
  mediaType: z.string().min(1).max(128),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function registerDeviceAttachmentHandlers(
  serve: DeviceRequestHandler,
  deps: {
    stateDir: string;
    service: PierService;
    receiver: AttachmentUploadReceiver;
    guard?: UplinkPolicyGuard;
    assertSendSession: (sessionId: string) => Promise<void>;
  },
) {
  serve('attachment.begin', attachmentBeginSchema, async (input) => {
    if (input.sessionId) {
      await deps.assertSendSession(input.sessionId);
      await deps.service.authorize(input.sessionId, true);
    } else {
      deps.guard?.assertSessionAccess('create');
    }
    const scopeId = input.sessionId
      ? `session:${input.sessionId}`
      : `new-session:${input.scopeHint ?? 'default'}`;
    return deps.receiver.begin({
      uploadId: input.uploadId,
      scopeId,
      filename: input.filename,
      mediaType: input.mediaType,
      totalBytes: input.totalBytes,
    });
  });

  serve('attachment.chunk', attachmentChunkSchema, async (input) => {
    return deps.receiver.chunk(input);
  });

  serve('attachment.finish', attachmentFinishSchema, async (input) => {
    return deps.receiver.finish(input.uploadId);
  });

  serve('attachment.abort', attachmentAbortSchema, async (input) => {
    await deps.receiver.abort(input.uploadId);
    return { ok: true };
  });
}

export interface RemoteAttachmentUploadInput {
  hub: DeviceHub;
  deviceId: string;
  sessionId?: string;
  scopeHint?: string;
  filename?: string;
  mediaType?: string;
  totalBytes?: number;
  stream: AsyncIterable<unknown>;
  maxBytes?: number;
  signal?: AbortSignal;
  log?: AttachmentLogFn;
}

export async function uploadAttachmentToRemoteDevice(
  input: RemoteAttachmentUploadInput,
): Promise<UploadedAttachment> {
  const { hub, deviceId, signal } = input;
  const maxBytes = input.maxBytes ?? attachmentLimits.maxBytesPerFile;
  if (!hub.online(deviceId)) {
    throw new PierError('device_offline', '目标设备未在线，无法上传附件。', 503);
  }
  if (!hub.supportsSessionAttachments(deviceId)) {
    throw new PierError(
      'node_upgrade_required',
      '目标设备版本较旧，尚不支持文件附件上传，请升级该设备上的 Pier 后重试。',
      501,
    );
  }
  if (input.totalBytes !== undefined && input.totalBytes > maxBytes) {
    throw new PierError(
      'attachment_too_large',
      `附件大小超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限。`,
      413,
    );
  }

  const uploadId = randomUUID();
  let started = false;
  let totalSent = 0;
  let seq = 0;
  let buffered: Buffer[] = [];
  let bufferedBytes = 0;

  const flushChunk = async (data: Buffer) => {
    if (data.byteLength === 0) return;
    await hub.call(
      deviceId,
      'attachment.chunk',
      {
        uploadId,
        seq,
        dataBase64: data.toString('base64'),
      },
      undefined,
      { signal, timeoutMs: 60_000 },
    );
    seq += 1;
  };

  try {
    await hub.call(
      deviceId,
      'attachment.begin',
      {
        uploadId,
        ...(input.sessionId && { sessionId: input.sessionId }),
        ...(input.scopeHint && { scopeHint: input.scopeHint }),
        ...(input.filename && { filename: input.filename }),
        ...(input.mediaType && { mediaType: input.mediaType }),
        ...(input.totalBytes !== undefined && { totalBytes: input.totalBytes }),
      },
      undefined,
      { signal, timeoutMs: 30_000 },
    );
    started = true;

    for await (const rawChunk of input.stream) {
      if (signal?.aborted) {
        throw new PierError('upload_aborted', '附件上传已取消。', 499);
      }
      const chunk =
        rawChunk instanceof Uint8Array
          ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
          : typeof rawChunk === 'string'
            ? Buffer.from(rawChunk, 'utf8')
            : null;
      if (!chunk) {
        throw new PierError('invalid_attachment', '附件数据流格式无效。', 400);
      }
      if (chunk.byteLength === 0) continue;
      totalSent += chunk.byteLength;
      if (totalSent > maxBytes) {
        throw new PierError(
          'attachment_too_large',
          `附件大小超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限。`,
          413,
        );
      }
      buffered.push(chunk);
      bufferedBytes += chunk.byteLength;

      if (bufferedBytes >= ATTACHMENT_RPC_CHUNK_BYTES) {
        let combined =
          buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, bufferedBytes);
        buffered = [];
        bufferedBytes = 0;
        while (combined.byteLength >= ATTACHMENT_RPC_CHUNK_BYTES) {
          const piece = combined.subarray(0, ATTACHMENT_RPC_CHUNK_BYTES);
          await flushChunk(piece);
          combined = combined.subarray(ATTACHMENT_RPC_CHUNK_BYTES);
        }
        if (combined.byteLength > 0) {
          buffered.push(combined);
          bufferedBytes = combined.byteLength;
        }
      }
    }

    if (totalSent === 0) {
      throw new PierError('invalid_attachment', '附件内容不能为空。', 400);
    }

    if (bufferedBytes > 0) {
      const tail = buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered, bufferedBytes);
      buffered = [];
      bufferedBytes = 0;
      await flushChunk(tail);
    }

    const result = await hub.call(deviceId, 'attachment.finish', { uploadId }, undefined, {
      signal,
      timeoutMs: 30_000,
    });
    started = false;
    return uploadedAttachmentSchema.parse(result);
  } catch (error) {
    if (started && hub.online(deviceId)) {
      await hub
        .call(deviceId, 'attachment.abort', { uploadId }, undefined, { timeoutMs: 5_000 })
        .catch((abortErr: unknown) => {
          input.log?.('pier.attachments.remote_abort_failed', {
            deviceId,
            error: abortErr instanceof Error ? abortErr.message : String(abortErr),
          });
        });
    }
    throw error;
  }
}
