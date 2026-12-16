import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { UiLocale } from '../i18n.tsx';
import { Icon } from '../Icon.tsx';
import type { ThemeMode } from '../orchestration.ts';

export type LightboxMedia =
  | {
      kind: 'image';
      src: string;
      alt: string;
    }
  | {
      kind: 'svg';
      svg: string;
      title?: string;
      naturalWidth?: number | null;
      naturalHeight?: number | null;
    };

export interface MediaLightboxProps {
  media: LightboxMedia | null;
  locale: UiLocale;
  theme?: ThemeMode;
  onClose: () => void;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const ZOOM_STEP = 0.25;
const DOUBLE_CLICK_SCALE = 2;
const DRAG_THRESHOLD_PX = 4;

function clampScale(value: number): number {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  return Math.round(clamped * 100) / 100;
}

export function extractSvgViewBox(svgMarkup: string): { width: number; height: number } | null {
  const viewBoxMatch =
    /viewBox=["']\s*[-+]?[0-9.]+[\s,]+[-+]?[0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(
      svgMarkup,
    );
  if (viewBoxMatch) {
    const width = Number.parseFloat(viewBoxMatch[1]);
    const height = Number.parseFloat(viewBoxMatch[2]);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      return { width, height };
    }
  }
  const openTag = /<svg\b[^>]*>/i.exec(svgMarkup)?.[0];
  if (!openTag) return null;
  const wMatch = /\bwidth=["']([0-9.]+)(?:px)?["']/i.exec(openTag);
  const hMatch = /\bheight=["']([0-9.]+)(?:px)?["']/i.exec(openTag);
  if (wMatch && hMatch) {
    const width = Number.parseFloat(wMatch[1]);
    const height = Number.parseFloat(hMatch[1]);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      return { width, height };
    }
  }
  return null;
}

function prepareLightboxSvg(
  svgMarkup: string,
  fallbackWidth?: number | null,
  fallbackHeight?: number | null,
): { svg: string; width: number; height: number } {
  const dims = extractSvgViewBox(svgMarkup);
  const width = dims?.width ?? (fallbackWidth && fallbackWidth > 0 ? fallbackWidth : 960);
  const height = dims?.height ?? (fallbackHeight && fallbackHeight > 0 ? fallbackHeight : 600);

  let prepared = svgMarkup;
  const openTagMatch = /<svg\b[^>]*>/i.exec(prepared);
  if (openTagMatch) {
    const origOpenTag = openTagMatch[0];
    const idMatch = /\bid=["']([^"']+)["']/i.exec(origOpenTag);
    if (idMatch?.[1]) {
      const origId = idMatch[1];
      prepared = prepared.split(origId).join(`${origId}-lb`);
    }

    const updatedMatch = /<svg\b[^>]*>/i.exec(prepared);
    if (updatedMatch) {
      let tag = updatedMatch[0];
      const hasViewBox = /\bviewBox=/i.test(tag);

      // Remove inline max-width constraint that Mermaid injects to cap small inline cards.
      tag = tag.replace(/\bstyle=(["'])([^"']*)\1/i, (_full, quote: string, styleBody: string) => {
        const cleaned = styleBody
          .replace(/(?:^|;)\s*max-width\s*:[^;]*/gi, '')
          .replace(/(?:^|;)\s*max-height\s*:[^;]*/gi, '')
          .replace(/^;\s*/, '')
          .trim();
        return cleaned ? `style=${quote}${cleaned}${quote}` : '';
      });

      // Remove fixed width/height attributes on root <svg> so lightbox container controls scaling.
      tag = tag
        .replace(/\s+\bwidth=["'][^"']*["']/gi, '')
        .replace(/\s+\bheight=["'][^"']*["']/gi, '')
        .replace(/\s+\bpreserveAspectRatio=["'][^"']*["']/gi, '');

      const extraAttrs = [
        hasViewBox ? '' : `viewBox="0 0 ${width} ${height}"`,
        'width="100%"',
        'height="100%"',
        'preserveAspectRatio="xMidYMid meet"',
      ]
        .filter(Boolean)
        .join(' ');

      tag = tag.replace(/>$/, ` ${extraAttrs}>`);
      prepared =
        prepared.slice(0, updatedMatch.index) +
        tag +
        prepared.slice(updatedMatch.index + updatedMatch[0].length);
    }
  }

  return { svg: prepared, width, height };
}

function MinusIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M5 12h14" />
    </svg>
  );
}

function MediaKindIcon({ kind, size = 14 }: { kind: LightboxMedia['kind']; size?: number }) {
  if (kind === 'svg') return <Icon name="network" size={size} />;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L6 19" />
    </svg>
  );
}

export function ExpandIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
    </svg>
  );
}

export function ZoomInIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35M11 8v6M8 11h6" />
    </svg>
  );
}

