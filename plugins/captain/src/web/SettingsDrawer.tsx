import { useEffect, useMemo, useState } from 'react';
import type { Agent, RuntimeSource } from '@ai-pier/core';
import type {
  CaptainInboxItem,
  CaptainInstance,
  CaptainPolicyEntry,
  CaptainRouteRecord,
} from '../model.ts';
import type { StartCaptainRequest } from './api.ts';
import type { CaptainCopy, CaptainLocale } from './i18n.ts';
import { PierSelect } from './pier-react.ts';

export interface SettingsDrawerProps {
  open: boolean;
  onClose: () => void;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  copy: CaptainCopy;
  locale: CaptainLocale;
  theme: 'light' | 'dark';
  captains: readonly CaptainInstance[];
  activeCaptain: CaptainInstance | null;
  defaultCaptainId?: string;
  inboxItems: readonly CaptainInboxItem[];
  routes: readonly CaptainRouteRecord[];
  policies: readonly CaptainPolicyEntry[];
  runtimes: readonly RuntimeSource[];
  onUpdateExclusion: (
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ) => Promise<void>;
  onUpsertPolicy: (key: string, value: string) => Promise<void>;
  onDeletePolicy: (key: string) => Promise<void>;
  onCreateCaptain: (input: StartCaptainRequest) => Promise<void>;
  onDeleteCaptain: (id: string) => Promise<void>;
}

const DIGEST_MORNING_KEY = 'digest.morning.enabled';
const DIGEST_EVENING_KEY = 'digest.evening.enabled';

