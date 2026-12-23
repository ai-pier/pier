import { useState, type RefObject } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type {
  LiveMatterSpec,
  LiveMentionPeek,
  LiveSimMessage,
  MatterKey,
  OnboardingStage,
} from './live-workbench-data.ts';
import { transformRetroBubble } from './showcase/retro-wall-source.ts';
import { RetroPinIcon } from './showcase/ShowcaseRetroWallPanel.tsx';

export interface LiveWorkbenchFeedProps {
  readonly locale: UiLocale;
  readonly isEn: boolean;
  readonly onboardingStage: OnboardingStage;
  readonly activeMatterId: MatterKey;
  readonly messages: readonly LiveSimMessage[];
  readonly pdfArtifact: LiveMatterSpec['pdfArtifact'];
  readonly pdfPreviewOpen: boolean;
  readonly onTogglePdfPreview: () => void;
  readonly onClosePdfPreview: () => void;
  readonly onSwitchMobilePreview: () => void;
  readonly retroPluginActive?: boolean;
  readonly savedRetroIds?: ReadonlySet<string>;
  readonly onSaveRetroMessage?: (msg: LiveSimMessage) => void;
  readonly onRemoveRetroItem?: (retroId: string) => void;
  readonly feedRef: RefObject<HTMLDivElement | null>;
}

function MessageBodyWithMention({
  text,
  mentionPeek,
  locale,
  isEn,
}: {
  readonly text: string;
  readonly mentionPeek?: LiveMentionPeek;
  readonly locale: UiLocale;
  readonly isEn: boolean;
}) {
  const [peekOpen, setPeekOpen] = useState(false);
  if (!mentionPeek) return <p className="lw-msg-text">{text}</p>;
  const token = mentionPeek.token[locale];
  const idx = text.indexOf(token);
  const before = idx >= 0 ? text.slice(0, idx) : '';
  const after = idx >= 0 ? text.slice(idx + token.length) : text;
  return (
    <div className="lw-mention-block">
      <p className="lw-msg-text">
        {before}
        <button
          type="button"
          className="lw-mention-chip"
          data-testid="lw-mention-chip"
          aria-expanded={peekOpen}
          onClick={() => setPeekOpen((v) => !v)}
        >
          {token}
        </button>
        {after}
      </p>
      {peekOpen && (
        <div className="lw-mention-peek" data-testid="lw-mention-peek">
          <div className="lw-mention-peek-head">
            <strong>{mentionPeek.sessionTitle[locale]}</strong>
            <span>{mentionPeek.device[locale]}</span>
          </div>
          <p>{mentionPeek.digest[locale]}</p>
          <small>
            {isEn
              ? 'Read live via @session — zero copy-paste'
              : '通过 @session 跨机直读，零复制粘贴'}
          </small>
        </div>
      )}
    </div>
  );
}

