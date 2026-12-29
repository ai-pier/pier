import type { ReactNode } from 'react';
import type { Session } from '@ai-pier/core';
import type { MatterSessionBinding, MatterSessionRole } from '../model.ts';
import { Icon } from './Icon.tsx';
import { CoordinatorsByMatterList } from './CoordinatorsByMatterList.tsx';
import { MatterSessionsLoading } from './MatterSessionsLoading.tsx';
import {
  STANDALONE_SCOPE,
  COORDINATORS_SCOPE,
  collectActiveSubtreeIds,
  findRootMatterId,
  getDelegationForBinding,
  isFocusVisibleSession,
  isLiveRunning,
  isMatterSessionAttention,
  type ActiveCoordinatorEntry,
  type MatterModel,
} from './sidebar-model.ts';
import type { EffectiveFilterScope } from './sidebar-scope.ts';

export type { ActiveCoordinatorEntry };

export interface SidebarFilteredViewProps {
  matterModel: MatterModel;
  filtered: readonly Session[];
  search: string;
  triage: string;
  isEn: boolean;
  catalogLoading?: boolean;
  dismissals?: Readonly<Record<string, string>>;
  nowMs?: number;
  activeFilter: EffectiveFilterScope;
  standaloneFilteredCount: number;
  visibleCoordinatorEntries: readonly ActiveCoordinatorEntry[];
  unboundLeads: readonly Session[];
  onClearFilterScope(): void;
  onJumpToMatter(rootId: string, drillId: string): void;
  onMarkCoordinatorRead(sessionId: string): void;
  renderSessionItem(
    s: Session,
    extra?: {
      binding?: MatterSessionBinding;
      role?: MatterSessionRole;
      muted?: boolean;
      matterTag?: string;
      replyPreview?: string;
      unread?: boolean;
      onRowClick?: () => void;
    },
  ): ReactNode;
}

function getFilterLabel(triage: string, search: string, isEn: boolean): string {
  if (triage === 'running') return isEn ? 'Running' : '运行中';
  if (triage === 'attention') return isEn ? 'Attention' : '待介入';
  if (search.trim()) return isEn ? 'Search' : '搜索';
  return isEn ? 'Filtered' : '筛选';
}

