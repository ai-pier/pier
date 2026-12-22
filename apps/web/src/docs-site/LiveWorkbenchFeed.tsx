import type { RefObject } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { LiveMatterSpec, LiveSimMessage } from './live-workbench-data.ts';

export interface LiveWorkbenchFeedProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly messages: readonly LiveSimMessage[];
  readonly pdfArtifact: LiveMatterSpec['pdfArtifact'];
  readonly pdfPreviewOpen: boolean;
  readonly onTogglePdfPreview: () => void;
  readonly onClosePdfPreview: () => void;
  readonly feedRef: RefObject<HTMLDivElement | null>;
}

export function LiveWorkbenchFeed({
  locale,
  isEn,
  messages,
  pdfArtifact,
  pdfPreviewOpen,
  onTogglePdfPreview,
  onClosePdfPreview,
  feedRef,
}: LiveWorkbenchFeedProps) {
  return (
    <div className="lw-feed" ref={feedRef} data-testid="lw-feed">
      {messages.length === 0 ? (
        <div className="lw-empty-whisper" data-testid="lw-empty-whisper">
          <div className="lw-empty-whisper-row">
            <span className="lw-whisper-dot" aria-hidden="true" />
            <p>
              {isEn
                ? 'Ready · Click "Send ↵" below to run this live Matter workbench in 3 clicks.'
                : '已就绪 · 点击下方「发送 ↵」，3 步亲手体验真 AI Pier 事项活工作台：'}
            </p>
          </div>
          <div className="lw-empty-whisper-steps">
            <span>
              {isEn
                ? '1. Send 1 prompt → parallel fan-out & auto-relay'
                : '① 发 1 句 → 3 线并发与自动接力'}
            </span>
            <span>
              {isEn
                ? '2. Steer anytime → writes live Shared Memory'
                : '② 随时插话改规矩 → 实时写入共享记忆'}
            </span>
            <span>
              {isEn ? '3. Next run visibly obeys your new rule' : '③ 下一轮派发真的按新记忆执行'}
            </span>
          </div>
        </div>
      ) : (
        messages.map((msg) => (
          <div key={msg.id} className={`lw-msg is-${msg.role}`} data-testid={`lw-msg-${msg.id}`}>
            {msg.role === 'event' ? (
              <div className="lw-event-strip">
                <Icon name="activity" size={12} />
                <span>{msg.text[locale]}</span>
              </div>
            ) : msg.role === 'inbound' ? (
              <div className="lw-inbound-card" data-testid="lw-inbound-bubble">
                <div className="lw-inbound-top">
                  <span className="lw-inbound-meta">
                    <Icon name="bell" size={12} />
                    <span>{msg.inboundMeta?.[locale]}</span>
                  </span>
                  {msg.inboundAckText && (
                    <span
                      className={`lw-ack-badge is-${msg.inboundAckState ?? 'attached'}`}
                      data-testid="lw-inbound-ack-badge"
                      data-ack-state={msg.inboundAckState ?? 'attached'}
                    >
                      {msg.inboundAckText[locale]}
                    </span>
                  )}
                </div>
                <p className="lw-msg-text">{msg.text[locale]}</p>
              </div>
            ) : (
              <div className="lw-bubble">
                <div className="lw-bubble-head">
                  <span className="lw-role-label">
                    {msg.role === 'user' ? (isEn ? 'You' : '你') : isEn ? 'Coordinator' : '主控'}
                  </span>
                  {msg.badges?.map((badge) => (
                    <span key={badge.en} className={`lw-pill is-${badge.tone ?? 'info'}`}>
                      {badge[locale]}
                    </span>
                  ))}
                </div>

                {msg.verifyBanner && (
                  <div className="lw-verify-banner" data-testid="lw-verify-banner">
                    {msg.verifyBanner[locale]}
                  </div>
                )}

                <p className="lw-msg-text">{msg.text[locale]}</p>

                {msg.dispatchChips && (
                  <div className="lw-dispatch-row">
                    {msg.dispatchChips.map((chip) => (
                      <span key={chip.id} className={`lw-dispatch-chip is-${chip.status}`}>
                        <span className={`lw-status-dot is-${chip.status}`} aria-hidden="true" />
                        <span>{chip.label[locale]}</span>
                        {chip.guardText && (
                          <strong className="lw-chip-guard">{chip.guardText[locale]}</strong>
                        )}
                      </span>
                    ))}
                  </div>
                )}

                {msg.verboseTable && (
                  <div className="lw-mini-table-wrap" data-testid="lw-round1-table">
                    <table className="lw-mini-table">
                      <thead>
                        <tr>
                          <th>{isEn ? 'Track' : '子线'}</th>
                          <th>{isEn ? 'Status' : '状态'}</th>
                          <th>{isEn ? 'Effort' : '思考档位'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {msg.verboseTable.map((row) => (
                          <tr key={row.track.en}>
                            <td>{row.track[locale]}</td>
                            <td>{row.status[locale]}</td>
                            <td>{row.effort[locale]}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {msg.bullets && (
                  <ul className="lw-bullet-list" data-testid="lw-round2-bullets">
                    {msg.bullets.map((b) => (
                      <li key={b.en}>{b[locale]}</li>
                    ))}
                  </ul>
                )}

                {msg.artifactLabel && (
                  <div className="lw-artifact-row">
                    <button
                      type="button"
                      className="lw-artifact-btn"
                      data-testid="lw-artifact-chip"
                      aria-expanded={pdfPreviewOpen}
                      onClick={onTogglePdfPreview}
                    >
                      <Icon name="eye" size={13} />
                      <code>{msg.artifactLabel}</code>
                      <span>
                        {pdfPreviewOpen
                          ? isEn
                            ? 'Hide preview'
                            : '收起预览'
                          : isEn
                            ? 'Click to preview'
                            : '点击预览'}
                      </span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ))
      )}

      {pdfPreviewOpen && (
        <div className="lw-pdf-preview" data-testid="lw-artifact-preview">
          <div className="lw-pdf-head">
            <strong>{pdfArtifact.title[locale]}</strong>
            <button
              type="button"
              className="lw-pdf-close"
              aria-label={isEn ? 'Close preview' : '关闭预览'}
              onClick={onClosePdfPreview}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
          <div className="lw-pdf-body">
            {pdfArtifact.sections.map((sec) => (
              <div key={sec.heading.en} className="lw-pdf-sec">
                <strong>{sec.heading[locale]}</strong>
                <p>{sec.body[locale]}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
