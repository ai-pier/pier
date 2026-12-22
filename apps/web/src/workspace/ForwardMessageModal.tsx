import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { agentName, type Session } from '@ai-pier/core';
import {
  acquireBodyScrollLock,
  formatMergedForwardedExcerpts,
  type MessageExcerpt,
} from '@ai-pier/react';
import { focusInputIfDesktop, shouldAutoFocusInput } from '@ai-pier/react/shell';
import type { PierClient } from '@ai-pier/sdk';
import { appendForwardDraft, hasUnconfirmedComposerSend } from '../composer-draft.ts';
import { centerDeviceLabel, centerDeviceName } from '../DeviceBadge.tsx';
import { problem } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { mentionSections, visibleMentions } from '../mention-candidates.ts';
import { sessionToMention } from '../mention-text.ts';
import { useMobileOverlay } from '../mobile/useMobileNavStack.ts';
import { useMentionPlugins } from '../plugin-host.ts';
import {
  buildForwardPayloadKey,
  isAmbiguousForwardError,
  persistForwardRecoveryLock,
  resolveForwardRequestId,
  shouldRotateForwardRequestId,
  validateForwardTextLength,
  type ForwardAttemptState,
} from './forward-send.ts';
import {
  describeForwardExcerpts,
  ForwardMessageModalFooter,
} from './ForwardMessageModalFooter.tsx';
import { ForwardSessionList } from './ForwardSessionList.tsx';

export interface ForwardMessageModalProps {
  excerpts: readonly MessageExcerpt[];
  sourceSession?: Session;
  sessions: readonly Session[];
  client: PierClient;
  locale: 'zh' | 'en';
  isEn: boolean;
  pluginData?: Record<string, unknown>;
  onClose(): void;
  onPrefilledDraft(target: Session): void;
  onSent(target: Session): void;
  onReviewTarget?(target: Session): void;
}

const emptySelectedIds: ReadonlySet<string> = new Set();

function matchesSearch(session: Session, needle: string): boolean {
  if (!needle) return true;
  return [
    session.title || '未命名会话',
    session.cwd,
    session.id,
    session.device?.name ?? centerDeviceName,
    agentName(session.agent, session.agentLabel),
  ].some((field) => field?.toLowerCase().includes(needle));
}

