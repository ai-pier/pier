import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  PierSessionEmbed,
  type PierSessionEmbedClient,
  type PierSessionEmbedProps,
} from '../SessionEmbed.tsx';
import { acquireBodyScrollLock } from '../flow/scroll-lock.ts';
import type { PierConnectionProps, PierLocale } from './shared.ts';

interface StandaloneEscapeEntry {
  readonly id: number;
  readonly onDismiss: () => void;
}

const standaloneEscapeStack: StandaloneEscapeEntry[] = [];
let nextStandaloneEscapeId = 1;
let standaloneEscapeListening = false;

function onStandaloneEscapeKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  const top = standaloneEscapeStack[standaloneEscapeStack.length - 1];
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  top.onDismiss();
}

function syncStandaloneEscapeListener() {
  if (typeof window === 'undefined') return;
  if (standaloneEscapeStack.length > 0 && !standaloneEscapeListening) {
    standaloneEscapeListening = true;
    window.addEventListener('keydown', onStandaloneEscapeKeyDown, true);
  } else if (standaloneEscapeStack.length === 0 && standaloneEscapeListening) {
    standaloneEscapeListening = false;
    window.removeEventListener('keydown', onStandaloneEscapeKeyDown, true);
  }
}

function pushStandaloneEscapeLayer(onDismiss: () => void): () => void {
  let active = true;
  const id = nextStandaloneEscapeId++;
  const remove = () => {
    const idx = standaloneEscapeStack.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      standaloneEscapeStack.splice(idx, 1);
      syncStandaloneEscapeListener();
    }
  };
  const dismissOnce = () => {
    if (!active) return;
    active = false;
    remove();
    onDismiss();
  };
  standaloneEscapeStack.push({ id, onDismiss: dismissOnce });
  syncStandaloneEscapeListener();
  return () => {
    if (!active) return;
    active = false;
    remove();
  };
}

export interface PierSessionOverlayHeaderContext {
  sessionId: string;
  fullscreen: boolean;
  toggleFullscreen: () => void;
  close: () => void;
}

export interface PierSessionOverlayProps extends PierConnectionProps<PierSessionEmbedClient> {
  /** Whether the session overlay is currently open. */
  open: boolean;
  /** Target session ID rendered by `<PierSessionEmbed>`. */
  sessionId: string;
  /** Called when the user closes the overlay via button, Escape, backdrop, or back stack. */
  onClose: () => void;
  /** Controlled fullscreen state. */
  fullscreen?: boolean;
  /** Initial uncontrolled fullscreen state (default `false`). */
  defaultFullscreen?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  /**
   * Optional host overlay stack hook (matches `PierWorkspaceViewContext.pushOverlayLayer`).
   * When supplied, opening registers `onClose` on the host back/Escape stack and cleans up on close.
   */
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  /** Close when clicking the dim backdrop outside the dialog shell (default `true`). */
  closeOnBackdrop?: boolean;
  /** Display title in the default overlay header. */
  title?: string;
  /** Optional secondary subtitle in the default overlay header. */
  subtitle?: string;
  /** Extra action nodes rendered in the default overlay header before fullscreen/close controls. */
  headerActions?: ReactNode;
  /** Full custom header slot override. */
  renderHeader?: (context: PierSessionOverlayHeaderContext) => ReactNode;
  /** Additional props forwarded directly to `<PierSessionEmbed>`. */
  embedProps?: Omit<
    PierSessionEmbedProps,
    'sessionId' | 'client' | 'hubOrigin' | 'token' | 'fetch' | 'theme' | 'locale'
  >;
  locale?: PierLocale;
  className?: string;
  style?: CSSProperties;
}

/**
 * Themeable session overlay wrapping `<PierSessionEmbed>` with fullscreen toggle,
 * body scroll lock, and host `pushOverlayLayer` back/Escape stack integration.
 */
export function PierSessionOverlay({
  open,
  sessionId,
  onClose,
  fullscreen: controlledFullscreen,
  defaultFullscreen = false,
  onFullscreenChange,
  pushOverlayLayer,
  closeOnBackdrop = true,
  title,
  subtitle,
  headerActions,
  renderHeader,
  embedProps,
  client,
  hubOrigin,
  token,
  fetch: customFetch,
  theme,
  locale = 'zh',
  className,
  style,
}: PierSessionOverlayProps) {
  const [uncontrolledFullscreen, setUncontrolledFullscreen] = useState(defaultFullscreen);
  const fullscreen = controlledFullscreen ?? uncontrolledFullscreen;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const setFullscreen = useCallback(
    (next: boolean) => {
      if (controlledFullscreen === undefined) setUncontrolledFullscreen(next);
      onFullscreenChange?.(next);
    },
    [controlledFullscreen, onFullscreenChange],
  );

  const toggleFullscreen = useCallback(() => {
    setFullscreen(!fullscreen);
  }, [fullscreen, setFullscreen]);

  const close = useCallback(() => {
    onCloseRef.current();
  }, []);

  useEffect(() => {
    if (!open) return;
    const releaseLock = acquireBodyScrollLock();
    const pop = pushOverlayLayer
      ? pushOverlayLayer(() => onCloseRef.current())
      : pushStandaloneEscapeLayer(() => onCloseRef.current());
    return () => {
      pop();
      releaseLock();
    };
  }, [open, pushOverlayLayer]);

  if (!open) return null;

  const isEn = locale === 'en';
  const headingText = title || sessionId;
  const fullscreenLabel = fullscreen
    ? isEn
      ? 'Exit fullscreen'
      : '退出全屏'
    : isEn
      ? 'Fullscreen'
      : '全屏';
  const closeLabel = isEn ? 'Close' : '关闭';

  return (
    <div
      data-pier-hud=""
      data-pier-ui=""
      data-pier-theme={theme}
      data-fullscreen={fullscreen ? 'true' : 'false'}
      className={['pier-hud-overlay-backdrop', fullscreen ? 'is-fullscreen' : '', className ?? '']
        .filter(Boolean)
        .join(' ')}
      style={style}
      onClick={(event) => {
        if (closeOnBackdrop && event.target === event.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={headingText}
        className="pier-hud-overlay-shell"
      >
        {renderHeader ? (
          renderHeader({ sessionId, fullscreen, toggleFullscreen, close })
        ) : (
          <header className="pier-hud-overlay-header">
            <div className="pier-hud-overlay-heading">
              <h2 className="pier-hud-overlay-title">{headingText}</h2>
              {subtitle ? <span className="pier-hud-overlay-subtitle">{subtitle}</span> : null}
            </div>
            <div className="pier-hud-overlay-actions">
              {headerActions}
              <button
                type="button"
                className="pier-hud-btn"
                aria-pressed={fullscreen}
                onClick={toggleFullscreen}
              >
                {fullscreenLabel}
              </button>
              <button type="button" className="pier-hud-btn" onClick={close}>
                {closeLabel}
              </button>
            </div>
          </header>
        )}
        <div className="pier-hud-overlay-body">
          <PierSessionEmbed
            {...embedProps}
            sessionId={sessionId}
            client={client}
            hubOrigin={hubOrigin}
            token={token}
            fetch={customFetch}
            theme={theme}
            locale={locale}
            showHeader={embedProps?.showHeader ?? false}
            enableQuestions={embedProps?.enableQuestions ?? true}
          />
        </div>
      </div>
    </div>
  );
}
