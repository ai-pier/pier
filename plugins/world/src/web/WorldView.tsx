import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneClient, PierWebSdkClient } from '@ai-pier/core/plugin';
import { usePierQuotaOverview } from '@ai-pier/react';
import { WorldClient } from '../client.ts';
import {
  filterSnapshotByScope,
  readSavedWorldScope,
  resolveEffectiveReadyTab,
  resolveEffectiveWorldScope,
  writeSavedWorldScope,
  type WorldQuickDrawerTab,
} from '../inspector-helpers.ts';
import {
  formatFeedEventLabel,
  type WorldBuilding,
  type WorldSkin,
  type WorldSnapshot,
  type WorldWorker,
} from '../model.ts';
import { buildWorldQuotaViewModel } from '../quota-view-model.ts';
import { getSkinCopy } from './themes.ts';
import {
  INITIAL_WORLD_TELEMETRY,
  WorldCanvasController,
  type HoveredWorkerInfo,
  type WorldEngineTelemetry,
} from './world-canvas.ts';
import { WorldCodexModal, type WorldCodexTab } from './WorldCodexModal.tsx';
import { WorldHoverCard } from './WorldHoverCard.tsx';
import { WorldHud, type WorldScope } from './WorldHud.tsx';
import { WorldInspectorDrawer } from './WorldInspectorDrawer.tsx';
import { applyOptimisticMarkRead } from './WorldLeadDock.tsx';
import { WorldQuotaPanel } from './WorldQuotaPanel.tsx';
import { WorldReadyDrawer, type WorldReadyDrawerTab } from './WorldReadyDrawer.tsx';
import { WorldReportModal } from './WorldReportModal.tsx';
import { WorldSessionOverlay } from './WorldSessionOverlay.tsx';
import { WorldStageFooter } from './WorldStageFooter.tsx';
import { worldSound } from './world-sound.ts';

export interface WorldViewProps {
  client: PierSidePaneClient;
  createSdkClient: () => PierWebSdkClient;
  pushOverlayLayer?: (onDismiss: () => void) => () => void;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  isActive: boolean;
  syncToken: string;
  onSelectSession(sessionId: string): void;
}

