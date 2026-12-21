import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';

export function ModelCatalogRefresh({
  refreshing,
  refresh,
}: {
  refreshing: boolean;
  refresh(): Promise<void>;
}) {
  const { isEn } = useLocale();
  const label = isEn ? 'Refresh model list' : '刷新模型列表';
  return (
    <button
      type="button"
      className="model-catalog-refresh"
      aria-label={label}
      title={label}
      aria-busy={refreshing}
      disabled={refreshing}
      onClick={() => void refresh()}
    >
      <Icon name="refresh" size={14} />
    </button>
  );
}
