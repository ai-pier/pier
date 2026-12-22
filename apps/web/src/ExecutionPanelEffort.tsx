import type { ReplyModel, ReplySettings } from '@ai-pier/core';
import { effortNames } from './execution-labels.ts';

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
  return (
    <div className="exec-block">
      <div className="exec-col-title">
        <span>思考深度</span>
      </div>
      {!selectedModel ? (
        <p className="exec-state">
          {canSelectModel ? '选择模型后查看可用深度。' : '当前模型没有报告可用深度。'}
        </p>
      ) : !selectedModel.efforts.length ? (
        <p className="exec-state">该模型没有可选的思考深度。</p>
      ) : (
        <div className="exec-effort-pills" role="group" aria-label="思考深度">
          <button
            type="button"
            aria-pressed={!modelValue?.effort}
            className={'exec-pill' + (!modelValue?.effort ? ' is-active' : '')}
            onClick={() =>
              onChangeModel?.(modelValue?.model ? { model: modelValue.model } : undefined)
            }
          >
            {inheritedEffort ? `默认 (${effortNames[inheritedEffort] ?? inheritedEffort})` : '默认'}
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
                onClick={() =>
                  onChangeModel?.({
                    ...(modelValue?.model && { model: modelValue.model }),
                    effort: opt.id,
                  })
                }
              >
                {effortNames[opt.id] ?? opt.id}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
