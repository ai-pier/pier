import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import { WorldClient } from '../client.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import { getSkinCopy } from './themes.ts';
import {
  WorldCanvasController,
  type HoveredWorkerInfo,
  type WorldEngineTelemetry,
} from './world-canvas.ts';
import { WorldCodexModal } from './WorldCodexModal.tsx';
import { WorldHoverCard } from './WorldHoverCard.tsx';
import { WorldHud, type WorldScope } from './WorldHud.tsx';
import { WorldInspectorDrawer } from './WorldInspectorDrawer.tsx';
import {
  WorldQuotaPanel,
  fetchOptionalQuotaCards,
  type QuotaChannelCard,
} from './WorldQuotaPanel.tsx';
import { WorldReportModal } from './WorldReportModal.tsx';
import { WorldSessionOverlay } from './WorldSessionOverlay.tsx';

export interface WorldViewProps {
  client: PierSidePaneClient;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  isActive: boolean;
  syncToken: string;
  onSelectSession(sessionId: string): void;
}

const INITIAL_TELEMETRY: WorldEngineTelemetry = {
  rafActive: false,
  fps: 0,
  frameTimeMs: 0,
  dpr: 1,
  renderedBuildings: 0,
  renderedWorkers: 0,
  particles: 0,
  sleepReason: 'idle-sleep',
};

