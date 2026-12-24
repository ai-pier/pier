import type {
  SessionHealthLevel,
  SessionHealthStorageKind,
  SessionHealthSummary,
} from '../model.ts';
import {
  formatBytes,
  formatExactNumber,
  formatPercent,
  formatTokens,
  type UsageLocale,
} from './format.ts';

export interface SessionHealthCardProps {
  health: SessionHealthSummary;
  locale?: UsageLocale;
}

function levelBadgeText(level: SessionHealthLevel, isEn: boolean): string {
  switch (level) {
    case 'healthy':
      return isEn ? 'Light & healthy' : '状态轻盈';
    case 'warn':
      return isEn ? 'Rotate after wrap-up' : '收口后适合换代';
    case 'retire':
      return isEn ? 'Handover recommended' : '建议换代接棒';
  }
}

function levelAdviceText(level: SessionHealthLevel, isEn: boolean): string {
  switch (level) {
    case 'healthy':
      return isEn
        ? 'Context and log size are light — low cold-start cost and steady recall.'
        : '当前上下文与体积轻盈，继续对话成本低、注意力稳定。';
    case 'warn':
      return isEn
        ? 'Context or lifecycle is getting heavy — good time to rotate to a fresh session after wrapping up.'
        : '上下文或轮次开始偏重，当前任务收口后适合换新会话接力。';
    case 'retire':
      return isEn
        ? 'Consider starting a fresh session or handing over to a new coordinator to cut cold-start cost and prevent drift.'
        : '建议新开会话或换新主控接棒以节省冷启成本并防退化。';
  }
}

function storageKindLabel(kind: SessionHealthStorageKind, isEn: boolean): string {
  switch (kind) {
    case 'jsonl':
      return 'JSONL';
    case 'sqlite':
      return 'SQLite';
    case 'unknown':
      return isEn ? 'Not measured' : '未测体积';
  }
}

function formatLifecycleValue(
  humanTurns: number | undefined,
  callCount: number | undefined,
  isEn: boolean,
): { primary: string; sub: string } {
  if (humanTurns !== undefined && callCount !== undefined) {
    return {
      primary: isEn
        ? `${formatExactNumber(humanTurns)} turns`
        : `${formatExactNumber(humanTurns)} 轮`,
      sub: isEn
        ? `${formatExactNumber(callCount)} model calls`
        : `${formatExactNumber(callCount)} 次调用`,
    };
  }
  if (callCount !== undefined) {
    return {
      primary: isEn
        ? `${formatExactNumber(callCount)} calls`
        : `${formatExactNumber(callCount)} 次`,
      sub: isEn ? 'Cumulative model calls' : '累计模型调用',
    };
  }
  if (humanTurns !== undefined) {
    return {
      primary: isEn
        ? `${formatExactNumber(humanTurns)} turns`
        : `${formatExactNumber(humanTurns)} 轮`,
      sub: isEn ? 'Cumulative human turns' : '累计对话轮次',
    };
  }
  return {
    primary: '—',
    sub: isEn ? 'No activity yet' : '暂无记录',
  };
}

