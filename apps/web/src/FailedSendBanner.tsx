import type { ReactNode } from 'react';
import { Icon } from './Icon.tsx';

export interface FailedSendBannerAction {
  label: string;
  onClick(): void;
  disabled?: boolean;
  testId?: string;
}

export interface FailedSendBannerProps {
  message: string;
  summaryOverride?: string;
  tone?: 'danger' | 'info';
  retryLabel?: string;
  retryDisabled?: boolean;
  hideRetry?: boolean;
  primaryAction?: FailedSendBannerAction;
  isEn?: boolean;
  className?: string;
  diagnosticAction?: ReactNode;
  footer?: ReactNode;
  onRetry(): void;
  onDismiss(): void;
}

export function FailedSendBanner({
  message,
  summaryOverride,
  tone = 'danger',
  retryLabel,
  retryDisabled = false,
  hideRetry = false,
  primaryAction,
  isEn = false,
  className = '',
  diagnosticAction,
  footer,
  onRetry,
  onDismiss,
}: FailedSendBannerProps) {
  const summary =
    summaryOverride ??
    (isEn
      ? `Last send failed: ${message} · Draft saved locally`
      : `上次发送失败：${message} · 内容已自动暂存`);
  const toneClass = tone === 'info' ? ' failed-send-banner-info' : '';
  return (
    <div
      role={tone === 'info' ? 'status' : 'alert'}
      className={`problem failed-send-banner${toneClass}${className ? ` ${className}` : ''}`}
      data-testid="failed-send-banner"
    >
      <div className="failed-send-banner-main">
        <span className="failed-send-banner-icon" aria-hidden="true">
          <Icon name={tone === 'info' ? 'info' : 'alert'} size={14} />
        </span>
        <span className="failed-send-banner-text" data-testid="failed-send-reason">
          {summary}
        </span>
      </div>
      <div className="failed-send-banner-actions">
        {primaryAction && (
          <button
            type="button"
            className="failed-send-primary"
            data-testid={primaryAction.testId ?? 'failed-send-primary'}
            disabled={primaryAction.disabled}
            onClick={primaryAction.onClick}
          >
            {primaryAction.label}
          </button>
        )}
        {!hideRetry && (
          <button
            type="button"
            className="failed-send-retry"
            data-testid="failed-send-retry"
            disabled={retryDisabled}
            onClick={onRetry}
          >
            {retryLabel ?? (isEn ? 'Retry send' : '立即重发')}
          </button>
        )}
        {diagnosticAction}
        <button
          type="button"
          className="failed-send-dismiss"
          data-testid="failed-send-dismiss"
          onClick={onDismiss}
        >
          {isEn ? 'Dismiss' : '关闭提示'}
        </button>
      </div>
      {footer}
    </div>
  );
}
