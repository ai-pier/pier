import type { ProviderProfile } from '@ai-pier/core';
import { Icon } from './Icon.tsx';

function wireLabel(wireApi?: string) {
  if (wireApi === 'openai-responses') return 'Responses';
  if (wireApi === 'anthropic-messages') return 'Messages';
  if (wireApi === 'openai-chat' || wireApi === 'openai-chat-completions') return 'Chat';
  return wireApi ?? '';
}

function hostFromUrl(baseUrl?: string) {
  if (!baseUrl) return '';
  try {
    const parsed = new URL(baseUrl);
    return parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '');
  } catch {
    return baseUrl;
  }
}

export function ExecutionPanelProviders({
  mode,
  providers,
  providerId,
  currentProviderId,
  forkArmed,
  isEn,
  onSelectProvider,
  onManageProviders,
  close,
}: {
  mode: 'create' | 'session';
  providers: readonly ProviderProfile[];
  providerId: string;
  currentProviderId?: string;
  forkArmed: boolean;
  isEn: boolean;
  onSelectProvider?(provider: ProviderProfile): void;
  onManageProviders?(): void;
  close(): void;
}) {
  return (
    <div className="exec-block">
      <div className="exec-col-title">
        <span>模型通道</span>
        {mode === 'session' && <small>切换会 Fork 新会话</small>}
        {onManageProviders && (
          <button
            type="button"
            className="exec-inline-action"
            data-testid="exec-manage-providers"
            onClick={() => {
              close();
              onManageProviders();
            }}
          >
            管理
          </button>
        )}
      </div>
      <div className="exec-provider-list" role="radiogroup" aria-label="模型通道选项">
        {(() => {
          const hasProxyDefault = providers.some((p) => p.mode === 'proxy' && p.isDefault);
          const orderedProviders = hasProxyDefault
            ? [
                ...providers.filter((p) => p.mode === 'proxy' && p.isDefault),
                ...providers.filter((p) => p.mode === 'native'),
                ...providers.filter((p) => p.mode === 'proxy' && !p.isDefault),
              ]
            : providers;
          return orderedProviders.map((profile) => {
            const checked = providerId === profile.id;
            const isCurrent = currentProviderId === profile.id;
            const isProxyProfile = profile.mode === 'proxy';
            return (
              <button
                key={profile.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                data-testid={`provider-option-${profile.id}`}
                className={'exec-item is-compact' + (checked ? ' is-active' : '')}
                onClick={() => {
                  if (mode === 'session') close();
                  onSelectProvider?.(profile);
                }}
              >
                <span className="exec-item-copy">
                  <span className="exec-item-row">
                    {isProxyProfile && <span className="ctrl-dot is-proxy" aria-hidden="true" />}
                    <strong>
                      {isProxyProfile
                        ? profile.label
                        : hasProxyDefault
                          ? isEn
                            ? 'Native'
                            : '原生'
                          : isEn
                            ? 'Native (Default)'
                            : '原生（默认）'}
                    </strong>
                    {isProxyProfile && profile.isDefault && (
                      <span
                        className="ctrl-micro-tag is-default"
                        data-testid={`exec-provider-default-${profile.id}`}
                      >
                        {isEn ? 'Default' : '默认'}
                      </span>
                    )}
                    {profile.wireApi && (
                      <span className="ctrl-micro-tag">{wireLabel(profile.wireApi)}</span>
                    )}
                    {isCurrent && forkArmed && <span className="ctrl-micro-tag">原会话</span>}
                  </span>
                  {isProxyProfile && profile.baseUrl && (
                    <small className="ctrl-mono-sub">{hostFromUrl(profile.baseUrl)}</small>
                  )}
                </span>
                {checked && <Icon name="check" size={14} />}
              </button>
            );
          });
        })()}
      </div>
    </div>
  );
}
