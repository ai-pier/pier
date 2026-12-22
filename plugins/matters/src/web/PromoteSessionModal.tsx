import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '@ai-pier/core';
import {
  matterLimits,
  type BootstrapMatterResult,
  type Matter,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import { MattersClient } from '../client.ts';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';
import { sanitizeErrorReason } from './web-errors.ts';
import { mc, formatCopy } from './i18n.ts';
import { buildCandidates } from './promote-candidates.ts';
import { PromoteCandidateList } from './PromoteCandidateList.tsx';
import { derivePromoteMatterTitle } from './quick-promote-controller.ts';

export function PromoteSessionModal({
  session,
  sessions,
  workspace: ws,
  client,
  clearActionError,
  isEn,
  onClose,
  onBootstrapped,
  onPartialFailure,
}: {
  session: Session;
  sessions: readonly Session[];
  workspace: MatterWorkspaceSnapshot;
  client: MattersClient;
  clearActionError(): void;
  isEn: boolean;
  onClose(): void;
  onBootstrapped(result: BootstrapMatterResult): Promise<void>;
  onPartialFailure?(message: string): void;
}) {
  const copy = mc(isEn).promote;
  const initialTitle = derivePromoteMatterTitle(session, isEn);
  const [title, setTitle] = useState(initialTitle);
  const [summary, setSummary] = useState('');
  const [parentId, setParentId] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [withDelegation, setWithDelegation] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const activeMatters = useMemo(
    () => ws.matters.filter((m) => m.status === 'active'),
    [ws.matters],
  );
  const candidates = useMemo(() => buildCandidates(sessions, session, ws), [sessions, session, ws]);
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
    focusInputIfDesktop(inputRef.current, { select: true });
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  function toggleCandidate(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setModalError('');
    try {
      let result: BootstrapMatterResult;
      try {
        result = await client.bootstrapMatter({
          title: trimmed,
          ...(summary.trim() && { summary: summary.trim() }),
          ...(parentId && { parentId }),
          coordinatorSessionId: session.id,
        });
      } catch (err) {
        setModalError(
          sanitizeErrorReason(err, isEn) ||
            copy.createFailed ||
            (isEn ? 'Operation failed' : '操作失败'),
        );
        return;
      }

      const matterId = result.matter.id;
      const ids = [...selected];
      let failures = 0;
      for (const childSessionId of ids) {
        try {
          await client.assignSessionMatter(matterId, {
            sessionId: childSessionId,
            role: 'member',
            contextMode: 'organize',
          });
        } catch {
          failures += 1;
          continue;
        }
        if (!withDelegation) continue;
        try {
          await client.createDelegation({
            matterId,
            supervisorSessionId: session.id,
            childSessionId,
            goal: copy.defaultGoal,
          });
        } catch {
          failures += 1;
        }
      }

      clearActionError();
      if (failures > 0) {
        onPartialFailure?.(
          formatCopy(copy.partialWarning, { failed: failures, total: ids.length }),
        );
      }
      await onBootstrapped(result);
    } catch (err) {
      // onBootstrapped or post-bootstrap bookkeeping can reject; surface it
      // instead of leaving the submit button permanently disabled.
      setModalError(
        sanitizeErrorReason(err, isEn) ||
          copy.createFailed ||
          (isEn ? 'Operation failed' : '操作失败'),
      );
    } finally {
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
        className="matter-promote-dialog matter-promote-dialog--wide"
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        data-testid="matter-promote-modal"
      >
        <header className="matter-promote-head">
          <span className="matter-promote-heading">
            <Icon name="layers" size={15} />
            <strong>{copy.title}</strong>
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
          <p className="matter-promote-subtitle">{copy.subtitle}</p>
          <div className="matter-promote-session-chip">
            <span className="matter-promote-session-name" title={session.title || session.id}>
              {session.title || (isEn ? 'Untitled Session' : '未命名会话')}
            </span>
            <span className="matter-bootstrap-badge">{copy.leadChip}</span>
          </div>

          {modalError && (
            <p role="alert" className="matter-promote-error" data-testid="matter-promote-error">
              {modalError}
            </p>
          )}

          <label className="matter-promote-field">
            <span>{copy.nameLabel}</span>
            <input
              ref={inputRef}
              type="text"
              required
              maxLength={matterLimits.titleChars}
              data-testid="matter-promote-title"
              placeholder={copy.namePlaceholder}
              value={title}
              disabled={submitting}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>

          <label className="matter-promote-field">
            <span>{copy.summaryLabel}</span>
            <textarea
              rows={2}
              maxLength={matterLimits.sessionSummaryChars}
              data-testid="matter-promote-summary"
              placeholder={copy.summaryPlaceholder}
              value={summary}
              disabled={submitting}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>

          {activeMatters.length > 0 && (
            <label className="matter-promote-field">
              <span>{copy.parentLabel}</span>
              <PierSelect
                ariaLabel={copy.parentLabel}
                title={copy.parentLabel}
                testId="matter-promote-parent"
                locale={isEn ? 'en' : 'zh'}
                value={parentId}
                disabled={submitting}
                options={[
                  { value: '', label: copy.parentNone },
                  ...activeMatters.map((m) => ({
                    value: m.id,
                    label: matterTitlePath(m),
                  })),
                ]}
                onChange={setParentId}
              />
            </label>
          )}

          <PromoteCandidateList
            candidates={candidates}
            selected={selected}
            onToggle={toggleCandidate}
            onSelectAll={(ids) =>
              setSelected((prev) => {
                const next = new Set(prev);
                ids.forEach((id) => next.add(id));
                return next;
              })
            }
            onClear={() => setSelected(new Set())}
            isEn={isEn}
            disabled={submitting}
          />

          <label
            className="matter-promote-delegation-option"
            data-testid="matter-promote-with-delegation"
          >
            <input
              type="checkbox"
              checked={withDelegation}
              disabled={submitting}
              data-testid="matter-promote-with-delegation-input"
              onChange={(e) => setWithDelegation(e.target.checked)}
            />
            <span className="matter-promote-delegation-body">
              <span className="matter-promote-delegation-title">{copy.withDelegationLabel}</span>
              <span className="matter-promote-delegation-desc">{copy.withDelegationHint}</span>
            </span>
          </label>

          <div className="matter-promote-actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              {copy.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="matter-promote-submit"
              disabled={!title.trim() || submitting}
            >
              {submitting ? copy.submitting : copy.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
