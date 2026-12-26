import { useMemo } from 'react';
import { summarizeCapabilityCards } from '../capabilities.ts';
import { WORLD_PLUGIN_ID, type WorldSnapshot } from '../model.ts';
import { classifyEnabledExtensions, type WorldLandmarkKind } from '../world-capability-types.ts';

interface WorldCapabilitiesPanelProps {
  snapshot: WorldSnapshot;
  isEn: boolean;
  onOpenLandmark?(kind: WorldLandmarkKind): void;
  onOpenPlugins?(): void;
  onNavigateView?(viewId: string): void;
}

export function WorldCapabilitiesPanel({
  snapshot,
  isEn,
  onOpenLandmark,
  onOpenPlugins,
  onNavigateView,
}: WorldCapabilitiesPanelProps) {
  const capabilityCards = useMemo(
    () => summarizeCapabilityCards(snapshot.capabilities, isEn, snapshot.capabilityData),
    [snapshot.capabilities, snapshot.capabilityData, isEn],
  );

  const extensions = useMemo(
    () =>
      classifyEnabledExtensions(
        snapshot.capabilityData?.extensions ?? [],
        snapshot.capabilityData?.summaries ?? [],
        WORLD_PLUGIN_ID,
      ),
    [snapshot.capabilityData],
  );

  const summaries = snapshot.capabilityData?.summaries ?? [];

  return (
    <div className="pw-cap-list" data-testid="world-capabilities-list">
      <div className="pw-cap-toolbar">
        <p className="pw-cap-intro">
          {isEn
            ? 'Pier World links strictly through generic read-only host capabilities — turning extensions on or off dynamically transforms gameplay with zero coupling.'
            : '像素世界严格通过宿主通用只读能力层按需联动，任意扩展开启或关闭都会自动切换对应玩法，零强耦合。'}
        </p>
        {onOpenPlugins ? (
          <button
            type="button"
            className="pw-primary-btn"
            data-testid="world-cap-open-plugins"
            onClick={onOpenPlugins}
          >
            {isEn ? 'Manage Plugins →' : '前往插件管理开关 →'}
          </button>
        ) : null}
      </div>

      {capabilityCards.map((cap) => (
        <div
          key={cap.id}
          className="pw-cap-card"
          data-cap-id={cap.id}
          data-active={cap.active ? 'true' : 'false'}
        >
          <div className="pw-cap-card-head">
            <strong>{cap.title}</strong>
            <div className="pw-cap-card-actions">
              {cap.landmark && onOpenLandmark ? (
                <button
                  type="button"
                  className="pw-tool-btn pw-cap-mini-btn"
                  data-testid={`world-cap-open-landmark-${cap.landmark}`}
                  onClick={() => onOpenLandmark(cap.landmark!)}
                >
                  {isEn ? 'Open' : '查看地标'}
                </button>
              ) : null}
              <span className="pw-cap-tag" data-active={cap.active ? 'true' : 'false'}>
                {cap.statusTag}
              </span>
            </div>
          </div>
          <p className="pw-cap-detail">{cap.detail}</p>
        </div>
      ))}

      {summaries.length > 0 ? (
        <section className="pw-cap-section" data-testid="world-borrowed-summaries">
          <h4 className="pw-cap-section-title">
            {isEn
              ? `Borrowed Extension Summaries (${summaries.length})`
              : `已借用扩展通用摘要 (${summaries.length})`}
          </h4>
          <div className="pw-summary-grid">
            {summaries.map((item) => (
              <div
                key={`${item.pluginId}:${item.id}`}
                className="pw-summary-card"
                data-status={item.status}
              >
                <div className="pw-cap-card-head">
                  <strong>{item.title}</strong>
                  <span
                    className="pw-cap-tag"
                    data-active={item.status === 'active' ? 'true' : 'false'}
                  >
                    {item.metricValue
                      ? item.metricLabel
                        ? `${item.metricLabel} ${item.metricValue}`
                        : item.metricValue
                      : item.status === 'warning'
                        ? isEn
                          ? 'Warning'
                          : '预警'
                        : item.status === 'active'
                          ? isEn
                            ? 'Active'
                            : '活跃'
                          : isEn
                            ? 'Idle'
                            : '待命'}
                  </span>
                </div>
                {item.detail ? <p className="pw-cap-detail">{item.detail}</p> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {extensions.length > 0 ? (
        <section className="pw-cap-section" data-testid="world-enabled-extensions">
          <h4 className="pw-cap-section-title">
            {isEn
              ? `Enabled Host Extensions (${extensions.length})`
              : `宿主已启用扩展适配状态 (${extensions.length})`}
          </h4>
          <div className="pw-ext-list">
            {extensions.map((ext) => (
              <div
                key={ext.id}
                className="pw-cap-card pw-ext-card"
                data-ext-id={ext.id}
                data-integration={ext.integrationMode}
              >
                <div className="pw-cap-card-head">
                  <strong>{ext.name}</strong>
                  <div className="pw-cap-card-actions">
                    {ext.hasWebView && onNavigateView ? (
                      <button
                        type="button"
                        className="pw-tool-btn pw-cap-mini-btn"
                        data-testid={`world-ext-open-view-${ext.id}`}
                        onClick={() => onNavigateView(ext.id)}
                      >
                        {isEn ? 'Open View' : '打开视图'}
                      </button>
                    ) : null}
                    <span
                      className="pw-cap-tag"
                      data-active={ext.integrationMode !== 'coming_soon' ? 'true' : 'false'}
                      data-mode={ext.integrationMode}
                    >
                      {ext.integrationMode === 'linked'
                        ? isEn
                          ? 'Gameplay Linked'
                          : '已联动玩法'
                        : ext.integrationMode === 'summary_borrowed'
                          ? isEn
                            ? 'Summary Borrowed'
                            : '已借用摘要'
                          : isEn
                            ? 'Enabled · Gameplay Coming Soon'
                            : '已启用 · 游戏玩法开发中'}
                    </span>
                  </div>
                </div>
                <p className="pw-cap-detail">
                  {ext.integrationMode === 'coming_soon'
                    ? isEn
                      ? `${ext.description ? `${ext.description} — ` : ''}This extension is active in your workspace, and dedicated Pier World gameplay for it is still in development.`
                      : `${ext.description ? `${ext.description} — ` : ''}该扩展已启用，在像素世界中的专属互动玩法正在开发中（支持通过通用摘要接口即时接入）。`
                    : ext.description ||
                      (isEn
                        ? `Linked via generic capabilities: ${ext.providedCapabilities.join(', ')}`
                        : `已通过通用能力接入：${ext.providedCapabilities.join(' / ')}`)}
                </p>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
