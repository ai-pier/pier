import { useEffect, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Detail } from '@ai-pier/core';
import { RunningBar as StatusBar, type RunningBarProps } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { usePierKeys } from './pier-cache.ts';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';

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
  const cache = useQueryClient();
  const keys = usePierKeys();
  const { pick } = useLocale();
  const request = useRef<string>(undefined);
  const busy = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const mutation = useMutation({
    mutationKey: ['interrupt', sessionId, turnId],
    mutationFn: (requestId: string) => client.interrupt(sessionId, turnId, requestId),
    onSettled: () => {
      busy.current = false;
      void cache.invalidateQueries({ queryKey: keys.session(sessionId) });
      void cache.invalidateQueries({ queryKey: keys.catalog });
    },
  });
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
      {mutation.error && (
        <span role="alert" className="run-error">
          {problem(mutation.error)}
        </span>
      )}
      <button
        className="run-interrupt"
        ref={button}
        type="button"
        disabled={stale || mutation.isPending || mutation.isSuccess}
        onClick={() => {
          if (busy.current) return;
          busy.current = true;
          request.current ??= crypto.randomUUID();
          mutation.mutate(request.current);
        }}
      >
        {mutation.isSuccess ? (
          pick('已请求中断', 'Interrupt requested')
        ) : mutation.isPending ? (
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

export function RunningBar({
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
}
