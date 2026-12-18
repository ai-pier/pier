import {
  peerSessionIdPattern,
  type PeerMessageMeta,
  type ParsedSessionMention,
} from '@ai-pier/core';

const modes = {
  'send-back': ['需回传', 'Reply requested'],
  'caller-waits': ['同步等待', 'Sender waiting'],
  none: ['单向', 'One-way'],
} as const;

export function PeerBadge({
  peer,
  onPreviewSession,
  onOpenMention,
}: {
  peer: PeerMessageMeta;
  onPreviewSession?(sessionId: string): void;
  onOpenMention?(mention: ParsedSessionMention): void;
}) {
  const { fromSessionId: id, fromTitle, fromAgent, fromDevice, replyMode } = peer;
  const en =
    typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('en');
  const label = fromTitle || id || fromAgent || 'Agent';
  const mode = replyMode && modes[replyMode][en ? 1 : 0];
  const props = {
    className: 'flow-peer',
    'data-testid': 'message-peer',
    'data-session-id': id,
    'data-reply-mode': replyMode,
    title: [label, fromAgent, fromDevice, id, mode].filter(Boolean).join(' · '),
  };
  const content = (
    <>
      <span>{en ? 'From' : '来自'} · </span>
      <bdi>{label}</bdi>
      {mode && <small>{mode}</small>}
    </>
  );
  if (id && peerSessionIdPattern.test(id) && (onPreviewSession || onOpenMention)) {
    return (
      <button
        {...props}
        type="button"
        onClick={() => {
          if (onPreviewSession) onPreviewSession(id);
          else
            onOpenMention?.({
              sessionId: id,
              title: label,
              agent: fromAgent,
              deviceName: fromDevice,
            });
        }}
      >
        {content}
      </button>
    );
  }
  return <div {...props}>{content}</div>;
}
