import { useEffect, useState } from 'react';
import { isMeaningfulDeliverySummary } from '../inspector-helpers.ts';
import { getAchievementTitle, type WorldSkin, type WorldSnapshot } from '../model.ts';
import { formatCompactTokens } from '../world-capability-types.ts';
import { renderDailyReportPoster } from './report-poster.ts';
import { getSkinCopy } from './themes.ts';

interface WorldReportModalProps {
  snapshot: WorldSnapshot;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  sourceCanvas: HTMLCanvasElement | null;
  onClose(): void;
}

export function WorldReportModal({
  snapshot,
  skin,
  theme,
  isEn,
  sourceCanvas,
  onClose,
}: WorldReportModalProps) {
  const [posterUrl, setPosterUrl] = useState<string>('');
  const [tab, setTab] = useState<'poster' | 'digest' | 'achievements'>('poster');
  const [copiedDigest, setCopiedDigest] = useState(false);
  const copy = getSkinCopy(skin, isEn);

  const realDeliveries = snapshot.recentDeliveries.filter((d) =>
    isMeaningfulDeliverySummary(d.summary),
  );
  const digestRows =
    realDeliveries.length > 0
      ? realDeliveries.slice(0, 8)
      : snapshot.buildings
          .filter((b) => b.kind !== 'overflow' && (b.completedTurns > 0 || b.activeCount > 0))
          .slice(0, 6)
          .map((b) => ({
            id: `b-${b.id}`,
            buildingKey: b.groupKey,
            buildingTitle: b.title,
            workerTitle: b.leadWorker?.title ?? b.title,
            kind: 'turn_completed' as const,
            summary: isEn
              ? `Lv.${b.level} · ${b.completedTurns} deliveries · ${b.activeCount}/${b.totalSessions} active`
              : `Lv.${b.level} · 累计 ${b.completedTurns} 次交付 · ${b.activeCount}/${b.totalSessions} 活跃`,
            at: b.updatedAt,
          }));

  const usageToday = snapshot.capabilityData?.usage.today;
  const usage7d = snapshot.capabilityData?.usage.trailing7dTokens;

  const handleCopyDigest = async () => {
    const lines = [
      `## ${copy.reportTitle} (${snapshot.today.dayKey})`,
      isEn
        ? `- Today: ${snapshot.today.completedTurns} turns · ${snapshot.today.resolvedApprovals} approvals · +${snapshot.today.xpEarned} XP · Peak ${snapshot.today.peakWorkers} workers`
        : `- 今日汇总：完成 ${snapshot.today.completedTurns} 回合 · 拍板 ${snapshot.today.resolvedApprovals} 次 · +${snapshot.today.xpEarned} XP · 最高并发 ${snapshot.today.peakWorkers} 人`,
      ...(usageToday
        ? [
            isEn
              ? `- Token Economy: ${formatCompactTokens(usageToday.totalTokens)} today${usage7d !== undefined ? ` · ${formatCompactTokens(usage7d)} (7d)` : ''}`
              : `- 算力产值：今日 ${formatCompactTokens(usageToday.totalTokens)} Tokens${usage7d !== undefined ? ` · 近7日 ${formatCompactTokens(usage7d)}` : ''}`,
          ]
        : []),
      ...digestRows.map((row) => `- **${row.buildingTitle}** (${row.workerTitle}): ${row.summary}`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedDigest(true);
      window.setTimeout(() => setCopiedDigest(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted HTTP origins
    }
  };

  useEffect(() => {
    const url = renderDailyReportPoster({
      snapshot,
      skin,
      theme,
      isEn,
      sourceCanvas,
    });
    setPosterUrl(url);
  }, [snapshot, skin, theme, isEn, sourceCanvas]);

  const unlockedCount = snapshot.achievements.filter((a) => a.unlocked).length;

  const handleDownload = () => {
    if (!posterUrl) return;
    const link = document.createElement('a');
    link.href = posterUrl;
    link.download = `pier-world-${skin}-${snapshot.today.dayKey}.png`;
    link.click();
  };

  return (
    <div
      className="pw-modal-backdrop"
      role="dialog"
      aria-modal="true"
      data-testid="world-report-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="pw-modal">
        <div className="pw-modal-head">
          <div>
            <h3 className="pw-modal-title">{copy.reportTitle}</h3>
            <p className="pw-modal-sub">
              {snapshot.today.dayKey} · {unlockedCount}/{snapshot.achievements.length}{' '}
              {isEn ? 'Achievements' : '项成就已解锁'}
            </p>
          </div>
          <div className="pw-modal-tabs">
            <button
              type="button"
              className="pw-seg-btn"
              data-active={tab === 'poster' ? 'true' : undefined}
              onClick={() => setTab('poster')}
            >
              {isEn ? 'Poster' : '今日战报'}
            </button>
            <button
              type="button"
              className="pw-seg-btn"
              data-testid="world-report-tab-digest"
              data-active={tab === 'digest' ? 'true' : undefined}
              onClick={() => setTab('digest')}
            >
              {isEn ? 'Digest' : '交付简报'}
            </button>
            <button
              type="button"
              className="pw-seg-btn"
              data-active={tab === 'achievements' ? 'true' : undefined}
              onClick={() => setTab('achievements')}
            >
              {isEn ? 'Badges' : '成就图鉴'} ({unlockedCount})
            </button>
            <button
              type="button"
              className="pw-icon-btn"
              onClick={onClose}
              aria-label={isEn ? 'Close modal' : '关闭弹窗'}
            >
              ×
            </button>
          </div>
        </div>

        {tab === 'poster' ? (
          <div className="pw-poster-body">
            {posterUrl ? (
              <img
                src={posterUrl}
                alt={copy.reportTitle}
                className="pw-poster-preview"
                data-testid="world-poster-image"
              />
            ) : (
              <div className="pw-empty-note">
                {isEn ? 'Rendering poster…' : '正在生成像素战报…'}
              </div>
            )}
            <div className="pw-poster-actions">
              <span className="pw-poster-hint">
                {isEn
                  ? '1200×750 crisp PNG · ready to share in chat or docs'
                  : '1200×750 高清像素海报 · 可直接下载分享'}
              </span>
              <button
                type="button"
                className="pw-primary-btn"
                data-testid="world-download-poster"
                onClick={handleDownload}
                disabled={!posterUrl}
              >
                {isEn ? 'Download PNG' : '下载战报图片'}
              </button>
            </div>
          </div>
        ) : tab === 'digest' ? (
          <div className="pw-digest-modal-body" data-testid="world-report-digest-body">
            <div className="pw-poster-actions">
              <span className="pw-poster-hint">
                {isEn
                  ? 'Real per-matter deliveries aggregated with zero extra model tokens.'
                  : '基于真实事项回合与审批回执自动汇总（0 额外 Token 消耗）。'}
              </span>
              <button
                type="button"
                className="pw-primary-btn"
                data-testid="world-copy-digest"
                onClick={() => void handleCopyDigest()}
              >
                {copiedDigest
                  ? isEn
                    ? '✓ Copied Markdown'
                    : '✓ 已复制复盘简报'
                  : isEn
                    ? 'Copy Markdown Digest'
                    : '复制复盘简报'}
              </button>
            </div>
            {digestRows.length === 0 ? (
              <div className="pw-empty-note">
                {isEn
                  ? 'No completed deliveries recorded yet today.'
                  : '今日暂无已记录的真实交付条目。'}
              </div>
            ) : (
              digestRows.map((row) => (
                <div key={row.id} className="pw-digest-card">
                  <div className="pw-digest-card-head">
                    <strong>{row.buildingTitle}</strong>
                    <span className="pw-digest-card-meta">
                      {row.kind === 'approval_resolved'
                        ? isEn
                          ? 'Approval'
                          : '拍板放行'
                        : isEn
                          ? 'Delivered'
                          : '回合交付'}
                    </span>
                  </div>
                  <div className="pw-digest-card-sub">
                    {row.workerTitle} · {row.summary}
                  </div>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="pw-achieve-grid">
            {snapshot.achievements.map((item) => {
              const title = getAchievementTitle(item, skin, isEn);
              return (
                <div
                  key={item.id}
                  className="pw-achieve-card"
                  data-unlocked={item.unlocked ? 'true' : 'false'}
                >
                  <div className="pw-achieve-top">
                    <span className="pw-achieve-star">{item.unlocked ? '★' : '☆'}</span>
                    <strong className="pw-achieve-name">{title}</strong>
                    <span className="pw-achieve-xp">+{item.xpReward} XP</span>
                  </div>
                  <p className="pw-achieve-desc">{isEn ? item.descEn : item.descZh}</p>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
