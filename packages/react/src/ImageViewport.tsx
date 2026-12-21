import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import {
  clampView,
  doubleTapView,
  fingers,
  fitRect,
  IDENTITY,
  isZoomed,
  panView,
  wheelFactor,
  zoomAt,
  type Point,
  type Size,
  type View,
} from './flow/rich-content/image-zoom.ts';
import { formatImageDownloadName, imageViewportCopy } from './image-lightbox-helpers.ts';
import type { PierLocale } from './primitives/shared.ts';

interface Props {
  src: string;
  mime: string;
  name: string;
  locale?: PierLocale;
  page: (delta: number) => void;
  close: () => void;
}
interface Gesture {
  origin: Point;
  last: Point;
  type: string;
  moved: boolean;
  pinch?: { dist: number; mid: Point; base: View };
}
const canCopy = () =>
  window.isSecureContext && 'ClipboardItem' in window && Boolean(navigator.clipboard?.write);

export function ImageViewport({ src, mime, name, locale = 'zh', page, close }: Props) {
  const copyText = imageViewportCopy(locale);
  const area = useRef<HTMLDivElement>(null),
    picture = useRef<HTMLImageElement>(null);
  const [room, setRoom] = useState<Size>({ width: 0, height: 0 }),
    [natural, setNatural] = useState<Size>();
  const [view, setView] = useState(IDENTITY),
    current = useRef(view);
  const [error, setError] = useState(false),
    [copyStatus, setCopyStatus] = useState('');
  const pointers = useRef(new Map<number, Point>()),
    gesture = useRef<Gesture>(undefined),
    lastTap = useRef<{ p: Point; t: number }>(undefined);
  const fit = natural && fitRect(natural, room);
  const shown = fit ? clampView(view, fit, room) : IDENTITY;
  current.current = shown;
  const layout = useRef({ fit, room, natural });
  layout.current = { fit, room, natural };

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setRoom({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  function update(next: View) {
    current.current = next;
    setView(next);
  }
  function local(e: { clientX: number; clientY: number }) {
    const rect = area.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const { fit, room } = layout.current;
      if (!fit) return;
      e.preventDefault();
      update(zoomAt(current.current, wheelFactor(e), local(e), fit, room));
    };
    const keyboard = (e: KeyboardEvent) => {
      const { fit, room } = layout.current;
      if (!fit || e.ctrlKey || e.metaKey || !['+', '=', '-', '0'].includes(e.key)) return;
      if (!el.getClientRects().length) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      update(
        e.key === '0'
          ? IDENTITY
          : zoomAt(
              current.current,
              e.key === '-' ? 1 / 1.5 : 1.5,
              { x: room.width / 2, y: room.height / 2 },
              fit,
              room,
            ),
      );
    };
    el.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', keyboard, true);
    return () => {
      el.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', keyboard, true);
    };
  }, []);
  function down(e: PointerEvent<HTMLDivElement>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const p = local(e);
    if (e.isPrimary) pointers.current.clear();
    pointers.current.set(e.pointerId, p);
    const ps = [...pointers.current.values()];
    if (ps.length === 1)
      gesture.current = { origin: p, last: p, moved: false, type: e.pointerType };
    if (ps.length === 2)
      gesture.current = {
        origin: p,
        last: p,
        moved: true,
        type: e.pointerType,
        pinch: { ...fingers(ps[0], ps[1]), base: current.current },
      };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || !fit || !pointers.current.has(e.pointerId)) return;
    const p = local(e);
    pointers.current.set(e.pointerId, p);
    const ps = [...pointers.current.values()];
    if (g.pinch && ps.length >= 2) {
      const { dist, mid } = fingers(ps[0], ps[1]);
      if (g.pinch.dist > 0)
        update(
          panView(
            zoomAt(g.pinch.base, dist / g.pinch.dist, g.pinch.mid, fit, room),
            mid.x - g.pinch.mid.x,
            mid.y - g.pinch.mid.y,
            fit,
            room,
          ),
        );
      return;
    }
    if (!g.moved && Math.hypot(p.x - g.origin.x, p.y - g.origin.y) < 4) return;
    if (
      !g.moved &&
      isZoomed(current.current) &&
      e.currentTarget.hasPointerCapture(e.pointerId) === false
    )
      e.currentTarget.setPointerCapture(e.pointerId);
    g.moved = true;
    if (isZoomed(current.current))
      update(panView(current.current, p.x - g.last.x, p.y - g.last.y, fit, room));
    g.last = p;
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!pointers.current.delete(e.pointerId) || !g || !fit) return;
    if (g.pinch) {
      const rest = [...pointers.current.values()];
      if (rest.length === 1)
        gesture.current = { origin: rest[0], last: rest[0], type: g.type, moved: true };
      lastTap.current = undefined;
      return;
    }
    if (g.type === 'mouse') return;
    const p = local(e),
      dx = p.x - g.origin.x,
      dy = p.y - g.origin.y;
    if (g.moved) {
      if (!isZoomed(current.current) && Math.abs(dx) > 50 && Math.abs(dy) < 80)
        page(dx < 0 ? 1 : -1);
      lastTap.current = undefined;
      return;
    }
    const last = lastTap.current;
    if (
      last &&
      e.timeStamp - last.t < 300 &&
      Math.hypot(last.p.x - p.x, last.p.y - p.y) < 30 &&
      (e.target === picture.current || isZoomed(current.current))
    ) {
      update(doubleTapView(current.current, p, fit, room, natural));
      lastTap.current = undefined;
    } else lastTap.current = { p, t: e.timeStamp };
  }
  async function copy() {
    try {
      const image = picture.current!;
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw Error();
      ctx.drawImage(image, 0, 0);
      const png = new Promise<Blob>((ok, reject) =>
        canvas.toBlob((b) => (b ? ok(b) : reject(Error())), 'image/png'),
      );
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      setCopyStatus(copyText.copiedStatus);
    } catch {
      setCopyStatus(copyText.copyFailedStatus);
    }
  }
  const zoomed = isZoomed(shown);
  const downloadName = formatImageDownloadName(name, mime);
  const canOpenInNewTab = !src.startsWith('data:');
  return (
    <div className="turn-image-viewer-content">
      <div
        ref={area}
        className="turn-image-viewport"
        data-zoom={shown.scale}
        aria-label={copyText.viewportLabel}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          pointers.current.clear();
          gesture.current = undefined;
          lastTap.current = undefined;
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && !gesture.current?.moved && !zoomed && e.detail < 2)
            close();
        }}
        onDoubleClick={(e) => {
          if (fit && gesture.current?.type === 'mouse' && (e.target === picture.current || zoomed))
            update(doubleTapView(current.current, local(e), fit, room, natural));
        }}
      >
        {error ? (
          <span role="status">{copyText.unavailableLabel}</span>
        ) : (
          <img
            ref={picture}
            src={src}
            alt={name}
            draggable={false}
            decoding="async"
            onLoad={(e) =>
              setNatural({
                width: e.currentTarget.naturalWidth,
                height: e.currentTarget.naturalHeight,
              })
            }
            onError={() => setError(true)}
            style={
              fit
                ? {
                    left: fit.x,
                    top: fit.y,
                    width: fit.width,
                    height: fit.height,
                    transform:
                      'translate(' + shown.x + 'px,' + shown.y + 'px) scale(' + shown.scale + ')',
                    cursor: zoomed ? 'grab' : 'zoom-in',
                  }
                : { visibility: 'hidden' }
            }
          />
        )}
      </div>
      {!!natural && !error && (
        <div className="turn-image-actions">
          {canCopy() && (
            <button type="button" onClick={() => void copy()}>
              {copyText.copyLabel}
            </button>
          )}
          <a href={src} download={downloadName}>
            {copyText.downloadLabel}
          </a>
          {canOpenInNewTab && (
            <a href={src} target="_blank" rel="noopener noreferrer">
              {copyText.openNewTabLabel}
            </a>
          )}
          {copyStatus && <span role="status">{copyStatus}</span>}
        </div>
      )}
    </div>
  );
}
