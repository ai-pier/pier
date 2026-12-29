import { Component, createRef, type ErrorInfo, type MouseEvent, type ReactNode } from 'react';
import { ChunkStaleError, isChunkLoadError } from './chunk-recovery.ts';
import { useLocale, type UiLocale } from './i18n.tsx';

export type ErrorBoundaryVariant = 'fullscreen' | 'view' | 'modal' | 'side-pane' | 'inline';
export type ErrorBoundaryKind = 'stale-build' | 'chunk-load' | 'runtime';

export interface AppErrorBoundaryProps {
  children: ReactNode;
  /** Visual layout scope: fullscreen (root), view (main pane), modal (overlay), side-pane, or inline. */
  variant?: ErrorBoundaryVariant;
  /** When this key changes, any captured error is automatically cleared. */
  resetKey?: string | number;
  /** Optional custom handler invoked when the user clicks Retry (runtime errors). */
  onReset?: () => void;
  /** Optional handler to close a failing modal or side pane without disturbing the main workspace. */
  onDismiss?: () => void;
  /** Optional custom label for the dismiss button. */
  dismissLabel?: string;
  /** Optional label identifying the failed section in technical details. */
  section?: string;
  /** Optional callback invoked when the boundary catches an error. */
  onError?: (error: Error, kind: ErrorBoundaryKind) => void;
}

interface CoreProps extends AppErrorBoundaryProps {
  locale: UiLocale;
}

interface CoreState {
  error: Error | null;
}

function resolveDocumentLocale(fallback: UiLocale): UiLocale {
  if (typeof document === 'undefined') return fallback;
  const lang = document.documentElement.lang.trim().toLowerCase();
  if (lang === 'en' || lang.startsWith('en-')) return 'en';
  if (lang === 'zh' || lang.startsWith('zh-')) return 'zh';
  return fallback;
}

function classifyError(error: Error): ErrorBoundaryKind {
  if (error instanceof ChunkStaleError) return error.kind;
  if (isChunkLoadError(error)) return 'chunk-load';
  return 'runtime';
}

function formatTechnicalDetail(error: Error, section?: string): string {
  const lines: string[] = [];
  if (section) lines.push(`Section: ${section}`);
  lines.push(`${error.name || 'Error'}: ${error.message || '(no message)'}`);
  if (error instanceof ChunkStaleError) {
    if (error.currentBuildId) lines.push(`Page build: ${error.currentBuildId}`);
    if (error.latestBuildId) lines.push(`Server build: ${error.latestBuildId}`);
    if (error.hasUnsavedDrafts) lines.push('Auto-reload skipped: unsaved ephemeral draft detected');
  }
  return lines.join('\n');
}

const OPEN_DIALOG_SELECTOR = '[role="dialog"], dialog[open], .modal-overlay';
const MODAL_ERROR_BOUNDARY_SELECTOR =
  '[data-testid="app-error-boundary"][data-boundary-variant="modal"]';

function isTopmostDismissibleLayer(
  rootEl: HTMLElement | null,
  variant: ErrorBoundaryVariant,
): boolean {
  if (typeof document === 'undefined' || !rootEl) return false;
  // Never steal Escape from any active standard modal dialog mounted outside this boundary.
  const openDialogs = document.querySelectorAll<HTMLElement>(OPEN_DIALOG_SELECTOR);
  for (const dialog of openDialogs) {
    if (!rootEl.contains(dialog)) return false;
  }
  const modalBoundaries = document.querySelectorAll<HTMLElement>(MODAL_ERROR_BOUNDARY_SELECTOR);
  if (variant === 'side-pane') {
    // Side-pane boundary yields Escape whenever any modal error overlay is active above it.
    return modalBoundaries.length === 0;
  }
  if (variant === 'modal') {
    // When multiple modal boundaries stack, only the topmost (last in DOM order) handles Escape.
    return modalBoundaries.length > 0 && modalBoundaries[modalBoundaries.length - 1] === rootEl;
  }
  return false;
}

class AppErrorBoundaryCore extends Component<CoreProps, CoreState> {
  state: CoreState = { error: null };
  private keydownAttached = false;
  private rootRef = createRef<HTMLDivElement>();

