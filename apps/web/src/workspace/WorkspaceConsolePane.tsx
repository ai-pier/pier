import { Suspense, type ComponentProps } from 'react';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import { ThreadSkeleton } from '../ThreadSkeleton.tsx';
import { NewSession, SessionThreadPane } from './lazy-views.ts';

type SessionThreadPaneProps = ComponentProps<typeof SessionThreadPane>;
type NewSessionProps = ComponentProps<typeof NewSession>;

export interface WorkspaceConsolePaneProps {
  selected?: string;
  showCompose: boolean;
  threadProps: SessionThreadPaneProps;
  newSessionKeyValue: string;
  newSessionProps: NewSessionProps;
}

/**
 * Main console workspace pane (active session thread or new-session composer),
 * isolated with view-level `<AppErrorBoundary>` so a chunk or render error in
 * the main pane never tears down the sidebar or top navigation.
 */
export function WorkspaceConsolePane({
  selected,
  showCompose,
  threadProps,
  newSessionKeyValue,
  newSessionProps,
}: WorkspaceConsolePaneProps) {
  if (selected) {
    return (
      <AppErrorBoundary variant="view" section="session-thread" resetKey={selected}>
        <Suspense fallback={<ThreadSkeleton withHeader />}>
          <SessionThreadPane {...threadProps} />
        </Suspense>
      </AppErrorBoundary>
    );
  }
  if (showCompose) {
    return (
      <AppErrorBoundary variant="view" section="new-session" resetKey={newSessionKeyValue}>
        <Suspense fallback={<ThreadSkeleton variant="compose" />}>
          <NewSession key={newSessionKeyValue} {...newSessionProps} />
        </Suspense>
      </AppErrorBoundary>
    );
  }
  return null;
}