export function SessionHealthCard({ health, locale = 'zh' }: SessionHealthCardProps) {
  const isEn = locale === 'en';
  const { activeContext, compaction, disk, lifecycle } = health.dimensions;
  const ctxPercent = Math.min(100, Math.max(0, Math.round(activeContext.ratio * 100)));
  const lifecycleText = formatLifecycleValue(lifecycle.humanTurns, lifecycle.callCount, isEn);

  return (
    <section
      className={`pier-usage-sp-section pier-usage-health-card is-${health.level}`}
      data-testid="usage-session-health-card"
      data-health-level={health.level}
      aria-label={isEn ? 'Session Health' : '会话健康度'}
    >
      <div className="pier-usage-health-head">
        <h4 className="pier-usage-sp-section-title">{isEn ? 'Session Health' : '会话健康度'}</h4>
        <span
          className={`pier-usage-health-pill is-${health.level}`}
          data-testid="usage-health-level-pill"
        >
          <span className={`pier-usage-health-dot is-${health.level}`} aria-hidden="true" />
          <span>{levelBadgeText(health.level, isEn)}</span>
        </span>
      </div>

      <p className="pier-usage-health-advice" data-testid="usage-health-advice">
        {levelAdviceText(health.level, isEn)}
      </p>

      <div className="pier-usage-health-grid">
        <div
          className="pier-usage-health-dim"
          data-testid="usage-health-dim-activeContext"
          data-dim-level={activeContext.level}
        >
          <div className="pier-usage-health-dim-head">
            <span className="pier-usage-health-dim-label">
              {isEn ? 'Active Context' : '活跃上下文'}
            </span>
            <span
              className={`pier-usage-health-dot is-${activeContext.level}`}
              aria-hidden="true"
            />
          </div>
          <div className="pier-usage-health-dim-val">
            <span>{formatTokens(activeContext.tokens)}</span>
            <span className="pier-usage-health-dim-ratio">
              {formatPercent(activeContext.ratio)}
            </span>
          </div>
          <div className="pier-usage-health-meter" aria-hidden="true">
            <span
              className={`pier-usage-health-meter-fill is-${activeContext.level}`}
              style={{ width: `${ctxPercent}%` }}
            />
          </div>
          <span className="pier-usage-health-dim-sub">
            {isEn
              ? `Window ${formatTokens(activeContext.contextWindow)}`
              : `窗口 ${formatTokens(activeContext.contextWindow)}`}
          </span>
        </div>

        <div
          className="pier-usage-health-dim"
          data-testid="usage-health-dim-compaction"
          data-dim-level={compaction.level}
        >
          <div className="pier-usage-health-dim-head">
            <span className="pier-usage-health-dim-label">
              {isEn ? 'Compaction' : '压缩与基线'}
            </span>
            <span className={`pier-usage-health-dot is-${compaction.level}`} aria-hidden="true" />
          </div>
          <div className="pier-usage-health-dim-val">
            <span>{isEn ? `${compaction.count}×` : `${compaction.count} 次`}</span>
          </div>
          <span className="pier-usage-health-dim-sub">
            {compaction.postCompactFloorTokens !== undefined
              ? isEn
                ? `Floor ${formatTokens(compaction.postCompactFloorTokens)}`
                : `压后基线 ${formatTokens(compaction.postCompactFloorTokens)}`
              : isEn
                ? 'No compaction yet'
                : '尚未触发压缩'}
          </span>
        </div>

        <div
          className="pier-usage-health-dim"
          data-testid="usage-health-dim-disk"
          data-dim-level={disk.level}
        >
          <div className="pier-usage-health-dim-head">
            <span className="pier-usage-health-dim-label">{isEn ? 'Disk Size' : '原生体积'}</span>
            <span className={`pier-usage-health-dot is-${disk.level}`} aria-hidden="true" />
          </div>
          <div className="pier-usage-health-dim-val">
            <span>{disk.bytes > 0 ? formatBytes(disk.bytes) : '—'}</span>
          </div>
          <span className="pier-usage-health-dim-sub">
            {storageKindLabel(disk.storageKind, isEn)}
          </span>
        </div>

        <div
          className="pier-usage-health-dim"
          data-testid="usage-health-dim-lifecycle"
          data-dim-level={lifecycle.level}
        >
          <div className="pier-usage-health-dim-head">
            <span className="pier-usage-health-dim-label">
              {isEn ? 'Lifecycle' : '调用 / 轮次'}
            </span>
            <span className={`pier-usage-health-dot is-${lifecycle.level}`} aria-hidden="true" />
          </div>
          <div className="pier-usage-health-dim-val">
            <span>{lifecycleText.primary}</span>
          </div>
          <span className="pier-usage-health-dim-sub">{lifecycleText.sub}</span>
        </div>
      </div>

      {health.reasons.length > 0 && (
        <ul className="pier-usage-health-reasons" data-testid="usage-health-reasons">
          {health.reasons.map((reason) => (
            <li key={reason.code} className="pier-usage-health-reason">
              <span className={`pier-usage-health-dot is-${reason.level}`} aria-hidden="true" />
              <span>{isEn ? reason.labelEn : reason.labelZh}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
