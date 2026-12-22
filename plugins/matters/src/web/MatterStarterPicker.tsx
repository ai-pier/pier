import { useState } from 'react';
import { matterLimits, type UpsertMatterMemoryInput } from '../model.ts';
import { localizeText, type MatterStarterTemplate } from '../starter-templates.ts';
import { Icon } from './Icon.tsx';

export interface EditableTemplateMemory {
  readonly key: string;
  title: string;
  content: string;
  /** True when user has manually edited title or content so locale switches preserve their text. */
  customTitle?: boolean;
  customContent?: boolean;
}

export interface MatterStarterPickerProps {
  templates: readonly MatterStarterTemplate[];
  selectedTemplateId: string | null;
  memories: readonly EditableTemplateMemory[];
  activePluginIds?: ReadonlySet<string>;
  isEn: boolean;
  onSelectTemplate(template: MatterStarterTemplate | null): void;
  onChangeMemory(key: string, patch: { title?: string; content?: string }): void;
  onRemoveMemory(key: string): void;
  onResetMemories(): void;
}

export function toInitialMemoriesPayload(
  memories: readonly EditableTemplateMemory[],
): UpsertMatterMemoryInput[] {
  return memories
    .filter((item) => item.title.trim().length > 0 && item.content.trim().length > 0)
    .map((item) => ({
      key: item.key,
      title: item.title.trim(),
      content: item.content.trim(),
    }));
}

