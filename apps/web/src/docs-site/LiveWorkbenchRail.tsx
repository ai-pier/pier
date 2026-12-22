import type { UiLocale } from '../i18n.tsx';
import { VERIFIED_METRICS, type LiveMemoryItem, type LiveTreeNode } from './live-workbench-data.ts';

export interface LiveWorkbenchRailProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly nodes: readonly LiveTreeNode[];
  readonly memories: readonly LiveMemoryItem[];
  readonly memoryFlash: boolean;
}

export function LiveWorkbenchRail({
  locale,
  isEn,
  nodes,
  memories,
  memoryFlash,
}: LiveWorkbenchRailProps) {
  return (
    <aside className="lw-rail" data-testid="lw-rail">
      <div className="lw-rail-block">
        <div className="lw-rail-heading">
          <span>{isEn ? 'Matter Sessions' : '事项会话'}</span>
          <span className="lw-rail-count">{nodes.length}</span>
        </div>
        <ul className="lw-tree" data-testid="lw-tree">
          {nodes.map((node) => (
            <li
              key={node.id}
              className={'lw-node' + (node.isCoordinator ? ' is-coord' : '') + ` is-${node.status}`}
              data-testid={`lw-node-${node.id}`}
            >
              <div className="lw-node-main">
                <span className={`lw-status-dot is-${node.status}`} aria-hidden="true" />
                <span className="lw-node-title">{node.title[locale]}</span>
                {node.meta && <span className="lw-node-meta">{node.meta[locale]}</span>}
              </div>
              {(node.memoryTag || node.badge) && (
                <div className="lw-node-tags">
                  {node.memoryTag && (
                    <span className="lw-pill is-memory" data-testid="lw-node-memory-pill">
                      {isEn ? 'Memory applied' : '已读新记忆'}
                    </span>
                  )}
                  {node.badge && (
                    <span className={`lw-pill is-${node.badgeTone ?? node.status}`}>
                      {node.badge[locale]}
                    </span>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div
        className={'lw-rail-block lw-memory-block' + (memoryFlash ? ' is-flashing' : '')}
        data-testid="lw-memory-panel"
      >
        <div className="lw-rail-heading">
          <span>{isEn ? 'Shared Memory' : '事项共享记忆'}</span>
          <span className="lw-rail-count">{memories.length}</span>
        </div>
        <div className="lw-memory-list">
          {memories.map((mem) => (
            <div
              key={mem.id}
              className={'lw-memory-item' + (mem.isNew ? ' is-new' : '')}
              data-testid={mem.isNew ? 'lw-memory-new' : 'lw-memory-base'}
            >
              <div className="lw-memory-head">
                <span className={'lw-mem-tag' + (mem.isNew ? ' is-new' : '')}>
                  {mem.tag[locale]}
                </span>
                <strong>{mem.title[locale]}</strong>
              </div>
              <p>{mem.detail[locale]}</p>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}

export function LiveWorkbenchMetrics({
  locale,
  activeMetricId,
  onSelectMetric,
}: {
  readonly locale: UiLocale;
  readonly activeMetricId: string | null;
  readonly onSelectMetric: (id: string | null) => void;
}) {
  const activeMetric = VERIFIED_METRICS.find((m) => m.id === activeMetricId) ?? null;
  return (
    <div className="lw-metrics-strip" data-testid="lw-metrics-strip">
      <div className="lw-metrics-row" role="list">
        {VERIFIED_METRICS.map((item) => {
          const isActive = activeMetricId === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="listitem"
              className={'lw-metric-cell' + (isActive ? ' is-active' : '')}
              data-testid={`lw-metric-${item.id}`}
              aria-expanded={isActive}
              onClick={() => onSelectMetric(isActive ? null : item.id)}
            >
              <span className="lw-metric-label">{item.label[locale]}</span>
              <strong className="lw-metric-val">{item.value[locale]}</strong>
            </button>
          );
        })}
      </div>
      {activeMetric && (
        <div className="lw-metric-evidence" data-testid="lw-metric-evidence">
          <span>{activeMetric.evidence[locale]}</span>
        </div>
      )}
    </div>
  );
}
