export const attachmentLimits = {
  maxBytesPerFile: 50 * 1024 * 1024,
  maxFilesPerMessage: 10,
  maxFilenameLength: 120,
  retentionDays: 7,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export interface UploadedAttachment {
  id: string;
  name: string;
  path: string;
  size: number;
  mediaType: string;
  sha256: string;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Number(kb.toFixed(1))} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))} MB`;
  const gb = mb / 1024;
  return `${Number(gb.toFixed(2))} GB`;
}

export function formatAttachmentBlock(
  attachments: readonly UploadedAttachment[],
  locale: 'zh' | 'en' = 'zh',
): string {
  if (!attachments.length) return '';
  const heading = locale === 'en' ? 'Uploaded attachments:' : '已上传附件：';
  const lines = attachments.map((item) => {
    const sizeText = formatByteSize(item.size);
    return locale === 'en'
      ? `- \`${item.name}\` (${sizeText}): \`${item.path}\``
      : `- \`${item.name}\`（${sizeText}）：\`${item.path}\``;
  });
  return `${heading}\n${lines.join('\n')}`;
}

export function appendAttachmentsToText(
  text: string,
  attachments: readonly UploadedAttachment[],
  locale: 'zh' | 'en' = 'zh',
): string {
  const block = formatAttachmentBlock(attachments, locale);
  if (!block) return text;
  if (!text.trim()) return block;
  return `${text.trimEnd()}\n\n${block}`;
}
