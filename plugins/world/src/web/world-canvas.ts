import type { WorldBuilding, WorldSkin, WorldSnapshot, WorldWorker } from '../model.ts';
import {
  clampGrid,
  clampZoom,
  defaultCameraForViewport,
  isInsideGrid,
  isoToScreen,
  overviewCameraForViewport,
  screenToIso,
  type GridCoord,
  type IsoCamera,
} from './iso-math.ts';
import { WorldEffectsPool } from './particle-pool.ts';
import {
  drawBuilding,
  type RenderedBuildingHitBox,
  type RenderedWorkerHitBox,
} from './pixel-entities.ts';
import { drawBackdrop, drawCornerDecorations, drawFloatingIslandTerrain } from './pixel-terrain.ts';
import { getWorldPalette } from './themes.ts';
import {
  emitBuildingAmbientParticles,
  hitTestBuilding,
  hitTestWorker,
  spawnFeedFloaters,
} from './world-interaction.ts';

export interface WorldEngineTelemetry {
  rafActive: boolean;
  fps: number;
  frameTimeMs: number;
  dpr: number;
  renderedBuildings: number;
  renderedWorkers: number;
  particles: number;
  sleepReason: 'running' | 'inactive' | 'hidden' | 'idle-sleep';
}

export interface WorldCanvasCallbacks {
  onSelectBuilding(building: WorldBuilding | null): void;
  onSelectWorker(building: WorldBuilding, worker: WorldWorker): void;
  onMoveBuilding(building: WorldBuilding, gridX: number, gridY: number): void;
  onTelemetry?(telemetry: WorldEngineTelemetry): void;
}

export class WorldCanvasController {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly callbacks: WorldCanvasCallbacks;
  private readonly effects = new WorldEffectsPool();

  private snapshot: WorldSnapshot | null = null;
  private skin: WorldSkin = 'cyber';
  private theme: 'light' | 'dark' = 'light';
  private isEn = false;
  private isViewActive = true;
  private powerSave = false;
  private showFloatingText = true;
  private editMode = false;
  private selectedBuildingId: string | null = null;

  private width = 800;
  private height = 520;
  private dpr = 1;
  private camera: IsoCamera = defaultCameraForViewport(800, 520);
  private cameraInitialized = false;

  private rafId: number | null = null;
  private lastRafMs = 0;
  private lastRenderMs = 0;
  private simTimeSec = 0;
  private particleEmitAccum = 0;
  private lastTelemetryMs = 0;
  private measuredFps = 0;
  private measuredFrameMs = 0;
  private sleepReason: WorldEngineTelemetry['sleepReason'] = 'idle-sleep';
  private lastSeenFeedIds = new Set<string>();

  private buildingHits: RenderedBuildingHitBox[] = [];
  private workerHits: RenderedWorkerHitBox[] = [];
  private hoverBuildingId: string | null = null;
  private hoverTile: GridCoord | null = null;

  private activePointers = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private pinchStartZoom = 1;
  private primaryPointerId: number | null = null;
  private pointerMoved = false;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private panOriginX = 0;
  private panOriginY = 0;
  private draggingBuilding: WorldBuilding | null = null;
  private dragTargetTile: GridCoord | null = null;

