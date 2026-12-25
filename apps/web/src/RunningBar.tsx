import { memo, useEffect, useRef } from 'react';
import type { Detail } from '@ai-pier/core';
import { RunningBar as StatusBar, type RunningBarProps } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { useTurnInterrupt } from './useTurnInterrupt.ts';

/** Scope a manual request to the exact observed turn, including its receipt after reconnecting. */
function Interrupt({
  sessionId,
  turnId,
  client,
  stale,
  questionOpen,
}: {
  sessionId: string;
  turnId: string;
  client: PierClient;
  stale: boolean;
  questionOpen: boolean;
}) {
  const { pick } = useLocale();
  const button = useRef<HTMLButtonElement>(null);
  const interrupt = useTurnInterrupt(sessionId, turnId, client);
  useEffect(() => {
    if (questionOpen) return;
    function shortcut(e: KeyboardEvent) {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.defaultPrevented ||
        e.repeat ||
        document.querySelector('dialog[open], [popover]:popover-open, details.head-menu[open]')
      )
        return;
      const target = e.target;
      // Escape in the transcript may belong to its nested image, menu or card controls.
      if (
        target !== document.body &&
        !(target instanceof HTMLElement && target.closest('.composer'))
      )
        return;
      if (button.current && !button.current.disabled) {
        e.preventDefault();
        button.current.click();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [questionOpen]);
  return (
    <>
      {interrupt.error && (
        <span role="alert" className="run-error">
          {problem(interrupt.error)}
        </span>
      )}
      <button
        className="run-interrupt"
        ref={button}
        type="button"
        disabled={stale || interrupt.isPending || interrupt.isSuccess}
        onClick={interrupt.trigger}
      >
        {interrupt.isSuccess ? (
          pick('已请求中断', 'Interrupt requested')
        ) : interrupt.isPending ? (
          pick('正在中断…', 'Interrupting…')
        ) : (
          <>
            {pick('中断', 'Interrupt')} {!questionOpen && <kbd>Esc</kbd>}
          </>
        )}
      </button>
    </>
  );
}

export const RunningBar = memo(function RunningBar({
  detail,
  client,
  stale,
  awaitingReply,
  questionOpen,
}: {
  detail: Detail;
  client: PierClient;
  stale: boolean;
  awaitingReply?: RunningBarProps['awaitingReply'];
  questionOpen: boolean;
}) {
  const { session, turns, interruptibleTurnId } = detail;
  const { locale } = useLocale();
  return (
    <StatusBar
      activity={session.activity}
      turns={turns}
      awaitingReply={awaitingReply}
      locale={locale}
      trailing={
        interruptibleTurnId && (
          <Interrupt
            key={interruptibleTurnId}
            sessionId={session.id}
            turnId={interruptibleTurnId}
            client={client}
            stale={stale}
            questionOpen={questionOpen}
          />
        )
      }
    />
  );
});
