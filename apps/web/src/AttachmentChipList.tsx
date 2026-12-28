import { formatByteSize } from '@ai-pier/core';
import { attachmentExtensionBadge, type DraftAttachment } from './draft-attachments.ts';
import { useLocale } from './i18n.tsx';

export interface AttachmentChipListProps {
  attachments: readonly DraftAttachment[];
  className?: string;
  disabled?: boolean;
  onRemove: (key: string) => void;
  onRetry?: (key: string) => void;
}

export function AttachmentChipList({
  attachments,
  className = 'draft-attachments',
  disabled = false,
  onRemove,
  onRetry,
}: AttachmentChipListProps) {
  const { isEn } = useLocale();
  if (!attachments.length) return null;

  return (
    <ul
      className={className}
      aria-label={isEn ? 'Attached files' : '已添加文件附件'}
      data-testid="attachment-chip-list"
    >
      {attachments.map((item) => {
        const badge = attachmentExtensionBadge(item.name);
        const isUploading = item.status === 'uploading';
        const isError = item.status === 'error';
        const stateClass = isUploading ? ' is-uploading' : isError ? ' is-error' : '';
        return (
          <li
            key={item.key}
            className={'draft-attachment-chip' + stateClass}
            data-testid="attachment-chip"
            data-status={item.status}
            title={item.error ? `${item.name} — ${item.error}` : item.name}
          >
            <span className="draft-attachment-badge" aria-hidden="true">
              {badge}
            </span>
            <span className="draft-attachment-meta">
              <span className="draft-attachment-name">{item.name}</span>
              <span className="draft-attachment-sub">
                {isUploading ? (
                  <>
                    <span className="draft-attachment-spinner" aria-hidden="true" />
                    <span>{isEn ? 'Uploading…' : '上传中…'}</span>
                  </>
                ) : isError ? (
                  <span className="draft-attachment-error-text">
                    {isEn ? 'Upload failed' : '上传失败'}
                  </span>
                ) : (
                  <span>{formatByteSize(item.size)}</span>
                )}
              </span>
            </span>
            {isError && onRetry && (
              <button
                type="button"
                className="draft-attachment-retry"
                data-testid="attachment-retry"
                disabled={disabled}
                aria-label={isEn ? `Retry ${item.name}` : `重试上传 ${item.name}`}
                title={isEn ? 'Retry upload' : '重试上传'}
                onClick={() => onRetry(item.key)}
              >
                {isEn ? 'Retry' : '重试'}
              </button>
            )}
            <button
              type="button"
              className="draft-attachment-remove"
              data-testid="attachment-remove"
              disabled={disabled && !isUploading}
              aria-label={isEn ? `Remove ${item.name}` : `移除 ${item.name}`}
              title={isEn ? 'Remove file' : '移除文件'}
              onClick={() => onRemove(item.key)}
            >
              ×
            </button>
          </li>
        );
      })}
    </ul>
  );
}
