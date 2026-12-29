export type MobileTab = 'runtime' | 'model' | 'permission';

export function ExecutionPanelTabs({
  selected,
  select,
  runtime,
  model,
  permission,
  switchablePermission = true,
  provider,
  effort,
  serviceTier = false,
}: {
  selected: MobileTab;
  select(value: MobileTab): void;
  runtime: boolean;
  model: boolean;
  permission: boolean;
  switchablePermission?: boolean;
  provider: boolean;
  effort: boolean;
  serviceTier?: boolean;
}) {
  const hasThinkingOrSpeed = effort || serviceTier;
  const permissionLabel = hasThinkingOrSpeed
    ? switchablePermission
      ? effort && serviceTier
        ? '深度、速度与权限'
        : serviceTier
          ? '速度与权限'
          : '深度与权限'
      : effort && serviceTier
        ? '深度与速度'
        : serviceTier
          ? '速度档位'
          : '思考深度'
    : '权限模式';
  const tabs = [
    { id: 'runtime', label: '运行时', visible: runtime },
    { id: 'model', label: provider ? '通道与模型' : '模型', visible: model },
    {
      id: 'permission',
      label: permissionLabel,
      visible: permission,
    },
  ] as const;
  return (
    <div className="exec-mobile-tabs" role="tablist" aria-label="配置分区">
      {tabs
        .filter(({ visible }) => visible)
        .map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={selected === id}
            onClick={() => select(id)}
          >
            {label}
          </button>
        ))}
    </div>
  );
}
