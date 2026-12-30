import { createContext, useContext, useEffect } from 'react';
import type { PierClient } from '@ai-pier/sdk';
import {
  createSessionReadCursorSyncController,
  type SessionReadCursorSyncControllerOptions,
} from '../useSessionReadCursorSync.ts';

export interface PaneReadReport {
  sessionId: string;
  watermark: string;
  active: boolean;
  /** Higher priority wins if two panes ever report active simultaneously (side-pane=2, main=1). */
  priority?: number;
}

export interface ReadingCoordinator {
  reportPane(paneId: string, report: PaneReadReport): void;
  unregisterPane(paneId: string): void;
  setDisabled(disabled: boolean): void;
  onVisibilityChange(): void;
  dispose(): void;
}

export interface ReadingCoordinatorOptions extends Omit<
  SessionReadCursorSyncControllerOptions,
  'markSessionsRead'
> {
  markSessionsRead: Pick<PierClient, 'markSessionsRead'>['markSessionsRead'];
}

/**
 * Coordinates read-cursor confirmation across mounted session panes (main thread pane
 * and side-pane drawer tabs). Only an actually visible, active, loaded pane reports a
 * readable watermark; background or hidden panes never advance read cursors.
 */
export function createReadingCoordinator(options: ReadingCoordinatorOptions): ReadingCoordinator {
  const controller = createSessionReadCursorSyncController(options);
  const panes = new Map<string, PaneReadReport>();
  let disabled = true;
  let disposed = false;

  const reconcile = () => {
    if (disposed) return;
    let best: PaneReadReport | undefined;
    let bestPriority = -1;
    for (const report of panes.values()) {
      if (!report.active || !report.sessionId || !report.watermark) continue;
      const priority = report.priority ?? 1;
      if (!best || priority > bestPriority) {
        best = report;
        bestPriority = priority;
      }
    }
    if (best) {
      controller.update({
        sessionId: best.sessionId,
        effectiveTs: best.watermark,
        active: true,
        disabled,
      });
    } else {
      controller.update({
        sessionId: '',
        effectiveTs: '',
        active: false,
        disabled,
      });
    }
  };

  return {
    reportPane(paneId, report) {
      if (disposed) return;
      panes.set(paneId, report);
      reconcile();
    },
    unregisterPane(paneId) {
      if (disposed) return;
      if (panes.delete(paneId)) {
        reconcile();
      }
    },
    setDisabled(nextDisabled) {
      if (disposed || disabled === nextDisabled) return;
      disabled = nextDisabled;
      reconcile();
    },
    onVisibilityChange() {
      controller.onVisibilityChange();
    },
    dispose() {
      disposed = true;
      panes.clear();
      controller.dispose();
    },
  };
}

export const ReadingCoordinatorContext = createContext<ReadingCoordinator | null>(null);

/**
 * Hook called by each mounted `SessionThreadPane` (both main workspace and side-pane drawer)
 * to report its actual loaded & visible reading state to the workspace `ReadingCoordinator`.
 */
export function usePaneReadReporter(
  paneId: string,
  report: {
    sessionId: string;
    watermark: string;
    active: boolean;
    priority?: number;
  },
): void {
  const coordinator = useContext(ReadingCoordinatorContext);
  const { sessionId, watermark, active, priority } = report;

  useEffect(() => {
    if (!coordinator) return;
    coordinator.reportPane(paneId, {
      sessionId,
      watermark,
      active,
      ...(priority !== undefined ? { priority } : {}),
    });
  }, [coordinator, paneId, sessionId, watermark, active, priority]);

  useEffect(() => {
    if (!coordinator) return;
    return () => {
      coordinator.unregisterPane(paneId);
    };
  }, [coordinator, paneId]);
}
