export interface SessionMessageJumpTarget {
  sessionId: string;
  messageId: string;
  nonce: number;
}

type JumpListener = (target: SessionMessageJumpTarget) => void;

let nextNonce = 1;
let pendingJump: SessionMessageJumpTarget | undefined;
const listeners = new Set<JumpListener>();

/**
 * Queue a cross-component jump to `(sessionId, messageId)` without coupling
 * Sidebar / CommandPalette to Workspace.tsx props.
 */
export function requestSessionMessageJump(sessionId: string, messageId: string): void {
  if (!sessionId || !messageId) return;
  const target: SessionMessageJumpTarget = {
    sessionId,
    messageId,
    nonce: nextNonce++,
  };
  pendingJump = target;
  for (const listener of [...listeners]) {
    listener(target);
  }
}

/** Consume any pending jump matching `sessionId` (clears the slot on match). */
export function consumePendingMessageJump(sessionId: string): SessionMessageJumpTarget | undefined {
  if (!pendingJump || pendingJump.sessionId !== sessionId) return undefined;
  const target = pendingJump;
  pendingJump = undefined;
  return target;
}

export function subscribeSessionMessageJump(listener: JumpListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
