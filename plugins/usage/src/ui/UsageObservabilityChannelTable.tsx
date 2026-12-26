import type {
  UsageObservabilityChannelRow,
  UsageObservabilityFlag,
  UsageObservabilityStatus,
} from '../observability-model.ts';
import {
  formatChannelKindTag,
  formatExactNumber,
  formatTokens,
  type UsageLocale,
} from './format.ts';

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function formatDeltaPp(deltaPp: number | null): string {
  if (deltaPp === null) return '';
  return `${deltaPp > 0 ? '+' : ''}${deltaPp.toFixed(1)}pp`;
}

function hitDeltaTone(deltaPp: number | null): 'good' | 'warn' | 'err' | '' {
  if (deltaPp === null) return '';
  if (deltaPp <= -15) return 'err';
  if (deltaPp < -5) return 'warn';
  return 'good';
}

function statusLabel(status: UsageObservabilityStatus, isEn: boolean): string {
  if (status === 'healthy') return isEn ? 'Healthy' : '正常';
  if (status === 'watch') return isEn ? 'Watch' : '需关注';
  return isEn ? 'Low sample' : '样本少';
}

function flagLabel(flag: UsageObservabilityFlag, isEn: boolean): string {
  if (flag === 'low_cache_hit') return isEn ? 'Low cache hit (<60%)' : '命中率偏低 (<60%)';
  if (flag === 'cache_drop') return isEn ? 'Cache hit drop (>=15pp)' : '命中率骤降 (>=15pp)';
  return isEn ? 'Uncached input >=2x' : '非缓存输入 >=2x';
}

function statusPillClass(status: UsageObservabilityStatus): string {
  if (status === 'healthy') return 'pier-usage-pill is-good';
  if (status === 'watch') return 'pier-usage-pill is-warn';
  return 'pier-usage-pill';
}

