import {
  clampGrid,
  defaultCameraForViewport,
  isInsideGrid,
  isoToScreen,
  overviewCameraForViewport,
  screenToIso,
} from '../iso-math.ts';
import { drawCapabilityLandmarks, drawDispatchSupplyLines } from '../pixel-landmarks.ts';
import {
  drawBackdrop,
  drawCornerDecorations,
  drawFloatingIslandTerrain,
} from '../pixel-terrain.ts';
import type { WorldSceneRenderer } from '../scene-renderer.ts';
import { getWorldPalette } from '../themes.ts';
import { emitBuildingAmbientParticles, renderVisibleBuildings } from '../world-interaction.ts';

/**
 * Standard 24x24 isometric floating-island scene renderer used by `cyber` and `farm` skins.
 */
export const isoIslandSceneRenderer: WorldSceneRenderer = {
  id: 'iso-island',

  defaultCamera(width, height) {
    return defaultCameraForViewport(width, height);
  },

  overviewCamera(width, height) {
    return overviewCameraForViewport(width, height);
  },

  focusBuildingCamera(building, width, height, currentZoom) {
    const nextZoom = Math.max(currentZoom, 0.96);
    const screen = isoToScreen(
      building.gridX,
      building.gridY,
      { offsetX: 0, offsetY: 0, zoom: nextZoom },
      width,
      height,
    );
    return {
      zoom: nextZoom,
      offsetX: Math.round(width * 0.5 - screen.x),
      offsetY: Math.round(height * 0.48 - screen.y),
    };
  },

  screenToSlot(x, y, camera, width, height) {
    const tile = screenToIso(x, y, camera, width, height);
    return isInsideGrid(tile) ? tile : null;
  },

  clampSlot(slot) {
    return clampGrid(slot);
  },

  buildingAnchorToScreen(building, camera, width, height) {
    return isoToScreen(building.gridX, building.gridY, camera, width, height);
  },

  renderFrame(input) {
    const { ctx, width, height, camera, snapshot, skin, theme, timeSec, nowMs } = input;
    const pal = getWorldPalette(skin, theme);

    drawBackdrop(ctx, width, height, pal, skin, theme, timeSec);
    drawFloatingIslandTerrain(
      ctx,
      camera,
      width,
      height,
      pal,
      skin,
      timeSec,
      input.hoverSlot,
      input.dragTargetSlot,
      input.editMode,
    );

    const buildings = snapshot?.buildings ?? [];
    const occupied = new Set(buildings.map((b) => `${b.gridX},${b.gridY}`));
    drawCornerDecorations(
      ctx,
      camera,
      width,
      height,
      pal,
      skin,
      snapshot?.devices ?? [],
      occupied,
      timeSec,
    );

    const landmarkHits = drawCapabilityLandmarks({
      ctx,
      snapshot,
      skin,
      theme,
      pal,
      camera,
      width,
      height,
      timeSec,
      isEn: input.isEn,
      hoverLandmarkKind: input.hoverLandmarkKind,
    });

    const rendered = renderVisibleBuildings({
      ctx,
      buildings,
      camera,
      width,
      height,
      pal,
      skin,
      simTimeSec: timeSec,
      nowMs,
      selectedBuildingId: input.selectedBuildingId,
      hoverBuildingId: input.hoverBuildingId,
      hoverWorkerId: input.hoverWorkerId,
      leadsOnly: input.leadsOnly,
      isEn: input.isEn,
      atlas: input.atlas,
    });

    drawDispatchSupplyLines({
      ctx,
      workerHits: rendered.workerHits,
      skin,
      theme,
      timeSec,
    });

    return {
      ...rendered,
      landmarkHits,
    };
  },

  emitAmbientParticles(input) {
    emitBuildingAmbientParticles(input);
  },
};
