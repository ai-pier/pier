import { useMemo, useRef, useState } from 'react';
import type { Agent, RuntimeSource } from '@ai-pier/core';
import { generateClientUuid, type StartCaptainRequest } from './api.ts';
import type { CaptainCopy } from './i18n.ts';

export interface CaptainOnboardingProps {
  copy: CaptainCopy;
  runtimes: readonly RuntimeSource[];
  disabled?: boolean;
  onStart: (input: StartCaptainRequest) => Promise<void>;
}

export function CaptainOnboarding({
  copy,
  runtimes,
  disabled = false,
  onStart,
}: CaptainOnboardingProps) {
  const uniqueAgents = useMemo(() => {
    const seen = new Set<Agent>();
    const list: Array<{ agent: Agent; label: string }> = [];
    for (const rt of runtimes) {
      if (!rt.canCreate || seen.has(rt.id)) continue;
      seen.add(rt.id);
      list.push({ agent: rt.id, label: rt.label || rt.id });
    }
    return list;
  }, [runtimes]);

  const [selectedAgent, setSelectedAgent] = useState<Agent | undefined>(uniqueAgents[0]?.agent);
  const [prompt, setPrompt] = useState('');
  const [cwd, setCwd] = useState('');
  const [showCwd, setShowCwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef<string>(generateClientUuid());

  const effectiveAgent = selectedAgent ?? uniqueAgents[0]?.agent;

  const triggerStart = async (initialPrompt?: string) => {
    if (busy || disabled) return;
    setBusy(true);
    setError(null);
    const trimmedPrompt = (initialPrompt ?? prompt).trim();
    const trimmedCwd = cwd.trim();
    try {
      await onStart({
        ...(effectiveAgent && { agent: effectiveAgent }),
        ...(trimmedCwd && { cwd: trimmedCwd }),
        ...(trimmedPrompt && { prompt: trimmedPrompt }),
        requestId: requestIdRef.current,
      });
      requestIdRef.current = generateClientUuid();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pier-cap-onboarding" data-testid="captain-onboarding">
      <div className="pier-cap-onboarding-card">
        <div className="pier-cap-onboarding-badge">{copy.onboardingBadge}</div>
        <h2 className="pier-cap-onboarding-title">{copy.onboardingTitle}</h2>
        <p className="pier-cap-onboarding-desc">{copy.onboardingDesc}</p>

        {uniqueAgents.length > 0 ? (
          <div className="pier-cap-runtime-picker" data-testid="captain-runtime-picker">
            {uniqueAgents.map((item, idx) => {
              const active = effectiveAgent === item.agent;
              return (
                <button
                  key={item.agent}
                  type="button"
                  className={`pier-cap-runtime-choice ${active ? 'is-active' : ''}`}
                  data-testid={`captain-runtime-${item.agent}`}
                  aria-pressed={active}
                  onClick={() => setSelectedAgent(item.agent)}
                >
                  <span>{item.label}</span>
                  {idx === 0 ? <em className="pier-cap-rec-tag">★</em> : null}
                </button>
              );
            })}
          </div>
        ) : (
          <p className="pier-cap-onboarding-hint">{copy.noRuntimeHint}</p>
        )}

        <div className="pier-cap-onboarding-cta-row">
          <button
            type="button"
            className="pier-cap-primary-btn is-lg"
            data-testid="captain-start-btn"
            disabled={busy || disabled}
            onClick={() => void triggerStart()}
          >
            {busy ? copy.onboardingStarting : copy.onboardingCta}
          </button>
          <span className="pier-cap-onboarding-hint">{copy.onboardingHint}</span>
        </div>

        <form
          className="pier-cap-onboarding-input-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            void triggerStart();
          }}
        >
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={copy.onboardingInputPlaceholder}
            disabled={busy || disabled}
            data-testid="captain-onboarding-input"
          />
          <button
            type="submit"
            className="pier-cap-primary-btn is-sm"
            disabled={busy || disabled || !prompt.trim()}
            data-testid="captain-onboarding-send"
          >
            {copy.onboardingSend}
          </button>
        </form>

        <div className="pier-cap-sample-pills">
          {copy.onboardingSamples.map((sample) => (
            <button
              key={sample}
              type="button"
              className="pier-cap-sample-pill"
              disabled={busy || disabled}
              onClick={() => {
                setPrompt(sample);
                void triggerStart(sample);
              }}
            >
              {sample}
            </button>
          ))}
        </div>

        <div className="pier-cap-onboarding-cwd-row">
          <button
            type="button"
            className="pier-cap-text-btn"
            onClick={() => setShowCwd((prev) => !prev)}
          >
            {copy.onboardingAdvancedCwd} {showCwd ? '▴' : '▾'}
          </button>
          {showCwd ? (
            <input
              type="text"
              className="pier-cap-cwd-input"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder={copy.onboardingCwdPlaceholder}
              disabled={busy || disabled}
              data-testid="captain-onboarding-cwd"
            />
          ) : null}
        </div>

        {error ? (
          <div
            className="pier-cap-error-banner"
            role="alert"
            data-testid="captain-onboarding-error"
          >
            {error}
          </div>
        ) : null}
      </div>
    </section>
  );
}
