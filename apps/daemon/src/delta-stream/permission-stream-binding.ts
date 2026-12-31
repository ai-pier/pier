import type { FastifyRequest } from 'fastify';
import type { WorkspacePermissionSettings } from '../permission-defaults.ts';
import type { EventStorage } from '../storage/event-types.ts';

export interface BoundPermissionStreamDeps {
  workspacePermissionSettings: WorkspacePermissionSettings;
  isAdminRequest: (req: FastifyRequest) => boolean;
}

const permissionDepsByEvents = new WeakMap<EventStorage, BoundPermissionStreamDeps>();

export function bindPermissionStreamDeps(
  events: EventStorage,
  deps: BoundPermissionStreamDeps,
): void {
  permissionDepsByEvents.set(events, deps);
}

export function unbindPermissionStreamDeps(
  events: EventStorage,
  workspacePermissionSettings: WorkspacePermissionSettings,
): void {
  if (
    permissionDepsByEvents.get(events)?.workspacePermissionSettings === workspacePermissionSettings
  ) {
    permissionDepsByEvents.delete(events);
  }
}

export function lookupPermissionStreamDeps(
  events: EventStorage,
): BoundPermissionStreamDeps | undefined {
  return permissionDepsByEvents.get(events);
}
