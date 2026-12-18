import type { ProviderProfile } from '@ai-pier/core';
import type { RuntimeChoice } from './ExecutionPanel.tsx';
import type { ComposerProps } from './useReplyComposer.ts';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';

/** Recovery creates a new session; it never enables input on the read-only source. */
export function ReadOnlyRecoveryActions({
  detail,
  offline,
  canSwitchProvider,
  providers,
  currentProviderId,
  runtimes,
  permissionMode,
  onSelectProvider,
  onSwitchRuntime,
}: Pick<ComposerProps, 'detail' | 'offline' | 'onSwitchRuntime'> & {
  canSwitchProvider: boolean;
  providers: readonly ProviderProfile[];
  currentProviderId: string;
  runtimes: readonly RuntimeChoice[];
  permissionMode?: string;
  onSelectProvider(provider: ProviderProfile): void;
}) {
  const { isEn } = useLocale();
  // canFork is the single recovery capability projected by the adapter: false means
  // the source lacks reachable directory/history or confirmable ownership facts.
  // Shared views are sanitized to canFork=false and never receive onSwitchRuntime,
  // so this master gate also keeps workspace actions off shared read-only sessions.
  if (detail.canFork !== true || (detail.session.device && offline)) return null;
  const targets = canSwitchProvider
    ? providers.filter((provider) => provider.id !== currentProviderId)
    : [];
  const alternatives = onSwitchRuntime
    ? runtimes.filter((runtime) => runtime.canCreate && runtime.id !== detail.session.agent)
    : [];
  if (!targets.length && !alternatives.length) return null;
  return (
    <div className="readonly-recovery" data-testid="readonly-recovery-actions">
      {targets.length > 0 && (
        <label className="readonly-recovery-action">
          <Icon name="gitBranch" size={14} />
          <span>{isEn ? 'Switch channel (Fork)' : '切换通道（Fork）'}</span>
          <select
            aria-label={isEn ? 'Switch channel (Fork)' : '切换通道（Fork）'}
            data-testid="readonly-provider-select"
            value=""
            onChange={(event) => {
              const target = targets.find((provider) => provider.id === event.target.value);
              if (target) onSelectProvider(target);
            }}
          >
            <option value="" disabled>
              {isEn ? 'Choose channel' : '选择通道'}
            </option>
            {targets.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {alternatives.length > 0 && (
        <label className="readonly-recovery-action">
          <Icon name="arrowRight" size={14} />
          <span>{isEn ? 'Switch Runtime' : '切换 Runtime'}</span>
          <select
            aria-label={isEn ? 'Switch Runtime' : '切换 Runtime'}
            data-testid="readonly-runtime-select"
            value=""
            onChange={(event) => {
              const target = alternatives.find((runtime) => runtime.id === event.target.value);
              if (target)
                onSwitchRuntime?.({
                  ...(detail.session.device && { deviceId: detail.session.device.id }),
                  agent: target.id,
                  cwd: detail.session.cwd,
                  permissionMode,
                });
            }}
          >
            <option value="" disabled>
              {isEn ? 'Choose runtime' : '选择 Runtime'}
            </option>
            {alternatives.map((runtime) => (
              <option key={runtime.id} value={runtime.id}>
                {runtime.label}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}
