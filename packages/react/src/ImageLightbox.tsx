import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ImageViewport } from './ImageViewport.tsx';
import {
  clampLightboxIndex,
  imageLightboxCopy,
  inferImageMime,
  stepLightboxIndex,
} from './image-lightbox-helpers.ts';
import type { PierLocale } from './primitives/shared.ts';

export interface ImageLightboxItem {
  /** Stable identifier for the image (falls back to `src` / index). */
  key?: string;
  /** Image URL (`data:`, `blob:`, or `http(s):`); omit while loading or on error. */
  src?: string;
  /** Display title and `alt` text. */
  name?: string;
  /** Optional MIME type (e.g. `image/png`); inferred from `data:` URL when omitted. */
  mime?: string;
  /** Optional error text shown when the image cannot be loaded. */
  error?: string;
}

export interface ImageLightboxProps {
  /** Gallery items to display. */
  images: readonly ImageLightboxItem[];
  /** Active 0-based index, or `null` when closed. */
  index: number | null;
  /** Called when the user switches images inside the gallery. */
  onIndexChange?: (index: number) => void;
  /** Called when the lightbox closes (Esc, backdrop click, or Close button). */
  onClose: () => void;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
}

export interface ImageLightboxDialogProps {
  open: boolean;
  title: string;
  index: number;
  total: number;
  locale?: PierLocale;
  onNavigate: (nextIndex: number) => void;
  onClose: () => void;
  children: ReactNode;
}

/** Shared modal dialog shell for both `TurnImages` and `ImageLightbox`. */
export function ImageLightboxDialog({
  open,
  title,
  index,
  total,
  locale = 'zh',
  onNavigate,
  onClose,
  children,
}: ImageLightboxDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closingRef = useRef(false);
  const copy = imageLightboxCopy(locale);

  useEffect(() => {
    const el = dialogRef.current;
    if (open && el && !el.open) {
      closingRef.current = false;
      el.showModal();
    }
  }, [open]);

  if (!open) return null;

  function requestClose() {
    if (closingRef.current) return;
    closingRef.current = true;
    const el = dialogRef.current;
    if (el?.open) el.close();
    onClose();
  }

  return (
    <div data-pier-ui="" className="turn-image-lightbox">
      <dialog
        className="turn-image-dialog"
        ref={dialogRef}
        aria-label={copy.dialogLabel}
        onClose={requestClose}
        onClick={(e) => {
          if (e.target === dialogRef.current) requestClose();
        }}
        onCancel={(e) => {
          e.preventDefault();
          e.stopPropagation();
          requestClose();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            requestClose();
            return;
          }
          if (e.key === 'ArrowLeft' && index > 0) {
            e.preventDefault();
            onNavigate(index - 1);
          }
          if (e.key === 'ArrowRight' && index < total - 1) {
            e.preventDefault();
            onNavigate(index + 1);
          }
        }}
      >
        <div className="turn-image-panel">
          <div className="turn-image-bar">
            <strong title={title || copy.fallbackTitle}>{title || copy.fallbackTitle}</strong>
            <span>
              {index + 1} / {total}
            </span>
            <button type="button" onClick={requestClose} aria-label={copy.closeAriaLabel} autoFocus>
              {copy.closeLabel}
            </button>
          </div>
          {children}
          {total > 1 && (
            <div className="turn-image-nav">
              <button
                type="button"
                aria-label={copy.prevAriaLabel}
                disabled={index === 0}
                onClick={() => onNavigate(index - 1)}
              >
                {copy.prevLabel}
              </button>
              <button
                type="button"
                aria-label={copy.nextAriaLabel}
                disabled={index === total - 1}
                onClick={() => onNavigate(index + 1)}
              >
                {copy.nextLabel}
              </button>
            </div>
          )}
        </div>
      </dialog>
    </div>
  );
}

/**
 * Reusable static/local image gallery lightbox built on `ImageViewport` and
 * `turn-images.css`. Supports zoom/pan, keyboard/button/swipe navigation,
 * backdrop/Esc dismissal, and `zh`/`en` localization.
 */
export function ImageLightbox({
  images,
  index,
  onIndexChange,
  onClose,
  locale = 'zh',
}: ImageLightboxProps) {
  const [uncontrolledIndex, setUncontrolledIndex] = useState<number>(index ?? 0);
  useEffect(() => {
    if (index !== null) setUncontrolledIndex(index);
  }, [index]);

  const rawIndex = index === null ? null : onIndexChange ? index : uncontrolledIndex;
  const activeIndex = clampLightboxIndex(rawIndex, images.length);
  const item = activeIndex !== null ? images[activeIndex] : undefined;
  const copy = imageLightboxCopy(locale);

  if (activeIndex === null || !item) return null;

  const title = item.name || copy.fallbackTitle;
  const itemKey = item.key ?? (item.src ? `${activeIndex}:${item.src}` : `idx:${activeIndex}`);
  const mime = inferImageMime(item.src, item.mime);

  function navigate(nextIndex: number) {
    const clamped = clampLightboxIndex(nextIndex, images.length);
    if (clamped === null) return;
    if (onIndexChange) onIndexChange(clamped);
    else setUncontrolledIndex(clamped);
  }

  return (
    <ImageLightboxDialog
      open
      title={title}
      index={activeIndex}
      total={images.length}
      locale={locale}
      onNavigate={navigate}
      onClose={onClose}
    >
      {item.src ? (
        <ImageViewport
          key={itemKey}
          src={item.src}
          mime={mime}
          name={title}
          locale={locale}
          page={(delta) => navigate(stepLightboxIndex(activeIndex, delta, images.length))}
          close={onClose}
        />
      ) : (
        <div
          className="turn-image-full"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <span className="turn-image-status" role="status">
            {item.error || copy.loadingLabel}
          </span>
        </div>
      )}
    </ImageLightboxDialog>
  );
}
