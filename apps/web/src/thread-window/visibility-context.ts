import { createContext, useContext } from 'react';

/**
 * Propagates true pane visibility from Workspace / SidePaneHost into `SessionThreadPane` and
 * `Transcript` so hidden/collapsed drawer tabs and background views suspend DOM measurements
 * and background query refetches without unmounting preserved scroll state.
 */
export const ThreadVisibilityContext = createContext<boolean>(true);

export function useThreadVisibility(): boolean {
  return useContext(ThreadVisibilityContext);
}
