import type { PierLocale } from './primitives/shared.ts';

const DATA_URL_MIME_RE = /^data:([^;,]+)[;,]/i;

/** Infer an image MIME type from an explicit value or `data:` URL header. */
export function inferImageMime(src: string | undefined, explicitMime?: string): string {
  const trimmed = explicitMime?.split(';', 1)[0].trim().toLowerCase();
  if (trimmed) return trimmed;
  if (!src) return '';
  const match = DATA_URL_MIME_RE.exec(src);
  return match ? match[1].trim().toLowerCase() : '';
}

/** Clamp an active gallery index to valid bounds, returning `null` when closed or empty. */
export function clampLightboxIndex(index: number | null, total: number): number | null {
  if (index === null || total <= 0 || !Number.isFinite(index)) return null;
  const int = Math.trunc(index);
  if (int < 0) return 0;
  if (int >= total) return total - 1;
  return int;
}

/** Step the active gallery index by `delta` while staying within `[0, total - 1]`. */
export function stepLightboxIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(total - 1, Math.max(0, current + delta));
}

export interface ImageLightboxCopy {
  dialogLabel: string;
  fallbackTitle: string;
  closeLabel: string;
  closeAriaLabel: string;
  prevLabel: string;
  prevAriaLabel: string;
  nextLabel: string;
  nextAriaLabel: string;
  loadingLabel: string;
  unavailableLabel: string;
}

export function imageLightboxCopy(locale: PierLocale = 'zh'): ImageLightboxCopy {
  if (locale === 'en') {
    return {
      dialogLabel: 'Image preview',
      fallbackTitle: 'Image',
      closeLabel: 'Close',
      closeAriaLabel: 'Close image preview',
      prevLabel: 'Previous',
      prevAriaLabel: 'Previous image',
      nextLabel: 'Next',
      nextAriaLabel: 'Next image',
      loadingLabel: 'Loading image…',
      unavailableLabel: 'Image unavailable',
    };
  }
  return {
    dialogLabel: '图片预览',
    fallbackTitle: '图片',
    closeLabel: '关闭',
    closeAriaLabel: '关闭图片预览',
    prevLabel: '上一张',
    prevAriaLabel: '上一张',
    nextLabel: '下一张',
    nextAriaLabel: '下一张',
    loadingLabel: '载入图片…',
    unavailableLabel: '图片不可用',
  };
}

export interface ImageViewportCopy {
  viewportLabel: string;
  unavailableLabel: string;
  copyLabel: string;
  copiedStatus: string;
  copyFailedStatus: string;
  downloadLabel: string;
  openNewTabLabel: string;
}

export function imageViewportCopy(locale: PierLocale = 'zh'): ImageViewportCopy {
  if (locale === 'en') {
    return {
      viewportLabel: 'Image viewer',
      unavailableLabel: 'Image unavailable',
      copyLabel: 'Copy image',
      copiedStatus: 'Image copied',
      copyFailedStatus: 'Could not copy image',
      downloadLabel: 'Download image',
      openNewTabLabel: 'Open in new tab',
    };
  }
  return {
    viewportLabel: '图片查看区域',
    unavailableLabel: '图片不可用',
    copyLabel: '复制图片',
    copiedStatus: '图片已复制',
    copyFailedStatus: '未能复制图片',
    downloadLabel: '下载图片',
    openNewTabLabel: '新标签页打开',
  };
}

/** Build a clean download filename from a display name and optional image MIME type. */
export function formatImageDownloadName(name: string, mime: string): string {
  const base = name.trim() || 'image';
  const normalized = mime.split(';', 1)[0].trim().toLowerCase();
  if (!normalized.startsWith('image/')) return base;
  const rawExt = normalized.slice(6);
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt.replace(/[^a-z0-9]/gi, '');
  if (!ext) return base;
  return base.replace(/\.[a-z0-9]{2,5}$/i, '') + '.' + ext;
}
