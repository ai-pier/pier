import type { ButtonHTMLAttributes, Ref } from 'react';
import type { Agent } from '@ai-pier/core';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';

export function ExecutionPanelTrigger({
  buttonRef,
  testId,
  panelOpen,
  isProxy,
  showProviderSection,
  forkArmed,
  canOpen,
  mode,
  agent,
  agentLabel,
  runtimeLabel,
  providerShort,
  modelLabel,
  modelConfigurable,
  modelDisabled,
  effortLabel,
  serviceTierLabel,
  permissionLabel,
  isElevatedPermission,
  isEn,
  referenceProps,
}: {
  buttonRef: Ref<HTMLButtonElement>;
  testId: string;
  panelOpen: boolean;
  isProxy: boolean;
  showProviderSection: boolean;
  forkArmed: boolean;
  canOpen: boolean;
  mode: 'session' | 'create';
  agent: Agent;
  agentLabel?: string;
  runtimeLabel: string;
  providerShort: string;
  modelLabel?: string;
  modelConfigurable: boolean;
  modelDisabled: boolean;
  effortLabel?: string;
  serviceTierLabel?: string;
  permissionLabel?: string;
  isElevatedPermission: boolean;
  isEn: boolean;
  referenceProps: Record<string, unknown>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={testId}
      className={
        'exec-trigger' +
        (panelOpen ? ' is-open' : '') +
        (isProxy && showProviderSection ? ' is-proxy' : '') +
        (forkArmed ? ' is-armed' : '')
      }
      disabled={!canOpen}
      {...(referenceProps as ButtonHTMLAttributes<HTMLButtonElement>)}
    >
      <span className="exec-seg exec-seg-runtime">
        {agent && <AgentLogo agent={agent} label={agentLabel} size="sm" decorative />}
        <span>{runtimeLabel}</span>
      </span>

      {showProviderSection && (mode !== 'create' || isProxy || forkArmed) && (
        <>
          <span className="exec-dot-sep" aria-hidden="true">
            ·
          </span>
          <span
            className={
              'exec-seg exec-seg-provider' +
              (isProxy ? ' is-proxy' : '') +
              (forkArmed ? ' is-armed' : '')
            }
          >
            {forkArmed && <Icon name="gitBranch" size={12} />}
            {isProxy && !forkArmed && <span className="ctrl-dot is-proxy" aria-hidden="true" />}
            <span className="exec-provider-name">
              {forkArmed ? `Fork → ${providerShort}` : providerShort}
            </span>
          </span>
        </>
      )}

      {(modelLabel || (modelConfigurable && !modelDisabled)) && (
        <>
          <span className="exec-dot-sep" aria-hidden="true">
            ·
          </span>
          <span className="exec-seg exec-seg-model">
            <span className="exec-model-name">
              {modelLabel ?? (isEn ? 'Default Model' : '默认模型')}
            </span>
            {effortLabel && <span className="exec-effort-tag">{effortLabel}</span>}
            {serviceTierLabel && (
              <span className="exec-tier-tag" data-testid="exec-service-tier-tag">
                {serviceTierLabel}
              </span>
            )}
          </span>
        </>
      )}

      {permissionLabel && (
        <>
          <span className="exec-dot-sep" aria-hidden="true">
            ·
          </span>
          <span className={'exec-seg exec-seg-perm' + (isElevatedPermission ? ' is-elevated' : '')}>
            <Icon name="shield" size={12} />
            <span>{permissionLabel}</span>
          </span>
        </>
      )}

      <Icon name="chevronDown" size={12} />
    </button>
  );
}
