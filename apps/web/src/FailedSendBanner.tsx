import type { ReactNode } from 'react';
import { Icon } from './Icon.tsx';

export interface FailedSendBannerProps {
  message: string;
  retryLabel?: string;
  retryDisabled?: boolean;
  isEn?: boolean;
  className?: string;
  diagnosticAction?: ReactNode;
  footer?: ReactNode;
  onRetry(): void;
  onDismiss(): void;
}

export function FailedSendBanner({
  message,
  retryLabel,
  retryDisabled = false,
  isEn = false,
  className = '',
  diagnosticAction,
  footer,
  onRetry,
  onDismiss,
}: FailedSendBannerProps) {
  const summary = isEn
    ? `Last send failed: ${message} · Draft saved locally`
    : `上次发送失败：${message} · 内容已自动暂存`;
  return (
    <div
      role="alert"
      className={`problem failed-send-banner${className ? ` ${className}` : ''}`}
      data-testid="failed-send-banner"
    >
      <div className="failed-send-banner-main">
        <span className="failed-send-banner-icon" aria-hidden="true">
          <Icon name="alert" size={14} />
        </span>
        <span className="failed-send-banner-text" data-testid="failed-send-reason">
          {summary}
        </span>
      </div>
      <div className="failed-send-banner-actions">
        <button
          type="button"
          className="failed-send-retry"
          data-testid="failed-send-retry"
          disabled={retryDisabled}
          onClick={onRetry}
        >
          {retryLabel ?? (isEn ? 'Retry send' : '立即重发')}
        </button>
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
