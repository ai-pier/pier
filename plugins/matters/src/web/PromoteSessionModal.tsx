import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import {
  matterLimits,
  type BootstrapMatterResult,
  type Matter,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { sanitizeErrorReason } from './web-errors.ts';
export function PromoteSessionModal({
  session,
  workspace: ws,
  client,
  clearActionError,
  isEn,
  onClose,
  onBootstrapped,
}: {
  session: Session;
  workspace: MatterWorkspaceSnapshot;
  client: MattersClient;
  clearActionError(): void;
  isEn: boolean;
  onClose(): void;
  onBootstrapped(result: BootstrapMatterResult): Promise<void>;
}) {
  const initialTitle = (session.title || (isEn ? 'New Matter' : '新事项'))
    .trim()
    .slice(0, matterLimits.titleChars);
  const [title, setTitle] = useState(initialTitle);
  const [parentId, setParentId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const activeMatters = useMemo(
    () => ws.matters.filter((m) => m.status === 'active'),
    [ws.matters],
  );
  const matterTitlePath = (m: Matter) => {
    const byId = new Map(ws.matters.map((x) => [x.id, x]));
    const parts = [m.title];
    let cur = m.parentId ? byId.get(m.parentId) : undefined;
    const seen = new Set([m.id]);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.title);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(' / ');
  };

  useEffect(() => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setModalError('');
    try {
      const result = await client.bootstrapMatter({
        title: trimmed,
        ...(parentId && { parentId }),
        coordinatorSessionId: session.id,
      });
      clearActionError();
      await onBootstrapped(result);
    } catch (err) {
      setModalError(sanitizeErrorReason(err, isEn) || (isEn ? 'Operation failed' : '操作失败'));
      setSubmitting(false);
    }
  }

  return (
    <div
      className="matter-promote-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="matter-promote-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}
        data-testid="matter-promote-modal"
      >
        <header className="matter-promote-head">
          <span className="matter-promote-heading">
            <Icon name="layers" size={15} />
            <strong>{isEn ? 'Start Matter as Coordinator' : '以此会话为主控新建事项'}</strong>
          </span>
          <button
            type="button"
            className="matter-promote-close"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={submitting}
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </header>

        <form className="matter-promote-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="matter-promote-session-chip">
            <span className="matter-promote-session-name" title={session.title || session.id}>
              {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
            </span>
            <span className="matter-bootstrap-badge">
              {isEn ? 'Lead · Collaborate' : '主控 · 协作'}
            </span>
          </div>

          {modalError && (
            <p role="alert" className="matter-promote-error">
              {modalError}
            </p>
          )}

          <label className="matter-promote-field">
            <span>{isEn ? 'Matter Name' : '事项名称'}</span>
            <input
              ref={inputRef}
              type="text"
              required
              maxLength={matterLimits.titleChars}
              data-testid="matter-promote-title"
              placeholder={isEn ? 'Enter Matter name…' : '输入新事项名称…'}
              value={title}
              disabled={submitting}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          {activeMatters.length > 0 && (
            <label className="matter-promote-field">
              <span>{isEn ? 'Parent Matter (Optional)' : '上级事项（可选）'}</span>
              <select
                data-testid="matter-promote-parent"
                value={parentId}
                disabled={submitting}
                onChange={(e) => setParentId(e.target.value)}
              >
                <option value="">{isEn ? 'Root Matter' : '根级事项'}</option>
                {activeMatters.map((m) => (
                  <option key={m.id} value={m.id}>
                    {matterTitlePath(m)}
                  </option>
                ))}
              </select>
            </label>
          )}

          <p className="matter-promote-hint">
            {isEn
              ? 'Press Enter to create the Matter, promote this session in place, and switch into it.'
              : '按回车 1 秒创建事项，原地升格为主控并切入该事项。'}
          </p>

          <div className="matter-promote-actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="matter-promote-submit"
              disabled={!title.trim() || submitting}
            >
              {submitting
                ? isEn
                  ? 'Creating…'
                  : '创建中…'
                : isEn
                  ? 'Create & Set as Lead'
                  : '创建并升格为主控'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