export function MatterStarterPicker({
  templates,
  selectedTemplateId,
  memories,
  activePluginIds,
  isEn,
  onSelectTemplate,
  onChangeMemory,
  onRemoveMemory,
  onResetMemories,
}: MatterStarterPickerProps) {
  const [memoriesExpanded, setMemoriesExpanded] = useState(false);

  if (templates.length === 0) return null;

  const locale = isEn ? 'en' : 'zh';
  const selectedTemplate = selectedTemplateId
    ? templates.find((tpl) => tpl.id === selectedTemplateId)
    : undefined;

  return (
    <section
      className="matter-starter-picker"
      data-testid="matter-starter-picker"
      aria-label={isEn ? 'Starter templates' : '场景起手模板'}
    >
      <div className="matter-starter-picker-head">
        <div className="matter-starter-picker-title-row">
          <span className="matter-create-label">
            <span>{isEn ? 'Starter templates' : '场景起手模板'}</span>
            <span className="matter-create-optional">{isEn ? 'Optional' : '可选'}</span>
          </span>
          {selectedTemplate && (
            <button
              type="button"
              className="matter-starter-clear-btn"
              data-testid="matter-starter-clear"
              onClick={() => {
                setMemoriesExpanded(false);
                onSelectTemplate(null);
              }}
            >
              {isEn ? 'Clear template' : '取消套用'}
            </button>
          )}
        </div>
        <p className="matter-starter-picker-hint">
          {isEn
            ? 'Pick a preset to prefill memory skeletons, policy, and opening prompt — everything stays editable.'
            : '点选场景卡一键预填共享记忆骨架、默认策略与首条指令，所有字段随时可改可删。'}
        </p>
      </div>

      <div
        className="matter-starter-grid"
        role="group"
        aria-label={isEn ? 'Templates' : '模板列表'}
      >
        {templates.map((tpl) => {
          const isSelected = tpl.id === selectedTemplateId;
          const title = localizeText(tpl.title, locale);
          const audience = localizeText(tpl.audience, locale);
          const subtitle = localizeText(tpl.subtitle, locale);
          return (
            <button
              key={tpl.id}
              type="button"
              className={'matter-starter-card' + (isSelected ? ' is-selected' : '')}
              aria-pressed={isSelected}
              data-testid={`matter-starter-card-${tpl.id}`}
              data-template-id={tpl.id}
              onClick={() => {
                if (isSelected) {
                  setMemoriesExpanded(false);
                  onSelectTemplate(null);
                } else {
                  setMemoriesExpanded(true);
                  onSelectTemplate(tpl);
                }
              }}
            >
              <div className="matter-starter-card-top">
                <span className="matter-starter-card-title">{title}</span>
                {isSelected && (
                  <span
                    className="matter-starter-card-check"
                    aria-hidden="true"
                    data-testid={`matter-starter-selected-${tpl.id}`}
                  >
                    <Icon name="check" size={12} />
                  </span>
                )}
              </div>
              <span className="matter-starter-card-audience">{audience}</span>
              <span className="matter-starter-card-subtitle">{subtitle}</span>
              <div className="matter-starter-card-meta">
                <span className="matter-starter-meta-chip">
                  {isEn
                    ? `${tpl.memorySkeletons.length} memories`
                    : `${tpl.memorySkeletons.length} 条记忆`}
                </span>
                {tpl.recommendedPlugins.map((pluginId) => {
                  const installed = activePluginIds?.has(pluginId) ?? false;
                  return (
                    <span
                      key={pluginId}
                      className={
                        'matter-starter-plugin-badge' +
                        (installed ? ' is-installed' : ' is-optional')
                      }
                      data-testid={`matter-starter-plugin-${tpl.id}-${pluginId}`}
                      title={
                        installed
                          ? isEn
                            ? `${pluginId} plugin enabled`
                            : `已启用 ${pluginId} 插件`
                          : isEn
                            ? `Optional enhancement: ${pluginId} (not required)`
                            : `可选增强：${pluginId}（未安装不影响创建）`
                      }
                    >
                      {installed
                        ? pluginId
                        : isEn
                          ? `${pluginId} · optional`
                          : `${pluginId} · 可选增强`}
                    </span>
                  );
                })}
              </div>
            </button>
          );
        })}
      </div>

      {selectedTemplate && (
        <div className="matter-starter-memories" data-testid="matter-starter-memories">
          <div className="matter-starter-memories-bar">
            <button
              type="button"
              className="matter-starter-memories-toggle"
              aria-expanded={memoriesExpanded}
              data-testid="matter-starter-memories-toggle"
              onClick={() => setMemoriesExpanded((prev) => !prev)}
            >
              <span
                className={'matter-starter-memories-chevron' + (memoriesExpanded ? ' is-open' : '')}
                aria-hidden="true"
              >
                <Icon name="chevronRight" size={14} />
              </span>
              <span className="matter-starter-memories-heading">
                {isEn
                  ? `Preset memory skeleton (${memories.length})`
                  : `预置记忆骨架（${memories.length} 条）`}
              </span>
            </button>
            {memories.length < selectedTemplate.memorySkeletons.length && (
              <button
                type="button"
                className="matter-starter-reset-btn"
                data-testid="matter-starter-memories-reset"
                onClick={onResetMemories}
              >
                <Icon name="restore" size={12} />
                <span>{isEn ? 'Restore' : '恢复默认'}</span>
              </button>
            )}
          </div>

          {memoriesExpanded && (
            <div
              className="matter-starter-memories-list"
              data-testid="matter-starter-memories-list"
            >
              {memories.length === 0 ? (
                <p className="matter-starter-memories-empty">
                  {isEn
                    ? 'All preset memory items removed — matter will be created without initial memories.'
                    : '已移除全部预置记忆条目，提交后将不写入初始共享记忆。'}
                </p>
              ) : (
                memories.map((item) => (
                  <div
                    key={item.key}
                    className="matter-starter-memory-item"
                    data-testid={`matter-starter-memory-${item.key}`}
                  >
                    <div className="matter-starter-memory-head">
                      <code className="matter-starter-memory-key">{item.key}</code>
                      <button
                        type="button"
                        className="matter-starter-memory-remove"
                        data-testid={`matter-starter-memory-remove-${item.key}`}
                        aria-label={isEn ? `Remove memory ${item.key}` : `移除记忆 ${item.key}`}
                        onClick={() => onRemoveMemory(item.key)}
                      >
                        <Icon name="close" size={13} />
                        <span>{isEn ? 'Remove' : '移除'}</span>
                      </button>
                    </div>
                    <input
                      type="text"
                      maxLength={matterLimits.memoryTitleChars}
                      className="matter-starter-memory-title-input"
                      data-testid={`matter-starter-memory-title-${item.key}`}
                      aria-label={isEn ? `Title for ${item.key}` : `${item.key} 记忆标题`}
                      value={item.title}
                      onChange={(e) => onChangeMemory(item.key, { title: e.target.value })}
                    />
                    <textarea
                      rows={3}
                      maxLength={matterLimits.memoryContentChars}
                      className="matter-starter-memory-content-input"
                      data-testid={`matter-starter-memory-content-${item.key}`}
                      aria-label={isEn ? `Content for ${item.key}` : `${item.key} 记忆内容`}
                      value={item.content}
                      onChange={(e) => onChangeMemory(item.key, { content: e.target.value })}
                    />
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
