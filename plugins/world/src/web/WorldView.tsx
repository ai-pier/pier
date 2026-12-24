import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import { WorldClient } from '../client.ts';
import type { WorldBuilding, WorldSkin, WorldSnapshot } from '../model.ts';
import { buildDemoSnapshot } from './demo-world.ts';
import { getSkinCopy } from './themes.ts';
import { WorldCanvasController, type WorldEngineTelemetry } from './world-canvas.ts';
import { WorldInspectorDrawer } from './WorldInspectorDrawer.tsx';
import { WorldReportModal } from './WorldReportModal.tsx';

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

  const [realSnapshot, setRealSnapshot] = useState<WorldSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skinOverride, setSkinOverride] = useState<WorldSkin | null>(null);
  const [powerSaveOverride, setPowerSaveOverride] = useState<boolean | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [selectedBuildingId, setSelectedBuildingId] = useState<string | null>(null);
  const [highlightedSessionId, setHighlightedSessionId] = useState<string | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [telemetry, setTelemetry] = useState<WorldEngineTelemetry>(INITIAL_TELEMETRY);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const controllerRef = useRef<WorldCanvasController | null>(null);
  const fetchTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);

  const activeSkin: WorldSkin = skinOverride ?? realSnapshot?.profile.skin ?? 'cyber';
  const powerSave: boolean = powerSaveOverride ?? realSnapshot?.profile.powerSave ?? false;
  const showFloatingText: boolean = realSnapshot?.profile.showFloatingText ?? true;

  const displaySnapshot = useMemo<WorldSnapshot | null>(() => {
    if (demoMode) return buildDemoSnapshot(realSnapshot, activeSkin);
    return realSnapshot;
  }, [demoMode, realSnapshot, activeSkin]);

  const copy = useMemo(() => getSkinCopy(activeSkin, isEn), [activeSkin, isEn]);

  const fetchSnapshot = useCallback(async () => {
    if (inFlightRef.current) return;
    if (!isActive || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) {
      return;
    }
    inFlightRef.current = true;
    try {
      const snap = await api.getSnapshot();
      setRealSnapshot(snap);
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

  // Event-driven debounced refresh ONLY while view is active & tab is visible (0 background polling).
  useEffect(() => {
    if (!isActive) {
      if (fetchTimerRef.current !== null) {
        window.clearTimeout(fetchTimerRef.current);
        fetchTimerRef.current = null;
      }
      return;
    }
    if (realSnapshot === null) {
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

  // Refresh once when returning from background tab while view is active.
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
      if (demoMode) return;
      setRealSnapshot((prev) => {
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
    [api, demoMode],
  );

  // Mount Canvas 2D engine once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctrl = new WorldCanvasController(canvas, {
      onSelectBuilding(building) {
        setSelectedBuildingId(building?.id ?? null);
        setHighlightedSessionId(null);
      },
      onSelectWorker(building, worker) {
        setSelectedBuildingId(building.id);
        setHighlightedSessionId(worker.sessionId);
      },
      onMoveBuilding(building, gx, gy) {
        void handleMoveBuilding(building, gx, gy);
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

  // Push latest snapshot & active visibility gate into Canvas 2D controller
  useEffect(() => {
    controllerRef.current?.setState({
      snapshot: displaySnapshot,
      skin: activeSkin,
      theme,
      isEn,
      isViewActive: isActive,
      powerSave,
      showFloatingText,
      editMode: editMode && !demoMode,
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
    demoMode,
    selectedBuildingId,
  ]);

  const handleToggleSkin = async (nextSkin: WorldSkin) => {
    if (nextSkin === activeSkin) return;
    setSkinOverride(nextSkin);
    try {
      const profile = await api.updatePreferences({ skin: nextSkin });
      setRealSnapshot((prev) => (prev ? { ...prev, profile } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePowerSave = async () => {
    const next = !powerSave;
    setPowerSaveOverride(next);
    try {
      const profile = await api.updatePreferences({ powerSave: next });
      setRealSnapshot((prev) => (prev ? { ...prev, profile } : prev));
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
    if (!displaySnapshot) return;
    const attnBuilding = displaySnapshot.buildings.find((b) => b.attentionCount > 0);
    if (!attnBuilding) return;
    setSelectedBuildingId(attnBuilding.id);
    const attnWorker = attnBuilding.workers.find((w) => w.state === 'approval' || w.hasAttention);
    setHighlightedSessionId(attnWorker?.sessionId ?? null);
    controllerRef.current?.focusBuilding(attnBuilding.id);
  };

  const selectedBuilding = useMemo(
    () => displaySnapshot?.buildings.find((b) => b.id === selectedBuildingId) ?? null,
    [displaySnapshot, selectedBuildingId],
  );

  const levelInfo = displaySnapshot?.level;
  const totals = displaySnapshot?.totals;
  const rankTitle = levelInfo
    ? isEn
      ? levelInfo.titleEn[activeSkin]
      : levelInfo.titleZh[activeSkin]
    : copy.skinName;

  const latestEvent = displaySnapshot?.recentEvents[0];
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
      {/* Top Game Resource HUD */}
      <header className="pw-hud" data-testid="world-hud">
        <div className="pw-hud-left">
          <div className="pw-rank-block">
            <span className="pw-lv-badge" data-testid="world-level-badge">
              Lv.{levelInfo?.level ?? 1}
            </span>
            <div className="pw-rank-meta">
              <div className="pw-rank-title">
                <strong>{rankTitle}</strong>
                {demoMode ? (
                  <span className="pw-sandbox-tag">{isEn ? 'SANDBOX' : '演练沙盒'}</span>
                ) : null}
              </div>
              <div className="pw-xp-track" aria-label="XP progress">
                <div
                  className="pw-xp-fill"
                  style={{ width: `${Math.round((levelInfo?.progress ?? 0) * 100)}%` }}
                />
                <span className="pw-xp-text">
                  XP {levelInfo?.currentLevelXp ?? 0}/{levelInfo?.nextLevelXp ?? 120}
                </span>
              </div>
            </div>
          </div>

          <div className="pw-stat-strip">
            <div className="pw-stat-chip" title={copy.currencyName}>
              <span className="pw-dot pw-dot-credit" />
              <span>{copy.currencyName}</span>
              <strong>{displaySnapshot?.profile.credits ?? 0}</strong>
            </div>
            <div className="pw-stat-chip">
              <span className="pw-dot pw-dot-active" />
              <span>{isEn ? 'Active' : '运行'}</span>
              <strong>
                {totals?.activeWorkers ?? 0}/{totals?.totalSessions ?? 0}
              </strong>
            </div>
            {(totals?.attentionCount ?? 0) > 0 ? (
              <button
                type="button"
                className="pw-stat-chip pw-stat-alert"
                data-testid="world-attention-jump"
                onClick={handleJumpAttention}
              >
                <span className="pw-dot pw-dot-warn" />
                <span>{copy.attentionLabel}</span>
                <strong>! {totals?.attentionCount}</strong>
              </button>
            ) : null}
            {(totals?.cooldownReactors ?? 0) > 0 ? (
              <div className="pw-stat-chip pw-stat-cooldown">
                <span className="pw-dot pw-dot-cooldown" />
                <span>{copy.cooldownLabel}</span>
                <strong>{totals?.cooldownReactors}</strong>
              </div>
            ) : null}
          </div>
        </div>

        <div className="pw-hud-right">
          {/* Dual Skin Switcher */}
          <div
            className="pw-skin-switch"
            role="group"
            aria-label={isEn ? 'World skin' : '切换世界皮肤'}
          >
            <button
              type="button"
              className="pw-skin-btn"
              data-testid="world-skin-cyber"
              data-active={activeSkin === 'cyber' ? 'true' : undefined}
              onClick={() => void handleToggleSkin('cyber')}
            >
              {isEn ? 'Cyber' : '赛博工坊'}
            </button>
            <button
              type="button"
              className="pw-skin-btn"
              data-testid="world-skin-farm"
              data-active={activeSkin === 'farm' ? 'true' : undefined}
              onClick={() => void handleToggleSkin('farm')}
            >
              {isEn ? 'Cafe Farm' : '田园咖啡'}
            </button>
          </div>

          <div className="pw-toolbar-actions">
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-toggle-demo"
              data-active={demoMode ? 'true' : undefined}
              onClick={() => {
                setDemoMode((prev) => !prev);
                setSelectedBuildingId(null);
              }}
            >
              {demoMode ? (isEn ? 'Live Data' : '切回真实') : isEn ? 'Sandbox' : '演练预览'}
            </button>
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-toggle-edit"
              data-active={editMode && !demoMode ? 'true' : undefined}
              disabled={demoMode}
              onClick={() => setEditMode((prev) => !prev)}
            >
              {editMode && !demoMode
                ? isEn
                  ? 'Done Layout'
                  : '完成摆放'
                : isEn
                  ? 'Layout'
                  : '摆放'}
            </button>
            <button
              type="button"
              className="pw-tool-btn"
              data-testid="world-toggle-eco"
              data-active={powerSave ? 'true' : undefined}
              onClick={() => void handleTogglePowerSave()}
            >
              {powerSave ? (isEn ? 'Eco 15fps' : '省电 15fps') : isEn ? 'Eco' : '省电'}
            </button>
            <button
              type="button"
              className="pw-primary-btn"
              data-testid="world-open-report"
              onClick={() => setReportOpen(true)}
            >
              {isEn ? 'Daily Poster' : '今日战报'}
            </button>
          </div>
        </div>
      </header>

      {error ? (
        <div className="pw-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="pw-tool-btn" onClick={() => void fetchSnapshot()}>
            {isEn ? 'Retry' : '重试'}
          </button>
        </div>
      ) : null}

      {/* Main 2.5D Isometric Pixel World Stage */}
      <div className="pw-stage">
        <canvas
          ref={canvasRef}
          className="pw-canvas"
          data-testid="world-canvas"
          aria-label={copy.skinTagline}
        />

        {/* Empty workspace gentle overlay */}
        {!loading && !demoMode && (displaySnapshot?.buildings.length ?? 0) === 0 ? (
          <div className="pw-empty-overlay" data-testid="world-empty-state">
            <div className="pw-empty-card">
              <h4>{copy.skinName}</h4>
              <p>{copy.emptyHint}</p>
              <button
                type="button"
                className="pw-primary-btn"
                data-testid="world-empty-try-demo"
                onClick={() => setDemoMode(true)}
              >
                {isEn ? 'Launch Sandbox Preview' : '一键体验演练基地'}
              </button>
            </div>
          </div>
        ) : null}

        {/* Edit-mode helper strip */}
        {editMode && !demoMode ? (
          <div className="pw-edit-banner">
            <span>
              {isEn
                ? 'Drag any building to rearrange your isometric grid (auto-saved to SQLite).'
                : '拖拽任意建筑即可重新摆放等距地块（自动保存到本地存档）。'}
            </span>
            <button type="button" className="pw-tool-btn" onClick={() => void handleResetLayout()}>
              {isEn ? 'Reset Auto Layout' : '恢复自动排版'}
            </button>
          </div>
        ) : null}

        {/* Bottom-left live feed ticker + performance badge */}
        <div className="pw-stage-footer">
          <div className="pw-ticker" data-testid="world-live-ticker">
            <span className="pw-ticker-dot" data-running={telemetry.rafActive ? 'true' : 'false'} />
            <span className="pw-ticker-text">
              {latestEventLabel ??
                (isEn
                  ? `${totals?.totalBuildings ?? 0} ${copy.buildingNoun}s · Click any building or character`
                  : `${totals?.totalBuildings ?? 0} 座${copy.buildingNoun} · 点击建筑或小人直达会话`)}
            </span>
          </div>

          <div className="pw-stage-controls">
            <span
              className="pw-perf-chip"
              data-testid="world-perf-chip"
              title="Canvas 2D Zero-Idle Telemetry"
            >
              {telemetry.rafActive
                ? `${telemetry.fps}fps · ${telemetry.frameTimeMs}ms`
                : isEn
                  ? 'Idle 0% CPU'
                  : '静止 0% 耗电'}
            </span>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.zoomBy(-0.14)}
              aria-label="Zoom out"
            >
              −
            </button>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.resetCamera()}
              aria-label="Reset camera"
            >
              ◎
            </button>
            <button
              type="button"
              className="pw-zoom-btn"
              onClick={() => controllerRef.current?.zoomBy(0.14)}
              aria-label="Zoom in"
            >
              +
            </button>
          </div>
        </div>

        {/* Building & Worker Inspector Drawer */}
        {selectedBuilding ? (
          <WorldInspectorDrawer
            building={selectedBuilding}
            highlightedSessionId={highlightedSessionId}
            skin={activeSkin}
            isEn={isEn}
            isDemo={demoMode}
            onClose={() => {
              setSelectedBuildingId(null);
              setHighlightedSessionId(null);
            }}
            onSelectSession={(sessionId) => onSelectSession(sessionId)}
          />
        ) : null}
      </div>

      {/* Shareable Daily Report Poster & Achievements Modal */}
      {reportOpen && displaySnapshot ? (
        <WorldReportModal
          snapshot={displaySnapshot}
          skin={activeSkin}
          theme={theme}
          isEn={isEn}
          isDemo={demoMode}
          sourceCanvas={canvasRef.current}
          onClose={() => setReportOpen(false)}
        />
      ) : null}
    </div>
  );
}
