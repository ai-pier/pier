import type { Activity } from '@ai-pier/core';
import { transientNoticePresentation } from './flow/transient-notice-presentation.ts';
import { resolveWaitLocale, type WaitLocale } from './flow/waiting-presentation.ts';

export interface TransientNoticeLineProps {
  activity: Pick<Activity, 'state' | 'transientNotice'>;
  locale?: WaitLocale;
  className?: string;
}

/**
 * Non-blocking transient warning/retry strip rendered inside `RunningBar` while
 * `activity.state === 'running'` and `activity.transientNotice` is active.
 * Automatically unmounts when normal output clears the notice or the session exits `running`.
 */
export function TransientNoticeLine({ activity, locale, className }: TransientNoticeLineProps) {
  const resolvedLocale = resolveWaitLocale(locale);
  const presentation = transientNoticePresentation(activity, resolvedLocale);
  if (!presentation) return null;

  return (
    <div
      data-pier-ui=""
      data-transient-notice=""
      data-notice-kind={presentation.kind}
      data-notice-tone={presentation.tone}
      data-notice-attempt={presentation.attempt}
      role="status"
      aria-live="polite"
      title={presentation.tooltip}
      className={
        className
          ? `flow-transient-notice is-${presentation.tone} ${className}`
          : `flow-transient-notice is-${presentation.tone}`
      }
    >
      <span className="flow-transient-notice-glyph" aria-hidden="true">
        <span className="flow-transient-notice-dot" />
      </span>
      <div className="flow-transient-notice-body">
        <span className="flow-transient-notice-headline">{presentation.headline}</span>
        {presentation.detail && (
          <span className="flow-transient-notice-detail">{presentation.detail}</span>
        )}
      </div>
    </div>
  );
}