export function UsageObservabilityChannelTable({
  rows,
  loading,
  hasData,
  locale,
  pinnedModel,
  modelSearch,
  onModelSearchChange,
  onToggleModelPin,
  onClearModelPin,
}: {
  rows: readonly UsageObservabilityChannelRow[];
  loading: boolean;
  hasData: boolean;
  locale: UsageLocale;
  pinnedModel: string;
  modelSearch: string;
  onModelSearchChange(value: string): void;
  onToggleModelPin(model: string): void;
  onClearModelPin(): void;
}) {
  const isEn = locale === 'en';
  return (
    <section className="pier-usage-card" data-testid="obs-channel-breakdown-card">
      <div className="pier-usage-card-head pu-obs-table-head">
        <div>
          <h2 className="pier-usage-card-title">
            {isEn ? 'Channel × Model Efficiency (7D)' : '通道 × 模型 7 天效率对照'}
          </h2>
          <p className="pu-obs-table-sub">
            {isEn
              ? 'Click a model to compare native vs proxy channels side-by-side.'
              : '点击任意模型名可聚焦对比同一模型在不同通道上的真实效率。'}
          </p>
        </div>
        <div className="pu-obs-table-tools">
          {pinnedModel && (
            <button
              type="button"
              className="pier-usage-btn pu-obs-pin-chip"
              onClick={onClearModelPin}
              data-testid="obs-clear-model-pin"
            >
              <span>{pinnedModel}</span>
              <span aria-hidden="true">×</span>
            </button>
          )}
          <input
            type="search"
            className="pu-obs-search"
            value={modelSearch}
            onChange={(e) => onModelSearchChange(e.target.value)}
            placeholder={isEn ? 'Filter model or channel…' : '搜索模型或通道…'}
            aria-label={isEn ? 'Filter model or channel' : '搜索模型或通道'}
            data-testid="obs-channel-search"
          />
        </div>
      </div>

      {loading && !hasData ? (
        <div className="pier-usage-empty">{isEn ? 'Loading…' : '正在加载观测数据…'}</div>
      ) : rows.length === 0 ? (
        <div className="pier-usage-empty">
          {isEn
            ? 'No matching channel/model activity in the last 7 days.'
            : '近 7 天暂无匹配的通道/模型调用记录。'}
        </div>
      ) : (
        <>
          <div className="pier-usage-table-scroll pu-obs-desktop-only">
            <table className="pier-usage-table pu-obs-table" data-testid="obs-channel-table">
              <thead>
                <tr>
                  <th>{isEn ? 'Model' : '模型'}</th>
                  <th>{isEn ? 'Channel' : '通道'}</th>
                  <th>{isEn ? 'Runtime' : '运行时'}</th>
                  <th>{isEn ? 'Calls' : '调用'}</th>
                  <th>{isEn ? 'Cache Hit' : '缓存命中率'}</th>
                  <th>{isEn ? 'Uncached/Call' : '单次非缓存'}</th>
                  <th>{isEn ? 'Input/Call' : '单次总输入'}</th>
                  <th>{isEn ? 'Output/Call' : '单次输出'}</th>
                  <th>{isEn ? 'Status' : '状态'}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const rowKey = `${row.channelId}:${row.runtime}:${row.model}`;
                  const flagsTooltip = row.flags.map((f) => flagLabel(f, isEn)).join(' · ');
                  return (
                    <tr
                      key={rowKey}
                      className={pinnedModel === row.model ? 'pu-obs-row-pinned' : undefined}
                      data-testid="obs-channel-row"
                    >
                      <td>
                        <button
                          type="button"
                          className="pu-obs-model-btn"
                          onClick={() => onToggleModelPin(row.model)}
                          title={
                            isEn ? 'Compare channels for this model' : '点击筛选同模型跨通道对比'
                          }
                        >
                          {row.model}
                        </button>
                      </td>
                      <td className="pu-obs-left-cell">
                        <span className="pu-obs-ch-name">{row.channelLabel}</span>
                        <span className="pu-obs-ch-kind">
                          {formatChannelKindTag(row.channelKind, locale)}
                        </span>
                      </td>
                      <td className="pu-obs-left-cell mono">{row.runtime}</td>
                      <td className="mono">{formatExactNumber(row.calls)}</td>
                      <td className="mono">
                        <span>{formatRate(row.cacheHitRate)}</span>
                        {row.deltaPp !== null && (
                          <span
                            className={`pu-obs-delta${hitDeltaTone(row.deltaPp) ? ` is-${hitDeltaTone(row.deltaPp)}` : ''}`}
                          >
                            {formatDeltaPp(row.deltaPp)}
                          </span>
                        )}
                      </td>
                      <td className="mono">{formatTokens(row.avgUncachedInputPerCall)}</td>
                      <td className="mono">{formatTokens(row.avgInputPerCall)}</td>
                      <td className="mono">{formatTokens(row.avgOutputPerCall)}</td>
                      <td>
                        <span className={statusPillClass(row.status)} title={flagsTooltip}>
                          {statusLabel(row.status, isEn)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="pu-obs-mobile-cards" data-testid="obs-channel-mobile-cards">
            {rows.map((row) => {
              const rowKey = `${row.channelId}:${row.runtime}:${row.model}`;
              return (
                <article key={rowKey} className="pu-obs-mobile-card" data-testid="obs-mobile-card">
                  <div className="pu-obs-mobile-card-head">
                    <button
                      type="button"
                      className="pu-obs-model-btn"
                      onClick={() => onToggleModelPin(row.model)}
                    >
                      {row.model}
                    </button>
                    <span className={statusPillClass(row.status)}>
                      {statusLabel(row.status, isEn)}
                    </span>
                  </div>
                  <div className="pu-obs-mobile-card-meta">
                    <span>{row.channelLabel}</span>
                    <span>·</span>
                    <span>{formatChannelKindTag(row.channelKind, locale)}</span>
                    <span>·</span>
                    <span className="mono">{row.runtime}</span>
                  </div>
                  <div className="pu-obs-mobile-metrics">
                    <div>
                      <span className="pu-obs-m-label">{isEn ? 'Hit %' : '命中率'}</span>
                      <strong className="mono">
                        {formatRate(row.cacheHitRate)}
                        {row.deltaPp !== null ? ` (${formatDeltaPp(row.deltaPp)})` : ''}
                      </strong>
                    </div>
                    <div>
                      <span className="pu-obs-m-label">{isEn ? 'Calls' : '调用'}</span>
                      <strong className="mono">{formatExactNumber(row.calls)}</strong>
                    </div>
                    <div>
                      <span className="pu-obs-m-label">{isEn ? 'Uncached' : '非缓存/次'}</span>
                      <strong className="mono">{formatTokens(row.avgUncachedInputPerCall)}</strong>
                    </div>
                    <div>
                      <span className="pu-obs-m-label">{isEn ? 'Input' : '总输入/次'}</span>
                      <strong className="mono">{formatTokens(row.avgInputPerCall)}</strong>
                    </div>
                  </div>
                  {row.flags.length > 0 && (
                    <div className="pu-obs-mobile-flags">
                      {row.flags.map((f) => flagLabel(f, isEn)).join(' · ')}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