export function LiveWorkbenchFeed({
  locale,
  isEn,
  onboardingStage,
  activeMatterId,
  messages,
  pdfArtifact,
  pdfPreviewOpen,
  onTogglePdfPreview,
  onClosePdfPreview,
  onSwitchMobilePreview,
  retroPluginActive = false,
  savedRetroIds,
  onSaveRetroMessage,
  onRemoveRetroItem,
  feedRef,
}: LiveWorkbenchFeedProps) {
  const isMatterBEmpty = onboardingStage >= 3 && activeMatterId === 'matter_b';

  return (
    <div className="lw-feed" ref={feedRef} data-testid="lw-feed">
      {messages.length === 0 ? (
        <div className="lw-empty-whisper" data-testid="lw-empty-whisper">
          <div className="lw-empty-whisper-row">
            <span className="lw-whisper-dot" aria-hidden="true" />
            <p>
              {isMatterBEmpty
                ? isEn
                  ? 'Switched to Q1 Competitor Research — notice Shared Memory on the left is 100% isolated from Matter 1. Click "Send ↵" to try:'
                  : '已新建并切到「Q1 竞品调研与推广」——看左下角，专属记忆已瞬间切换，和研发规矩彻底隔离。点「发送 ↵」试试：'
                : isEn
                  ? 'Just like Codex in your terminal — zero setup or new concepts. Click "Send ↵" below to ask an everyday question:'
                  : '和平常在终端用 Codex 完全一样，没有陌生概念。直接点下方「发送 ↵」，从一句日常排查开始：'}
            </p>
          </div>
          <div className="lw-empty-whisper-steps">
            {isMatterBEmpty ? (
              <>
                <span>{isEn ? 'Isolated Memory' : '独立记忆零串味'}</span>
                <span>{isEn ? 'Parallel Research & Draft' : '并行查资料与写稿'}</span>
                <span>{isEn ? 'Direct q1-brief.pdf' : '直出 q1-brief.pdf 预览'}</span>
              </>
            ) : (
              <>
                <span>{isEn ? '0 prompt injection' : '独立会话 0 注入'}</span>
                <span>{isEn ? 'Native ~/.codex sync' : '直连原生 ~/.codex'}</span>
                <span>{isEn ? 'Continue in CLI anytime' : '随时回原终端接着聊'}</span>
              </>
            )}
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
              (() => {
                const isAssistantLike = msg.role === 'assistant' || msg.role === 'coordinator';
                const retroTransformed =
                  retroPluginActive && isAssistantLike
                    ? transformRetroBubble(msg.text[locale], locale)
                    : null;
                const retroPills = retroTransformed?.pills ?? [];
                const retroId = `retro-${msg.id}`;
                const isRetroSaved = Boolean(savedRetroIds?.has(retroId));

                return (
                  <div
                    className={'lw-bubble' + (retroPills.length > 0 ? ' is-retro-transformed' : '')}
                  >
                    <div className="lw-bubble-head">
                      <span className="lw-role-label">
                        {msg.senderLabel
                          ? msg.senderLabel[locale]
                          : msg.role === 'user'
                            ? isEn
                              ? 'You'
                              : '你'
                            : isEn
                              ? 'Lead'
                              : '主控'}
                      </span>
                      {msg.badges?.map((badge) => (
                        <span key={badge.en} className={`lw-pill is-${badge.tone ?? 'info'}`}>
                          {badge[locale]}
                        </span>
                      ))}
                      {retroPills.length > 0 && (
                        <span
                          className="rw-bubble-capsules"
                          data-testid={`lw-retro-pills-${msg.id}`}
                        >
                          {retroPills.map((pill) => (
                            <span
                              key={pill.label}
                              className={`rw-tag-pill is-${pill.tone ?? 'accent'}`}
                              title={pill.title}
                            >
                              {pill.label}
                            </span>
                          ))}
                        </span>
                      )}
                    </div>

                    {msg.verifyBanner && (
                      <div className="lw-verify-banner" data-testid="lw-verify-banner">
                        {msg.verifyBanner[locale]}
                      </div>
                    )}

                    <MessageBodyWithMention
                      text={msg.text[locale]}
                      mentionPeek={msg.mentionPeek}
                      locale={locale}
                      isEn={isEn}
                    />

                    {msg.dispatchChips && (
                      <div className="lw-dispatch-row">
                        {msg.dispatchChips.map((chip) => (
                          <span key={chip.id} className={`lw-dispatch-chip is-${chip.status}`}>
                            <span
                              className={`lw-status-dot is-${chip.status}`}
                              aria-hidden="true"
                            />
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
                              <th>{isEn ? 'Result' : '结果'}</th>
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

                    {msg.mobileHint && (
                      <div className="lw-mobile-hint-row">
                        <button
                          type="button"
                          className="lw-mobile-hint-btn"
                          data-testid="lw-try-mobile-hint"
                          onClick={onSwitchMobilePreview}
                        >
                          <span>{msg.mobileHint[locale]}</span>
                        </button>
                      </div>
                    )}

                    {msg.reassureStrip && (
                      <div className="lw-reassure-bar" data-testid="lw-stage1-reassure">
                        {msg.reassureStrip[locale]}
                      </div>
                    )}

                    {retroPluginActive && isAssistantLike && (
                      <div className="rw-msg-action-row" data-testid={`lw-retro-actions-${msg.id}`}>
                        <button
                          type="button"
                          className={'rw-pin-btn' + (isRetroSaved ? ' is-saved' : '')}
                          data-testid={`lw-retro-pin-${msg.id}`}
                          onClick={() => onSaveRetroMessage?.(msg)}
                        >
                          {isRetroSaved ? (
                            <Icon name="check" size={11} />
                          ) : (
                            <RetroPinIcon size={11} />
                          )}
                          <span>
                            {isRetroSaved
                              ? isEn
                                ? 'Saved to Retro Wall'
                                : '已收进复盘墙'
                              : isEn
                                ? 'Save to Retro Wall'
                                : '收进复盘墙'}
                          </span>
                        </button>
                        {isRetroSaved && (
                          <button
                            type="button"
                            className="rw-undo-btn"
                            data-testid={`lw-retro-undo-${msg.id}`}
                            onClick={() => onRemoveRetroItem?.(retroId)}
                          >
                            {isEn ? 'Undo' : '撤销'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()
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
