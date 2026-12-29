import { useEffect, useMemo, useState } from 'react';
import type { ParsedSessionMention, PermissionMode, SessionMention } from '@ai-pier/core';
import { ImageLightbox, type ImageLightboxItem } from '../ImageLightbox.tsx';
import { formatFileSize, type PierLocale } from '../primitives/shared.ts';
import { formatPermissionLabel, type ComposerImageItem } from './headless.ts';

export function PermissionGuardBanner({
  pendingMode,
  locale = 'zh',
  onConfirm,
  onCancel,
}: {
  pendingMode: PermissionMode;
  locale?: PierLocale;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const isEn = locale === 'en';
  return (
    <div
      className="pier-perm-guard"
      role="alertdialog"
      aria-label={isEn ? 'Confirm elevated permission mode' : '确认切换高权限模式'}
      data-testid="pier-permission-guard"
    >
      <div className="pier-perm-guard-copy">
        <strong>
          {isEn
            ? `Enable elevated mode "${formatPermissionLabel(pendingMode, pendingMode.id, locale)}"?`
            : `确认切换为高权限模式「${formatPermissionLabel(pendingMode, pendingMode.id, locale)}」？`}
        </strong>
        <p>
          {isEn
            ? 'This mode allows the agent to run commands and modify files without asking for per-action approval.'
            : pendingMode.description || '该模式允许 Agent 直接执行操作，无需逐项审批确认。'}
        </p>
      </div>
      <div className="pier-perm-guard-actions">
        <button
          type="button"
          className="pier-btn"
          data-testid="pier-permission-guard-cancel"
          onClick={onCancel}
        >
          {isEn ? 'Cancel' : '取消'}
        </button>
        <button
          type="button"
          className="pier-btn is-danger"
          data-testid="pier-permission-guard-confirm"
          onClick={onConfirm}
        >
          {isEn ? 'Confirm switch' : '确认启用'}
        </button>
      </div>
    </div>
  );
}

export function ComposerMentionChips({
  mentions,
  locale = 'zh',
  disabled = false,
  onOpenMention,
  onRemove,
}: {
  mentions: readonly SessionMention[];
  locale?: PierLocale;
  disabled?: boolean;
  onOpenMention?: (mention: ParsedSessionMention) => void;
  onRemove: (sessionId: string) => void;
}) {
  if (!mentions.length) return null;
  const isEn = locale === 'en';
  return (
    <div
      className="pier-composer-chips"
      role="list"
      aria-label={isEn ? 'Mentioned sessions' : '已引用会话'}
      data-testid="pier-embed-mention-chips"
    >
      {mentions.map((item) => {
        const title = item.title || item.sessionId;
        const parsed: ParsedSessionMention = {
          sessionId: item.sessionId,
          title,
          ...(item.agent && { agent: item.agent }),
          ...(item.deviceName && { deviceName: item.deviceName }),
          ...(item.cwd && { cwd: item.cwd }),
        };
        return (
          <span
            key={item.sessionId}
            role="listitem"
            className="pier-mention-chip"
            data-session-id={item.sessionId}
          >
            {onOpenMention ? (
              <button
                type="button"
                className="pier-mention-chip-btn"
                title={isEn ? `Open @${title}` : `查看 @${title}`}
                onClick={() => onOpenMention(parsed)}
              >
                <span className="pier-mention-chip-at">@</span>
                <span className="pier-mention-chip-title">{title}</span>
              </button>
            ) : (
              <span className="pier-mention-chip-btn">
                <span className="pier-mention-chip-at">@</span>
                <span className="pier-mention-chip-title">{title}</span>
              </span>
            )}
            <button
              type="button"
              className="pier-mention-chip-rm"
              disabled={disabled}
              aria-label={isEn ? `Remove @${title}` : `移除引用 ${title}`}
              onClick={() => onRemove(item.sessionId)}
            >
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}

export function ComposerImageStrip({
  images,
  locale = 'zh',
  disabled = false,
  onRemove,
}: {
  images: readonly ComposerImageItem[];
  locale?: PierLocale;
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  useEffect(() => {
    setPreviewIndex((current) => {
      if (current === null) return null;
      if (images.length === 0) return null;
      return current >= images.length ? images.length - 1 : current;
    });
  }, [images.length]);

  const lightboxItems = useMemo<ImageLightboxItem[]>(
    () =>
      images.map((img) => ({
        key: img.id,
        src: img.previewUrl,
        name: img.name,
        mime: img.mediaType,
      })),
    [images],
  );

  if (!images.length) return null;
  const isEn = locale === 'en';
  return (
    <>
      <div
        className="pier-composer-images"
        role="list"
        aria-label={isEn ? 'Attached images' : '已添加图片'}
        data-testid="pier-embed-image-strip"
      >
        {images.map((img, index) => (
          <div key={img.id} role="listitem" className="pier-image-thumb">
            <button
              type="button"
              className="pier-image-thumb-preview"
              aria-label={isEn ? `Preview ${img.name}` : `查看 ${img.name}`}
              title={isEn ? `Click to zoom: ${img.name}` : `点击放大查看 ${img.name}`}
              onClick={() => setPreviewIndex(index)}
            >
              <img src={img.previewUrl} alt={img.name} />
              <div className="pier-image-thumb-meta">
                <span className="pier-image-thumb-name" title={img.name}>
                  {img.name}
                </span>
                <small>{formatFileSize(img.size)}</small>
              </div>
            </button>
            <button
              type="button"
              className="pier-image-thumb-rm"
              disabled={disabled}
              aria-label={isEn ? `Remove ${img.name}` : `移除 ${img.name}`}
              title={isEn ? 'Remove image' : '移除图片'}
              onClick={(e) => {
                e.stopPropagation();
                onRemove(img.id);
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <ImageLightbox
        images={lightboxItems}
        index={previewIndex}
        onIndexChange={setPreviewIndex}
        onClose={() => setPreviewIndex(null)}
        locale={locale}
      />
    </>
  );
}

export { ComposerMentionPopover } from './MentionPopover.tsx';
export {
  ComposerReplyControlsDrawer,
  ComposerReplyControlsTrigger,
} from './ComposerReplyControls.tsx';
