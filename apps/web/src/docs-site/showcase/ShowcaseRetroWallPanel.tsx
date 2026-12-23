import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icon.tsx';
import type { UiLocale } from '../../i18n.tsx';
import {
  formatRetroWallMarkdown,
  getRetroTagSpec,
  RETRO_PLUGIN_ID,
  RETRO_TAGS,
  RETRO_WALL_PLUGIN_SOURCE,
  type RetroTagId,
  type RetroWallItem,
} from './retro-wall-source.ts';

export function RetroPinIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
    </svg>
  );
}

export interface ShowcaseRetroWallPanelProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly items: readonly RetroWallItem[];
  readonly statusMessage?: string;
  readonly onRemoveItem: (id: string) => void;
  readonly onOpenSource: () => void;
  readonly onClose?: () => void;
  readonly compact?: boolean;
}

export function ShowcaseRetroWallPanel({
  locale,
  isEn,
  items,
  statusMessage,
  onRemoveItem,
  onOpenSource,
  onClose,
  compact = false,
}: ShowcaseRetroWallPanelProps) {
  const [activeTag, setActiveTag] = useState<'all' | RetroTagId>('all');
  const [markdownOpen, setMarkdownOpen] = useState(false);
  const [exportFeedback, setExportFeedback] = useState('');

  const filteredItems = useMemo(
    () => (activeTag === 'all' ? items : items.filter((item) => item.tag === activeTag)),
    [activeTag, items],
  );

  const markdownSummary = useMemo(
    () => formatRetroWallMarkdown(filteredItems, locale),
    [filteredItems, locale],
  );

  const handleExportMarkdown = () => {
    setMarkdownOpen(true);
    const doneMsg = isEn ? 'Markdown exported & copied' : '已生成并复制 Markdown 摘要';
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(markdownSummary)
        .then(() => setExportFeedback(doneMsg))
        .catch(() =>
          setExportFeedback(isEn ? 'Markdown preview ready' : '已生成 Markdown 摘要预览'),
        );
    } else {
      setExportFeedback(isEn ? 'Markdown preview ready' : '已生成 Markdown 摘要预览');
    }
  };

  useEffect(() => {
    if (!exportFeedback) return;
    const timer = window.setTimeout(() => setExportFeedback(''), 2600);
    return () => window.clearTimeout(timer);
  }, [exportFeedback]);

  return (
    <aside
      className={'rw-panel' + (compact ? ' is-compact' : '') + (markdownOpen ? ' is-md-open' : '')}
      data-testid="retro-wall-panel"
      aria-label={isEn ? 'Retro Wall side panel' : '复盘收藏墙侧边面板'}
    >
      <div className="rw-panel-head">
        <div className="rw-panel-title-wrap">
          <span className="rw-panel-kicker">registerSidePaneTab</span>
          <div className="rw-panel-title-row">
            <strong>{isEn ? 'Retro Wall' : '复盘收藏墙'}</strong>
            <span className="rw-count-pill" data-testid="retro-wall-count">
              {items.length}
            </span>
          </div>
        </div>
        <div className="rw-panel-head-actions">
          <button
            type="button"
            className="rw-mini-btn"
            data-testid="retro-view-source-btn"
            onClick={onOpenSource}
          >
            <Icon name="code" size={12} />
            <span>{isEn ? 'Source (~25L)' : '源码 (~25 行)'}</span>
          </button>
          {onClose && (
            <button
              type="button"
              className="rw-icon-btn"
              data-testid="retro-panel-close"
              aria-label={isEn ? 'Close Retro Wall' : '关闭复盘收藏墙'}
              onClick={onClose}
            >
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      </div>

      <div
        className="rw-filter-row"
        role="tablist"
        aria-label={isEn ? 'Filter by tag' : '按标签过滤'}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTag === 'all'}
          className={'rw-filter-pill' + (activeTag === 'all' ? ' is-active' : '')}
          data-testid="retro-filter-all"
          onClick={() => setActiveTag('all')}
        >
          {isEn ? `All (${items.length})` : `全部 (${items.length})`}
        </button>
        {RETRO_TAGS.map((tag) => {
          const count = items.filter((i) => i.tag === tag.id).length;
          return (
            <button
              key={tag.id}
              type="button"
              role="tab"
              aria-selected={activeTag === tag.id}
              className={'rw-filter-pill' + (activeTag === tag.id ? ' is-active' : '')}
              data-testid={`retro-filter-${tag.id}`}
              onClick={() => setActiveTag(tag.id)}
            >
              {`${tag.label[locale]} (${count})`}
            </button>
          );
        })}
      </div>

      {statusMessage && (
        <div className="rw-status-banner" role="status" data-testid="retro-status-banner">
          {statusMessage}
        </div>
      )}

      <div className="rw-card-list" data-testid="retro-card-list">
        {filteredItems.length === 0 ? (
          <div className="rw-empty-state" data-testid="retro-empty-state">
            {isEn
              ? 'No items match this tag yet. Click "Save to Retro Wall" on any assistant message.'
              : '该标签下暂无条目，点左侧任意助手消息的「收进复盘墙」立即添加。'}
          </div>
        ) : (
          filteredItems.map((item) => {
            const spec = getRetroTagSpec(item.tag);
            return (
              <article
                key={item.id}
                className="rw-card"
                data-testid={`retro-card-${item.id}`}
                data-retro-tag={item.tag}
              >
                <div className="rw-card-top">
                  <span className={`rw-tag-pill is-${spec.tone}`}>{spec.label[locale]}</span>
                  <span className="rw-card-source">{item.sourceLabel[locale]}</span>
                  <button
                    type="button"
                    className="rw-card-remove"
                    data-testid={`retro-remove-${item.id}`}
                    aria-label={isEn ? 'Remove item' : '移出复盘墙'}
                    title={isEn ? 'Remove from Retro Wall' : '移出复盘墙'}
                    onClick={() => onRemoveItem(item.id)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
                <p className="rw-card-text">{item.excerpt[locale]}</p>
              </article>
            );
          })
        )}
      </div>

      <div className="rw-panel-foot">
        <div className="rw-export-row">
          <button
            type="button"
            className="rw-export-btn"
            data-testid="retro-export-md-btn"
            onClick={handleExportMarkdown}
          >
            <Icon name="copy" size={12} />
            <span>{isEn ? 'Export Markdown Summary' : '一键导出 Markdown 摘要'}</span>
          </button>
          {markdownOpen && (
            <button
              type="button"
              className="rw-mini-btn"
              data-testid="retro-md-close-btn"
              onClick={() => setMarkdownOpen(false)}
            >
              {isEn ? 'Hide' : '收起'}
            </button>
          )}
        </div>
        {exportFeedback && (
          <div className="rw-export-toast" role="status" data-testid="retro-export-toast">
            <Icon name="check" size={12} />
            <span>{exportFeedback}</span>
          </div>
        )}
        {markdownOpen && (
          <div className="rw-md-preview-wrap">
            <pre className="rw-md-preview" data-testid="retro-md-preview">
              <code>{markdownSummary}</code>
            </pre>
          </div>
        )}
        <p className="rw-protocol-foot">
          {isEn
            ? 'Same protocol builds multi-machine health checks, ticket cards, or any custom panel.'
            : '同一套协议也可自写多机巡检、工单卡片等任意团队插件。'}
        </p>
      </div>
    </aside>
  );
}

export function ShowcaseRetroSourceDrawer({
  locale,
  isEn,
  onClose,
}: {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const code = RETRO_WALL_PLUGIN_SOURCE[locale];

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="rw-source-backdrop"
      data-testid="retro-source-drawer"
      role="dialog"
      aria-modal="false"
      aria-label={isEn ? 'Custom plugin source (~25 lines)' : '自写插件骨架源码（~25 行）'}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rw-source-sheet">
        <div className="rw-source-head">
          <div className="rw-source-title">
            <strong>
              {isEn
                ? `View Plugin Source (~25 lines) · ${RETRO_PLUGIN_ID}`
                : `自写插件骨架源码（~25 行）· ${RETRO_PLUGIN_ID}`}
            </strong>
            <span>
              {isEn
                ? 'Real PierPlugin + PierWebPluginHost API — zero core fork required'
                : '真实 PierPlugin + PierWebPluginHost 接口，零改造 Core 源码即可热插拔'}
            </span>
          </div>
          <div className="rw-source-head-actions">
            <button
              type="button"
              className="rw-mini-btn"
              data-testid="retro-source-copy-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(code).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1600);
                });
              }}
            >
              <Icon name={copied ? 'check' : 'copy'} size={12} />
              <span>{copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}</span>
            </button>
            <button
              type="button"
              className="rw-icon-btn"
              data-testid="retro-source-close-btn"
              aria-label={isEn ? 'Close source' : '关闭源码'}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>
        <div className="rw-source-cli-row">
          <code>pier plugin add ./my-plugin</code>
          <span>
            {isEn
              ? 'Supports theme CSS, bubble pills, message actions, and side pane tabs.'
              : '一套接口覆盖主题样式、气泡胶囊、消息动作与右侧面板，同样适用于多机巡检、工单卡片等自定义场景。'}
          </span>
        </div>
        <pre className="rw-source-code" data-testid="retro-source-code">
          <code>{code}</code>
        </pre>
      </div>
    </div>
  );
}
