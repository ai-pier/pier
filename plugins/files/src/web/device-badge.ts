import type { FilesContextResponse } from '../model.ts';

export type DeviceBadgeKind = 'ready' | 'loading' | 'error' | 'idle';

export interface DeviceBadgeState {
  kind: DeviceBadgeKind;
  local: boolean;
  deviceName: string;
}

export interface ResolveDeviceBadgeInput {
  workspaceCtx: FilesContextResponse | null;
  treeLoading: boolean;
  /** True only after the initial/refresh root load settled with an error. */
  rootError: boolean;
  /** Whether the pane has a session or explicit cwd target to load. */
  hasTarget: boolean;
}

/**
 * Single decision point for the header device badge. A failed root load
 * (missing workdir, 404/400/500) must resolve to an explicit error state,
 * never remain on "loading". Context identity wins once available unless the
 * current root load has failed; a target-less pane is idle rather than loading.
 */
export function resolveDeviceBadgeState(input: ResolveDeviceBadgeInput): DeviceBadgeState {
  const { workspaceCtx, treeLoading, rootError, hasTarget } = input;
  if (rootError)
    return {
      kind: 'error',
      local: workspaceCtx?.local ?? false,
      deviceName: workspaceCtx?.deviceName ?? '',
    };
  if (workspaceCtx) {
    return { kind: 'ready', local: workspaceCtx.local, deviceName: workspaceCtx.deviceName };
  }
  if (treeLoading || hasTarget) return { kind: 'loading', local: false, deviceName: '' };
  return { kind: 'idle', local: false, deviceName: '' };
}
