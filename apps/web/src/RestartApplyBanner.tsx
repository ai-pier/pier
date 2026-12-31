import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { getSharedRecoveryController } from './maintenance/index.ts';
import {
  AGENT_RESTART_PROMPT_EN,
  AGENT_RESTART_PROMPT_ZH,
  BANNER_TEXT,
  copyPromptText,
  isTransientOutage,
} from './restart-banner-utils.ts';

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
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const t = (text: Bilingual) => text[isEn ? 'en' : 'zh'];
  const pollPath = scope === 'plugin' ? '/api/plugin-management' : '/api/runtime-management';

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!restartRequired) {
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setPhase('idle');
      setErrorMessage('');
    }
  }, [restartRequired]);

  async function recover(runId: number) {
    setPhase('recovered');
    await Promise.all(RECOVERY_KEYS.map((queryKey) => cache.invalidateQueries({ queryKey })));
    if (runId === runIdRef.current) setPhase('idle');
  }

  async function waitForRecovery(runId: number) {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    let domainFailure: unknown;

    const result = await getSharedRecoveryController().waitForReady<boolean>({
      reason: 'restarting',
      deadlineMs: WAIT_DEADLINE_MS,
      signal: controller.signal,
      verifyDomain: async (_ready, { observedOutage }) => {
        if (runId !== runIdRef.current) return { done: true, value: false };
        try {
          const snapshot = await api.requestJson<RestartSnapshot>(pollPath);
          if (runId !== runIdRef.current) return { done: true, value: false };
          if (snapshot.restartRequired === false || observedOutage) {
            return { done: true, value: true };
          }
          return { done: false };
        } catch (error) {
          if (isTransientOutage(error)) {
            return { done: false, transientOutage: true };
          }
          domainFailure = error;
          return { done: true, value: false };
        }
      },
    });

    if (runId !== runIdRef.current) return;
    if (result.status === 'aborted') return;
    if (result.status === 'timeout') {
      setPhase('error');
      setErrorMessage(t(BANNER_TEXT.timeout));
      return;
    }
    if (result.status === 'unauthorized' || domainFailure !== undefined) {
      setPhase('error');
      setErrorMessage(t(BANNER_TEXT.recoveryUnknown));
      return;
    }
    if (result.value) {
      await recover(runId);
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