export function SidebarFilteredView({
  matterModel,
  filtered,
  search,
  triage,
  isEn,
  catalogLoading = false,
  dismissals,
  nowMs = Date.now(),
  activeFilter,
  standaloneFilteredCount,
  visibleCoordinatorEntries,
  unboundLeads,
  onClearFilterScope,
  onJumpToMatter,
  onMarkCoordinatorRead,
  renderSessionItem,
}: SidebarFilteredViewProps) {
  const filterLabel = getFilterLabel(triage, search, isEn);

  function renderScopeBanner(summaryText: string, scopeKind: string) {
    return (
      <div
        className="matter-filter-scope-banner"
        data-testid="matter-filter-scope-banner"
        data-filter-scope={scopeKind}
      >
        <span className="matter-filter-scope-banner-text" title={summaryText}>
          {summaryText}
        </span>
        <button
          type="button"
          className="matter-filter-scope-reset"
          data-testid="matter-filter-scope-reset"
          onClick={onClearFilterScope}
        >
          {isEn ? 'All scopes' : '查看全部范围'}
        </button>
      </div>
    );
  }

  function renderScopeEmpty(message: string) {
    return (
      <div className="matter-filter-scope-empty" data-testid="matter-filter-scope-empty">
        <p>{message}</p>
        <button
          type="button"
          className="matter-filter-scope-empty-btn"
          data-testid="matter-filter-scope-empty-reset"
          onClick={onClearFilterScope}
        >
          {isEn ? 'Show all scopes' : '查看全部范围'}
        </button>
      </div>
    );
  }

  // 1. Narrowed to Standalone sessions only
  if (activeFilter.scope === STANDALONE_SCOPE) {
    const summary = isEn
      ? `${filterLabel} · Standalone only (${standaloneFilteredCount})`
      : `${filterLabel} · 仅独立会话（${standaloneFilteredCount} 条）`;
    return (
      <div
        className="matter-global-results"
        data-testid="matter-global-results"
        data-filter-scope="standalone"
      >
        {renderScopeBanner(summary, 'standalone')}
        {standaloneFilteredCount === 0 &&
          (catalogLoading ? (
            <MatterSessionsLoading isEn={isEn} />
          ) : (
            renderScopeEmpty(
              isEn
                ? `No standalone sessions under ${filterLabel}.`
                : `当前「${filterLabel}」下暂无独立会话`,
            )
          ))}
      </div>
    );
  }

  // 2. Narrowed to Active Coordinators only
  if (activeFilter.scope === COORDINATORS_SCOPE) {
    const count = visibleCoordinatorEntries.length + unboundLeads.length;
    const summary = isEn
      ? `${filterLabel} · Leads only (${count})`
      : `${filterLabel} · 仅主控（${count} 条）`;
    return (
      <div
        className="matter-global-results"
        data-testid="matter-global-results"
        data-filter-scope="coordinators"
      >
        {renderScopeBanner(summary, 'coordinators')}
        {count > 0 ? (
          <CoordinatorsByMatterList
            entries={visibleCoordinatorEntries}
            unboundLeads={unboundLeads}
            matterModel={matterModel}
            isEn={isEn}
            loading={catalogLoading}
            showTopDivider={false}
            allowReorder={false}
            onMarkCoordinatorRead={onMarkCoordinatorRead}
            onJumpToMatter={onJumpToMatter}
            renderSessionItem={renderSessionItem}
          />
        ) : catalogLoading ? (
          <MatterSessionsLoading isEn={isEn} />
        ) : (
          renderScopeEmpty(
            isEn
              ? `No active lead sessions under ${filterLabel}.`
              : `当前「${filterLabel}」下暂无主控会话`,
          )
        )}
      </div>
    );
  }

  // 3. Narrowed to a specific Matter (or drilled sub-matter) subtree
  if (activeFilter.scope) {
    const targetId = activeFilter.drillId || activeFilter.scope;
    const targetMatter = matterModel.matterById.get(targetId);
    if (targetMatter) {
      const subtreeIds = collectActiveSubtreeIds(matterModel, targetMatter.id);
      const subtreeBindingBySession = new Map<string, MatterSessionBinding>();
      for (const mid of subtreeIds) {
        for (const b of matterModel.bindingsByMatter.get(mid) ?? []) {
          const prev = subtreeBindingBySession.get(b.sessionId);
          if (!prev || b.focused !== false) {
            subtreeBindingBySession.set(b.sessionId, b);
          }
        }
      }
      const matterMatches = filtered
        .filter((s) => subtreeBindingBySession.has(s.id))
        .sort((a, b) => {
          const ba = subtreeBindingBySession.get(a.id);
          const bb = subtreeBindingBySession.get(b.id);
          const aAlert = isMatterSessionAttention(
            a,
            ba,
            getDelegationForBinding(matterModel, ba, a.id),
            matterModel.needsHumanMatterChildKeys,
            dismissals,
          )
            ? 1
            : 0;
          const bAlert = isMatterSessionAttention(
            b,
            bb,
            getDelegationForBinding(matterModel, bb, b.id),
            matterModel.needsHumanMatterChildKeys,
            dismissals,
          )
            ? 1
            : 0;
          if (aAlert !== bAlert) return bAlert - aAlert;
          const aRun = isLiveRunning(a) ? 1 : 0;
          const bRun = isLiveRunning(b) ? 1 : 0;
          if (aRun !== bRun) return bRun - aRun;
          const aRole = ba?.role === 'coordinator' ? 1 : 0;
          const bRole = bb?.role === 'coordinator' ? 1 : 0;
          if (aRole !== bRole) return bRole - aRole;
          return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
        });
      const summary = isEn
        ? `${filterLabel} · ${targetMatter.title} (${matterMatches.length})`
        : `${filterLabel} · ${targetMatter.title}（${matterMatches.length} 条）`;
      return (
        <div
          className="matter-global-results"
          data-testid="matter-global-results"
          data-filter-scope={targetMatter.id}
        >
          {renderScopeBanner(summary, targetMatter.id)}
          {matterMatches.length > 0 ? (
            <ul className="session-list">
              {matterMatches.map((s) => {
                const b = subtreeBindingBySession.get(s.id);
                const m = b ? matterModel.matterById.get(b.matterId) : undefined;
                const del = getDelegationForBinding(matterModel, b, s.id);
                const muted =
                  Boolean(b) &&
                  !isFocusVisibleSession(
                    s,
                    b,
                    del,
                    matterModel.needsHumanMatterChildKeys,
                    dismissals,
                    nowMs,
                  );
                return renderSessionItem(s, {
                  binding: b,
                  role: b?.role,
                  muted,
                  matterTag: m && m.id !== targetMatter.id ? m.title : undefined,
                });
              })}
            </ul>
          ) : catalogLoading ? (
            <MatterSessionsLoading isEn={isEn} />
          ) : (
            renderScopeEmpty(
              isEn
                ? `No matching sessions in "${targetMatter.title}" under ${filterLabel}.`
                : `「${targetMatter.title}」在当前「${filterLabel}」下暂无匹配会话`,
            )
          )}
        </div>
      );
    }
  }

  // 4. Default filter mode: across all scopes (matters + standalone below)
  const needle = search.trim().toLowerCase();
  const matchedMatters =
    needle && triage === 'all'
      ? matterModel.activeMatters.filter((m) => m.title.toLowerCase().includes(needle))
      : [];
  const boundMatches = filtered
    .filter((s) => matterModel.bindingBySession.has(s.id))
    .sort((a, b) => {
      const ba = matterModel.bindingBySession.get(a.id);
      const bb = matterModel.bindingBySession.get(b.id);
      const aAlert = isMatterSessionAttention(
        a,
        ba,
        getDelegationForBinding(matterModel, ba, a.id),
        matterModel.needsHumanMatterChildKeys,
        dismissals,
      )
        ? 1
        : 0;
      const bAlert = isMatterSessionAttention(
        b,
        bb,
        getDelegationForBinding(matterModel, bb, b.id),
        matterModel.needsHumanMatterChildKeys,
        dismissals,
      )
        ? 1
        : 0;
      if (aAlert !== bAlert) return bAlert - aAlert;
      const aRun = isLiveRunning(a) ? 1 : 0;
      const bRun = isLiveRunning(b) ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
    });

  if (matchedMatters.length === 0 && boundMatches.length === 0) return null;

  return (
    <div
      className="matter-global-results"
      data-testid="matter-global-results"
      data-filter-scope="all"
    >
      <div className="matter-global-banner">
        <span>
          {isEn
            ? `Across all matters · ${boundMatches.length} matched`
            : `跨全部事项 · 命中 ${boundMatches.length} 条`}
        </span>
      </div>
      {matchedMatters.length > 0 && (
        <div className="matter-quick-jump-list">
          {matchedMatters.slice(0, 4).map((m) => {
            const rootId = findRootMatterId(matterModel, m.id) ?? m.id;
            return (
              <button
                key={m.id}
                type="button"
                className="matter-quick-jump-row"
                data-testid="matter-quick-jump-row"
                data-matter-id={m.id}
                onClick={() => onJumpToMatter(rootId, m.id === rootId ? '' : m.id)}
              >
                <Icon name="folder" size={12} />
                <span>{m.title}</span>
                <Icon name="arrowRight" size={11} />
              </button>
            );
          })}
        </div>
      )}
      {boundMatches.length > 0 && (
        <ul className="session-list">
          {boundMatches.map((s) => {
            const b = matterModel.bindingBySession.get(s.id);
            const m = b ? matterModel.matterById.get(b.matterId) : undefined;
            const del = getDelegationForBinding(matterModel, b, s.id);
            const muted =
              Boolean(b) &&
              !isFocusVisibleSession(
                s,
                b,
                del,
                matterModel.needsHumanMatterChildKeys,
                dismissals,
                nowMs,
              );
            return renderSessionItem(s, {
              binding: b,
              role: b?.role,
              muted,
              matterTag: m?.title,
            });
          })}
        </ul>
      )}
    </div>
  );
}
