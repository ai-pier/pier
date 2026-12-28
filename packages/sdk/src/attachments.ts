import type { UploadedAttachment } from '@ai-pier/core';

export type AttachmentUploadSource = Blob | Uint8Array | ArrayBuffer;

export interface UploadAttachmentOptions {
  filename?: string;
  mediaType?: string;
  signal?: AbortSignal;
}

export interface UploadGlobalAttachmentOptions extends UploadAttachmentOptions {
  deviceId?: string;
}

function resolveUploadMeta(
  file: AttachmentUploadSource,
  options: UploadAttachmentOptions,
): { body: BodyInit; filename: string; mediaType: string } {
  const fileObj = file as { name?: unknown; type?: unknown };
  const filename =
    options.filename?.trim() ||
    (typeof fileObj.name === 'string' && fileObj.name.trim()) ||
    'attachment';
  const mediaType =
    options.mediaType?.trim() ||
    (typeof fileObj.type === 'string' && fileObj.type.trim()) ||
    'application/octet-stream';
  let body: BodyInit;
  if (file instanceof Uint8Array) {
    const copy = new Uint8Array(file.byteLength);
    copy.set(file);
    body = new Blob([copy]);
  } else {
    body = file;
  }
  return { body, filename, mediaType };
}

export function uploadSessionAttachmentRequest(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  sessionId: string,
  file: AttachmentUploadSource,
  options: UploadAttachmentOptions = {},
): Promise<UploadedAttachment> {
  const { body, filename, mediaType } = resolveUploadMeta(file, options);
  return request<UploadedAttachment>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/attachments',
    {
      signal: options.signal,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Pier-Filename': encodeURIComponent(filename),
        'X-Pier-Media-Type': mediaType,
      },
      body,
    },
  );
}

export function uploadAttachmentRequest(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  file: AttachmentUploadSource,
  options: UploadGlobalAttachmentOptions = {},
): Promise<UploadedAttachment> {
  const { body, filename, mediaType } = resolveUploadMeta(file, options);
  const query = options.deviceId?.trim()
    ? '?deviceId=' + encodeURIComponent(options.deviceId.trim())
    : '';
  return request<UploadedAttachment>('/api/attachments' + query, {
    signal: options.signal,
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Pier-Filename': encodeURIComponent(filename),
      'X-Pier-Media-Type': mediaType,
    },
    body,
  });
}
