import type { RenderedBuildingHitBox, RenderedWorkerHitBox } from '../pixel-entities.ts';
import { drawCapabilityLandmarks, drawDispatchSupplyLines } from '../pixel-landmarks.ts';
import type { WorldSceneRenderer } from '../scene-renderer.ts';
import { getWorldPalette } from '../themes.ts';
import {
  clampRaftGridSlot,
  computeRaftLayout,
  defaultRaftCamera,
  overviewRaftCamera,
  raftUnitToScreen,
  resolveBuildingRaftCoord,
  screenToRaftGridSlot,
} from './ocean-raft-layout.ts';
import { drawMasterSeawaterFilter, drawRaftModule } from './ocean-raft-modules.ts';
import {
  drawOceanBackdrop,
  drawOceanCurrentProps,
  drawRaftRopeBridge,
} from './ocean-raft-water.ts';

/**
 * Standalone boundless-ocean modular raft scene renderer (`raft` skin — "海上方舟 · 滤水逆袭").
 * Completely independent of the 24x24 isometric land grid.
 */
export const oceanRaftSceneRenderer: WorldSceneRenderer = {
  id: 'ocean-raft',

  defaultCamera(width, height) {
    return defaultRaftCamera(width, height);
  },

  overviewCamera(width, height) {
    return overviewRaftCamera(width, height);
  },

  focusBuildingCamera(building, width, height, currentZoom) {
    const nextZoom = Math.max(currentZoom, 0.96);
    const [rx, ry] = resolveBuildingRaftCoord(building, 0);
    const screen = raftUnitToScreen(
      rx,
      ry,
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
    return screenToRaftGridSlot(x, y, camera, width, height);
  },

  clampSlot(slot) {
    return clampRaftGridSlot(slot);
  },

  buildingAnchorToScreen(building, camera, width, height) {
    const [rx, ry] = resolveBuildingRaftCoord(building, 0);
    return raftUnitToScreen(rx, ry, camera, width, height);
  },

  renderFrame(input) {
    const { ctx, width, height, camera, snapshot, theme, timeSec, nowMs } = input;
    const pal = getWorldPalette('raft', theme);
    const z = camera.zoom;

    // 1. Dynamic ocean waves & distant lighthouse
    drawOceanBackdrop(ctx, width, height, camera, theme, timeSec);

    // 2. Drifting salvage crates, message bottles & online device buoys
    drawOceanCurrentProps(ctx, width, height, camera, snapshot?.devices ?? [], theme, timeSec);

    // 3. Edit-mode floating mooring slot preview
    if (input.editMode && input.dragTargetSlot) {
      const drx = input.dragTargetSlot.gx - 12;
      const dry = input.dragTargetSlot.gy - 12;
      const pt = raftUnitToScreen(drx, dry, camera, width, height);
      ctx.save();
      ctx.strokeStyle = '#fde047';
      ctx.fillStyle = 'rgba(250, 204, 21, 0.24)';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.roundRect(pt.x - 46 * z, pt.y - 26 * z, 92 * z, 52 * z, 10);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    const buildings = snapshot?.buildings ?? [];
    const { hubScreen, modules } = computeRaftLayout(buildings, camera, width, height);

    // 4. Draw swaying rope & plank bridges underneath all floating decks
    for (const mod of modules) {
      drawRaftRopeBridge(
        ctx,
        mod.parentScreen.x,
        mod.parentScreen.y,
        mod.screen.x,
        mod.screen.y,
        z,
        theme,
        timeSec,
      );
    }

    // 5. Depth-sort Central Seawater Filter Hub + all Raft Modules by Y so overlap reads 2.5D
    type DrawItem =
      | { kind: 'hub'; sortY: number }
      | { kind: 'module'; sortY: number; mod: (typeof modules)[number] };
    const drawList: DrawItem[] = [
      { kind: 'hub', sortY: hubScreen.y },
      ...modules.map((mod) => ({ kind: 'module' as const, sortY: mod.screen.y, mod })),
    ];
    drawList.sort((a, b) => a.sortY - b.sortY);

    const buildingHits: RenderedBuildingHitBox[] = [];
    const workerHits: RenderedWorkerHitBox[] = [];
    const cullPad = 150 * z;

    for (const item of drawList) {
      if (item.kind === 'hub') {
        drawMasterSeawaterFilter(
          ctx,
          hubScreen.x,
          hubScreen.y,
          z,
          snapshot?.level,
          snapshot?.totals.activeWorkers ?? 0,
          theme,
          timeSec,
          pal,
        );
        continue;
      }

      const { mod } = item;
      if (
        mod.screen.x < -cullPad ||
        mod.screen.x > width + cullPad ||
        mod.screen.y < -cullPad ||
        mod.screen.y > height + cullPad
      ) {
        continue;
      }
      const rendered = drawRaftModule(
        ctx,
        mod.building,
        mod.screen.x,
        mod.screen.y,
        mod.phase,
        z,
        pal,
        theme,
        timeSec,
        nowMs,
        mod.building.id === input.selectedBuildingId,
        mod.building.id === input.hoverBuildingId,
        input.hoverWorkerId,
        input.leadsOnly,
        input.isEn,
      );
      buildingHits.push(rendered.buildingHit);
      workerHits.push(...rendered.workerHits);
    }

    const landmarkHits = drawCapabilityLandmarks({
      ctx,
      snapshot,
      skin: 'raft',
      theme,
      pal,
      camera,
      width,
      height,
      timeSec,
      isEn: input.isEn,
      hoverLandmarkKind: input.hoverLandmarkKind,
    });

    drawDispatchSupplyLines({
      ctx,
      workerHits,
      skin: 'raft',
      theme,
      timeSec,
    });

    return { buildingHits, workerHits, landmarkHits };
  },

  emitAmbientParticles(input) {
    const { snapshot, camera, width, height, effects } = input;
    if (!snapshot) return;
    const z = camera.zoom;
    const { hubScreen, modules } = computeRaftLayout(snapshot.buildings, camera, width, height);

    // Rising sparkling purifier bubbles from the Central Seawater Filter Tower
    if (snapshot.totals.activeWorkers > 0 && Math.random() < 0.8) {
      effects.spawnParticle({
        kind: 'bubble',
        x: hubScreen.x + (Math.random() - 0.5) * 26 * z,
        y: hubScreen.y - 38 * z,
        vx: (Math.random() - 0.5) * 6,
        vy: -22 - Math.random() * 14,
        maxLife: 1.1,
        size: 4.2,
        color: '#bae6fd',
      });
    }

    for (const mod of modules) {
      if (mod.building.activeCount > 0 && Math.random() < 0.55) {
        effects.spawnParticle({
          kind: Math.random() < 0.6 ? 'bubble' : 'splash',
          x: mod.screen.x + (Math.random() - 0.5) * 28 * z,
          y: mod.screen.y - 18 * z,
          vx: (Math.random() - 0.5) * 18,
          vy: -20 - Math.random() * 12,
          maxLife: 0.9,
          size: 3.4,
          color: '#e0f2fe',
        });
      }
      if (mod.building.cooldownCount > 0 && Math.random() < 0.7) {
        effects.spawnParticle({
          kind: 'steam',
          x: mod.screen.x + 42 * z,
          y: mod.screen.y - 20 * z,
          vx: (Math.random() - 0.5) * 6,
          vy: -20 - Math.random() * 8,
          maxLife: 1.0,
          size: 3.4,
          color: '#f5d0fe',
        });
      }
    }
  },
};