export function SettingsDrawer({
  open,
  onClose,
  pushOverlayLayer,
  copy,
  locale,
  theme,
  captains,
  activeCaptain,
  defaultCaptainId,
  inboxItems,
  routes,
  policies,
  runtimes,
  onUpdateExclusion,
  onUpsertPolicy,
  onDeletePolicy,
  onCreateCaptain,
  onDeleteCaptain,
}: SettingsDrawerProps) {
  const [manualMatterId, setManualMatterId] = useState('');
  const [policyKey, setPolicyKey] = useState('');
  const [policyVal, setPolicyVal] = useState('');
  const [newCaptainName, setNewCaptainName] = useState('');
  const [newCaptainAgent, setNewCaptainAgent] = useState<Agent | undefined>(
    runtimes.find((r) => r.canCreate)?.id ?? runtimes[0]?.id,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !pushOverlayLayer) return;
    return pushOverlayLayer(onClose);
  }, [open, onClose, pushOverlayLayer]);

  const knownMatters = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of inboxItems) {
      if (item.matterId) map.set(item.matterId, item.matterTitle || item.matterId);
    }
    for (const r of routes) {
      if (r.targetMatterId && !map.has(r.targetMatterId)) {
        map.set(r.targetMatterId, r.receipt?.label || r.targetMatterId);
      }
    }
    if (activeCaptain) {
      for (const id of activeCaptain.scope.excludeGroupIds) {
        if (!map.has(id)) map.set(id, id);
      }
      for (const id of activeCaptain.scope.isolatedGroupIds) {
        if (!map.has(id)) map.set(id, id);
      }
    }
    return [...map.entries()].map(([id, title]) => ({ id, title }));
  }, [activeCaptain, inboxItems, routes]);

  const policyMap = useMemo(() => new Map(policies.map((p) => [p.key, p.value])), [policies]);
  const morningEnabled = policyMap.get(DIGEST_MORNING_KEY) !== 'false';
  const eveningEnabled = policyMap.get(DIGEST_EVENING_KEY) !== 'false';
  const visiblePolicies = useMemo(
    () => policies.filter((p) => p.key !== DIGEST_MORNING_KEY && p.key !== DIGEST_EVENING_KEY),
    [policies],
  );

  if (!open) return null;

  const mutedSet = new Set(activeCaptain?.scope.excludeGroupIds ?? []);
  const isolatedSet = new Set(activeCaptain?.scope.isolatedGroupIds ?? []);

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

  return (
    <div
      className="pier-cap-modal-backdrop"
      data-testid="captain-settings-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="pier-cap-settings-modal"
        role="dialog"
        aria-modal="true"
        data-testid="captain-settings-drawer"
      >
        <div className="pier-cap-modal-header">
          <h3>{copy.settingsTitle}</h3>
          <button
            type="button"
            className="pier-cap-icon-close"
            data-testid="captain-settings-close"
            aria-label={copy.settingsClose}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="pier-cap-settings-body">
          {error ? (
            <div className="pier-cap-error-banner" role="alert">
              {error}
            </div>
          ) : null}

          {activeCaptain ? (
            <section className="pier-cap-settings-section" data-testid="captain-exclusions-section">
              <h4>{copy.settingsExclusionsTitle}</h4>
              <p className="pier-cap-settings-desc">{copy.settingsExclusionsDesc}</p>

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
                            className={`pier-cap-tier-btn is-danger ${tier === 'isolated' ? 'is-active' : ''}`}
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
                <div className="pier-cap-settings-empty">{copy.exclusionEmpty}</div>
              )}

              <div className="pier-cap-manual-exclusion-row">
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
                  className="pier-cap-secondary-btn is-sm"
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
                  className="pier-cap-secondary-btn is-sm"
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

          {activeCaptain ? (
            <section className="pier-cap-settings-section" data-testid="captain-digest-settings">
              <h4>{copy.settingsDigestTitle}</h4>
              <label className="pier-cap-toggle-row">
                <input
                  type="checkbox"
                  checked={morningEnabled}
                  disabled={busy}
                  data-testid="captain-digest-morning-toggle"
                  onChange={(e) =>
                    void run(() =>
                      onUpsertPolicy(DIGEST_MORNING_KEY, e.target.checked ? 'true' : 'false'),
                    )
                  }
                />
                <span>{copy.settingsDigestMorning}</span>
              </label>
              <label className="pier-cap-toggle-row">
                <input
                  type="checkbox"
                  checked={eveningEnabled}
                  disabled={busy}
                  data-testid="captain-digest-evening-toggle"
                  onChange={(e) =>
                    void run(() =>
                      onUpsertPolicy(DIGEST_EVENING_KEY, e.target.checked ? 'true' : 'false'),
                    )
                  }
                />
                <span>{copy.settingsDigestEvening}</span>
              </label>
            </section>
          ) : null}

          {activeCaptain ? (
            <section className="pier-cap-settings-section">
              <h4>{copy.settingsPolicyTitle}</h4>
              <p className="pier-cap-settings-desc">{copy.settingsPolicyDesc}</p>
              {visiblePolicies.length > 0 ? (
                <ul className="pier-cap-policy-list">
                  {visiblePolicies.map((p) => (
                    <li key={p.key} className="pier-cap-policy-item">
                      <div className="pier-cap-policy-text">
                        <strong>{p.key}</strong>
                        <span>{p.value}</span>
                      </div>
                      <button
                        type="button"
                        className="pier-cap-text-btn"
                        disabled={busy}
                        onClick={() => void run(() => onDeletePolicy(p.key))}
                      >
                        ×
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="pier-cap-settings-empty">{copy.settingsPolicyEmpty}</div>
              )}
              <form
                className="pier-cap-policy-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const k = policyKey.trim();
                  const v = policyVal.trim();
                  if (!k || !v) return;
                  setPolicyKey('');
                  setPolicyVal('');
                  void run(() => onUpsertPolicy(k, v));
                }}
              >
                <input
                  type="text"
                  value={policyKey}
                  onChange={(e) => setPolicyKey(e.target.value)}
                  placeholder={copy.settingsPolicyKeyPlaceholder}
                  disabled={busy}
                  data-testid="captain-policy-key-input"
                />
                <input
                  type="text"
                  value={policyVal}
                  onChange={(e) => setPolicyVal(e.target.value)}
                  placeholder={copy.settingsPolicyValPlaceholder}
                  disabled={busy}
                  data-testid="captain-policy-val-input"
                />
                <button
                  type="submit"
                  className="pier-cap-primary-btn is-sm"
                  disabled={busy || !policyKey.trim() || !policyVal.trim()}
                  data-testid="captain-policy-add-btn"
                >
                  {copy.settingsPolicyAdd}
                </button>
              </form>
            </section>
          ) : null}

          <section className="pier-cap-settings-section" data-testid="captain-manage-section">
            <h4>{copy.settingsCaptainsTitle}</h4>
            <p className="pier-cap-settings-desc">{copy.settingsCaptainsDesc}</p>
            {captains.length > 0 ? (
              <ul className="pier-cap-policy-list">
                {captains.map((cap) => (
                  <li key={cap.id} className="pier-cap-policy-item">
                    <div className="pier-cap-policy-text">
                      <strong>
                        {cap.name}
                        {cap.id === defaultCaptainId ? ` (${copy.settingsDefaultTag})` : ''}
                      </strong>
                      <span>{cap.agent}</span>
                    </div>
                    {captains.length > 1 ? (
                      <button
                        type="button"
                        className="pier-cap-text-btn"
                        data-testid={`captain-delete-${cap.id}`}
                        disabled={busy}
                        onClick={() => void run(() => onDeleteCaptain(cap.id))}
                      >
                        {copy.settingsDeleteCaptain}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <form
              className="pier-cap-manual-exclusion-row"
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
                placeholder={copy.settingsNewCaptainPlaceholder}
                disabled={busy}
                data-testid="captain-new-name-input"
              />
              {runtimes.length > 1 ? (
                <PierSelect
                  className="pier-cap-switcher"
                  variant="compact"
                  locale={locale}
                  theme={theme}
                  ariaLabel={copy.settingsCreateCaptain}
                  value={
                    newCaptainAgent ??
                    runtimes.find((r) => r.canCreate)?.id ??
                    runtimes[0]?.id ??
                    ''
                  }
                  onChange={(value) => setNewCaptainAgent(value as Agent)}
                  disabled={busy}
                  options={runtimes
                    .filter((r) => r.canCreate)
                    .map((r) => ({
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
                {copy.settingsCreateCaptain}
              </button>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
