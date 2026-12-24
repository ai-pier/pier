import { useEffect, useState } from 'react';
import type { WorldSkin, WorldSnapshot } from '../model.ts';
import { renderDailyReportPoster } from './report-poster.ts';
import { getSkinCopy } from './themes.ts';

interface WorldReportModalProps {
  snapshot: WorldSnapshot;
  skin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  isDemo: boolean;
  sourceCanvas: HTMLCanvasElement | null;
  onClose(): void;
}

export function WorldReportModal({
  snapshot,
  skin,
  theme,
  isEn,
  isDemo,
  sourceCanvas,
  onClose,
}: WorldReportModalProps) {
  const [posterUrl, setPosterUrl] = useState<string>('');
  const [tab, setTab] = useState<'poster' | 'achievements'>('poster');
  const copy = getSkinCopy(skin, isEn);

  useEffect(() => {
    const url = renderDailyReportPoster({
      snapshot,
      skin,
      theme,
      isEn,
      isDemo,
      sourceCanvas,
    });
    setPosterUrl(url);
  }, [snapshot, skin, theme, isEn, isDemo, sourceCanvas]);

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
        ) : (
          <div className="pw-achieve-grid">
            {snapshot.achievements.map((item) => {
              const title =
                skin === 'cyber'
                  ? isEn
                    ? item.cyberTitleEn
                    : item.cyberTitleZh
                  : isEn
                    ? item.farmTitleEn
                    : item.farmTitleZh;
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
