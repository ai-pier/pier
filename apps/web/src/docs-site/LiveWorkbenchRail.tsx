import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import {
  LIVE_MATTERS,
  VERIFIED_METRICS,
  type LiveMemoryItem,
  type LiveTreeNode,
  type MatterKey,
} from './live-workbench-data.ts';

export interface MatterRailSummary {
  readonly id: MatterKey;
  readonly memoryCount: number;
  readonly hasNewMemory: boolean;
  readonly running: boolean;
}

export interface LiveWorkbenchRailProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly activeMatterId: MatterKey;
  readonly matterSummaries: readonly MatterRailSummary[];
  readonly onSelectMatter: (id: MatterKey) => void;
  readonly nodes: readonly LiveTreeNode[];
  readonly memories: readonly LiveMemoryItem[];
  readonly memoryFlash: boolean;
}

function MatterSwitcherList({
  locale,
  activeMatterId,
  matterSummaries,
  onSelectMatter,
  testIdPrefix,
}: {
  readonly locale: UiLocale;
  readonly activeMatterId: MatterKey;
  readonly matterSummaries: readonly MatterRailSummary[];
  readonly onSelectMatter: (id: MatterKey) => void;
  readonly testIdPrefix: string;
}) {
  return (
    <div className="lw-matter-list" data-testid={`${testIdPrefix}-switcher`}>
      {LIVE_MATTERS.map((matter) => {
        const active = matter.id === activeMatterId;
        const summary = matterSummaries.find((s) => s.id === matter.id);
        return (
          <button
            key={matter.id}
            type="button"
            className={'lw-matter-btn' + (active ? ' is-active' : '')}
            data-testid={`${testIdPrefix}-btn-${matter.id}`}
            aria-pressed={active}
            onClick={() => onSelectMatter(matter.id)}
          >
            <span
              className={
                'lw-status-dot' + (summary?.running ? ' is-running' : active ? ' is-done' : '')
              }
              aria-hidden="true"
            />
            <span className="lw-matter-btn-title">{matter.title[locale]}</span>
            <span className="lw-matter-btn-meta">
              {summary?.hasNewMemory && <span className="lw-mini-new">NEW</span>}
              <span className="lw-rail-count">
                {summary?.memoryCount ?? matter.initialMemories.length}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function SessionNodesList({
  locale,
  isEn,
  nodes,
  includeTestIds,
}: {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly nodes: readonly LiveTreeNode[];
  readonly includeTestIds: boolean;
}) {
  return (
    <ul className="lw-tree" data-testid={includeTestIds ? 'lw-tree' : undefined}>
      {nodes.map((node) => (
        <li
          key={node.id}
          className={'lw-node' + (node.isCoordinator ? ' is-coord' : '') + ` is-${node.status}`}
          data-testid={includeTestIds ? `lw-node-${node.id}` : undefined}
        >
          <div className="lw-node-main">
            <span className={`lw-status-dot is-${node.status}`} aria-hidden="true" />
            <span className="lw-node-title">{node.title[locale]}</span>
            {node.meta && <span className="lw-node-meta">{node.meta[locale]}</span>}
          </div>
          {(node.memoryTag || node.badge) && (
            <div className="lw-node-tags">
              {node.memoryTag && (
                <span
                  className="lw-pill is-memory"
                  data-testid={includeTestIds ? 'lw-node-memory-pill' : undefined}
                >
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
  );
}

function SharedMemoryCards({
  locale,
  memories,
  includeTestIds,
}: {
  readonly locale: UiLocale;
  readonly memories: readonly LiveMemoryItem[];
  readonly includeTestIds: boolean;
}) {
  return (
    <div className="lw-memory-list">
      {memories.map((mem) => (
        <div
          key={mem.id}
          className={'lw-memory-item' + (mem.isNew ? ' is-new' : '')}
          data-testid={
            includeTestIds ? (mem.isNew ? 'lw-memory-new' : 'lw-memory-base') : undefined
          }
        >
          <div className="lw-memory-head">
            <span className={'lw-mem-tag' + (mem.isNew ? ' is-new' : '')}>{mem.tag[locale]}</span>
            <strong>{mem.title[locale]}</strong>
          </div>
          <p>{mem.detail[locale]}</p>
        </div>
      ))}
    </div>
  );
}

export function LiveWorkbenchRail({
  locale,
  isEn,
  activeMatterId,
  matterSummaries,
  onSelectMatter,
  nodes,
  memories,
  memoryFlash,
}: LiveWorkbenchRailProps) {
  return (
    <aside className="lw-rail" data-testid="lw-rail">
      <div className="lw-rail-block">
        <div className="lw-rail-heading">
          <span>{isEn ? 'Isolated Matters' : '双事项切换'}</span>
          <span className="lw-rail-count">{LIVE_MATTERS.length}</span>
        </div>
        <MatterSwitcherList
          locale={locale}
          activeMatterId={activeMatterId}
          matterSummaries={matterSummaries}
          onSelectMatter={onSelectMatter}
          testIdPrefix="lw-matter"
        />
      </div>

      <div className="lw-rail-block">
        <div className="lw-rail-heading">
          <span>{isEn ? 'Matter Sessions' : '当前事项会话'}</span>
          <span className="lw-rail-count">{nodes.length}</span>
        </div>
        <SessionNodesList locale={locale} isEn={isEn} nodes={nodes} includeTestIds />
      </div>

      <div
        className={'lw-rail-block lw-memory-block' + (memoryFlash ? ' is-flashing' : '')}
        data-testid="lw-memory-panel"
      >
        <div className="lw-rail-heading">
          <span>{isEn ? 'Shared Memory' : '专属共享记忆'}</span>
          <span className="lw-rail-count">{memories.length}</span>
        </div>
        <SharedMemoryCards locale={locale} memories={memories} includeTestIds />
      </div>
    </aside>
  );
}

export function LiveWorkbenchMobileDrawer({
  drawer,
  locale,
  isEn,
  activeMatterId,
  matterSummaries,
  onSelectMatter,
  nodes,
  memories,
  onClose,
}: {
  readonly drawer: 'matters' | 'memory';
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly activeMatterId: MatterKey;
  readonly matterSummaries: readonly MatterRailSummary[];
  readonly onSelectMatter: (id: MatterKey) => void;
  readonly nodes: readonly LiveTreeNode[];
  readonly memories: readonly LiveMemoryItem[];
  readonly onClose: () => void;
}) {
  return (
    <div
      className="lw-mobile-drawer-backdrop"
      data-testid="lw-mobile-drawer"
      data-drawer={drawer}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lw-mobile-drawer-sheet" role="dialog" aria-modal="false">
        <div className="lw-mobile-drawer-head">
          <strong>
            {drawer === 'matters'
              ? isEn
                ? 'Switch Matter & Active Sessions'
                : '切换事项与并行子会话'
              : isEn
                ? 'Isolated Shared Memory'
                : '当前事项专属记忆'}
          </strong>
          <button
            type="button"
            className="lw-mobile-drawer-close"
            data-testid="lw-mobile-drawer-close"
            aria-label={isEn ? 'Close drawer' : '关闭抽屉'}
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className="lw-mobile-drawer-body">
          {drawer === 'matters' ? (
            <>
              <MatterSwitcherList
                locale={locale}
                activeMatterId={activeMatterId}
                matterSummaries={matterSummaries}
                onSelectMatter={(id) => {
                  onSelectMatter(id);
                  onClose();
                }}
                testIdPrefix="lw-mobile-matter"
              />
              <div className="lw-rail-block">
                <div className="lw-rail-heading">
                  <span>{isEn ? 'Active Sessions' : '当前并行子会话'}</span>
                  <span className="lw-rail-count">{nodes.length}</span>
                </div>
                <SessionNodesList
                  locale={locale}
                  isEn={isEn}
                  nodes={nodes}
                  includeTestIds={false}
                />
              </div>
            </>
          ) : (
            <>
              <p className="lw-mobile-isolation-note">
                {isEn
                  ? 'Scoped to this Matter only — switching Matters keeps each memory bank cleanly isolated.'
                  : '仅作用于当前事项；切换到另一事项即可看到独立记忆库，互不串味。'}
              </p>
              <SharedMemoryCards locale={locale} memories={memories} includeTestIds={false} />
            </>
          )}
        </div>
      </div>
    </div>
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
