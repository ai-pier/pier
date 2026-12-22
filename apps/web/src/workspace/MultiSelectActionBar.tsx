import type { MessageActionItem } from '@ai-pier/core/plugin';
import { Icon } from '../Icon.tsx';

export interface MultiSelectActionBarProps {
  selectedCount: number;
  isEn: boolean;
  canQuote: boolean;
  canForward: boolean;
  copyState: 'idle' | 'copied' | 'error';
  pluginActions: readonly MessageActionItem[];
  onCopy(): void;
  onQuote(): void;
  onForward(): void;
  onCancel(): void;
}

export function MultiSelectActionBar({
  selectedCount,
  isEn,
  canQuote,
  canForward,
  copyState,
  pluginActions,
  onCopy,
  onQuote,
  onForward,
  onCancel,
}: MultiSelectActionBarProps) {
  const empty = selectedCount === 0;
  const countLabel = isEn ? `${selectedCount} selected` : `已选 ${selectedCount} 条`;
  const copyLabel =
    copyState === 'copied'
      ? isEn
        ? 'Copied'
        : '已复制'
      : copyState === 'error'
        ? isEn
          ? 'Copy failed'
          : '复制失败'
        : isEn
          ? 'Copy'
          : '复制';

  return (
    <div
      className="msel-bar"
      role="region"
      aria-label={isEn ? 'Multi-select actions' : '消息多选操作栏'}
      data-testid="multi-select-action-bar"
    >
      <div className="msel-bar-inner">
        <div className="msel-bar-head">
          <span className="msel-bar-count" data-testid="multi-select-count">
            {countLabel}
          </span>
          <button
            type="button"
            className="msel-btn is-cancel"
            data-testid="multi-select-cancel"
            onClick={onCancel}
          >
            <Icon name="close" size={14} />
            <span>{isEn ? 'Cancel' : '取消'}</span>
          </button>
        </div>

        <div className="msel-bar-actions">
          <button
            type="button"
            className={
              'msel-btn' +
              (copyState === 'copied' ? ' is-copied' : copyState === 'error' ? ' is-error' : '')
            }
            data-testid="multi-select-copy"
            disabled={empty}
            onClick={onCopy}
          >
            <span>{copyLabel}</span>
          </button>

          {canQuote && (
            <button
              type="button"
              className="msel-btn"
              data-testid="multi-select-quote"
              disabled={empty}
              onClick={onQuote}
            >
              <span>{isEn ? 'Quote' : '引用'}</span>
            </button>
          )}

          {canForward && (
            <button
              type="button"
              className="msel-btn is-primary"
              data-testid="multi-select-forward"
              disabled={empty}
              onClick={onForward}
            >
              <span>{isEn ? 'Merge & Forward' : '合并转发'}</span>
            </button>
          )}

          {pluginActions.map((item) => (
            <button
              key={item.id}
              type="button"
              className={
                'msel-btn' +
                (item.tone === 'primary'
                  ? ' is-accent'
                  : item.tone === 'danger'
                    ? ' is-danger'
                    : '')
              }
              data-testid={`multi-select-plugin-${item.id}`}
              title={item.title ?? item.label}
              disabled={empty || item.disabled}
              onClick={() => void item.onSelect()}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
