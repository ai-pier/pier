import { useEffect, useMemo, useState } from 'react';
import type { Agent, RuntimeSource } from '@ai-pier/core';
import type {
  CaptainBootstrapDigestEntry,
  CaptainDecisionCard,
  CaptainInstance,
  CaptainRunningMatterSummary,
  CaptainTriagePolicy,
} from '../model.ts';
import type {
  HandoverCaptainApiResponse,
  HandoverCaptainRequest,
  StartCaptainRequest,
} from './api.ts';
import { HandoverSection } from './HandoverSection.tsx';
import type { CaptainCopy, CaptainLocale } from './i18n.ts';
import { PierSelect } from './pier-react.ts';
import { StandalonePolicySection } from './StandalonePolicySection.tsx';

export interface PolicyDrawerProps {
  open: boolean;
  visible?: boolean;
  onClose: () => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  copy: CaptainCopy;
  locale: CaptainLocale;
  theme: 'light' | 'dark';
  captain: CaptainInstance | null;
  captains: readonly CaptainInstance[];
  decisions: readonly CaptainDecisionCard[];
  runningMatters: readonly CaptainRunningMatterSummary[];
  digestEntries: readonly CaptainBootstrapDigestEntry[];
  policies: readonly CaptainTriagePolicy[];
  runtimes: readonly RuntimeSource[];
  onDeletePolicy: (policyId: string) => Promise<void>;
  onUpdateExclusion: (
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ) => Promise<void>;
  onSetStandaloneWatch?: (enabled: boolean) => Promise<void>;
  onUpdateSessionMute?: (sessionId: string, mode: 'mute' | 'unmute') => Promise<void>;
  onCreateCaptain: (input: StartCaptainRequest) => Promise<void>;
  onHandoverCaptain?: (input: HandoverCaptainRequest) => Promise<HandoverCaptainApiResponse>;
  onDeleteCaptain: (id: string) => Promise<void>;
}