  private resizeObserver: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, callbacks: WorldCanvasCallbacks) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    this.ctx = ctx;
    this.callbacks = callbacks;
    this.bindEvents();
    this.handleResize();
  }

  private bindEvents(): void {
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(this.canvas.parentElement);
    }
  }

  dispose(): void {
    this.stopLoop('inactive');
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.effects.clear();
  }

  setState(next: {
    snapshot: WorldSnapshot | null;
    skin: WorldSkin;
    theme: 'light' | 'dark';
    isEn: boolean;
    isViewActive: boolean;
    powerSave: boolean;
    showFloatingText: boolean;
    editMode: boolean;
    selectedBuildingId: string | null;
  }): void {
    const skinChanged = this.skin !== next.skin;
    this.snapshot = next.snapshot;
    this.skin = next.skin;
    this.theme = next.theme;
    this.isEn = next.isEn;
    this.isViewActive = next.isViewActive;
    this.powerSave = next.powerSave;
    this.showFloatingText = next.showFloatingText;
    this.editMode = next.editMode;
    this.selectedBuildingId = next.selectedBuildingId;

    if (skinChanged) this.effects.clear();
    if (next.snapshot) {
      this.lastSeenFeedIds = spawnFeedFloaters({
        events: next.snapshot.recentEvents,
        seenIds: this.lastSeenFeedIds,
        snapshot: next.snapshot,
        camera: this.camera,
        width: this.width,
        height: this.height,
        skin: this.skin,
        theme: this.theme,
        isEn: this.isEn,
        showFloatingText: this.showFloatingText,
        effects: this.effects,
      });
    }

    if (!this.isViewActive || document.visibilityState === 'hidden') {
      this.stopLoop(!this.isViewActive ? 'inactive' : 'hidden');
      return;
    }

    this.renderSingleFrame();
    this.syncLoopState();
  }

  focusBuilding(buildingId: string): void {
    const target = this.snapshot?.buildings.find((b) => b.id === buildingId);
    if (!target) return;
    const nextZoom = Math.max(this.camera.zoom, 0.96);
    const screen = isoToScreen(
      target.gridX,
      target.gridY,
      { offsetX: 0, offsetY: 0, zoom: nextZoom },
      this.width,
      this.height,
    );
    this.camera = {
      zoom: nextZoom,
      offsetX: Math.round(this.width * 0.5 - screen.x),
      offsetY: Math.round(this.height * 0.48 - screen.y),
    };
    this.renderSingleFrame();
    this.syncLoopState();
  }

  zoomBy(delta: number): void {
    this.camera = { ...this.camera, zoom: clampZoom(this.camera.zoom + delta) };
    this.renderSingleFrame();
    this.syncLoopState();
  }

  resetCamera(): void {
    this.camera = defaultCameraForViewport(this.width, this.height);
    this.renderSingleFrame();
    this.syncLoopState();
  }

  fitOverview(): void {
    this.camera = overviewCameraForViewport(this.width, this.height);
    this.renderSingleFrame();
    this.syncLoopState();
  }

  getTelemetry(): WorldEngineTelemetry {
    return {
      rafActive: this.rafId !== null,
      fps: this.measuredFps,
      frameTimeMs: this.measuredFrameMs,
      dpr: this.dpr,
      renderedBuildings: this.snapshot?.buildings.length ?? 0,
      renderedWorkers: this.snapshot?.totals.renderedWorkers ?? 0,
      particles: this.effects.particleCount,
      sleepReason: this.sleepReason,
    };
  }

  private hasDynamicActivity(): boolean {
    if (!this.snapshot) return false;
    if (this.effects.hasActiveEffects() || this.draggingBuilding !== null) return true;
    return (
      this.snapshot.totals.activeWorkers > 0 ||
      this.snapshot.totals.attentionCount > 0 ||
      this.snapshot.totals.queuedMessages > 0 ||
      this.snapshot.totals.cooldownReactors > 0
    );
  }

  private syncLoopState(): void {
    if (!this.isViewActive) {
      this.stopLoop('inactive');
      return;
    }
    if (document.visibilityState === 'hidden') {
      this.stopLoop('hidden');
      return;
    }
    if (!this.hasDynamicActivity()) {
      this.stopLoop('idle-sleep');
      return;
    }
    if (this.rafId === null) {
      this.sleepReason = 'running';
      this.lastRafMs = performance.now();
      this.lastRenderMs = 0;
      this.rafId = requestAnimationFrame(this.tick);
      this.emitTelemetry(true);
    }
  }

  private stopLoop(reason: WorldEngineTelemetry['sleepReason']): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.sleepReason = reason;
    this.measuredFps = 0;
    this.emitTelemetry(true);
  }

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.stopLoop('hidden');
    } else if (this.isViewActive) {
      this.renderSingleFrame();
      this.syncLoopState();
    }
  };

  private handleResize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width));
    const h = Math.max(240, Math.floor(rect.height));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.width && h === this.height && nextDpr === this.dpr && this.cameraInitialized) {
      return;
    }
    this.width = w;
    this.height = h;
    this.dpr = nextDpr;
    this.canvas.width = Math.round(w * nextDpr);
    this.canvas.height = Math.round(h * nextDpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    if (!this.cameraInitialized) {
      this.camera = defaultCameraForViewport(w, h);
      this.cameraInitialized = true;
    }
    if (this.isViewActive && document.visibilityState === 'visible') {
      this.renderSingleFrame();
    }
  }

  private readonly tick = (nowMs: number): void => {
    if (!this.isViewActive || document.visibilityState === 'hidden') {
      this.stopLoop(!this.isViewActive ? 'inactive' : 'hidden');
      return;
    }
    const targetFps = this.powerSave ? 15 : 30;
    const minIntervalMs = 1000 / targetFps;
    const elapsedSinceRender = nowMs - this.lastRenderMs;

    if (this.lastRenderMs === 0 || elapsedSinceRender >= minIntervalMs - 1) {
      const dtSec = Math.min(0.1, Math.max(0, (nowMs - this.lastRafMs) / 1000));
      this.lastRafMs = nowMs;
      this.simTimeSec += dtSec;
      this.particleEmitAccum += dtSec;
      const emitInterval = this.powerSave ? 0.55 : 0.28;
      if (this.particleEmitAccum >= emitInterval) {
        this.particleEmitAccum = 0;
        emitBuildingAmbientParticles({
          snapshot: this.snapshot,
          camera: this.camera,
          width: this.width,
          height: this.height,
          skin: this.skin,
          theme: this.theme,
          effects: this.effects,
        });
      }
      this.effects.update(dtSec);

      const startDraw = performance.now();
      this.renderSingleFrame();
      this.measuredFrameMs = Math.round((performance.now() - startDraw) * 10) / 10;
      if (elapsedSinceRender > 0) {
        this.measuredFps = Math.min(60, Math.round(1000 / elapsedSinceRender));
      }
      this.lastRenderMs = nowMs;
      this.emitTelemetry(false);

      if (!this.hasDynamicActivity()) {
        this.stopLoop('idle-sleep');
        return;
      }
    }

    this.rafId = requestAnimationFrame(this.tick);
  };

  private renderSingleFrame(): void {
    const ctx = this.ctx;
    const pal = getWorldPalette(this.skin, this.theme);
    const nowMs = Date.now();

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;

    drawBackdrop(ctx, this.width, this.height, pal, this.skin, this.theme, this.simTimeSec);
    drawFloatingIslandTerrain(
      ctx,
      this.camera,
      this.width,
      this.height,
      pal,
      this.skin,
      this.simTimeSec,
      this.hoverTile,
      this.dragTargetTile,
      this.editMode,
    );

    const buildings = this.snapshot?.buildings ?? [];
    const occupied = new Set(buildings.map((b) => `${b.gridX},${b.gridY}`));
    drawCornerDecorations(
      ctx,
      this.camera,
      this.width,
      this.height,
      pal,
      this.skin,
      this.snapshot?.devices ?? [],
      occupied,
      this.simTimeSec,
    );

    const sorted = [...buildings].sort((a, b) => a.gridX + a.gridY - (b.gridX + b.gridY));
    const nextBuildingHits: RenderedBuildingHitBox[] = [];
    const nextWorkerHits: RenderedWorkerHitBox[] = [];
    const cullPad = 140 * this.camera.zoom;

    for (const building of sorted) {
      const approx = isoToScreen(
        building.gridX,
        building.gridY,
        this.camera,
        this.width,
        this.height,
      );
      if (
        approx.x < -cullPad ||
        approx.x > this.width + cullPad ||
        approx.y < -cullPad ||
        approx.y > this.height + cullPad
      ) {
        continue;
      }
      const rendered = drawBuilding(
        ctx,
        building,
        this.camera,
        this.width,
        this.height,
        pal,
        this.skin,
        this.simTimeSec,
        nowMs,
        building.id === this.selectedBuildingId,
        building.id === this.hoverBuildingId,
      );
      nextBuildingHits.push(rendered.buildingHit);
      nextWorkerHits.push(...rendered.workerHits);
    }

    this.buildingHits = nextBuildingHits;
    this.workerHits = nextWorkerHits;
    this.effects.render(ctx, this.showFloatingText);
    ctx.restore();
  }

  private emitTelemetry(force: boolean): void {
    if (!this.callbacks.onTelemetry) return;
    const now = performance.now();
    if (!force && now - this.lastTelemetryMs < 500) return;
    this.lastTelemetryMs = now;
    this.callbacks.onTelemetry(this.getTelemetry());
  }

  private canvasPoint(event: PointerEvent | MouseEvent | WheelEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private pointerDistance(): number {
    const pts = [...this.activePointers.values()];
    if (pts.length < 2) return 0;
    const dx = pts[0]!.x - pts[1]!.x;
    const dy = pts[0]!.y - pts[1]!.y;
    return Math.hypot(dx, dy);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const pt = this.canvasPoint(event);
    this.activePointers.set(event.pointerId, pt);

    if (this.activePointers.size === 2) {
      this.pinchStartDist = Math.max(10, this.pointerDistance());
      this.pinchStartZoom = this.camera.zoom;
      this.draggingBuilding = null;
      this.dragTargetTile = null;
      this.pointerMoved = true;
      return;
    }

    this.primaryPointerId = event.pointerId;
    this.pointerMoved = false;
    this.pointerStartX = pt.x;
    this.pointerStartY = pt.y;
    this.panOriginX = this.camera.offsetX;
    this.panOriginY = this.camera.offsetY;

    if (this.editMode) {
      const hit = hitTestBuilding(this.buildingHits, pt.x, pt.y);
      if (hit) {
        this.draggingBuilding = hit;
        this.dragTargetTile = { gx: hit.gridX, gy: hit.gridY };
        this.syncLoopState();
      }
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const pt = this.canvasPoint(event);
    if (this.activePointers.has(event.pointerId)) {
      this.activePointers.set(event.pointerId, pt);
    }

    if (this.activePointers.size >= 2 && this.pinchStartDist > 0) {
      const dist = this.pointerDistance();
      const nextZoom = clampZoom(this.pinchStartZoom * (dist / this.pinchStartDist));
      if (Math.abs(nextZoom - this.camera.zoom) > 0.01) {
        this.camera = { ...this.camera, zoom: nextZoom };
        this.renderSingleFrame();
      }
      return;
    }

    if (this.primaryPointerId === null) {
      const hitB = hitTestBuilding(this.buildingHits, pt.x, pt.y);
      const tile = screenToIso(pt.x, pt.y, this.camera, this.width, this.height);
      const nextTile = isInsideGrid(tile) ? tile : null;
      const changed =
        this.hoverBuildingId !== (hitB?.id ?? null) ||
        this.hoverTile?.gx !== nextTile?.gx ||
        this.hoverTile?.gy !== nextTile?.gy;
      this.hoverBuildingId = hitB?.id ?? null;
      this.hoverTile = nextTile;
      this.canvas.style.cursor = this.editMode && hitB ? 'grab' : hitB ? 'pointer' : 'default';
      if (changed && this.isViewActive && document.visibilityState === 'visible') {
        this.renderSingleFrame();
      }
      return;
    }

    if (event.pointerId !== this.primaryPointerId) return;

    const dx = pt.x - this.pointerStartX;
    const dy = pt.y - this.pointerStartY;
    if (Math.abs(dx) > 5 || Math.abs(dy) > 5) this.pointerMoved = true;

    if (this.draggingBuilding) {
      this.dragTargetTile = clampGrid(
        screenToIso(pt.x, pt.y, this.camera, this.width, this.height),
      );
      this.canvas.style.cursor = 'grabbing';
      this.renderSingleFrame();
      return;
    }

    if (this.pointerMoved) {
      this.camera = {
        ...this.camera,
        offsetX: Math.round(this.panOriginX + dx),
        offsetY: Math.round(this.panOriginY + dy),
      };
      this.renderSingleFrame();
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.activePointers.delete(event.pointerId);
    if (this.activePointers.size < 2) this.pinchStartDist = 0;

    if (event.pointerId !== this.primaryPointerId) return;
    const pt = this.canvasPoint(event);
    const wasMoved = this.pointerMoved;
    const dragged = this.draggingBuilding;
    const targetTile = this.dragTargetTile;

    this.primaryPointerId = null;
    this.pointerMoved = false;
    this.draggingBuilding = null;
    this.dragTargetTile = null;
    this.canvas.style.cursor = 'default';

    if (
      dragged &&
      targetTile &&
      (targetTile.gx !== dragged.gridX || targetTile.gy !== dragged.gridY)
    ) {
      this.callbacks.onMoveBuilding(dragged, targetTile.gx, targetTile.gy);
      this.renderSingleFrame();
      this.syncLoopState();
      return;
    }

    if (!wasMoved) {
      const workerHit = hitTestWorker(this.workerHits, pt.x, pt.y);
      if (workerHit) {
        this.callbacks.onSelectWorker(workerHit.building, workerHit.worker);
        return;
      }
      this.callbacks.onSelectBuilding(hitTestBuilding(this.buildingHits, pt.x, pt.y));
    }
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.zoomBy(event.deltaY < 0 ? 0.1 : -0.1);
  };

  private readonly onDoubleClick = (): void => {
    this.resetCamera();
  };
}
