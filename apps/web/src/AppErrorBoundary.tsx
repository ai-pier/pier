import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ChunkStaleError, isChunkLoadError } from './chunk-recovery.ts';
import { useLocale, type UiLocale } from './i18n.tsx';

export type ErrorBoundaryVariant = 'fullscreen' | 'view' | 'inline';
export type ErrorBoundaryKind = 'stale-build' | 'chunk-load' | 'runtime';

export interface AppErrorBoundaryProps {
  children: ReactNode;
  /** Visual layout scope: fullscreen (root), view (main pane / page), or inline (dialog / side pane). */
  variant?: ErrorBoundaryVariant;
  /** When this key changes, any captured error is automatically cleared. */
  resetKey?: string | number;
  /** Optional custom handler invoked when the user clicks Retry. */
  onReset?: () => void;
  /** Optional label identifying the failed section in technical details. */
  section?: string;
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
  }
  return lines.join('\n');
}

class AppErrorBoundaryCore extends Component<CoreProps, CoreState> {
  state: CoreState = { error: null };

  static getDerivedStateFromError(rawError: unknown): CoreState {
    if (rawError instanceof Error) return { error: rawError };
    return { error: new Error(typeof rawError === 'string' ? rawError : 'Unknown error') };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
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
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? 'view';
    const kind = classifyError(error);
    const isEn = resolveDocumentLocale(this.props.locale) === 'en';
    const pick = <T,>(zh: T, en: T): T => (isEn ? en : zh);

    let title: string;
    let description: string;
    if (kind === 'stale-build') {
      title = pick('页面版本已更新', 'New version available');
      description = pick(
        '服务已升级到新版本，当前页面仍停留在旧版资源。请刷新页面以同步最新界面。',
        'The server has been upgraded while this tab was open. Refresh the page to load the latest interface.',
      );
    } else if (kind === 'chunk-load') {
      title = pick('页面模块暂时无法加载', 'Unable to load this view');
      description = pick(
        '可能是服务正在重启或网络短暂波动。你可以点击重试，或刷新页面恢复。',
        'The service may be restarting or the network fluctuated. Retry loading or refresh the page.',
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

    const preferReload = kind === 'stale-build';
    const detailText = formatTechnicalDetail(error, this.props.section);

    return (
      <div
        className={`pier-error-boundary is-${variant} is-${kind}`}
        role="alert"
        aria-live="assertive"
        data-testid="app-error-boundary"
        data-boundary-variant={variant}
        data-error-kind={kind}
      >
        <div className="pier-error-card">
          <div className="pier-error-badge" aria-hidden="true">
            !
          </div>
          <h2 className="pier-error-title">{title}</h2>
          <p className="pier-error-description">{description}</p>
          <div className="pier-error-actions">
            {preferReload ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary pier-error-btn"
                  data-testid="app-error-boundary-reload"
                  onClick={this.handleReload}
                >
                  {pick('立即刷新', 'Refresh page')}
                </button>
                <button
                  type="button"
                  className="btn pier-error-btn"
                  data-testid="app-error-boundary-retry"
                  onClick={this.handleReset}
                >
                  {pick('重试', 'Retry')}
                </button>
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