export function PolicyDrawer({
  open,
  visible = true,
  onClose,
  pushOverlayLayer,
  copy,
  locale,
  theme,
  captain,
  captains,
  decisions,
  runningMatters,
  digestEntries,
  policies,
  runtimes,
  onDeletePolicy,
  onUpdateExclusion,
  onSetStandaloneWatch,
  onUpdateSessionMute,
  onCreateCaptain,
  onHandoverCaptain,
  onDeleteCaptain,
}: PolicyDrawerProps) {
  const [manualMatterId, setManualMatterId] = useState('');
  const [newCaptainName, setNewCaptainName] = useState('');
  const [newCaptainAgent, setNewCaptainAgent] = useState<Agent | undefined>(
    runtimes.find((r) => r.canCreate)?.id ?? runtimes[0]?.id,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveOpen = open && visible;

  useEffect(() => {
    if (!effectiveOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    const popOverlay = pushOverlayLayer?.(onClose);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      popOverlay?.();
    };
  }, [effectiveOpen, onClose, pushOverlayLayer]);

  const knownMatters = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of runningMatters) {
      map.set(m.matterId, m.title || m.matterId);
    }
    for (const d of decisions) {
      if (d.matterId && !map.has(d.matterId)) {
        map.set(d.matterId, d.matterTitle || d.matterId);
      }
    }
    for (const e of digestEntries) {
      if (e.matterId && !map.has(e.matterId)) {
        map.set(e.matterId, e.matterTitle || e.title || e.matterId);
      }
    }
    if (captain) {
      for (const id of captain.scope.excludeGroupIds) {
        if (!map.has(id)) map.set(id, id);
      }
      for (const id of captain.scope.isolatedGroupIds) {
        if (!map.has(id)) map.set(id, id);
      }
    }
    return [...map.entries()].map(([id, title]) => ({ id, title }));
  }, [captain, decisions, digestEntries, runningMatters]);

  if (!effectiveOpen) return null;

  const mutedSet = new Set(captain?.scope.excludeGroupIds ?? []);
  const isolatedSet = new Set(captain?.scope.isolatedGroupIds ?? []);

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setMatterTier = async (matterId: string, tier: 'normal' | 'muted' | 'isolated') => {
    await run(async () => {
      if (tier === 'normal') {
        if (mutedSet.has(matterId)) await onUpdateExclusion(matterId, 'unmute');
        if (isolatedSet.has(matterId)) await onUpdateExclusion(matterId, 'unisolate');
      } else if (tier === 'muted') {
        if (isolatedSet.has(matterId)) await onUpdateExclusion(matterId, 'unisolate');
        await onUpdateExclusion(matterId, 'mute');
      } else {
        if (mutedSet.has(matterId)) await onUpdateExclusion(matterId, 'unmute');
        await onUpdateExclusion(matterId, 'isolate');
      }
    });
  };

  const formatPolicyAction = (action: CaptainTriagePolicy['action']): string => {
    switch (action) {
      case 'ignore':
        return copy.drawerPolicyActionIgnore;
      case 'decision':
        return copy.drawerPolicyActionDecision;
      default:
        return copy.drawerPolicyActionDigest;
    }
  };

  const formatPolicyKind = (kind: CaptainTriagePolicy['patternKind']): string => {
    switch (kind) {
      case 'matter':
        return copy.drawerPolicyKindMatter;
      case 'category':
        return copy.drawerPolicyKindCategory;
      case 'keyword':
        return copy.drawerPolicyKindKeyword;
      default:
        return copy.drawerPolicyKindSource;
    }
  };

  const creatableRuntimes = runtimes.filter((r) => r.canCreate);

  return (
    <>
      <div
        className="pier-cap-drawer-backdrop"
        data-testid="captain-policy-backdrop"
        onClick={onClose}
      />
      <aside
        className="pier-cap-policy-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={copy.drawerTitle}
        data-testid="captain-policy-drawer"
      >
        <div className="pier-cap-drawer-head">
          <h3>{copy.drawerTitle}</h3>
          <button
            type="button"
            className="pier-cap-link-quiet"
            data-testid="captain-policy-drawer-close"
            onClick={onClose}
          >
            {copy.drawerClose} ✕
          </button>
        </div>

        <div className="pier-cap-drawer-body">
          {error ? (
            <div className="pier-cap-error-banner is-inline" role="alert">
              {error}
            </div>
          ) : null}

          <section className="pier-cap-drawer-card">
            <h4>{copy.drawerL0Title}</h4>
            <p className="pier-cap-drawer-desc">{copy.drawerL0Desc}</p>
          </section>

          {captain && onHandoverCaptain ? (
            <HandoverSection
              copy={copy}
              captain={captain}
              busy={busy}
              onHandoverCaptain={onHandoverCaptain}
              onError={setError}
              onBusyChange={setBusy}
            />
          ) : null}

          <section
            className="pier-cap-drawer-section"
            data-testid="captain-triage-policies-section"
          >
            <h4>{copy.drawerL1Title(policies.length)}</h4>
            {policies.length === 0 ? (
              <div className="pier-cap-drawer-empty" data-testid="captain-triage-policies-empty">
                {copy.drawerL1Empty}
              </div>
            ) : (
              <ul className="pier-cap-policy-list">
                {policies.map((policy) => (
                  <li
                    key={policy.id}
                    className="pier-cap-policy-item"
                    data-testid={`captain-triage-policy-${policy.id}`}
                  >
                    <div className="pier-cap-policy-main">
                      <div className="pier-cap-policy-badges">
                        <span className="pier-cap-tray-pill">
                          {formatPolicyKind(policy.patternKind)}
                        </span>
                        <span className="pier-cap-tray-pill is-accent">
                          {formatPolicyAction(policy.action)}
                        </span>
                      </div>
                      <div className="pier-cap-policy-note">
                        {policy.note || policy.patternValue}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="pier-cap-text-btn"
                      data-testid={`captain-delete-policy-${policy.id}`}
                      disabled={busy}
                      onClick={() => void run(() => onDeletePolicy(policy.id))}
                    >
                      {copy.drawerPolicyDelete}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {captain ? (
            <section className="pier-cap-drawer-section" data-testid="captain-exclusions-section">
              <h4>{copy.drawerExclusionsTitle}</h4>
              <p className="pier-cap-drawer-desc">{copy.drawerExclusionsDesc}</p>

              {knownMatters.length > 0 ? (
                <div className="pier-cap-exclusion-list">
                  {knownMatters.map((m) => {
                    const tier: 'normal' | 'muted' | 'isolated' = isolatedSet.has(m.id)
                      ? 'isolated'
                      : mutedSet.has(m.id)
                        ? 'muted'
                        : 'normal';
                    return (
                      <div
                        key={m.id}
                        className="pier-cap-exclusion-row"
                        data-testid={`captain-exclusion-row-${m.id}`}
                        data-tier={tier}
                      >
                        <div className="pier-cap-exclusion-label">
                          <strong>{m.title}</strong>
                          <span>{m.id}</span>
                        </div>
                        <div className="pier-cap-tier-group">
                          <button
                            type="button"
                            className={`pier-cap-tier-btn ${tier === 'normal' ? 'is-active' : ''}`}
                            data-testid={`captain-tier-normal-${m.id}`}
                            disabled={busy}
                            onClick={() => void setMatterTier(m.id, 'normal')}
                          >
                            {copy.exclusionNormal}
                          </button>
                          <button
                            type="button"
                            className={`pier-cap-tier-btn ${tier === 'muted' ? 'is-active' : ''}`}
                            data-testid={`captain-tier-muted-${m.id}`}
                            disabled={busy}
                            onClick={() => void setMatterTier(m.id, 'muted')}
                          >
                            {copy.exclusionMuted}
                          </button>
                          <button
                            type="button"
                            className={`pier-cap-tier-btn is-danger ${
                              tier === 'isolated' ? 'is-active' : ''
                            }`}
                            data-testid={`captain-tier-isolated-${m.id}`}
                            disabled={busy}
                            onClick={() => void setMatterTier(m.id, 'isolated')}
                          >
                            {copy.exclusionIsolated}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="pier-cap-drawer-empty">{copy.exclusionEmpty}</div>
              )}

              <div className="pier-cap-manual-row">
                <input
                  type="text"
                  value={manualMatterId}
                  onChange={(e) => setManualMatterId(e.target.value)}
                  placeholder={copy.exclusionAddPlaceholder}
                  disabled={busy}
                  data-testid="captain-manual-exclusion-input"
                />
                <button
                  type="button"
                  className="pier-cap-mini-btn"
                  data-testid="captain-manual-mute-btn"
                  disabled={busy || !manualMatterId.trim()}
                  onClick={() => {
                    const id = manualMatterId.trim();
                    setManualMatterId('');
                    void setMatterTier(id, 'muted');
                  }}
                >
                  {copy.exclusionAddMute}
                </button>
                <button
                  type="button"
                  className="pier-cap-mini-btn"
                  data-testid="captain-manual-isolate-btn"
                  disabled={busy || !manualMatterId.trim()}
                  onClick={() => {
                    const id = manualMatterId.trim();
                    setManualMatterId('');
                    void setMatterTier(id, 'isolated');
                  }}
                >
                  {copy.exclusionAddIsolate}
                </button>
              </div>
            </section>
          ) : null}

          {captain && onSetStandaloneWatch && onUpdateSessionMute ? (
            <StandalonePolicySection
              captain={captain}
              copy={copy}
              busy={busy}
              onToggleStandaloneWatch={(enabled) => run(() => onSetStandaloneWatch(enabled))}
              onUpdateSessionMute={(sid, mode) => run(() => onUpdateSessionMute(sid, mode))}
            />
          ) : null}

          <section className="pier-cap-drawer-section" data-testid="captain-manage-section">
            <h4>{copy.drawerCaptainsTitle}</h4>
            <p className="pier-cap-drawer-desc">{copy.drawerCaptainsDesc}</p>

            {captains.length > 0 ? (
              <ul className="pier-cap-policy-list">
                {captains.map((cap) => (
                  <li key={cap.id} className="pier-cap-policy-item">
                    <div className="pier-cap-policy-main">
                      <strong>
                        {cap.name}
                        {cap.id === captain?.id ? ` (${copy.drawerDefaultTag})` : ''}
                      </strong>
                      <span className="pier-cap-drawer-sub">{cap.agent}</span>
                    </div>
                    {captains.length > 1 ? (
                      <button
                        type="button"
                        className="pier-cap-text-btn"
                        data-testid={`captain-delete-${cap.id}`}
                        disabled={busy}
                        onClick={() => void run(() => onDeleteCaptain(cap.id))}
                      >
                        {copy.drawerDeleteCaptain}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <form
              className="pier-cap-manual-row"
              onSubmit={(e) => {
                e.preventDefault();
                const name = newCaptainName.trim();
                if (!name) return;
                setNewCaptainName('');
                void run(() =>
                  onCreateCaptain({
                    name,
                    ...(newCaptainAgent && { agent: newCaptainAgent }),
                  }),
                );
              }}
            >
              <input
                type="text"
                value={newCaptainName}
                onChange={(e) => setNewCaptainName(e.target.value)}
                placeholder={copy.drawerNewCaptainPlaceholder}
                disabled={busy}
                data-testid="captain-new-name-input"
              />
              {creatableRuntimes.length > 1 ? (
                <PierSelect
                  className="pier-cap-select"
                  variant="compact"
                  locale={locale}
                  theme={theme}
                  ariaLabel={copy.drawerCreateCaptain}
                  value={newCaptainAgent ?? creatableRuntimes[0]?.id ?? ''}
                  onChange={(value) => setNewCaptainAgent(value as Agent)}
                  disabled={busy}
                  options={creatableRuntimes.map((r) => ({
                    value: r.id,
                    label: r.label || r.id,
                  }))}
                />
              ) : null}
              <button
                type="submit"
                className="pier-cap-primary-btn is-sm"
                disabled={busy || !newCaptainName.trim()}
                data-testid="captain-create-extra-btn"
              >
                {copy.drawerCreateCaptain}
              </button>
            </form>
          </section>
        </div>
      </aside>
    </>
  );
}
