import type { PierWebSdkClient } from '@ai-pier/core/plugin';
import type { UsePierQuotaOverviewResult } from '@ai-pier/react';
import type { WorldClient } from '../client.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import type { WorldQuotaViewModel } from '../quota-view-model.ts';
import type { WorldLandmarkKind } from '../world-capability-types.ts';
import { WorldCodexModal, type WorldCodexTab } from './WorldCodexModal.tsx';
import { WorldInspectorDrawer } from './WorldInspectorDrawer.tsx';
import { WorldLandmarkDrawer } from './WorldLandmarkDrawer.tsx';
import { WorldQuotaPanel } from './WorldQuotaPanel.tsx';
import { WorldReadyDrawer, type WorldReadyDrawerTab } from './WorldReadyDrawer.tsx';
import { WorldReportModal } from './WorldReportModal.tsx';
import { WorldSessionOverlay } from './WorldSessionOverlay.tsx';

interface WorldOverlayPanelsProps {
  api: WorldClient;
  sdkClient: PierWebSdkClient;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  snapshot: WorldSnapshot | null;
  quotaOverview: UsePierQuotaOverviewResult;
  quotaModel: WorldQuotaViewModel;
  activeSkin: WorldSkin;
  theme: 'light' | 'dark';
  isEn: boolean;
  hasLeadRoles: boolean;
  leadsOnly: boolean;
  quotaOpen: boolean;
  effectiveReadyTab: WorldReadyDrawerTab | null;
  activeLandmark: WorldLandmarkKind | null;
  activeSessionTarget: { building: WorldBuilding; worker: WorldWorker } | null;
  selectedBuilding: WorldBuilding | null;
  codexTab: WorldCodexTab | null;
  reportOpen: boolean;
  sourceCanvas: HTMLCanvasElement | null;
  onCloseQuota(): void;
  onChangeReadyTab(tab: WorldReadyDrawerTab | null): void;
  onToggleScope(): void;
  onInspectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onOpenSessionFallback?(sessionId: string): void;
  onLocateBuilding(building: WorldBuilding): void;
  onMarkSessionsRead(sessionIds: string[]): void;
  onChangeLandmark(kind: WorldLandmarkKind | null): void;
  onBackSession(): void;
  onCloseSession(): void;
  onActionSettled(): void;
  onCloseBuilding(): void;
  onCloseCodex(): void;
  onCloseReport(): void;
  onOpenPlugins?(): void;
  onNavigateView?(viewId: string): void;
}

export function WorldOverlayPanels({
  api,
  sdkClient,
  pushOverlayLayer,
  snapshot,
  quotaOverview,
  quotaModel,
  activeSkin,
  theme,
  isEn,
  hasLeadRoles,
  leadsOnly,
  quotaOpen,
  effectiveReadyTab,
  activeLandmark,
  activeSessionTarget,
  selectedBuilding,
  codexTab,
  reportOpen,
  sourceCanvas,
  onCloseQuota,
  onChangeReadyTab,
  onToggleScope,
  onInspectWorker,
  onOpenSessionFallback,
  onLocateBuilding,
  onMarkSessionsRead,
  onChangeLandmark,
  onBackSession,
  onCloseSession,
  onActionSettled,
  onCloseBuilding,
  onCloseCodex,
  onCloseReport,
  onOpenPlugins,
  onNavigateView,
}: WorldOverlayPanelsProps) {
  return (
    <>
      {quotaOpen && snapshot ? (
        <WorldQuotaPanel
          quota={quotaOverview}
          quotaModel={quotaModel}
          capabilities={snapshot.capabilities}
          buildings={snapshot.buildings}
          skin={activeSkin}
          theme={theme}
          isEn={isEn}
          onRefresh={quotaOverview.refresh}
          onInspectWorker={onInspectWorker}
          onClose={onCloseQuota}
        />
      ) : effectiveReadyTab && snapshot ? (
        <WorldReadyDrawer
          snapshot={snapshot}
          activeTab={effectiveReadyTab}
          hasLeadRoles={hasLeadRoles}
          skin={activeSkin}
          isEn={isEn}
          leadsOnly={leadsOnly}
          onChangeTab={onChangeReadyTab}
          onToggleLeadsOnly={onToggleScope}
          onSelectSession={onInspectWorker}
          onLocateBuilding={onLocateBuilding}
          onMarkAllRead={onMarkSessionsRead}
          onClose={() => onChangeReadyTab(null)}
        />
      ) : activeLandmark && snapshot ? (
        <WorldLandmarkDrawer
          snapshot={snapshot}
          activeKind={activeLandmark}
          skin={activeSkin}
          isEn={isEn}
          onChangeKind={onChangeLandmark}
          onInspectSession={onInspectWorker}
          onOpenSessionFallback={onOpenSessionFallback}
          onOpenPlugins={onOpenPlugins}
          onClose={() => onChangeLandmark(null)}
        />
      ) : activeSessionTarget ? (
        <WorldSessionOverlay
          api={api}
          sdkClient={sdkClient}
          pushOverlayLayer={pushOverlayLayer}
          building={activeSessionTarget.building}
          worker={activeSessionTarget.worker}
          skin={activeSkin}
          theme={theme}
          isEn={isEn}
          onSwitchWorker={(nextWorker) => onInspectWorker(activeSessionTarget.building, nextWorker)}
          onBack={onBackSession}
          onClose={onCloseSession}
          onActionSettled={onActionSettled}
        />
      ) : selectedBuilding ? (
        <WorldInspectorDrawer
          api={api}
          building={selectedBuilding}
          highlightedSessionId={null}
          skin={activeSkin}
          isEn={isEn}
          onClose={onCloseBuilding}
          onInspectWorker={(worker) => onInspectWorker(selectedBuilding, worker)}
          onMarkSessionsRead={onMarkSessionsRead}
        />
      ) : null}

      {codexTab && snapshot ? (
        <WorldCodexModal
          snapshot={snapshot}
          skin={activeSkin}
          isEn={isEn}
          initialTab={codexTab}
          onInspectWorker={onInspectWorker}
          onOpenLandmark={(kind) => {
            onCloseCodex();
            onChangeLandmark(kind);
          }}
          onOpenPlugins={
            onOpenPlugins
              ? () => {
                  onCloseCodex();
                  onOpenPlugins();
                }
              : undefined
          }
          onNavigateView={
            onNavigateView
              ? (viewId) => {
                  onCloseCodex();
                  onNavigateView(viewId);
                }
              : undefined
          }
          onClose={onCloseCodex}
        />
      ) : null}

      {reportOpen && snapshot ? (
        <WorldReportModal
          snapshot={snapshot}
          skin={activeSkin}
          theme={theme}
          isEn={isEn}
          sourceCanvas={sourceCanvas}
          onClose={onCloseReport}
        />
      ) : null}
    </>
  );
}
