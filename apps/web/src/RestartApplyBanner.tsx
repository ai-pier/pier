import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import {
  AGENT_RESTART_PROMPT_EN,
  AGENT_RESTART_PROMPT_ZH,
  BANNER_TEXT,
  copyPromptText,
  isTransientOutage,
} from './restart-banner-utils.ts';

const FIRST_POLL_DELAY_MS = 1200;
const MAX_POLL_DELAY_MS = 6000;
const WAIT_DEADLINE_MS = 120_000;
const COPY_FEEDBACK_MS = 2000;

type Phase = 'idle' | 'submitting' | 'waiting' | 'recovered' | 'error';
type Scope = 'plugin' | 'runtime';

interface RestartSnapshot {
  restartRequired?: boolean;
}

type Bilingual = { zh: string; en: string };

export interface RestartApplyBannerProps {
  api: PierClient;
  scope: Scope;
  canSelfRestart: boolean;
  restartRequired: boolean;
}

const RECOVERY_KEYS = [
  ['plugin-management'],
  ['runtime-management'],
  ['plugins-visible'],
  ['runtimes-visible'],
] as const;

export function RestartApplyBanner({
  api,
  scope,
  canSelfRestart,
  restartRequired,
}: RestartApplyBannerProps) {
  const { isEn } = useLocale();
  const cache = useQueryClient();
  const [phase, setPhase] = useState<Phase>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [copied, setCopied] = useState(false);
  const runIdRef = useRef(0);
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const t = (text: Bilingual) => text[isEn ? 'en' : 'zh'];
  const pollPath = scope === 'plugin' ? '/api/plugin-management' : '/api/runtime-management';

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      runIdRef.current += 1;
      timers.forEach((id) => clearTimeout(id));
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!restartRequired) {
      runIdRef.current += 1;
      setPhase('idle');
      setErrorMessage('');
    }
  }, [restartRequired]);

  function schedule(delay: number): Promise<void> {
    return new Promise((resolve) => {
      const id = setTimeout(resolve, delay);
      timersRef.current.push(id);
    });
  }

  async function recover(runId: number) {
    setPhase('recovered');
    await Promise.all(RECOVERY_KEYS.map((queryKey) => cache.invalidateQueries({ queryKey })));
    if (runId === runIdRef.current) setPhase('idle');
  }

  async function waitForRecovery(runId: number) {
    const startedAt = Date.now();
    let delay = FIRST_POLL_DELAY_MS;
    let observedOutage = false;
    while (runId === runIdRef.current) {
      if (Date.now() - startedAt > WAIT_DEADLINE_MS) {
        setPhase('error');
        setErrorMessage(t(BANNER_TEXT.timeout));
        return;
      }
      await schedule(delay);
      if (runId !== runIdRef.current) return;
      try {
        const snapshot = await api.requestJson<RestartSnapshot>(pollPath);
        if (runId !== runIdRef.current) return;
        if (snapshot.restartRequired === false || observedOutage) {
          await recover(runId);
          return;
        }
        delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
      } catch (error) {
        if (runId !== runIdRef.current) return;
        if (isTransientOutage(error)) {
          observedOutage = true;
          delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
          continue;
        }
        setPhase('error');
        setErrorMessage(t(BANNER_TEXT.recoveryUnknown));
        return;
      }
    }
  }

  async function requestRestart() {
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    setErrorMessage('');
    setPhase('submitting');
    try {
      await api.requestJson('/api/workspace/restart', { method: 'POST' });
    } catch (error) {
      if (
        error instanceof PierClientError &&
        error.status === 409 &&
        error.code === 'restart_in_progress'
      ) {
        // A restart is already underway; join the polling loop instead of failing.
      } else {
        setPhase('error');
        setErrorMessage(
          error instanceof PierClientError && error.message
            ? error.message
            : t(BANNER_TEXT.requestFailed),
        );
        return;
      }
    }
    if (runId !== runIdRef.current) return;
    setPhase('waiting');
    await waitForRecovery(runId);
  }

  async function copyPrompt() {
    const ok = await copyPromptText(isEn ? AGENT_RESTART_PROMPT_EN : AGENT_RESTART_PROMPT_ZH);
    if (!ok) {
      setErrorMessage(t(BANNER_TEXT.copyFailed));
      return;
    }
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
  }

  if (!restartRequired) return null;

  const busy = phase === 'submitting' || phase === 'waiting' || phase === 'recovered';
  const progress =
    phase === 'submitting' || phase === 'waiting'
      ? t(BANNER_TEXT.progress)
      : phase === 'recovered'
        ? t(BANNER_TEXT.recovered)
        : '';
  const primaryLabel =
    phase === 'submitting' || phase === 'waiting'
      ? t(BANNER_TEXT.restarting)
      : t(BANNER_TEXT.restartNow);

  return (
    <div
      className={
        'restart-banner' + (canSelfRestart ? ' restart-banner--capable' : ' restart-banner--manual')
      }
      role="status"
      aria-live="polite"
      data-testid="restart-apply-banner"
    >
      <div className="restart-banner__head">
        <span
          className={busy && phase !== 'recovered' ? 'restart-banner__spin' : undefined}
          aria-hidden="true"
        >
          <Icon name="refresh" size={16} />
        </span>
        <strong>{t(BANNER_TEXT.title)}</strong>
      </div>
      <p className="restart-banner__text">
        {t(canSelfRestart ? BANNER_TEXT.capable : BANNER_TEXT.manual)}
      </p>
      {phase === 'error' && errorMessage && (
        <p className="restart-banner__error" role="alert">
          {errorMessage}
        </p>
      )}
      <div className="restart-banner__actions">
        {canSelfRestart && (
          <button
            type="button"
            className="btn btn-primary restart-banner__primary"
            data-testid="restart-now-button"
            disabled={busy}
            onClick={() => void requestRestart()}
          >
            {primaryLabel}
          </button>
        )}
        <button
          type="button"
          className={
            'btn restart-banner__copy' +
            (canSelfRestart ? '' : ' btn-primary restart-banner__primary')
          }
          data-testid="restart-copy-prompt"
          onClick={() => void copyPrompt()}
        >
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          {copied ? t(BANNER_TEXT.copied) : t(BANNER_TEXT.copy)}
        </button>
        {phase === 'error' && canSelfRestart && (
          <button
            type="button"
            className="btn"
            data-testid="restart-retry-button"
            onClick={() => void requestRestart()}
          >
            {t(BANNER_TEXT.retry)}
          </button>
        )}
      </div>
      {progress && <p className="restart-banner__progress">{progress}</p>}
      <p className="restart-banner__hint">
        {t(BANNER_TEXT.hintPrefix)}
        <code>pier connect --restart</code>
        {t(BANNER_TEXT.hintSuffix)}
      </p>
    </div>
  );
}
