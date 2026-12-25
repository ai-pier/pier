import { useCallback, useEffect, useRef, useState } from 'react';
import type { Approval, Decision, Detail, Message } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type { WorldBuilding, WorldSkin, WorldWorker } from '../model.ts';
import { getAgentColor, getSkinCopy } from './themes.ts';

interface WorldSessionOverlayProps {
  client: PierSidePaneClient;
  building: WorldBuilding;
  worker: WorldWorker;
  skin: WorldSkin;
  isEn: boolean;
  onBack(): void;
  onClose(): void;
  onPopoutNative?(sessionId: string): void;
  onActionSettled(): void;
}

function summarizeMessageText(msg: Message): string {
  if (msg.text.trim()) return msg.text.trim();
  const pres = msg.presentation;
  if (!pres) return '';
  if (pres.kind === 'tool') return `[${pres.name}] ${pres.status}`;
  if (pres.kind === 'notice') return pres.title;
  if (pres.kind === 'card') return pres.card.summary;
  if (pres.kind === 'plan') {
    return (
      pres.steps?.map((s) => `${s.status === 'completed' ? '✓' : '·'} ${s.text}`).join('\n') ?? ''
    );
  }
  return '';
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function WorldSessionOverlay({
  client,
  building,
  worker,
  skin,
  isEn,
  onBack,
  onClose,
  onPopoutNative,
  onActionSettled,
}: WorldSessionOverlayProps) {
  const copy = getSkinCopy(skin, isEn);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [decidingKey, setDecidingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const loadSession = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const encoded = encodeURIComponent(worker.sessionId);
      const loaded = await client.request<Detail>(`/api/sessions/${encoded}?turns=10`);
      setDetail(loaded);
      setApprovals(loaded.approvals ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, worker.sessionId]);

  const handleInspectApprovals = useCallback(async () => {
    setError(null);
    try {
      const encoded = encodeURIComponent(worker.sessionId);
      const inspected = await client.request<Approval[]>(
        `/api/sessions/${encoded}/approvals/inspect`,
        { method: 'POST' },
      );
      setApprovals(inspected);
      if (inspected.length === 0) {
        setNotice(isEn ? 'No pending native approvals.' : '当前无待处理的原生审批项。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, worker.sessionId, isEn]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [detail?.messages.length, approvals.length]);

  const handleDecision = async (approval: Approval, decision: Decision) => {
    if (decidingKey) return;
    setDecidingKey(approval.key);
    setError(null);
    try {
      const encoded = encodeURIComponent(worker.sessionId);
      await client.request(`/api/sessions/${encoded}/approvals/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: approval.key, decision, requestId: makeUuid() }),
      });
      setApprovals((prev) => prev.filter((item) => item.key !== approval.key));
      setNotice(
        decision === 'decline'
          ? isEn
            ? 'Approval declined'
            : '已拒绝该审批请求'
          : isEn
            ? 'Approved! Character back in action.'
            : '已批准！小人已恢复作业',
      );
      onActionSettled();
      window.setTimeout(() => void loadSession(), 600);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDecidingKey(null);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    try {
      const encoded = encodeURIComponent(worker.sessionId);
      const receipt = await client.request<{ queued?: boolean; queuePosition?: number }>(
        `/api/sessions/${encoded}/messages`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, requestId: makeUuid(), queueIfBusy: true }),
        },
      );
      setDraft('');
      setNotice(
        receipt.queued
          ? isEn
            ? `Queued (#${receipt.queuePosition ?? 1}) — courier waiting at gate!`
            : `已排入队列（第 ${receipt.queuePosition ?? 1} 位），角色完成当前步骤后自动执行！`
          : isEn
            ? 'Order dispatched!'
            : '指令已派发给角色！',
      );
      onActionSettled();
      window.setTimeout(() => void loadSession(), 500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const visibleMessages = (detail?.messages ?? [])
    .map((m) => ({ msg: m, text: summarizeMessageText(m) }))
    .filter((entry) => entry.text.length > 0)
    .slice(-18);

  const canReply = detail?.access.mode === 'reply';

  return (
    <section
      className="pw-session-panel"
      data-testid="world-session-panel"
      aria-label={worker.title}
    >
      <header className="pw-sp-head">
        <button
          type="button"
          className="pw-icon-btn"
          data-testid="world-session-back"
          onClick={onBack}
          title={isEn ? 'Back to building' : '返回建筑成员列表'}
          aria-label={isEn ? 'Back to building' : '返回建筑'}
        >
          ←
        </button>
        <div className="pw-sp-identity">
          <div className="pw-sp-title-row">
            <span
              className="pw-agent-dot"
              style={{ backgroundColor: getAgentColor(worker.agent) }}
            />
            <strong className="pw-sp-title">{worker.title}</strong>
          </div>
          <div className="pw-sp-sub">
            <span>{building.title}</span>
            <span>·</span>
            <span>{worker.role === 'lead' ? copy.leadTitle : copy.workerTitle}</span>
            <span>·</span>
            <span>{worker.agentLabel}</span>
          </div>
        </div>
        <div className="pw-sp-actions">
          <button
            type="button"
            className="pw-icon-btn"
            onClick={() => void loadSession()}
            title={isEn ? 'Refresh' : '刷新对话'}
            aria-label={isEn ? 'Refresh' : '刷新'}
          >
            ↻
          </button>
          {onPopoutNative ? (
            <button
              type="button"
              className="pw-icon-btn"
              data-testid="world-session-popout"
              onClick={() => onPopoutNative(worker.sessionId)}
              title={isEn ? 'Open full thread view' : '在完整会话视图打开'}
              aria-label={isEn ? 'Open full thread' : '打开完整会话'}
            >
              ↗
            </button>
          ) : null}
          <button
            type="button"
            className="pw-icon-btn"
            data-testid="world-session-close"
            onClick={onClose}
            aria-label={isEn ? 'Close panel' : '关闭面板'}
          >
            ×
          </button>
        </div>
      </header>

      {/* Inline Native Approvals Strip */}
      {approvals.filter((a) => !a.outcome).length > 0 ? (
        <div className="pw-sp-approvals" data-testid="world-inline-approvals">
          {approvals
            .filter((a) => !a.outcome)
            .map((item) => (
              <div key={item.key} className="pw-sp-approval-card">
                <div className="pw-sp-approval-title">
                  <strong>! {item.title || (isEn ? 'Approval required' : '待拍板审批')}</strong>
                </div>
                {item.description ? (
                  <div className="pw-sp-approval-body">{item.description}</div>
                ) : null}
                <div className="pw-sp-approval-btns">
                  {item.choices.includes('accept') ? (
                    <button
                      type="button"
                      className="pw-primary-btn"
                      disabled={decidingKey === item.key}
                      onClick={() => void handleDecision(item, 'accept')}
                    >
                      {isEn ? 'Approve' : '批准执行'}
                    </button>
                  ) : null}
                  {item.choices.includes('always') ? (
                    <button
                      type="button"
                      className="pw-tool-btn"
                      disabled={decidingKey === item.key}
                      onClick={() => void handleDecision(item, 'always')}
                    >
                      {isEn ? 'Always' : '始终允许'}
                    </button>
                  ) : null}
                  {item.choices.includes('decline') ? (
                    <button
                      type="button"
                      className="pw-tool-btn"
                      disabled={decidingKey === item.key}
                      onClick={() => void handleDecision(item, 'decline')}
                    >
                      {isEn ? 'Decline' : '拒绝'}
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
        </div>
      ) : detail?.session.activity.state === 'waiting-approval' ? (
        <div className="pw-sp-approvals">
          <div className="pw-sp-approval-btns">
            <span className="pw-sp-approval-title">
              <strong>{isEn ? '! Waiting for approval' : '! 等待权限拍板'}</strong>
            </span>
            <button
              type="button"
              className="pw-tool-btn"
              onClick={() => void handleInspectApprovals()}
            >
              {isEn ? 'Load Approval' : '加载审批详情'}
            </button>
          </div>
        </div>
      ) : null}

      {notice ? <div className="pw-sp-notice">{notice}</div> : null}
      {error ? <div className="pw-sp-error">{error}</div> : null}

      {/* Scrollable In-World Conversation Transcript */}
      <div className="pw-sp-messages" ref={listRef}>
        {loading && visibleMessages.length === 0 ? (
          <div className="pw-empty-note">{isEn ? 'Loading dialogue…' : '正在读取角色对话…'}</div>
        ) : visibleMessages.length === 0 ? (
          <div className="pw-empty-note">{isEn ? 'No recent messages.' : '暂无近期对话记录。'}</div>
        ) : (
          visibleMessages.map(({ msg, text }) => (
            <div key={msg.id} className="pw-sp-bubble" data-role={msg.role}>
              <div className="pw-sp-bubble-role">
                {msg.role === 'user'
                  ? isEn
                    ? 'You'
                    : '你'
                  : msg.role === 'assistant'
                    ? worker.agentLabel
                    : msg.role}
              </div>
              <div className="pw-sp-bubble-text">
                {text.length > 680 ? `${text.slice(0, 680)}…` : text}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Inline In-World Command Composer */}
      <footer className="pw-sp-composer">
        <textarea
          className="pw-sp-input"
          data-testid="world-session-input"
          rows={2}
          value={draft}
          disabled={!canReply || sending}
          placeholder={
            detail?.access.mode === 'read-only'
              ? detail.access.reason
              : isEn
                ? 'Send an order directly without leaving the world…'
                : '在游戏内直接发指令（运行中自动排队）…'
          }
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <button
          type="button"
          className="pw-primary-btn pw-sp-send"
          data-testid="world-session-send"
          disabled={!canReply || sending || !draft.trim()}
          onClick={() => void handleSend()}
        >
          {sending ? '…' : isEn ? 'Send' : '派发'}
        </button>
      </footer>
    </section>
  );
}
