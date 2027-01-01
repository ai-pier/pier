import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Session, SessionGroup } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { useLocale } from '../i18n.tsx';
import { pierKeys } from '../pier-cache.ts';
import { problem } from '../environment.ts';
import { SESSION_GROUPS_QUERY_KEY, formatMemberModelLabel } from './useSessionGroups.ts';

export interface SessionGroupReadOnlyBarProps {
  client: PierClient;
  group: SessionGroup;
  viewingSessionId: string;
  catalogSessions?: readonly Session[];
  onSelectSession?(sessionId: string): void;
}

export function SessionGroupReadOnlyBar({
  client,
  group,
  viewingSessionId,
  catalogSessions,
  onSelectSession,
}: SessionGroupReadOnlyBarProps) {
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');

  const activeSession = catalogSessions?.find((item) => item.id === group.activeSessionId);
  const activeLabel = formatMemberModelLabel(activeSession, group.activeSessionId, true);

  async function handleHandoffHere() {
    if (busy) return;
    setBusy(true);
    setErrorText('');
    try {
      const res = await client.switchSessionGroup(group.groupId, {
        toSessionId: viewingSessionId,
        expectedActiveSessionId: group.activeSessionId,
        expectedRevision: group.revision,
        reason: 'user_handoff_from_readonly',
      });
      cache.setQueryData<{ groups: SessionGroup[] }>(SESSION_GROUPS_QUERY_KEY, (prev) => {
        const existing = prev?.groups ?? [];
        return {
          groups: [res.group, ...existing.filter((item) => item.groupId !== res.group.groupId)],
        };
      });
      await Promise.all([
        cache.invalidateQueries({ queryKey: SESSION_GROUPS_QUERY_KEY }),
        cache.invalidateQueries({ queryKey: pierKeys.catalog }),
        cache.invalidateQueries({ queryKey: pierKeys.session(viewingSessionId) }),
      ]);
      onSelectSession?.(viewingSessionId);
    } catch (error) {
      setErrorText(problem(error, isEn ? 'en' : 'zh'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sg-readonly-bar" role="status" data-testid="session-group-readonly-bar">
      <div className="sg-readonly-copy">
        <span className="sg-dot" aria-hidden="true" />
        <span>
          {isEn
            ? `Viewing inactive member in read-only mode (active: ${activeLabel}). Sending is locked.`
            : `当前正在只读查看非活跃成员（当前活跃：${activeLabel}），底部输入已锁定防误发。`}
        </span>
      </div>
      {errorText && (
        <p className="sg-error" role="alert">
          {errorText}
        </p>
      )}
      <div className="sg-readonly-actions">
        <button
          type="button"
          className="sg-btn sg-btn-primary"
          disabled={busy}
          data-testid="session-group-handoff-here"
          onClick={() => void handleHandoffHere()}
        >
          {busy
            ? isEn
              ? 'Switching…'
              : '正在交接…'
            : isEn
              ? 'Hand off & switch to this session'
              : '无损交接并切换至此会话'}
        </button>
        <button
          type="button"
          className="sg-btn"
          disabled={busy}
          data-testid="session-group-back-to-active"
          onClick={() => onSelectSession?.(group.activeSessionId)}
        >
          {isEn ? 'Back to active session' : '切回当前活跃'}
        </button>
      </div>
    </div>
  );
}

export function SessionGroupHandoffBanner({
  group,
  viewingSessionId,
  catalogSessions,
}: {
  group?: SessionGroup;
  viewingSessionId: string;
  catalogSessions?: readonly Session[];
}) {
  const { isEn } = useLocale();
  if (!group || group.handoffHistory.length === 0) return null;
  const latest = group.handoffHistory[group.handoffHistory.length - 1];
  if (!latest) return null;
  if (latest.fromSessionId !== viewingSessionId && latest.toSessionId !== viewingSessionId) {
    return null;
  }
  const byId = new Map((catalogSessions ?? []).map((item) => [item.id, item]));
  const isOutgoing = latest.fromSessionId === viewingSessionId;
  const peerId = isOutgoing ? latest.toSessionId : latest.fromSessionId;
  const peerLabel = formatMemberModelLabel(byId.get(peerId), peerId, true);

  return (
    <div className="sg-handoff-divider" data-testid="session-group-handoff-divider">
      <span
        className={`sg-dot${!isOutgoing && group.activeSessionId === viewingSessionId ? ' is-active' : ''}`}
        aria-hidden="true"
      />
      <span>
        {isOutgoing
          ? isEn
            ? `Losslessly handed off to ${peerLabel}`
            : `已无损交接至 ${peerLabel}`
          : isEn
            ? `Losslessly handed off from ${peerLabel}`
            : `已从 ${peerLabel} 无损交接至此`}
      </span>
    </div>
  );
}