interface ViewState {
  scale: number;
  x: number;
  y: number;
}

const INITIAL_VIEW: ViewState = { scale: 1, x: 0, y: 0 };

function MediaLightboxInner({
  media,
  locale,
  theme,
  onClose,
}: {
  media: LightboxMedia;
  locale: UiLocale;
  theme?: ThemeMode;
  onClose: () => void;
}) {
  const isEn = locale === 'en';
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ViewState>(INITIAL_VIEW);
  const viewRef = useRef<ViewState>(INITIAL_VIEW);
  const [isDragging, setIsDragging] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? Math.max(320, window.innerHeight - 104) : 720,
  }));

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragOriginRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    startedOnBackdrop: boolean;
    moved: boolean;
  } | null>(null);
  const pinchOriginRef = useRef<{
    distance: number;
    scale: number;
    x: number;
    y: number;
    midX: number;
    midY: number;
  } | null>(null);
  const animTimerRef = useRef<number | null>(null);

  const updateView = useCallback((next: ViewState, animate = false) => {
    viewRef.current = next;
    if (animTimerRef.current !== null) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    if (animate) {
      setIsAnimating(true);
      animTimerRef.current = window.setTimeout(() => {
        setIsAnimating(false);
        animTimerRef.current = null;
      }, 200);
    } else {
      setIsAnimating(false);
    }
    setView(next);
  }, []);

  const zoomAtPoint = useCallback(
    (targetScale: number, clientX?: number, clientY?: number, animate = false) => {
      const prev = viewRef.current;
      const nextScale = clampScale(targetScale);
      if (nextScale === prev.scale) return;

      const stageEl = stageRef.current;
      if (stageEl && clientX !== undefined && clientY !== undefined) {
        const rect = stageEl.getBoundingClientRect();
        const px = clientX - (rect.left + rect.width / 2);
        const py = clientY - (rect.top + rect.height / 2);
        const ratio = nextScale / prev.scale;
        const nextX = px - (px - prev.x) * ratio;
        const nextY = py - (py - prev.y) * ratio;
        updateView({ scale: nextScale, x: nextX, y: nextY }, animate);
      } else {
        const ratio = nextScale / prev.scale;
        updateView({ scale: nextScale, x: prev.x * ratio, y: prev.y * ratio }, animate);
      }
    },
    [updateView],
  );

  const resetView = useCallback(() => {
    updateView(INITIAL_VIEW, true);
  }, [updateView]);

  const zoomStep = useCallback(
    (delta: number) => {
      const prev = viewRef.current;
      const next = clampScale(Math.round((prev.scale + delta) / ZOOM_STEP) * ZOOM_STEP);
      const finalScale = next === prev.scale ? clampScale(prev.scale + delta) : next;
      zoomAtPoint(finalScale, undefined, undefined, true);
    },
    [zoomAtPoint],
  );

  // Lock body scroll and manage focus lifecycle
  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;

    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      const computedPad = Number.parseFloat(getComputedStyle(document.body).paddingRight) || 0;
      document.body.style.paddingRight = `${computedPad + scrollbarWidth}px`;
    }

    dialogRef.current?.focus({ preventScroll: true });

    return () => {
      document.body.style.overflow = prevOverflow;
      document.body.style.paddingRight = prevPaddingRight;
      if (animTimerRef.current !== null) {
        window.clearTimeout(animTimerRef.current);
      }
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, []);

  // Track stage viewport dimensions for responsive SVG fitting
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', sync);
      return () => window.removeEventListener('resize', sync);
    }
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keyboard shortcuts: Escape, +/-, 0
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') {
        e.preventDefault();
        zoomStep(ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') {
        e.preventDefault();
        zoomStep(-ZOOM_STEP);
      } else if (e.key === '0' || e.code === 'Numpad0') {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, zoomStep, resetView]);

  // Non-passive wheel listener on stage to zoom smoothly without page scroll bleed
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rawDelta =
        e.deltaMode === 1 ? e.deltaY * 24 : e.deltaMode === 2 ? e.deltaY * 240 : e.deltaY;
      const sensitivity = e.ctrlKey || e.metaKey ? 0.0085 : 0.0018;
      const clampedDelta = Math.max(-180, Math.min(180, rawDelta));
      const factor = Math.exp(-clampedDelta * sensitivity);
      const nextScale = clampScale(viewRef.current.scale * factor);
      zoomAtPoint(nextScale, e.clientX, e.clientY, false);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAtPoint]);

  const preparedSvg = useMemo(() => {
    if (media.kind !== 'svg') return null;
    return prepareLightboxSvg(media.svg, media.naturalWidth, media.naturalHeight);
  }, [media]);

  // Compute crisp viewport-fitting base dimensions for SVG diagrams at 100%
  const svgBaseSize = useMemo(() => {
    if (!preparedSvg) return null;
    const isCompact = stageSize.width < 640;
    const stagePadX = isCompact ? 12 : 32;
    const stagePadY = isCompact ? 12 : 20;
    const platePadX = isCompact ? 14 : 28;
    const platePadY = isCompact ? 14 : 24;
    const availW = Math.max(220, stageSize.width - (stagePadX + platePadX) * 2);
    const availH = Math.max(180, stageSize.height - (stagePadY + platePadY) * 2);
    const fitScale = Math.min(availW / preparedSvg.width, availH / preparedSvg.height);
    const clampedFit = Math.min(fitScale, 2.2);
    return {
      width: Math.max(180, Math.round(preparedSvg.width * clampedFit)),
      height: Math.max(120, Math.round(preparedSvg.height * clampedFit)),
    };
  }, [preparedSvg, stageSize]);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const stageEl = stageRef.current;
    if (!stageEl) return;

    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2) {
      // Transition into two-finger pinch-to-zoom and capture active pointers
      for (const pid of activePointersRef.current.keys()) {
        try {
          stageEl.setPointerCapture(pid);
        } catch {
          /* ignore unsupported capture */
        }
      }
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchOriginRef.current = {
        distance: Math.max(10, dist),
        scale: viewRef.current.scale,
        x: viewRef.current.x,
        y: viewRef.current.y,
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2,
      };
      dragOriginRef.current = null;
      setIsDragging(true);
      return;
    }

    if (activePointersRef.current.size === 1) {
      const startedOnBackdrop = e.target === stageEl;
      dragOriginRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startX: viewRef.current.x,
        startY: viewRef.current.y,
        startedOnBackdrop,
        moved: false,
      };
      pinchOriginRef.current = null;
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2 && pinchOriginRef.current && stageRef.current) {
      const pts = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const origin = pinchOriginRef.current;
      const nextScale = clampScale(origin.scale * (dist / origin.distance));
      const rect = stageRef.current.getBoundingClientRect();
      const px = origin.midX - (rect.left + rect.width / 2);
      const py = origin.midY - (rect.top + rect.height / 2);
      const ratio = nextScale / origin.scale;
      const nextX = px - (px - origin.x) * ratio + (midX - origin.midX);
      const nextY = py - (py - origin.y) * ratio + (midY - origin.midY);
      updateView({ scale: nextScale, x: nextX, y: nextY }, false);
      return;
    }

    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;
    if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
      drag.moved = true;
      setIsDragging(true);
      try {
        stageRef.current?.setPointerCapture(e.pointerId);
      } catch {
        /* ignore synthetic pointer events without active OS pointer */
      }
    }
    if (drag.moved) {
      updateView(
        {
          scale: viewRef.current.scale,
          x: drag.startX + dx,
          y: drag.startY + dy,
        },
        false,
      );
    }
  };

  const handlePointerUpOrCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    const stageEl = stageRef.current;
    if (stageEl?.hasPointerCapture(e.pointerId)) {
      stageEl.releasePointerCapture(e.pointerId);
    }
    activePointersRef.current.delete(e.pointerId);

    const drag = dragOriginRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      const shouldCloseBackdrop =
        e.type === 'pointerup' && drag.startedOnBackdrop && !drag.moved && !pinchOriginRef.current;
      dragOriginRef.current = null;
      setIsDragging(false);
      if (shouldCloseBackdrop) {
        onClose();
      }
      return;
    }

    if (activePointersRef.current.size < 2) {
      pinchOriginRef.current = null;
      if (activePointersRef.current.size === 0) {
        setIsDragging(false);
      }
    }
  };

  const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const cur = viewRef.current;
    if (Math.abs(cur.scale - 1) < 0.05) {
      zoomAtPoint(DOUBLE_CLICK_SCALE, e.clientX, e.clientY, true);
    } else {
      resetView();
    }
  };

  const pct = Math.round(view.scale * 100);
  const titleText =
    media.kind === 'image'
      ? media.alt.trim() || (isEn ? 'Image Preview' : '图片预览')
      : media.title?.trim() || (isEn ? 'Mermaid Diagram' : 'Mermaid 流程图');

  const isReset = view.scale === 1 && view.x === 0 && view.y === 0;

  // For SVG mode, resize actual layout dimensions so vector text & edges stay razor-sharp at 400%,
  // and use translate3d solely for GPU-smooth panning.
  const canvasStyle: CSSProperties =
    media.kind === 'svg'
      ? {
          transform: `translate3d(${Math.round(view.x)}px, ${Math.round(view.y)}px, 0)`,
        }
      : {
          transform: `translate3d(${Math.round(view.x)}px, ${Math.round(view.y)}px, 0) scale(${view.scale})`,
        };

  const svgFrameStyle: CSSProperties | undefined = svgBaseSize
    ? {
        width: `${Math.round(svgBaseSize.width * view.scale)}px`,
        height: `${Math.round(svgBaseSize.height * view.scale)}px`,
      }
    : undefined;

  return createPortal(
    <div
      ref={dialogRef}
      className="docs-lightbox-root"
      data-testid="media-lightbox"
      data-theme={theme}
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
      tabIndex={-1}
    >
      <header className="docs-lightbox-toolbar">
        <div className="docs-lightbox-title" title={titleText}>
          <MediaKindIcon kind={media.kind} size={14} />
          <span className="docs-lightbox-title-text">{titleText}</span>
        </div>

        <div className="docs-lightbox-controls">
          <div
            className="docs-lightbox-zoom-group"
            role="group"
            aria-label={isEn ? 'Zoom controls' : '缩放控制'}
          >
            <button
              type="button"
              className="docs-lightbox-btn"
              data-testid="media-lightbox-zoom-out"
              disabled={view.scale <= MIN_SCALE}
              title={isEn ? 'Zoom out (-)' : '缩小 (-)'}
              aria-label={isEn ? 'Zoom out' : '缩小'}
              onClick={() => zoomStep(-ZOOM_STEP)}
            >
              <MinusIcon size={14} />
            </button>
            <button
              type="button"
              className={`docs-lightbox-btn docs-lightbox-pct${isReset ? ' is-default' : ''}`}
              data-testid="media-lightbox-zoom-reset"
              title={isEn ? 'Reset zoom to 100% (0)' : '复位至 100% (0)'}
              aria-label={
                isEn ? `Zoom ${pct}%, click to reset to 100%` : `当前缩放 ${pct}%，点击复位至 100%`
              }
              onClick={resetView}
            >
              {pct}%
            </button>
            <button
              type="button"
              className="docs-lightbox-btn"
              data-testid="media-lightbox-zoom-in"
              disabled={view.scale >= MAX_SCALE}
              title={isEn ? 'Zoom in (+)' : '放大 (+)'}
              aria-label={isEn ? 'Zoom in' : '放大'}
              onClick={() => zoomStep(ZOOM_STEP)}
            >
              <Icon name="plus" size={14} />
            </button>
          </div>

          <button
            type="button"
            className="docs-lightbox-btn docs-lightbox-close"
            data-testid="media-lightbox-close"
            title={isEn ? 'Close (Esc)' : '关闭 (Esc)'}
            aria-label={isEn ? 'Close lightbox' : '关闭灯箱'}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        className={`docs-lightbox-stage${isDragging ? ' is-dragging' : ''}`}
        data-testid="media-lightbox-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
      >
        <div
          className={`docs-lightbox-canvas${isAnimating ? ' is-animating' : ''}${
            isDragging ? ' is-dragging' : ''
          }`}
          data-testid="media-lightbox-canvas"
          style={canvasStyle}
          onDoubleClick={handleCanvasDoubleClick}
        >
          {media.kind === 'image' ? (
            <img src={media.src} alt={media.alt} className="docs-lightbox-img" draggable={false} />
          ) : (
            <div className="docs-lightbox-svg-plate" data-testid="media-lightbox-svg-plate">
              <div
                className="docs-lightbox-svg-frame"
                style={svgFrameStyle}
                dangerouslySetInnerHTML={{ __html: preparedSvg?.svg ?? media.svg }}
              />
            </div>
          )}
        </div>
      </div>

      <footer className="docs-lightbox-footer">
        {media.kind === 'image' && media.alt.trim() ? (
          <p className="docs-lightbox-caption" data-testid="media-lightbox-caption">
            {media.alt.trim()}
          </p>
        ) : null}
        <p className="docs-lightbox-hint docs-lightbox-hint-desktop" aria-hidden="true">
          {isEn
            ? 'Scroll to zoom · Double-click 200% · Drag to pan · Esc to close'
            : '滚轮缩放 · 双击切换 200% · 拖拽平移 · Esc 关闭'}
        </p>
        <p className="docs-lightbox-hint docs-lightbox-hint-touch" aria-hidden="true">
          {isEn
            ? 'Pinch or double-tap to zoom · Drag to pan · Tap backdrop to close'
            : '双指或双击缩放 · 拖拽平移 · 点空白处关闭'}
        </p>
      </footer>
    </div>,
    document.body,
  );
}

export function MediaLightbox({ media, locale, theme, onClose }: MediaLightboxProps) {
  if (!media || typeof document === 'undefined') return null;
  const resetKey = media.kind === 'image' ? `img:${media.src}` : `svg:${media.title ?? ''}`;
  return (
    <MediaLightboxInner
      key={resetKey}
      media={media}
      locale={locale}
      theme={theme}
      onClose={onClose}
    />
  );
}