export function WorldView({
  client,
  createSdkClient,
  pushOverlayLayer,
  locale,
  theme,
  isActive,
  syncToken,
}: WorldViewProps) {
  const isEn = locale === 'en';
  const api = useMemo(() => new WorldClient(client), [client]);
  // Keep `sdkClient` referentially stable per host `client` session so unrelated host
  // re-renders (which on older hosts may pass a fresh `createSdkClient` arrow) never
  // reset `<PierSessionOverlay>` / `<PierSessionEmbed>` or re-trigger quota polling.
  const createSdkClientRef = useRef(createSdkClient);
  createSdkClientRef.current = createSdkClient;
  const sdkClient = useMemo<PierWebSdkClient>(() => createSdkClientRef.current(), [client]);
  const quotaOverview = usePierQuotaOverview({
    client: sdkClient,
    locale,
    enabled: isActive,
  });

  const [snapshot, setSnapshot] = useState<WorldSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skinOverride, setSkinOverride] = useState<WorldSkin | null>(null);
  const [powerSaveOverride, setPowerSaveOverride] = useState<boolean | null>(null);
  const [soundOverride, setSoundOverride] = useState<boolean | null>(null);
  const [scopeOverride, setScopeOverride] = useState<WorldScope | null>(() =>
    readSavedWorldScope(),
  );
  const [editMode, setEditMode] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [readyDrawerTab, setReadyDrawerTab] = useState<WorldReadyDrawerTab | null>(null);
  const [codexTab, setCodexTab] = useState<WorldCodexTab | null>(null);
  const [reportOpen, setReportOpen] = useState(false);

  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null);
  const [hoveredWorker, setHoveredWorker] = useState<HoveredWorkerInfo | null>(null);
  const [activeSession, setActiveSession] = useState<{
    building: WorldBuilding;
    worker: WorldWorker;
  } | null>(null);
  const [telemetry, setTelemetry] = useState<WorldEngineTelemetry>(INITIAL_WORLD_TELEMETRY);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<WorldCanvasController | null>(null);
  const fetchTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const soundEventWatermarkRef = useRef<{ lastEventId: string | null; attentionCount: number }>({
    lastEventId: null,
    attentionCount: 0,
  });

  const activeSkin: WorldSkin = skinOverride ?? snapshot?.profile.skin ?? 'cyber';
  const powerSave: boolean = powerSaveOverride ?? snapshot?.profile.powerSave ?? false;
  const soundEnabled: boolean = soundOverride ?? snapshot?.profile.soundEnabled ?? false;
  const showFloatingText: boolean = snapshot?.profile.showFloatingText ?? true;
  const hasLeadRoles: boolean =
    Boolean(snapshot?.capabilities?.hasLeadRoles) || (snapshot?.totals.leadCount ?? 0) > 0;
  const effectiveScope: WorldScope = resolveEffectiveWorldScope(hasLeadRoles, scopeOverride);
  const effectiveReadyTab = resolveEffectiveReadyTab(hasLeadRoles, readyDrawerTab);
  const leadsOnly = effectiveScope === 'leads';

  const displaySnapshot = useMemo<WorldSnapshot | null>(
    () => filterSnapshotByScope(snapshot, effectiveScope),
    [snapshot, effectiveScope],
  );

  const copy = useMemo(() => getSkinCopy(activeSkin, isEn), [activeSkin, isEn]);

  const fetchSnapshot = useCallback(async () => {
    if (inFlightRef.current) return;
    if (!isActive || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
      return;
    }
    inFlightRef.current = true;
    try {
      const snap = await api.getSnapshot();
      setSnapshot(snap);
      setSkinOverride(null);
      setPowerSaveOverride(null);
      setSoundOverride(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [api, isActive]);

  useEffect(() => {
    if (!isActive) {
      if (fetchTimerRef.current !== null) {
        window.clearTimeout(fetchTimerRef.current);
        fetchTimerRef.current = null;
      }
      return;
    }
    if (snapshot === null) {
      void fetchSnapshot();
      return;
    }
    if (fetchTimerRef.current !== null) window.clearTimeout(fetchTimerRef.current);
    fetchTimerRef.current = window.setTimeout(() => {
      fetchTimerRef.current = null;
      void fetchSnapshot();
    }, 900);
    return () => {
      if (fetchTimerRef.current !== null) {
        window.clearTimeout(fetchTimerRef.current);
        fetchTimerRef.current = null;
      }
    };
  }, [isActive, syncToken, fetchSnapshot]);

  useEffect(() => {
    if (!isActive) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') void fetchSnapshot();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [isActive, fetchSnapshot]);

  const handleMoveBuilding = useCallback(
    async (building: WorldBuilding, gridX: number, gridY: number) => {
      setSnapshot((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          buildings: prev.buildings.map((item) =>
            item.id === building.id ? { ...item, gridX, gridY, customPlaced: true } : item,
          ),
        };
      });
      try {
        await api.saveLayout({ groupKey: building.groupKey, gridX, gridY });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [api],
  );

  const handleMarkSessionsRead = useCallback(
    (sessionIds: string[]) => {
      if (sessionIds.length === 0) return;
      setSnapshot((prev) => applyOptimisticMarkRead(prev, sessionIds));
      void api.markSessionsRead(sessionIds).catch((err) => {
        console.debug('[pier-world] markSessionsRead request failed', err);
      });
    },
    [api],
  );

  const handleInspectWorker = useCallback(
    (building: WorldBuilding, worker: WorldWorker) => {
      setQuotaOpen(false);
      setReadyDrawerTab(null);
      setMenuOpen(false);
      setSelectedBuildingId(building.id);
      setActiveSession({ building, worker });
      controllerRef.current?.focusBuilding(building.id);
      if (worker.unread) {
        handleMarkSessionsRead([worker.sessionId]);
      }
    },
    [handleMarkSessionsRead],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctrl = new WorldCanvasController(canvas, {
      onSelectBuilding(building) {
        setQuotaOpen(false);
        setReadyDrawerTab(null);
        setMenuOpen(false);
        setActiveSession(null);
        setSelectedBuildingId(building?.id ?? null);
      },
      onSelectWorker(building, worker) {
        handleInspectWorker(building, worker);
      },
      onMoveBuilding(building, gx, gy) {
        void handleMoveBuilding(building, gx, gy);
      },
      onHoverWorker(hovered) {
        setHoveredWorker(hovered);
      },
      onTelemetry(next) {
        setTelemetry(next);
      },
    });
    controllerRef.current = ctrl;
    return () => {
      ctrl.dispose();
      controllerRef.current = null;
    };
  }, [handleMoveBuilding, handleInspectWorker]);

  useEffect(() => {
    controllerRef.current?.setState({
      snapshot: displaySnapshot,
      skin: activeSkin,
      theme,
      isEn,
      isViewActive: isActive,
      powerSave,
      showFloatingText,
      editMode,
      leadsOnly,
      selectedBuildingId,
    });
  }, [
    displaySnapshot,
    activeSkin,
    theme,
    isEn,
    isActive,
    powerSave,
    showFloatingText,
    editMode,
    leadsOnly,
    selectedBuildingId,
  ]);

  const updatePref = async (patch: Parameters<WorldClient['updatePreferences']>[0]) => {
    try {
      const profile = await api.updatePreferences(patch);
      setSnapshot((prev) => (prev ? { ...prev, profile } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSkin = (nextSkin: WorldSkin) => {
    if (nextSkin === activeSkin) return;
    setSkinOverride(nextSkin);
    void updatePref({ skin: nextSkin });
  };

  useEffect(() => {
    if (!snapshot) return;
    const prev = soundEventWatermarkRef.current;
    const latest = snapshot.recentEvents[0];
    if (prev.lastEventId !== null && soundEnabled && isActive) {
      if (snapshot.totals.attentionCount > prev.attentionCount) {
        worldSound.play('approval', activeSkin, soundEnabled, isActive);
      } else if (latest && latest.id !== prev.lastEventId) {
        if (latest.kind === 'level_up' || latest.kind === 'achievement_unlocked') {
          worldSound.play('levelUp', activeSkin, soundEnabled, isActive);
        } else if (latest.kind === 'turn_completed' || latest.kind === 'approval_resolved') {
          worldSound.play('complete', activeSkin, soundEnabled, isActive);
        }
      }
    }
    soundEventWatermarkRef.current = {
      lastEventId: latest?.id ?? prev.lastEventId ?? '',
      attentionCount: snapshot.totals.attentionCount,
    };
  }, [snapshot, soundEnabled, activeSkin, isActive]);

  const handleTogglePowerSave = () => {
    const next = !powerSave;
    setPowerSaveOverride(next);
    setMenuOpen(false);
    void updatePref({ powerSave: next });
  };

  const handleToggleSound = () => {
    const next = !soundEnabled;
    setSoundOverride(next);
    setMenuOpen(false);
    if (next) worldSound.play('harvest', activeSkin, true, isActive);
    void updatePref({ soundEnabled: next });
  };

  const handleResetLayout = async () => {
    try {
      await api.resetLayouts();
      await fetchSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenReadyDrawer = (tab: WorldQuickDrawerTab) => {
    setQuotaOpen(false);
    setMenuOpen(false);
    setSelectedBuildingId(null);
    setActiveSession(null);
    setReadyDrawerTab((prev) => (prev === tab ? null : tab));
  };

  const handleToggleScope = () => {
    const next: WorldScope = hasLeadRoles
      ? effectiveScope === 'leads'
        ? 'all'
        : 'leads'
      : effectiveScope === 'active'
        ? 'all'
        : 'active';
    setScopeOverride(next);
    writeSavedWorldScope(next);
  };

  const handleLocateBuilding = (building: WorldBuilding) => {
    if (effectiveScope === 'leads' && !building.workers.some((w) => w.role === 'lead')) {
      setScopeOverride('all');
    }
    setReadyDrawerTab(null);
    setSelectedBuildingId(building.id);
    controllerRef.current?.focusBuilding(building.id);
  };

  const selectedBuilding = useMemo(
    () => snapshot?.buildings.find((b) => b.id === selectedBuildingId) ?? null,
    [snapshot, selectedBuildingId],
  );

  // Pin the opened session overlay so background snapshot re-ranking / budget
  // trimming (e.g. after marking an unread Lead as read) never unmounts the chat.
  const activeSessionTarget = useMemo(() => {
    if (!activeSession) return null;
    if (!snapshot) return activeSession;
    const liveBuilding = snapshot.buildings.find((b) => b.id === activeSession.building.id);
    const liveWorker = liveBuilding?.workers.find(
      (w) => w.sessionId === activeSession.worker.sessionId,
    );
    return {
      building: liveBuilding ?? activeSession.building,
      worker: liveWorker ?? activeSession.worker,
    };
  }, [activeSession, snapshot]);

  const quotaModel = useMemo(
    () => buildWorldQuotaViewModel(quotaOverview, isEn),
    [quotaOverview, isEn],
  );

  const latestEvent = snapshot?.recentEvents[0];
  const latestEventLabel = latestEvent ? formatFeedEventLabel(latestEvent, activeSkin, isEn) : null;

  return (
    <div
      className="pw-root"
      data-testid="pier-world-root"
      data-skin={activeSkin}
      data-theme={theme}
      data-raf-active={telemetry.rafActive ? 'true' : 'false'}
      data-sleep-reason={telemetry.sleepReason}
      data-dpr={String(telemetry.dpr)}
    >
      <WorldHud
        levelInfo={snapshot?.level}
        totals={snapshot?.totals}
        capabilities={snapshot?.capabilities}
        quotaModel={quotaModel}
        activeSkin={activeSkin}
        isEn={isEn}
        scope={effectiveScope}
        hasLeadRoles={hasLeadRoles}
        visibleBuildingCount={displaySnapshot?.buildings.length ?? 0}
        totalBuildingCount={snapshot?.buildings.length ?? 0}
        readyDrawerTab={effectiveReadyTab}
        quotaOpen={quotaOpen}
        menuOpen={menuOpen}
        editMode={editMode}
        powerSave={powerSave}
        soundEnabled={soundEnabled}
        onToggleSkin={(skin) => void handleToggleSkin(skin)}
        onOpenReadyDrawer={handleOpenReadyDrawer}
        onToggleQuota={() => {
          setQuotaOpen((prev) => !prev);
          setReadyDrawerTab(null);
          setMenuOpen(false);
          setSelectedBuildingId(null);
          setActiveSession(null);
        }}
        onToggleScope={handleToggleScope}
        onToggleMenu={() => setMenuOpen((prev) => !prev)}
        onOpenCodex={() => {
          setMenuOpen(false);
          setCodexTab('combos');
        }}
        onOpenCapabilities={() => {
          setMenuOpen(false);
          setCodexTab('capabilities');
        }}
        onOpenReport={() => {
          setMenuOpen(false);
          setReportOpen(true);
        }}
        onToggleEdit={() => {
          setEditMode((prev) => !prev);
          setMenuOpen(false);
        }}
        onTogglePowerSave={() => void handleTogglePowerSave()}
        onToggleSound={() => void handleToggleSound()}
        onRefresh={() => {
          setMenuOpen(false);
          void fetchSnapshot();
        }}
      />

      {error ? (
        <div className="pw-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="pw-tool-btn" onClick={() => void fetchSnapshot()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      ) : null}

      <div className="pw-stage">
        <canvas
          ref={canvasRef}
          className="pw-canvas"
          data-testid="world-canvas"
          aria-label={copy.skinTagline}
        />

        {hoveredWorker && !activeSessionTarget && !editMode ? (
          <WorldHoverCard hovered={hoveredWorker} skin={activeSkin} isEn={isEn} />
        ) : null}

        {!loading && (snapshot?.buildings.length ?? 0) === 0 ? (
          <div className="pw-empty-overlay" data-testid="world-empty-state">
            <div className="pw-empty-card">
              <h4>{copy.skinName}</h4>
              <p>{copy.emptyHint}</p>
            </div>
          </div>
        ) : null}

        {editMode ? (
          <div className="pw-edit-banner">
            <span>
              {isEn
                ? 'Drag any building to move (saved to SQLite).'
                : '拖拽建筑摆放位置（自动存盘）。'}
            </span>
            <button type="button" className="pw-tool-btn" onClick={() => void handleResetLayout()}>
              {isEn ? 'Reset' : '重置'}
            </button>
            <button type="button" className="pw-primary-btn" onClick={() => setEditMode(false)}>
              {isEn ? 'Done' : '完成'}
            </button>
          </div>
        ) : null}

        <WorldStageFooter
          latestEventLabel={latestEventLabel}
          telemetry={telemetry}
          isEn={isEn}
          onZoomOut={() => controllerRef.current?.zoomBy(-0.18)}
          onResetCamera={() => controllerRef.current?.resetCamera()}
          onFitOverview={() => controllerRef.current?.fitOverview()}
          onZoomIn={() => controllerRef.current?.zoomBy(0.18)}
        />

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
            onInspectWorker={handleInspectWorker}
            onClose={() => setQuotaOpen(false)}
          />
        ) : effectiveReadyTab && snapshot ? (
          <WorldReadyDrawer
            snapshot={snapshot}
            activeTab={effectiveReadyTab}
            hasLeadRoles={hasLeadRoles}
            skin={activeSkin}
            isEn={isEn}
            leadsOnly={leadsOnly}
            onChangeTab={setReadyDrawerTab}
            onToggleLeadsOnly={handleToggleScope}
            onSelectSession={handleInspectWorker}
            onLocateBuilding={handleLocateBuilding}
            onMarkAllRead={handleMarkSessionsRead}
            onClose={() => setReadyDrawerTab(null)}
          />
        ) : activeSessionTarget ? (
          <WorldSessionOverlay
            sdkClient={sdkClient}
            pushOverlayLayer={pushOverlayLayer}
            building={activeSessionTarget.building}
            worker={activeSessionTarget.worker}
            skin={activeSkin}
            theme={theme}
            isEn={isEn}
            onBack={() => setActiveSession(null)}
            onClose={() => {
              setActiveSession(null);
              setSelectedBuildingId(null);
            }}
            onActionSettled={() => void fetchSnapshot()}
          />
        ) : selectedBuilding ? (
          <WorldInspectorDrawer
            api={api}
            building={selectedBuilding}
            highlightedSessionId={null}
            skin={activeSkin}
            isEn={isEn}
            onClose={() => setSelectedBuildingId(null)}
            onInspectWorker={(worker) => handleInspectWorker(selectedBuilding, worker)}
            onMarkSessionsRead={handleMarkSessionsRead}
          />
        ) : null}
      </div>

      {codexTab && snapshot ? (
        <WorldCodexModal
          snapshot={snapshot}
          skin={activeSkin}
          isEn={isEn}
          initialTab={codexTab}
          onInspectWorker={handleInspectWorker}
          onClose={() => setCodexTab(null)}
        />
      ) : null}

      {reportOpen && snapshot ? (
        <WorldReportModal
          snapshot={snapshot}
          skin={activeSkin}
          theme={theme}
          isEn={isEn}
          sourceCanvas={canvasRef.current}
          onClose={() => setReportOpen(false)}
        />
      ) : null}
    </div>
  );
}
