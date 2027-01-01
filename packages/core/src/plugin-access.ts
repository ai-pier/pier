import type { PierEvent } from './index.ts';

export interface PluginPrincipal {
  id: string;
  role: 'admin' | 'user';
  metadata?: Record<string, unknown>;
}
export type PluginResourceAction = 'read' | 'write' | 'manage';
export type PluginSessionAction = 'read' | 'reply' | 'manage' | 'mention' | 'fork-readonly';
export interface PluginResourceDescriptor {
  type: string;
  id: string;
  ownerId?: string;
  scopeKey?: string;
}
export interface PluginRouteOptions {
  /**
   * Allow authenticated `role: 'user'` principals to reach this plugin's routes.
   * Plugins enabling this MUST enforce `host.authorizeResource(...)` on every resource operation.
   * Defaults to `false` (admin-only, fail-closed).
   */
  allowUserPrincipals?: boolean;
  /**
   * Optional plugin-scoped request authenticator (e.g. short-lived capability tokens).
   * Only consulted on routes registered by this plugin when standard Pier auth did not identify a caller.
   * Never grants access to Core routes or other plugins.
   */
  authenticateRequest?: (request: unknown) => boolean | Promise<boolean>;
  /**
   * Optional explicit routes registered by this plugin that may be invoked through `host.requestAs(...)`.
   * Paths are relative to `/api` (e.g. `/example/items/:id/action`) and must match routes actually registered by this plugin.
   */
  allowRequestAs?: readonly {
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    path: string;
  }[];
}
export interface PluginWorkspaceInfo {
  id: string;
  role: 'hub' | 'node';
  hubId?: string;
  sessionGroupingPluginId?: string;
}
export interface PluginSubject {
  id: string;
  role: 'admin' | 'user';
  metadata?: Record<string, unknown>;
}
export interface PluginRequestAsInput {
  origin: 'human' | 'automation';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  payload?: object;
  senderKind?: 'user' | 'agent' | 'cron' | 'plugin' | 'system';
  senderLabel?: string;
  senderPluginId?: string;
}
export interface PluginEventWatchOptions {
  types: readonly string[];
  after?: { epoch: string; cursor: number };
}
export interface PluginEventBatch {
  epoch: string;
  cursor: number;
  reset: boolean;
  events: readonly PierEvent[];
}
