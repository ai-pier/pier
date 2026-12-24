import { nativeProviderId, type CreateCatalogChannel } from '@ai-pier/core';
import { formatResetTimeLabel, isChannelExhaustedNow } from './coordinator-handover-escape.ts';
import { sanitizeErrorReason } from './web-errors.ts';

export interface CreateModelItem {
  id: string;
  name?: string;
  isDefault?: boolean;
}

export interface CreateModelListResponse {
  models: readonly CreateModelItem[];
}

export function channelKey(ch: Pick<CreateCatalogChannel, 'agent' | 'providerId'>): string {
  return `${ch.agent}::${ch.providerId}`;
}

export function HandoverChannelPicker({
  channels,
  recommended,
  selectedChannel,
  currentAgent,
  currentProviderId,
  catalogLoading,
  catalogError,
  availableModels,
  canConfigureModel = true,
  boundCwdHint,
  model,
  disabled,
  isEn,
  onSelectChannel,
  onModelChange,
}: {
  channels: readonly CreateCatalogChannel[];
  recommended?: CreateCatalogChannel;
  selectedChannel?: CreateCatalogChannel;
  currentAgent: string;
  currentProviderId: string;
  catalogLoading: boolean;
  catalogError: unknown;
  availableModels: readonly CreateModelItem[];
  canConfigureModel?: boolean;
  boundCwdHint?: string;
  model: string;
  disabled: boolean;
  isEn: boolean;
  onSelectChannel(key: string): void;
  onModelChange(nextModel: string): void;
}) {
  return (
    <>
      <div className="matter-handover-escape-section">
        <span className="matter-handover-escape-label">
          {isEn ? 'Target Runtime & Channel' : '目标运行时与健康通道'}
        </span>
        {catalogLoading ? (
          <p className="matter-handover-escape-hint">
            {isEn ? 'Loading available channels…' : '正在加载可用运行时与通道健康状态…'}
          </p>
        ) : catalogError ? (
          <p role="alert" className="matter-handover-escape-error">
            {sanitizeErrorReason(catalogError, isEn)}
          </p>
        ) : channels.length === 0 ? (
          <p role="alert" className="matter-handover-escape-error">
            {isEn ? 'No available runtime channels.' : '当前设备没有可新建会话的运行时通道。'}
          </p>
        ) : (
          <div
            className="matter-handover-escape-channels"
            role="radiogroup"
            aria-label={isEn ? 'Target Runtime & Channel' : '目标运行时与健康通道'}
            data-testid="matter-handover-escape-channels"
          >
            {channels.map((ch) => {
              const key = channelKey(ch);
              const selected = selectedChannel ? channelKey(selectedChannel) === key : false;
              const exhausted = isChannelExhaustedNow(ch.exhaustion);
              const resetLabel = formatResetTimeLabel(ch.exhaustion?.resetsAt);
              const isCurrent = ch.agent === currentAgent && ch.providerId === currentProviderId;
              const isRecommended = recommended ? channelKey(recommended) === key : false;
              return (
                <button
                  type="button"
                  key={key}
                  role="radio"
                  aria-checked={selected}
                  data-testid={`matter-handover-channel-${ch.agent}-${ch.providerId}`}
                  className={
                    'matter-handover-channel-card' +
                    (selected ? ' is-selected' : '') +
                    (exhausted ? ' is-exhausted' : '')
                  }
                  disabled={disabled}
                  onClick={() => onSelectChannel(key)}
                >
                  <span className="matter-handover-channel-title">{ch.agentLabel}</span>
                  <span className="matter-handover-channel-sub">
                    {ch.providerId === nativeProviderId
                      ? isEn
                        ? 'Native (default)'
                        : ch.providerLabel
                      : ch.providerLabel}
                  </span>
                  <span className="matter-handover-channel-tags">
                    {exhausted && (
                      <span className="matter-handover-tag is-exhausted">
                        {resetLabel
                          ? isEn
                            ? `Quota exhausted (resets ~${resetLabel})`
                            : `额度已耗尽（预计 ${resetLabel} 恢复）`
                          : isEn
                            ? 'Quota exhausted'
                            : '额度已耗尽'}
                      </span>
                    )}
                    {!exhausted && isRecommended && (
                      <span className="matter-handover-tag is-recommended">
                        {isEn ? 'Recommended' : '推荐'}
                      </span>
                    )}
                    {isCurrent && (
                      <span className="matter-handover-tag">{isEn ? 'Current' : '当前'}</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {selectedChannel && canConfigureModel && (
        <div className="matter-handover-escape-section">
          <span className="matter-handover-escape-label">
            {isEn ? 'Target Model (optional)' : '目标模型（可选）'}
          </span>
          {availableModels.length > 0 && (
            <div
              className="matter-handover-model-pills"
              role="group"
              aria-label={isEn ? 'Available models' : '可选模型'}
            >
              {availableModels.slice(0, 8).map((item) => {
                const active = model === item.id;
                return (
                  <button
                    type="button"
                    key={item.id}
                    className={'matter-handover-model-pill' + (active ? ' is-selected' : '')}
                    disabled={disabled}
                    onClick={() => onModelChange(active ? '' : item.id)}
                  >
                    {item.name || item.id}
                  </button>
                );
              })}
            </div>
          )}
          <input
            type="text"
            className="matter-handover-escape-input"
            data-testid="matter-handover-escape-model"
            value={model}
            disabled={disabled}
            placeholder={
              selectedChannel.defaultModel
                ? isEn
                  ? `Default: ${selectedChannel.defaultModel}`
                  : `默认模型：${selectedChannel.defaultModel}`
                : isEn
                  ? 'Leave blank to use channel default'
                  : '留空使用该通道默认模型'
            }
            onChange={(e) => onModelChange(e.target.value)}
          />
        </div>
      )}

      {boundCwdHint && (
        <p className="matter-handover-escape-hint" data-testid="matter-handover-bound-cwd-hint">
          {isEn
            ? `Target runtime is bound to ${boundCwdHint}; the replacement lead will align to that directory.`
            : `目标运行时当前绑定项目目录 ${boundCwdHint}，新主控将自动对齐该目录。`}
        </p>
      )}
    </>
  );
}
