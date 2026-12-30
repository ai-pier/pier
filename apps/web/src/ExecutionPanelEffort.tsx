import type { ReplyModel, ReplySettings } from '@ai-pier/core';
import { formatEffortName } from './execution-labels.ts';
import { useLocale } from './i18n.tsx';
import { buildEffortSelectionSettings } from './target-model-settings.ts';

export function ExecutionPanelEffort({
  canSelectModel,
  selectedModel,
  modelValue,
  inheritedEffort,
  onChangeModel,
}: {
  canSelectModel: boolean;
  selectedModel?: ReplyModel;
  modelValue?: ReplySettings;
  inheritedEffort?: string;
  onChangeModel?(settings?: ReplySettings): void;
}) {
  const { isEn } = useLocale();
  const title = isEn ? 'Reasoning Effort' : '思考深度';
  const defaultLabel = isEn ? 'Default' : '默认';
  return (
    <div className="exec-block">
      <div className="exec-col-title">
        <span>{title}</span>
      </div>
      {!selectedModel ? (
        <p className="exec-state">
          {canSelectModel
            ? isEn
              ? 'Select a model to view reasoning effort options.'
              : '选择模型后查看可用深度。'
            : isEn
              ? 'The current model does not report reasoning effort options.'
              : '当前模型没有报告可用深度。'}
        </p>
      ) : !selectedModel.efforts.length ? (
        <p className="exec-state">
          {isEn
            ? 'This model does not expose selectable reasoning effort tiers.'
            : '该模型没有可选的思考深度。'}
        </p>
      ) : (
        <div className="exec-effort-pills" role="group" aria-label={title}>
          <button
            type="button"
            aria-pressed={!modelValue?.effort}
            className={'exec-pill' + (!modelValue?.effort ? ' is-active' : '')}
            onClick={() => onChangeModel?.(buildEffortSelectionSettings(modelValue))}
          >
            {inheritedEffort
              ? `${defaultLabel} (${formatEffortName(inheritedEffort, isEn)})`
              : defaultLabel}
          </button>
          {selectedModel.efforts.map((opt) => {
            const active = modelValue?.effort === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                title={opt.description || undefined}
                className={'exec-pill' + (active ? ' is-active' : '')}
                onClick={() => onChangeModel?.(buildEffortSelectionSettings(modelValue, opt.id))}
              >
                {formatEffortName(opt.id, isEn)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
