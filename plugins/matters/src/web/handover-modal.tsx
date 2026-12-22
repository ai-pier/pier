import { useEffect, useMemo, useRef, useState } from 'react';
import { agentName, type Session } from '@ai-pier/core';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import type { MattersClient } from '../client.ts';
import { handoverLimits, type HandoverCoordinatorResult } from '../handover-types.ts';
import type { MatterDelegation, MatterMemberSummary, MatterWorkspaceSnapshot } from '../model.ts';
import { Icon } from './Icon.tsx';
import { formatCopy, mc } from './i18n.ts';
import { sanitizeErrorReason } from './web-errors.ts';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

interface HandoverCandidate {
  sessionId: string;
  title: string;
  agentLabel?: string;
  cwd?: string;
  isMemberOfMatter: boolean;
  isCurrentCoordinator: boolean;
  isOpenChildOfOutgoing: boolean;
  otherMatterTitle?: string;
  updatedAt: string;
}

export function MatterHandoverModal({
  matterId,
  matterTitle,
  coordinators,
  initialFromSessionId,
  members,
  delegations,
  sessions,
  workspace,
  client,
  isEn,
  onClose,
  onCompleted,
}: {
  matterId: string;
  matterTitle: string;
  coordinators: readonly MatterMemberSummary[];
  initialFromSessionId?: string;
  members: readonly MatterMemberSummary[];
  delegations: readonly MatterDelegation[];
  sessions: readonly Session[];
  workspace: MatterWorkspaceSnapshot;
  client: MattersClient;
  isEn: boolean;
  onClose(): void;
  onCompleted(result: HandoverCoordinatorResult): void;
}) {
  const copy = mc(isEn).handover;
  const [search, setSearch] = useState('');
  const [toSessionId, setToSessionId] = useState('');
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);
  const [askBrief, setAskBrief] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  const effectiveFromIds = useMemo(() => {
    if (initialFromSessionId) return new Set([initialFromSessionId]);
    return new Set(coordinators.map((c) => c.sessionId));
  }, [coordinators, initialFromSessionId]);

  const candidates = useMemo<HandoverCandidate[]>(() => {
    const memberById = new Map(members.map((m) => [m.sessionId, m]));
    const matterTitleById = new Map(workspace.matters.map((m) => [m.id, m.title]));
    const bindingById = new Map(workspace.bindings.map((b) => [b.sessionId, b]));
    const openChildSet = new Set(
      delegations
        .filter(
          (d) =>
            OPEN_DELEGATION_STATUSES.has(d.status) && effectiveFromIds.has(d.supervisorSessionId),
        )
        .map((d) => d.childSessionId),
    );
    const seen = new Set<string>();
    const list: HandoverCandidate[] = [];

    for (const s of sessions) {
      const m = memberById.get(s.id);
      if (m?.workState === 'archived') continue;
      if (initialFromSessionId && s.id === initialFromSessionId) continue;
      if (
        !initialFromSessionId &&
        coordinators.length === 1 &&
        coordinators[0].sessionId === s.id
      ) {
        continue;
      }
      seen.add(s.id);
      const binding = bindingById.get(s.id);
      const otherMatterTitle =
        binding && binding.matterId !== matterId
          ? matterTitleById.get(binding.matterId)
          : undefined;
      list.push({
        sessionId: s.id,
        title: s.title || s.nativeId || s.id,
        agentLabel: agentName(s.agent, s.agentLabel),
        cwd: s.cwd,
        isMemberOfMatter: Boolean(m),
        isCurrentCoordinator: m?.role === 'coordinator',
        isOpenChildOfOutgoing: openChildSet.has(s.id),
        otherMatterTitle,
        updatedAt: s.updatedAt ?? '',
      });
    }

    for (const m of members) {
      if (seen.has(m.sessionId) || m.workState === 'archived') continue;
      if (initialFromSessionId && m.sessionId === initialFromSessionId) continue;
      if (
        !initialFromSessionId &&
        coordinators.length === 1 &&
        coordinators[0].sessionId === m.sessionId
      ) {
        continue;
      }
      list.push({
        sessionId: m.sessionId,
        title: m.title || m.sessionId,
        agentLabel: m.agent ? agentName(m.agent) : undefined,
        cwd: m.cwd,
        isMemberOfMatter: true,
        isCurrentCoordinator: m.role === 'coordinator',
        isOpenChildOfOutgoing: openChildSet.has(m.sessionId),
        updatedAt: m.updatedAt ?? '',
      });
    }

    return list.sort((a, b) => {
      const rank = (item: HandoverCandidate) => {
        if (item.isMemberOfMatter && !item.isCurrentCoordinator && !item.isOpenChildOfOutgoing)
          return 0;
        if (item.isMemberOfMatter && !item.isCurrentCoordinator) return 1;
        if (item.isMemberOfMatter) return 2;
        if (!item.otherMatterTitle) return 3;
        return 4;
      };
      return rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [
    coordinators,
    delegations,
    effectiveFromIds,
    initialFromSessionId,
    matterId,
    members,
    sessions,
    workspace,
  ]);

  const filteredCandidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) =>
      [c.title, c.sessionId, c.cwd, c.agentLabel, c.otherMatterTitle].some((v) =>
        v?.toLowerCase().includes(q),
      ),
    );
  }, [candidates, search]);

  useEffect(() => {
    if (!toSessionId && candidates.length > 0) {
      setToSessionId(candidates[0].sessionId);
    }
  }, [candidates, toSessionId]);

  useEffect(() => {
    focusInputIfDesktop(searchRef.current);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, submitting]);

  const transferableDelegations = useMemo(() => {
    return delegations.filter((d) => {
      if (!OPEN_DELEGATION_STATUSES.has(d.status)) return false;
      if (!effectiveFromIds.has(d.supervisorSessionId)) return false;
      if (toSessionId && d.supervisorSessionId === toSessionId) return false;
      if (toSessionId && d.childSessionId === toSessionId) return false;
      return true;
    });
  }, [delegations, effectiveFromIds, toSessionId]);

  const reviewingCount = useMemo(
    () => transferableDelegations.filter((d) => d.status === 'reviewing').length,
    [transferableDelegations],
  );

  const outgoingLeads = useMemo(() => {
    if (initialFromSessionId) {
      return coordinators.filter((c) => c.sessionId === initialFromSessionId);
    }
    return coordinators.filter((c) => c.sessionId !== toSessionId);
  }, [coordinators, initialFromSessionId, toSessionId]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!toSessionId || submitting) return;
    setSubmitting(true);
    setModalError('');
    try {
      const result = await client.handoverCoordinator(matterId, {
        toSessionId,
        ...(initialFromSessionId && { fromSessionId: initialFromSessionId }),
        ...(note.trim() && { note: note.trim() }),
        notify,
        askBrief: notify && askBrief,
      });
      onCompleted(result);
    } catch (err) {
      setModalError(sanitizeErrorReason(err, isEn) || copy.failed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="matter-promote-backdrop matter-handover-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="matter-promote-dialog matter-promote-dialog--wide matter-handover-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={copy.title}
        data-testid="matter-handover-modal"
      >
        <header className="matter-promote-head">
          <span className="matter-promote-heading">
            <Icon name="swap" size={15} />
            <strong>
              {copy.title} · {matterTitle}
            </strong>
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

          <div className="matter-handover-current" data-testid="matter-handover-current">
            <span className="matter-handover-current-label">{copy.currentLeadLabel}</span>
            {outgoingLeads.length === 0 ? (
              <span className="matter-handover-current-empty">{copy.currentLeadNone}</span>
            ) : outgoingLeads.length === 1 ? (
              <span className="matter-handover-current-name" title={outgoingLeads[0].sessionId}>
                {outgoingLeads[0].title}
              </span>
            ) : (
              <span className="matter-handover-current-name">
                {formatCopy(copy.currentLeadMulti, { n: outgoingLeads.length })}
              </span>
            )}
          </div>

          {modalError && (
            <p role="alert" className="matter-promote-error" data-testid="matter-handover-error">
              {modalError}
            </p>
          )}

          <div className="matter-promote-candidates">
            <div className="matter-promote-candidates-head">
              <span className="matter-promote-candidates-title">{copy.targetLabel}</span>
            </div>
            <div className="matter-promote-search">
              <Icon name="search" size={13} />
              <input
                ref={searchRef}
                type="search"
                data-testid="matter-handover-search"
                placeholder={copy.searchPlaceholder}
                value={search}
                disabled={submitting}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div
              className="matter-promote-candidate-list"
              role="radiogroup"
              aria-label={copy.targetLabel}
              data-testid="matter-handover-candidates"
            >
              {filteredCandidates.length === 0 ? (
                <p className="matter-promote-candidates-empty">{copy.candidatesEmpty}</p>
              ) : (
                filteredCandidates.slice(0, 60).map((c) => {
                  const selected = c.sessionId === toSessionId;
                  return (
                    <label
                      key={c.sessionId}
                      className={'matter-promote-candidate' + (selected ? ' is-selected' : '')}
                      data-testid={`matter-handover-option-${c.sessionId}`}
                    >
                      <input
                        type="radio"
                        name="matter-handover-target"
                        className="matter-promote-candidate-check"
                        checked={selected}
                        disabled={submitting}
                        onChange={() => setToSessionId(c.sessionId)}
                      />
                      <span className="matter-promote-candidate-main">
                        <span className="matter-promote-candidate-name" title={c.title}>
                          {c.title}
                        </span>
                        <span className="matter-promote-candidate-meta">
                          {c.agentLabel && <em>{c.agentLabel}</em>}
                          {c.cwd && <span title={c.cwd}>{c.cwd}</span>}
                        </span>
                      </span>
                      <span className="matter-promote-candidate-badges">
                        <span className="matter-promote-assigned-badge">
                          {c.isCurrentCoordinator
                            ? copy.badgeLead
                            : c.isMemberOfMatter
                              ? copy.badgeMember
                              : c.otherMatterTitle
                                ? formatCopy(copy.badgeOtherMatter, {
                                    matter: c.otherMatterTitle,
                                  })
                                : copy.badgeStandalone}
                        </span>
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          </div>

          <div
            className="matter-handover-transfer-box"
            data-testid="matter-handover-transfer-summary"
          >
            <Icon name="layers" size={14} />
            <div className="matter-handover-transfer-body">
              <strong>
                {transferableDelegations.length > 0
                  ? formatCopy(copy.transferSummary, { n: transferableDelegations.length })
                  : copy.transferZero}
              </strong>
              {reviewingCount > 0 && (
                <span>{formatCopy(copy.transferReviewingHint, { n: reviewingCount })}</span>
              )}
            </div>
          </div>

          <label className="matter-promote-field">
            <span>{copy.noteLabel}</span>
            <textarea
              rows={2}
              maxLength={handoverLimits.noteChars}
              data-testid="matter-handover-note"
              placeholder={copy.notePlaceholder}
              value={note}
              disabled={submitting}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>

          <label className="matter-promote-delegation-option">
            <input
              type="checkbox"
              checked={notify}
              disabled={submitting}
              data-testid="matter-handover-notify"
              onChange={(e) => setNotify(e.target.checked)}
            />
            <span className="matter-promote-delegation-body">
              <span className="matter-promote-delegation-title">{copy.notifyLabel}</span>
              <span className="matter-promote-delegation-desc">{copy.notifyHint}</span>
            </span>
          </label>

          {notify && outgoingLeads.length > 0 && (
            <label className="matter-promote-delegation-option matter-handover-sub-option">
              <input
                type="checkbox"
                checked={askBrief}
                disabled={submitting}
                data-testid="matter-handover-ask-brief"
                onChange={(e) => setAskBrief(e.target.checked)}
              />
              <span className="matter-promote-delegation-body">
                <span className="matter-promote-delegation-title">{copy.askBriefLabel}</span>
                <span className="matter-promote-delegation-desc">{copy.askBriefHint}</span>
              </span>
            </label>
          )}

          <div className="matter-promote-actions">
            <button type="button" className="btn" disabled={submitting} onClick={onClose}>
              {copy.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="matter-handover-submit"
              disabled={!toSessionId || submitting}
            >
              {submitting ? copy.submitting : copy.submit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
