import type { WorldEngineTelemetry } from './world-canvas.ts';

interface WorldStageFooterProps {
  latestEventLabel: string | null;
  telemetry: WorldEngineTelemetry;
  isEn: boolean;
  onZoomOut(): void;
  onResetCamera(): void;
  onFitOverview(): void;
  onZoomIn(): void;
}

export function WorldStageFooter({
  latestEventLabel,
  telemetry,
  isEn,
  onZoomOut,
  onResetCamera,
  onFitOverview,
  onZoomIn,
}: WorldStageFooterProps) {
  return (
    <div className="pw-stage-footer">
      <div className="pw-ticker" data-testid="world-live-ticker">
        <span className="pw-ticker-dot" data-running={telemetry.rafActive ? 'true' : 'false'} />
        <span className="pw-ticker-text">
          {latestEventLabel ??
            (isEn
              ? 'Drag to pan · Pinch or wheel to zoom · Tap Lead to chat'
              : '单指拖拽逛地图 · 双指捏合缩放 · 点主控一键对话')}
        </span>
      </div>

      <div className="pw-stage-controls">
        <span className="pw-perf-chip" data-testid="world-perf-chip">
          {telemetry.rafActive ? `${telemetry.fps}fps` : isEn ? '0% CPU' : '静止'}
        </span>
        <button
          type="button"
          className="pw-zoom-btn"
          onClick={onZoomOut}
          aria-label={isEn ? 'Zoom out' : '缩小地图'}
          title={isEn ? 'Zoom out' : '缩小'}
        >
          −
        </button>
        <button
          type="button"
          className="pw-zoom-btn"
          onClick={onResetCamera}
          aria-label={isEn ? 'Center view' : '聚焦中心城区'}
          title={isEn ? 'Center neighborhood' : '居中聚焦'}
        >
          ◎
        </button>
        <button
          type="button"
          className="pw-zoom-btn"
          data-testid="world-fit-overview"
          onClick={onFitOverview}
          aria-label={isEn ? 'Overview' : '全岛总览'}
          title={isEn ? 'Island overview' : '全岛总览'}
        >
          ⊞
        </button>
        <button
          type="button"
          className="pw-zoom-btn"
          onClick={onZoomIn}
          aria-label={isEn ? 'Zoom in' : '放大地图'}
          title={isEn ? 'Zoom in' : '放大'}
        >
          +
        </button>
      </div>
    </div>
  );
}