export function WorldView({
  client,
  locale,
  theme,
  isActive,
  syncToken,
  onSelectSession,
}: WorldViewProps) {
  const isEn = locale === 'en';
  const api = useMemo(() => new WorldClient(client), [client]);

  const [snapshot, setSnapshot] = useState<WorldSnapshot | null>(null);
  const [quotaCards, setQuotaCards] = useState<QuotaChannelCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skinOverride, setSkinOverride] = useState<WorldSkin | null>(null);
  const [powerSaveOverride, setPowerSaveOverride] = useState<boolean | null>(null);
  const [scope, setScope] = useState<WorldScope>('active');
  const [editMode, setEditMode] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [codexOpen, setCodexOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null);
  const [hoveredWorker, setHoveredWorker] = useState<HoveredWorkerInfo | null>(null);
  const [activeSessionRef, setActiveSessionRef] = useState<{
    buildingId: string;
    sessionId: string;
  } | null>(null);
  const [telemetry, setTelemetry] = useState<WorldEngineTelemetry>(INITIAL_TELEMETRY);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<WorldCanvasController | null>(null);
  const fetchTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  const activeSkin: WorldSkin = skinOverride ?? snapshot?.profile.skin ?? 'cyber';
  const powerSave: boolean = powerSaveOverride ?? snapshot?.profile.powerSave ?? false;
  const showFloatingText: boolean = snapshot?.profile.showFloatingText ?? true;

  const displaySnapshot = useMemo<WorldSnapshot | null>(() => {
    if (!snapshot) return null;
    if (scope === 'all') return snapshot;
    const lively = snapshot.buildings.filter(
      (b) =>
        b.kind !== 'overflow' &&
        (b.activeCount > 0 || b.attentionCount > 0 || b.queuedCount > 0 || b.cooldownCount > 0),
    );
    const chosen = lively.length > 0 ? lively : snapshot.buildings.slice(0, 6);
    return { ...snapshot, buildings: chosen };
  }, [snapshot, scope]);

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
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [api, isActive]);

  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    void fetchOptionalQuotaCards(client).then((cards) => {
      if (!cancelled) setQuotaCards(cards);
    });
    return () => {
      cancelled = true;
    };
  }, [client, isActive]);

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

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctrl = new WorldCanvasController(canvas, {
      onSelectBuilding(building) {
        setQuotaOpen(false);
        setMenuOpen(false);
        setActiveSessionRef(null);
        setSelectedBuildingId(building?.id ?? null);
      },
      onSelectWorker(building, worker) {
        setQuotaOpen(false);
        setMenuOpen(false);
        setSelectedBuildingId(building.id);
        setActiveSessionRef({ buildingId: building.id, sessionId: worker.sessionId });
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
  }, [handleMoveBuilding]);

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
    selectedBuildingId,
  ]);

  const handleToggleSkin = async (nextSkin: WorldSkin) => {
    if (nextSkin === activeSkin) return;
    setSkinOverride(nextSkin);
    try {
      const profile = await api.updatePreferences({ skin: nextSkin });
      setSnapshot((prev) => (prev ? { ...prev, profile } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePowerSave = async () => {
    const next = !powerSave;
    setPowerSaveOverride(next);
    setMenuOpen(false);
    try {
      const profile = await api.updatePreferences({ powerSave: next });
      setSnapshot((prev) => (prev ? { ...prev, profile } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetLayout = async () => {
    try {
      await api.resetLayouts();
      await fetchSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleJumpAttention = () => {
    if (!snapshot) return;
    const attnBuilding = snapshot.buildings.find((b) => b.attentionCount > 0);
    if (!attnBuilding) return;
    setQuotaOpen(false);
    setMenuOpen(false);
    setSelectedBuildingId(attnBuilding.id);
    const attnWorker =
      attnBuilding.workers.find((w) => w.state === 'approval' || w.hasAttention) ??
      attnBuilding.workers[0];
    if (attnWorker) {
      setActiveSessionRef({ buildingId: attnBuilding.id, sessionId: attnWorker.sessionId });
    }
    controllerRef.current?.focusBuilding(attnBuilding.id);
  };

  const handleInspectWorker = (building: WorldBuilding, worker: WorldWorker) => {
    setQuotaOpen(false);
    setSelectedBuildingId(building.id);
    setActiveSessionRef({ buildingId: building.id, sessionId: worker.sessionId });
    controllerRef.current?.focusBuilding(building.id);
  };

  const selectedBuilding = useMemo(
    () => snapshot?.buildings.find((b) => b.id === selectedBuildingId) ?? null,
    [snapshot, selectedBuildingId],
  );

  const activeSessionTarget = useMemo(() => {
    if (!activeSessionRef || !snapshot) return null;
    const building = snapshot.buildings.find((b) => b.id === activeSessionRef.buildingId);
    if (!building) return null;
    const worker = building.workers.find((w) => w.sessionId === activeSessionRef.sessionId);
    return worker ? { building, worker } : null;
  }, [activeSessionRef, snapshot]);

  const minQuotaPct = useMemo(() => {
    if (quotaCards.length === 0) return null;
    return Math.round(Math.min(...quotaCards.map((c) => c.minRemainingPercent)));
  }, [quotaCards]);

  const latestEvent = snapshot?.recentEvents[0];
  const latestEventLabel = latestEvent
    ? activeSkin === 'cyber'
      ? isEn
        ? latestEvent.labelCyberEn
        : latestEvent.labelCyberZh
      : isEn
        ? latestEvent.labelFarmEn
        : latestEvent.labelFarmZh
    : null;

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
        activeSkin={activeSkin}
        isEn={isEn}
        scope={scope}
        visibleBuildingCount={displaySnapshot?.buildings.length ?? 0}
        totalBuildingCount={snapshot?.buildings.length ?? 0}
        minQuotaPct={minQuotaPct}
        quotaOpen={quotaOpen}
        menuOpen={menuOpen}
        editMode={editMode}
        powerSave={powerSave}
        onToggleSkin={(skin) => void handleToggleSkin(skin)}
        onJumpAttention={handleJumpAttention}
        onToggleQuota={() => {
          setQuotaOpen((prev) => !prev);
          setMenuOpen(false);
          setSelectedBuildingId(null);
          setActiveSessionRef(null);
        }}
        onToggleScope={() => setScope((prev) => (prev === 'active' ? 'all' : 'active'))}
        onToggleMenu={() => setMenuOpen((prev) => !prev)}
        onOpenCodex={() => {
          setMenuOpen(false);
          setCodexOpen(true);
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

        <div className="pw-stage-footer">
          <div className="pw-ticker" data-testid="world-live-ticker">
            <span className="pw-ticker-dot" data-running={telemetry.rafActive ? 'true' : 'false'} />
            <span className="pw-ticker-text">
              {latestEventLabel ??
                (isEn
                  ? 'Drag to pan · Pinch or wheel to zoom · Tap character to chat'
                  : '单指拖拽逛地图 · 双指捏合缩放 · 点角色就地对话')}
            </span>
          </div>

          <div className="pw-stage-controls">
            <span className="pw-perf-chip" data-testid="world-perf-chip">
              {telemetry.rafActive ? `${telemetry.fps}fps` : isEn ? '0% CPU' : '静止'}
            </span>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.zoomBy(-0.18)}
              aria-label={isEn ? 'Zoom out' : '缩小地图'}
              title={isEn ? 'Zoom out' : '缩小'}
            >
              −
            </button>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.resetCamera()}
              aria-label={isEn ? 'Center view' : '聚焦中心城区'}
              title={isEn ? 'Center neighborhood' : '居中聚焦'}
            >
              ◎
            </button>
            <button
              type="button"
              className="pw-zoom-btn"
              data-testid="world-fit-overview"
              onClick={() => controllerRef.current?.fitOverview()}
              aria-label={isEn ? 'Overview' : '全岛总览'}
              title={isEn ? 'Island overview' : '全岛总览'}
            >
              ⊞
            </button>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.zoomBy(0.18)}
              aria-label={isEn ? 'Zoom in' : '放大地图'}
              title={isEn ? 'Zoom in' : '放大'}
            >
              +
            </button>
          </div>
        </div>

        {quotaOpen && snapshot ? (
          <WorldQuotaPanel
            client={client}
            cards={quotaCards}
            buildings={snapshot.buildings}
            skin={activeSkin}
            isEn={isEn}
            onCardsUpdated={setQuotaCards}
            onInspectWorker={handleInspectWorker}
            onClose={() => setQuotaOpen(false)}
          />
        ) : activeSessionTarget ? (
          <WorldSessionOverlay
            building={activeSessionTarget.building}
            worker={activeSessionTarget.worker}
            skin={activeSkin}
            theme={theme}
            isEn={isEn}
            onBack={() => setActiveSessionRef(null)}
            onClose={() => {
              setActiveSessionRef(null);
              setSelectedBuildingId(null);
            }}
            onPopoutNative={(sessionId) => onSelectSession(sessionId)}
            onActionSettled={() => void fetchSnapshot()}
          />
        ) : selectedBuilding ? (
          <WorldInspectorDrawer
            building={selectedBuilding}
            highlightedSessionId={null}
            skin={activeSkin}
            isEn={isEn}
            onClose={() => setSelectedBuildingId(null)}
            onInspectWorker={(worker) => handleInspectWorker(selectedBuilding, worker)}
          />
        ) : null}
      </div>

      {codexOpen && snapshot ? (
        <WorldCodexModal
          snapshot={snapshot}
          skin={activeSkin}
          isEn={isEn}
          onInspectWorker={handleInspectWorker}
          onClose={() => setCodexOpen(false)}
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
