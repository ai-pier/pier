import type { ReactNode } from 'react';
import type { Activity, TurnSummary } from '@ai-pier/core';
import { LiveClock } from './flow/LiveClock.tsx';
import { runningBarPresentation, runningSparklePaths } from './flow/run-presentation.ts';
import { transientNoticePresentation } from './flow/transient-notice-presentation.ts';
import { TransientNoticeLine } from './TransientNoticeLine.tsx';
import { WaitingLine } from './WaitingLine.tsx';
import { resolveWaitLocale, type WaitLocale } from './flow/waiting-presentation.ts';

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
  /** Language of status, clock and waiting line. Defaults to the document language, then Chinese. */
  locale?: WaitLocale;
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
  locale,
}: RunningBarProps) {
  const language = resolveWaitLocale(locale);
  const presentation = runningBarPresentation(
    activity,
    turns,
    pendingSince,
    awaitingReply,
    language,
  );
  const transientNotice = transientNoticePresentation(activity, language);
  const waiting = activity.waiting && activity.waiting.length > 0 ? activity.waiting : undefined;
  if (!presentation && !waiting && !transientNotice) return null;
  return (
    <>
      {presentation && (
        <div
          data-pier-ui=""
          data-running-bar=""
          data-activity={presentation.state}
          className={className}
        >
          {leading}
          <span role="status" title={presentation.label}>
            {presentation.label}
          </span>
          <div className="flow-running-controls">
            {presentation.start !== undefined && (
              <LiveClock
                key={presentation.start}
                start={presentation.start}
                locale={language}
                className="flow-running-clock"
              />
            )}
            {trailing}
          </div>
        </div>
      )}
      {transientNotice && <TransientNoticeLine activity={activity} locale={language} />}
      {waiting && <WaitingLine waiting={waiting} locale={language} />}
    </>
  );
}