  static getDerivedStateFromError(rawError: unknown): CoreState {
    if (rawError instanceof Error) return { error: rawError };
    return { error: new Error(typeof rawError === 'string' ? rawError : 'Unknown error') };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.syncEscapeListener();
    this.props.onError?.(error, classifyError(error));
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(
        '[ai-pier] View boundary caught error:',
        this.props.section ?? this.props.variant ?? 'view',
        error,
        info.componentStack,
      );
    }
  }

  componentDidUpdate(prevProps: CoreProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
    this.syncEscapeListener();
  }

  componentWillUnmount(): void {
    this.detachEscapeListener();
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      !this.state.error ||
      !this.props.onDismiss
    )
      return;
    const variant = this.props.variant ?? 'view';
    if (!isTopmostDismissibleLayer(this.rootRef.current, variant)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.handleDismiss();
  };

  private syncEscapeListener(): void {
    const shouldListen =
      Boolean(this.state.error) &&
      Boolean(this.props.onDismiss) &&
      (this.props.variant === 'modal' || this.props.variant === 'side-pane');
    if (shouldListen && !this.keydownAttached && typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleKeyDown, false);
      this.keydownAttached = true;
    } else if (!shouldListen && this.keydownAttached) {
      this.detachEscapeListener();
    }
  }

  private detachEscapeListener(): void {
    if (this.keydownAttached && typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeyDown, false);
      this.keydownAttached = false;
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  private handleDismiss = (): void => {
    this.setState({ error: null });
    this.props.onDismiss?.();
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  private handleBackdropClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (
      this.props.variant === 'modal' &&
      this.props.onDismiss &&
      event.target === event.currentTarget
    ) {
      this.handleDismiss();
    }
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? 'view';
    const kind = classifyError(error);
    const hasUnsavedDrafts = error instanceof ChunkStaleError && error.hasUnsavedDrafts;
    const isEn = resolveDocumentLocale(this.props.locale) === 'en';
    const pick = <T,>(zh: T, en: T): T => (isEn ? en : zh);

    let title: string;
    let description: string;
    if (kind === 'stale-build' && hasUnsavedDrafts) {
      title = pick('服务已升级，检测到未保存草稿', 'New version available — unsaved draft');
      description = pick(
        '服务已升级到新版本，当前标签页存在未保存的临时草稿，已取消自动刷新以免丢失内容。请先保存或复制草稿内容，再点击刷新页面。',
        'The server has been upgraded while this tab holds an unsaved draft. Auto-refresh was skipped to protect your work. Copy or save your draft first, then refresh the page.',
      );
    } else if (kind === 'stale-build') {
      title = pick('页面版本已更新', 'New version available');
      description = pick(
        '服务已升级到新版本，当前页面仍停留在旧版资源。请刷新页面以同步最新界面。',
        'The server has been upgraded while this tab was open. Refresh the page to load the latest interface.',
      );
    } else if (kind === 'chunk-load') {
      title = pick('页面模块暂时无法加载', 'Unable to load this view');
      description = pick(
        '可能是服务正在重启或网络短暂波动。请刷新页面重新加载该模块。',
        'The service may be restarting or the network fluctuated. Refresh the page to reload this view.',
      );
    } else {
      title = pick('当前视图遇到意外错误', 'Something went wrong');
      description =
        variant === 'fullscreen'
          ? pick(
              '页面渲染时出现异常。你可以点击重试或刷新页面恢复。',
              'The page encountered an unexpected error. You can retry or refresh the page to recover.',
            )
          : pick(
              '此模块渲染时出现异常，其他区域不受影响。你可以重试或刷新页面。',
              'This view encountered an unexpected error. Other areas remain available. You can retry or refresh the page.',
            );
    }

    // Dynamic import / ESM negative cache failures require a full page reload to clear
    // the browser module map and React.lazy cache; in-place Retry is reserved for runtime errors.
    const isModuleLoadFailure = kind === 'stale-build' || kind === 'chunk-load';
    const detailText = formatTechnicalDetail(error, this.props.section);
    const dismissText = this.props.dismissLabel ?? pick('关闭', 'Close');

    return (
      <div
        ref={this.rootRef}
        className={`pier-error-boundary is-${variant} is-${kind}`}
        role="alert"
        aria-live="assertive"
        aria-modal={variant === 'modal' ? 'true' : undefined}
        data-testid="app-error-boundary"
        data-boundary-variant={variant}
        data-error-kind={kind}
        data-unsaved-drafts={hasUnsavedDrafts ? 'true' : undefined}
        onClick={this.handleBackdropClick}
      >
        <div className="pier-error-card">
          <div className="pier-error-badge" aria-hidden="true">
            !
          </div>
          <h2 className="pier-error-title">{title}</h2>
          <p className="pier-error-description">{description}</p>
          <div className="pier-error-actions">
            {isModuleLoadFailure ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary pier-error-btn"
                  data-testid="app-error-boundary-reload"
                  onClick={this.handleReload}
                >
                  {pick('刷新页面', 'Refresh page')}
                </button>
                {this.props.onDismiss && (
                  <button
                    type="button"
                    className="btn pier-error-btn"
                    data-testid="app-error-boundary-dismiss"
                    onClick={this.handleDismiss}
                  >
                    {dismissText}
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-primary pier-error-btn"
                  data-testid="app-error-boundary-retry"
                  onClick={this.handleReset}
                >
                  {pick('重试', 'Retry')}
                </button>
                <button
                  type="button"
                  className="btn pier-error-btn"
                  data-testid="app-error-boundary-reload"
                  onClick={this.handleReload}
                >
                  {pick('刷新页面', 'Refresh page')}
                </button>
                {this.props.onDismiss && (
                  <button
                    type="button"
                    className="btn pier-error-btn"
                    data-testid="app-error-boundary-dismiss"
                    onClick={this.handleDismiss}
                  >
                    {dismissText}
                  </button>
                )}
              </>
            )}
          </div>
          <details className="pier-error-details">
            <summary>{pick('技术详情', 'Technical details')}</summary>
            <pre className="pier-error-detail-pre">{detailText}</pre>
          </details>
        </div>
      </div>
    );
  }
}

export function AppErrorBoundary(props: AppErrorBoundaryProps) {
  const { locale } = useLocale();
  return <AppErrorBoundaryCore {...props} locale={locale} />;
}
