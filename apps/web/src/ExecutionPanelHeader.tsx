import { Icon } from './Icon.tsx';
import { ModelCatalogRefresh } from './ModelCatalogRefresh.tsx';
import type { useModelCatalog } from './model-catalog-cache.ts';

export function ExecutionPanelHeader({
  isEn,
  mode,
  showLastUsed,
  lastReplyModel,
  folderName,
  hasAnyOverride,
  catalog,
  reset,
  close,
}: {
  isEn: boolean;
  mode: 'create' | 'session';
  showLastUsed: boolean;
  lastReplyModel?: string;
  folderName?: string;
  hasAnyOverride: boolean;
  catalog: ReturnType<typeof useModelCatalog>;
  reset(): void;
  close(): void;
}) {
  return (
    <div className="exec-panel-head">
      <div className="exec-panel-head-copy">
        <strong>{isEn ? 'Execution Settings' : '运行配置'}</strong>
        {showLastUsed && (
          <span className="exec-panel-sub">
            {isEn ? `Last used · ${lastReplyModel}` : `上次使用的模型 · ${lastReplyModel}`}
          </span>
        )}
        {!showLastUsed && folderName && (
          <span className="exec-panel-sub">
            <Icon name="folder" size={11} />
            <span>{folderName}</span>
          </span>
        )}
      </div>
      <div className="exec-panel-head-actions">
        {hasAnyOverride && (
          <button type="button" className="exec-reset-btn" onClick={reset}>
            {mode === 'session'
              ? isEn
                ? 'Reset to session defaults'
                : '恢复沿用会话设置'
              : isEn
                ? 'Reset to native defaults'
                : '恢复沿用原生设置'}
          </button>
        )}
        {catalog.enabled && (
          <ModelCatalogRefresh refresh={catalog.refresh} refreshing={catalog.refreshing} />
        )}
        <button
          type="button"
          className="exec-done-btn"
          aria-label={isEn ? 'Done' : '完成配置'}
          onClick={close}
        >
          {isEn ? 'Done' : '完成'}
        </button>
      </div>
    </div>
  );
}
