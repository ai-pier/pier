import type { Agent, Detail, ProviderProfile } from '@ai-pier/core';
import { Icon } from './sidebar/Icon.tsx';
import { PierSelect } from './primitives/PierSelect.tsx';
import type { PierLocale } from './primitives/shared.ts';

/** Payload handed to a host when the user picks an alternative runtime. */
export interface ReadOnlyRecoveryRuntimeRequest {
  deviceId?: string;
  agent: Agent;
  cwd?: string;
  permissionMode?: string;
}

/** Minimal runtime option; structurally compatible with core `RuntimeSource`. */
export interface ReadOnlyRecoveryRuntimeOption {
  id: Agent;
  label: string;
  canCreate?: boolean;
}

export interface ReadOnlyRecoveryActionsProps {
  detail: Detail;
  locale?: PierLocale;
  offline?: boolean;
  canSwitchProvider?: boolean;
  providers?: readonly ProviderProfile[];
  currentProviderId?: string;
  runtimes?: readonly ReadOnlyRecoveryRuntimeOption[];
  permissionMode?: string;
  onSelectProvider?: (provider: ProviderProfile) => void;
  onSwitchRuntime?: (request: ReadOnlyRecoveryRuntimeRequest) => void;
}

/** "Last used model" chip shown beside the read-only notice. */
export function ReadOnlyLastModelChip({
  model,
  locale = 'zh',
}: {
  model: string;
  locale?: PierLocale;
}) {
  const isEn = locale === 'en';
  return (
    <span className="readonly-model" title={model} data-testid="readonly-last-model">
      {isEn ? 'Last used · ' : '上次使用 · '}
      {model}
    </span>
  );
}

/**
 * Read-only recovery bar shared by Hub web and `<PierSessionEmbed>`:
 * switch channel via Fork and switch runtime. `detail.canFork === true` is
 * the single master gate projected by the adapter; false means the source
 * lacks confirmable ownership/reachability facts.
 */
export function ReadOnlyRecoveryActions({
  detail,
  locale = 'zh',
  offline = false,
  canSwitchProvider = false,
  providers = [],
  currentProviderId,
  runtimes = [],
  permissionMode,
  onSelectProvider,
  onSwitchRuntime,
}: ReadOnlyRecoveryActionsProps) {
  const isEn = locale === 'en';
  if (detail.canFork !== true || (detail.session.device && offline)) return null;
  const currentId = currentProviderId ?? detail.provider ?? detail.session.provider;
  const targets = canSwitchProvider
    ? providers.filter((provider) => provider.id !== currentId)
    : [];
  const alternatives = onSwitchRuntime
    ? runtimes.filter((runtime) => runtime.canCreate && runtime.id !== detail.session.agent)
    : [];
  if (!targets.length && !alternatives.length) return null;
  return (
    <div className="readonly-recovery" data-testid="readonly-recovery-actions">
      {targets.length > 0 && onSelectProvider && (
        <label className="readonly-recovery-action">
          <Icon name="gitBranch" size={14} />
          <span>{isEn ? 'Switch channel (Fork)' : '切换通道（Fork）'}</span>
          <PierSelect
            ariaLabel={isEn ? 'Switch channel (Fork)' : '切换通道（Fork）'}
            title={isEn ? 'Switch channel (Fork)' : '切换通道（Fork）'}
            testId="readonly-provider-select"
            variant="compact"
            locale={locale}
            value=""
            placeholder={isEn ? 'Choose channel' : '选择通道'}
            options={targets.map((provider) => ({
              value: provider.id,
              label: provider.label,
            }))}
            onChange={(nextId) => {
              const target = targets.find((provider) => provider.id === nextId);
              if (target) onSelectProvider(target);
            }}
          />
        </label>
      )}
      {alternatives.length > 0 && (
        <label className="readonly-recovery-action">
          <Icon name="arrowRight" size={14} />
          <span>{isEn ? 'Switch Runtime' : '切换 Runtime'}</span>
          <PierSelect
            ariaLabel={isEn ? 'Switch Runtime' : '切换 Runtime'}
            title={isEn ? 'Switch Runtime' : '切换 Runtime'}
            testId="readonly-runtime-select"
            variant="compact"
            locale={locale}
            value=""
            placeholder={isEn ? 'Choose runtime' : '选择 Runtime'}
            options={alternatives.map((runtime) => ({
              value: runtime.id,
              label: runtime.label,
            }))}
            onChange={(nextId) => {
              const target = alternatives.find((runtime) => runtime.id === nextId);
              if (target)
                onSwitchRuntime?.({
                  ...(detail.session.device && { deviceId: detail.session.device.id }),
                  agent: target.id,
                  cwd: detail.session.cwd,
                  permissionMode,
                });
            }}
          />
        </label>
      )}
    </div>
  );
}
