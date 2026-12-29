import type { ReplyModel, ReplySettings } from '@ai-pier/core';
import { formatServiceTierName } from './execution-labels.ts';
import { useLocale } from './i18n.tsx';

export function ExecutionPanelServiceTier({
  selectedModel,
  modelValue,
  inheritedServiceTier,
  implicitDefaultModelId,
  hasDivider = false,
  onChangeModel,
}: {
  selectedModel?: ReplyModel;
  modelValue?: ReplySettings;
  inheritedServiceTier?: string;
  implicitDefaultModelId?: string;
  hasDivider?: boolean;
  onChangeModel?(settings?: ReplySettings): void;
}) {
  const { isEn } = useLocale();
  const tiers = selectedModel?.serviceTiers;
  if (!tiers?.length) return null;

  const title = isEn ? 'Speed / Fast Mode' : '速度 / Fast Mode';
  const defaultLabel = isEn ? 'Default' : '默认';
  const nextModel = modelValue?.model ?? implicitDefaultModelId;

  return (
    <div
      className={'exec-block' + (hasDivider ? ' has-divider' : '')}
      data-testid="exec-service-tier-section"
    >
      <div className="exec-col-title">
        <span>{title}</span>
      </div>
      <div
        className="exec-effort-pills"
        role="group"
        aria-label={title}
        data-testid="exec-service-tier-group"
      >
        <button
          type="button"
          aria-pressed={!modelValue?.serviceTier}
          data-testid="exec-service-tier-default"
          className={'exec-pill' + (!modelValue?.serviceTier ? ' is-active' : '')}
          onClick={() => {
            const next: ReplySettings = {
              ...(modelValue?.model && { model: modelValue.model }),
              ...(modelValue?.effort && { effort: modelValue.effort }),
            };
            onChangeModel?.(Object.keys(next).length > 0 ? next : undefined);
          }}
        >
          {inheritedServiceTier
            ? `${defaultLabel} (${formatServiceTierName(inheritedServiceTier, tiers, isEn)})`
            : defaultLabel}
        </button>
        {tiers.map((tier) => {
          const active = modelValue?.serviceTier === tier.id;
          return (
            <button
              key={tier.id}
              type="button"
              aria-pressed={active}
              data-testid={`exec-service-tier-${tier.id}`}
              title={tier.description || undefined}
              className={'exec-pill' + (active ? ' is-active' : '')}
              onClick={() =>
                onChangeModel?.({
                  ...(nextModel && { model: nextModel }),
                  ...(modelValue?.effort && { effort: modelValue.effort }),
                  serviceTier: tier.id,
                })
              }
            >
              {formatServiceTierName(tier.id, tiers, isEn)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