export function ForwardMessageModal({
  excerpts,
  sourceSession,
  sessions,
  client,
  locale,
  isEn,
  pluginData,
  onClose,
  onPrefilledDraft,
  onSent,
  onReviewTarget,
}: ForwardMessageModalProps) {
  const titleId = useId();
  const plugins = useMentionPlugins();
  const searchRef = useRef<HTMLInputElement>(null);
  const pressOnBackdrop = useRef(false);
  const sendingRef = useRef(false);
  const attemptRef = useRef<ForwardAttemptState | null>(null);

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [note, setNote] = useState('');
  const [attachMention, setAttachMention] = useState(true);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [recoveryTarget, setRecoveryTarget] = useState<Session | null>(null);

  const open = excerpts.length > 0;
  sendingRef.current = sending;

  useEffect(() => {
    if (!open) return;
    attemptRef.current = null;
    setQuery('');
    setSelectedId(null);
    setCollapsed(new Set());
    setNote('');
    setAttachMention(true);
    setPreviewExpanded(false);
    setSending(false);
    setErrorText(null);
    setRecoveryTarget(null);
    const timer = setTimeout(() => focusInputIfDesktop(searchRef.current), 0);
    return () => clearTimeout(timer);
  }, [open, excerpts]);

  useMobileOverlay(open, 'forward-message', () => {
    if (!sendingRef.current) onClose();
  });

  useEffect(() => {
    if (!open) return;
    const releaseLock = acquireBodyScrollLock();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !sendingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      releaseLock();
    };
  }, [open, onClose]);

  const ranks = useMemo(
    () =>
      open ? plugins?.ranks({ pluginData, excludeSessionId: sourceSession?.id, isEn }) : undefined,
    [open, plugins, pluginData, sourceSession?.id, isEn],
  );

  const searching = Boolean(query.trim());
  const sections = useMemo(() => {
    if (!open) return [];
    const base = mentionSections(sessions, {
      query,
      excludeSessionId: sourceSession?.id,
      currentTitle: sourceSession?.title,
      currentCwd: sourceSession?.cwd,
      currentDeviceId: sourceSession?.device?.id,
      selectedIds: emptySelectedIds,
      ranks,
      centerDeviceName,
      standaloneLabel: isEn ? 'Standalone' : '独立会话',
    });
    const needle = query.trim().toLowerCase();
    if (!sourceSession || !matchesSearch(sourceSession, needle)) return base;
    if (!base.length) return [{ sessions: [sourceSession] }];
    const hasGroups = base.some((section) => Boolean(section.group));
    if (!hasGroups) {
      return [{ sessions: [...base[0].sessions, sourceSession] }];
    }
    const standaloneIndex = base.findIndex((section) => section.group?.id === '');
    if (standaloneIndex >= 0) {
      return base.map((section, idx) =>
        idx === standaloneIndex
          ? { ...section, sessions: [...section.sessions, sourceSession] }
          : section,
      );
    }
    return [
      ...base,
      {
        group: { id: '', label: isEn ? 'Current session' : '当前会话' },
        sessions: [sourceSession],
      },
    ];
  }, [open, sessions, query, sourceSession, ranks, isEn]);

  const { groups } = useMemo(
    () => visibleMentions(sections, collapsed, searching),
    [sections, collapsed, searching],
  );

  const selectedTarget = useMemo(
    () => (selectedId ? sessions.find((s) => s.id === selectedId) : undefined),
    [selectedId, sessions],
  );

  if (!open || typeof document === 'undefined') return null;

  const first = excerpts[0]!;
  const sourceTitle = sourceSession?.title?.trim() || first.sessionId;
  const { modalTitle, previewMeta, previewText, isLongPreview } = describeForwardExcerpts(
    excerpts,
    sourceTitle,
    isEn,
  );
  const centerLabel = centerDeviceLabel(locale);
  const isSelfTarget = Boolean(
    selectedTarget && sourceSession && selectedTarget.id === sourceSession.id,
  );
  const persistedTargetLock = Boolean(
    selectedTarget && hasUnconfirmedComposerSend(selectedTarget.id),
  );
  const lockedForCurrentTarget = Boolean(
    selectedTarget && (persistedTargetLock || recoveryTarget?.id === selectedTarget.id),
  );
  const activeRecoveryTarget = lockedForCurrentTarget ? (selectedTarget ?? null) : null;
  const canAct = Boolean(selectedTarget) && !sending;
  const canSendNow = canAct && !lockedForCurrentTarget;

  function toggleGroup(id: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function buildPayload(target: Session) {
    const formatted = formatMergedForwardedExcerpts(excerpts, {
      sourceTitle: sourceSession?.title,
      note,
      isEn,
    });
    const mention =
      attachMention && sourceSession && target.id !== sourceSession.id
        ? sessionToMention(sourceSession)
        : undefined;
    return { formatted, mention };
  }

  function handleInsertDraft() {
    if (!selectedTarget || sending) return;
    setErrorText(null);
    if (hasUnconfirmedComposerSend(selectedTarget.id)) {
      setRecoveryTarget(selectedTarget);
      setErrorText(
        isEn
          ? 'Target session has an unconfirmed message pending verification. Please review it first.'
          : '目标会话有未确认投递的消息，请先前往目标会话核对后再写入草稿。',
      );
      return;
    }
    const { formatted, mention } = buildPayload(selectedTarget);
    const lengthError = validateForwardTextLength(formatted, note, isEn);
    if (lengthError) {
      setErrorText(lengthError);
      return;
    }
    try {
      appendForwardDraft(selectedTarget.id, {
        text: formatted,
        mention,
        focus: shouldAutoFocusInput(),
      });
      attemptRef.current = null;
      setRecoveryTarget(null);
      onPrefilledDraft(selectedTarget);
    } catch (err) {
      setErrorText(problem(err, locale));
    }
  }

  async function handleSendNow() {
    if (!selectedTarget || sendingRef.current || lockedForCurrentTarget) return;
    setErrorText(null);
    const { formatted, mention } = buildPayload(selectedTarget);
    const lengthError = validateForwardTextLength(formatted, note, isEn);
    if (lengthError) {
      setErrorText(lengthError);
      return;
    }
    if (hasUnconfirmedComposerSend(selectedTarget.id)) {
      setRecoveryTarget(selectedTarget);
      setErrorText(
        isEn
          ? 'Target session has an unconfirmed message pending verification. Review it before sending again.'
          : '目标会话有未确认投递的消息，请先前往目标会话核对后再发送。',
      );
      return;
    }

    const payloadKey = buildForwardPayloadKey(selectedTarget.id, formatted, mention?.sessionId);
    const attempt = resolveForwardRequestId(attemptRef.current, payloadKey);
    attemptRef.current = attempt;
    const submittedAt = Date.now();

    sendingRef.current = true;
    setSending(true);
    try {
      await client.send(
        selectedTarget.id,
        formatted,
        attempt.requestId,
        mention ? { mentions: [mention] } : {},
      );
      sendingRef.current = false;
      setSending(false);
      attemptRef.current = null;
      setRecoveryTarget(null);
      onSent(selectedTarget);
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      if (isAmbiguousForwardError(err)) {
        persistForwardRecoveryLock(selectedTarget.id, {
          text: formatted,
          mention,
          requestId: attempt.requestId,
          submittedAt,
          error: err,
          locale,
        });
        setRecoveryTarget(selectedTarget);
        setErrorText(
          isEn
            ? 'Delivery could not be confirmed. The verification anchor is locked in the target session and will not be re-sent automatically.'
            : '投递结果未确认，系统已锁定核对锚点且不会重复发送。',
        );
        return;
      }
      if (shouldRotateForwardRequestId(err)) {
        attemptRef.current = null;
      }
      setErrorText(problem(err, locale));
    }
  }

  return createPortal(
    <div
      className="fwd-modal-backdrop"
      data-testid="forward-modal-backdrop"
      onPointerDown={(event) => {
        pressOnBackdrop.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const hit = event.target === event.currentTarget && pressOnBackdrop.current;
        pressOnBackdrop.current = false;
        if (hit && !sending) onClose();
      }}
    >
      <div
        className="fwd-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="forward-message-modal"
      >
        <div className="fwd-modal-grabber" aria-hidden="true" />
        <header className="fwd-modal-head">
          <h2 id={titleId} className="fwd-modal-title">
            {modalTitle}
          </h2>
          <button
            type="button"
            className="fwd-modal-close"
            data-testid="forward-modal-close"
            aria-label={isEn ? 'Close forward picker' : '关闭转发窗口'}
            disabled={sending}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        <div className="fwd-modal-body">
          <div className="fwd-preview" data-testid="forward-excerpt-preview">
            <div className="fwd-preview-head">
              <span className="fwd-preview-meta">{previewMeta}</span>
              {isLongPreview && (
                <button
                  type="button"
                  className="fwd-preview-toggle"
                  onClick={() => setPreviewExpanded((prev) => !prev)}
                >
                  {previewExpanded ? (isEn ? 'Collapse' : '收起') : isEn ? 'Expand' : '展开'}
                </button>
              )}
            </div>
            <div className={'fwd-preview-text' + (previewExpanded ? ' is-expanded' : '')}>
              {previewText}
            </div>
          </div>

          <div className="fwd-search">
            <Icon name="search" size={14} />
            <input
              ref={searchRef}
              type="search"
              value={query}
              disabled={sending}
              data-testid="forward-search-input"
              placeholder={
                isEn ? 'Search target session, project, or device…' : '搜索目标会话、项目或设备…'
              }
              aria-label={isEn ? 'Search target session' : '搜索目标会话'}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          <ForwardSessionList
            groups={groups}
            query={query}
            searching={searching}
            sending={sending}
            selectedId={selectedId}
            sourceSessionId={sourceSession?.id}
            ranks={ranks}
            centerLabel={centerLabel}
            isEn={isEn}
            onToggleGroup={toggleGroup}
            onSelectSession={(session) => {
              setSelectedId(session.id);
              setErrorText(null);
              setRecoveryTarget(hasUnconfirmedComposerSend(session.id) ? session : null);
            }}
          />

          <div className="fwd-controls">
            <textarea
              className="fwd-note-input"
              rows={2}
              value={note}
              disabled={sending}
              data-testid="forward-note-input"
              placeholder={isEn ? 'Add an optional note…' : '添加附言（可选）…'}
              aria-label={isEn ? 'Optional note' : '可选附言'}
              onChange={(event) => setNote(event.target.value)}
            />
            <label className="fwd-mention-toggle">
              <input
                type="checkbox"
                checked={attachMention}
                disabled={sending}
                data-testid="forward-attach-mention"
                onChange={(event) => setAttachMention(event.target.checked)}
              />
              <span>
                {isEn
                  ? `Include source reference (@${sourceTitle})`
                  : `附带原会话引用锚点（@${sourceTitle}）`}
                {isSelfTarget
                  ? isEn
                    ? ' — skipped for same session'
                    : '（同会话不重复附带）'
                  : ''}
              </span>
            </label>
          </div>
        </div>

        <ForwardMessageModalFooter
          isEn={isEn}
          sending={sending}
          canAct={canAct}
          canSendNow={canSendNow}
          errorText={errorText}
          recoveryTarget={activeRecoveryTarget}
          onSendNow={() => void handleSendNow()}
          onInsertDraft={handleInsertDraft}
          onReviewTarget={onReviewTarget}
        />
      </div>
    </div>,
    document.body,
  );
}
