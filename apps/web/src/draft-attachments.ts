import { attachmentLimits, type UploadedAttachment } from '@ai-pier/core';

const SUPPORTED_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export interface PersistedDraftAttachment extends UploadedAttachment {
  key: string;
}

export interface DraftAttachment {
  key: string;
  name: string;
  size: number;
  mediaType: string;
  status: 'uploading' | 'ready' | 'error';
  uploaded?: UploadedAttachment;
  error?: string;
}

export function isSupportedReplyImage(file: Pick<File, 'type'>): boolean {
  return SUPPORTED_IMAGE_MIMES.has(file.type.toLowerCase());
}

/**
 * Extract files from a paste event without swallowing rich-text plain text
 * when a non-image session receives a mixed (text/plain + synthetic image) clipboard.
 */
export function extractPastedFiles(clipboardData: DataTransfer, acceptsImages: boolean): File[] {
  const files = Array.from(clipboardData.files);
  if (!files.length) return [];
  if (
    !acceptsImages &&
    clipboardData.getData('text/plain').length > 0 &&
    files.every((file) => file.type.startsWith('image/'))
  ) {
    return [];
  }
  return files;
}

export function partitionSelectedFiles(
  files: readonly File[],
  allowImages: boolean,
): { images: File[]; attachments: File[] } {
  const images: File[] = [];
  const attachments: File[] = [];
  for (const file of files) {
    if (allowImages && isSupportedReplyImage(file)) {
      images.push(file);
    } else {
      attachments.push(file);
    }
  }
  return { images, attachments };
}

export function validateDraftAttachments(
  existingCount: number,
  files: readonly File[],
  isEn = false,
): void {
  if (existingCount + files.length > attachmentLimits.maxFilesPerMessage) {
    throw new Error(
      isEn
        ? `You can attach up to ${attachmentLimits.maxFilesPerMessage} files per message.`
        : `单条消息最多附带 ${attachmentLimits.maxFilesPerMessage} 个文件。`,
    );
  }
  const maxMiB = Math.round(attachmentLimits.maxBytesPerFile / (1024 * 1024));
  for (const file of files) {
    if (!file.size) {
      throw new Error(
        isEn
          ? `File "${file.name || 'attachment'}" is empty and cannot be uploaded.`
          : `文件「${file.name || 'attachment'}」为空，无法上传。`,
      );
    }
    if (file.size > attachmentLimits.maxBytesPerFile) {
      throw new Error(
        isEn
          ? `File "${file.name || 'attachment'}" exceeds the ${maxMiB} MiB limit.`
          : `文件「${file.name || 'attachment'}」超过 ${maxMiB} MiB 上限。`,
      );
    }
  }
}

export function toDraftAttachments(
  persisted?: readonly PersistedDraftAttachment[],
): DraftAttachment[] {
  if (!persisted?.length) return [];
  return persisted.map((item) => ({
    key: item.key,
    name: item.name,
    size: item.size,
    mediaType: item.mediaType,
    status: 'ready',
    uploaded: {
      id: item.id,
      name: item.name,
      path: item.path,
      size: item.size,
      mediaType: item.mediaType,
      sha256: item.sha256,
    },
  }));
}

export function toPersistedDraftAttachments(
  items: readonly DraftAttachment[],
): PersistedDraftAttachment[] | undefined {
  const ready: PersistedDraftAttachment[] = [];
  for (const item of items) {
    if (item.status === 'ready' && item.uploaded) {
      ready.push({ key: item.key, ...item.uploaded });
    }
  }
  return ready.length ? ready : undefined;
}

export function parseDraftAttachments(input: unknown): PersistedDraftAttachment[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const list = input.filter((item): item is PersistedDraftAttachment => {
    if (!item || typeof item !== 'object') return false;
    const rec = item as Record<string, unknown>;
    return (
      typeof rec.key === 'string' &&
      rec.key.length > 0 &&
      typeof rec.id === 'string' &&
      rec.id.length > 0 &&
      typeof rec.name === 'string' &&
      rec.name.length > 0 &&
      typeof rec.path === 'string' &&
      rec.path.length > 0 &&
      typeof rec.size === 'number' &&
      Number.isFinite(rec.size) &&
      rec.size > 0 &&
      typeof rec.mediaType === 'string' &&
      typeof rec.sha256 === 'string'
    );
  });
  return list.length ? list : undefined;
}

export function attachmentExtensionBadge(filename: string): string {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'TGZ';
  if (lower.endsWith('.tar.bz2')) return 'TBZ';
  if (lower.endsWith('.tar.xz')) return 'TXZ';
  const dot = lower.lastIndexOf('.');
  if (dot > 0 && dot < lower.length - 1) {
    const ext = lower.slice(dot + 1).replace(/[^a-z0-9]/g, '');
    if (ext) return ext.slice(0, 4).toUpperCase();
  }
  return 'FILE';
}
