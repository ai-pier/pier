import { useState } from 'react';
import type { SuccessionProposal } from '../model.ts';
import type { SettingsPanelProps } from './SettingsPanel.tsx';
import { degradedNote, historyStatus, historyTime, triggerText } from './history.ts';

export function HistorySection({
  host,
  isEn,
  history,
}: SettingsPanelProps & { history: SuccessionProposal[] }) {
  const [expanded, setExpanded] = useState(false);
  const remaining = history.length - 5;
  return (
    <section className="psuc-card" data-testid="succession-history">
      <div className="psuc-head">
        <div className="psuc-copy">
          <h4>{isEn ? 'Recent handovers' : '最近换班记录'}</h4>
          <p className="psuc-muted">
            {isEn
              ? 'Review each result, see what triggered it or open the successor.'
              : '记录近期主控交接结果与触发原因，点击可直达接班主控。'}
          </p>
        </div>
        <span className="psuc-badge psuc-neutral">
          {isEn ? `${history.length} total` : `共 ${history.length} 条`}
        </span>
      </div>
      {!history.length && (
        <div className="psuc-muted">{isEn ? 'No handovers yet.' : '暂无换班记录。'}</div>
      )}
      {(expanded ? history : history.slice(0, 5)).map((item) => {
        const receipt = item.verificationReceipt;
        const degraded = (item.distillStatus ?? receipt?.distillStatus) === 'degraded';
        const { text, warning } = historyStatus(item, isEn);
        const badge = warning
          ? 'psuc-badge-warning'
          : item.status === 'completed'
            ? 'psuc-badge-success'
            : 'psuc-neutral';
        const at = item.completedAt ?? item.updatedAt;
        const target = item.toSessionId;
        return (
          <div key={item.id} className="psuc-box psuc-record" data-testid="succession-history-item">
            <div className="psuc-head">
              <div className="psuc-actions">
                <strong>{item.groupTitle || item.groupId}</strong>
                <time dateTime={at} className="psuc-muted">
                  {historyTime(at, isEn)}
                </time>
              </div>
              <div className="psuc-actions">
                {degraded && (
                  <span className="psuc-badge psuc-badge-warning">
                    {isEn ? 'Summary fallback' : '摘要兜底'}
                  </span>
                )}
                <span className={`psuc-badge ${badge}`}>{text}</span>
              </div>
            </div>
            <div className="psuc-head psuc-muted">
              <span>
                {isEn ? 'Trigger · ' : '触发 · '}
                {triggerText(item, isEn)}
              </span>
              {target && (
                <button
                  type="button"
                  className="psuc-link-btn"
                  onClick={() => host.selectSession(target)}
                >
                  {isEn ? 'Open successor' : '查看接班主控'}
                </button>
              )}
            </div>
            {degraded && (
              <div className="psuc-note">
                {degradedNote(
                  item.degradedReason ?? receipt?.degradedReason,
                  isEn,
                  item.fallbackSummaryUsed,
                )}
              </div>
            )}
          </div>
        );
      })}
      {remaining > 0 && (
        <button
          type="button"
          className="psuc-btn psuc-btn-ghost psuc-more"
          aria-expanded={expanded}
          data-testid="succession-history-toggle"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? isEn
              ? 'Show latest 5'
              : '收起至最近 5 条'
            : isEn
              ? `View earlier handovers (${remaining} more)`
              : `查看更早记录（还有 ${remaining} 条）`}
        </button>
      )}
    </section>
  );
}
