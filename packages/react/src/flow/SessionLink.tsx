import { createContext, type ReactNode } from 'react';
export { parseWorkspaceSessionLink } from './session-link.ts';

export const SessionLinkHandler = createContext<((sessionId: string) => void) | undefined>(
  undefined,
);

export function SessionLinkChip({
  sessionId,
  children,
  onPreview,
}: {
  sessionId: string;
  children?: ReactNode;
  onPreview: (sessionId: string) => void;
}) {
  return (
    <button
      type="button"
      className="flow-mention-inline is-interactive"
      data-testid="session-markdown-link"
      data-session-id={sessionId}
      title={sessionId}
      onClick={() => onPreview(sessionId)}
    >
      <span>{children}</span>
    </button>
  );
}
