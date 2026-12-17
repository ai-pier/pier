import type { ReactNode } from 'react';
import type { Activity, TurnSummary } from '@ai-pier/core';
import { LiveClock } from './flow/LiveClock.tsx';
import { runningBarPresentation, runningSparklePaths } from './flow/run-presentation.ts';

export interface RunningBarProps {
  activity: Activity;
  turns?: readonly TurnSummary[];
  /** A host-owned send still awaiting a native result; does not claim an agent phase. */
  pendingSince?: number;
  /** An acknowledged input with no observed reply yet. */
  awaitingReply?: { since?: number };
  className?: string;
  /** A branded icon, or null to hide the preset's icon. */
  leading?: ReactNode;
  /** Host-owned controls shown after the clock. */
  trailing?: ReactNode;
}
function Sparkles() {
  return (
    <svg
      aria-hidden="true"
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <g>
        {runningSparklePaths.map((path) => (
          <path key={path} d={path} />
        ))}
      </g>
    </svg>
  );
}

export function RunningBar({
  activity,
  turns,
  pendingSince,
  awaitingReply,
  leading = <Sparkles />,
  trailing,
  className,
}: RunningBarProps) {
  const presentation = runningBarPresentation(activity, turns, pendingSince, awaitingReply);
  if (!presentation) return null;
  const { state, label, start } = presentation;
  return (
    <div data-pier-ui="" data-running-bar="" data-activity={state} className={className}>
      {leading}
      <span role="status" title={label}>
        {label}
      </span>
      <div className="flow-running-controls">
        {start !== undefined && (
          <LiveClock key={start} start={start} className="flow-running-clock" />
        )}
        {trailing}
      </div>
    </div>
  );
}
