import type {
  PluginPrincipal,
  PluginResourceAction,
  PluginResourceDescriptor,
} from './plugin-access.ts';

export interface PluginStreamTicketOptions {
  /** Authenticated HTTP request used to bind the ticket to the caller principal. */
  request?: unknown;
  /** Explicit principal when minting from a non-HTTP server context. */
  principal?: PluginPrincipal;
  /** Optional plugin-owned resource descriptor enforced against `authorizeResource`. */
  resource?: PluginResourceDescriptor;
  /** Optional device ID; when bound, device disconnect closes any active WS using this ticket. */
  deviceId?: string;
  /** Optional small JSON-safe plugin metadata attached to the one-time ticket. */
  metadata?: Record<string, unknown>;
  /** One-time ticket TTL in milliseconds (default 30_000, max 30_000). */
  ttlMs?: number;
}

export interface IssuedPluginStreamTicket {
  ticket: string;
  expiresAt: string;
  ttlMs: number;
}

export interface ConsumedPluginStreamTicket {
  pluginId: string;
  principal: PluginPrincipal;
  resource?: PluginResourceDescriptor;
  deviceId?: string;
  metadata?: Readonly<Record<string, unknown>>;
  issuedAt: number;
  expiresAt: number;
}

export interface PluginWebSocketAuthorizeContext {
  readonly request: unknown;
  readonly principal: PluginPrincipal;
  readonly ticket?: ConsumedPluginStreamTicket;
  authorizeResource(
    action: PluginResourceAction,
    resource: PluginResourceDescriptor,
  ): Promise<boolean>;
}

export interface PluginWebSocketOptions {
  /**
   * Allow authenticated `role: 'user'` principals to connect to this WebSocket route.
   * Defaults to `false` (admin-only, fail-closed). External share tokens are always rejected with 403.
   */
  allowUserPrincipals?: boolean;
  /**
   * Require a one-time short-lived stream ticket (`?ticket=...`) on upgrade (default `true`).
   * Long-lived tokens in URL query parameters are ALWAYS rejected regardless of this option.
   */
  requireTicket?: boolean;
  /** Query parameter name carrying the one-time stream ticket (default `'ticket'`). */
  ticketQueryParam?: string;
  /** Resource action checked when a ticket carries a `resource` for a `role: 'user'` caller (default `'read'`). */
  resourceAction?: PluginResourceAction;
  /** Permit connecting even if `ticket.deviceId` is currently offline (default `false`). */
  allowOfflineDevice?: boolean;
  /** Optional per-connection authorization hook invoked before HTTP 101 upgrade. Return `false` to reject with 403. */
  authorize?: (ctx: PluginWebSocketAuthorizeContext) => boolean | Promise<boolean>;
}

export interface PierPluginWebSocketConnection {
  /** Underlying `ws.WebSocket` instance for this upgraded client connection. */
  readonly socket: unknown;
  /** Underlying Fastify upgrade request. */
  readonly request: unknown;
  /** Authenticated caller principal (admin or user; never a share guest). */
  readonly principal: PluginPrincipal;
  /** Consumed one-time ticket payload, when authenticated via stream ticket. */
  readonly ticket?: ConsumedPluginStreamTicket;
  /** Bound device ID (from ticket or `bindDevice`), if any. */
  readonly deviceId?: string;
  /** Aborted when the socket closes, is revoked, its bound device disconnects, or the Hub shuts down. */
  readonly signal: AbortSignal;
  /** Immediately close/revoke this WebSocket connection. */
  close(code?: number, reason?: string): void;
  /** Register a close/revocation callback (invoked at most once; immediately if already closed). */
  onClose(
    listener: (info: { code?: number; reason?: string; revoked: boolean }) => void,
  ): () => void;
  /** Dynamically associate this connection with a deviceId so device offline closes it immediately. */
  bindDevice(deviceId: string): void;
}

export type PierPluginWebSocketHandler = (
  connection: PierPluginWebSocketConnection,
) => void | Promise<void>;

export interface PluginWebSocketHandle {
  /** Immediately close active connections matching `filter` (or all active connections if omitted). */
  revoke(
    filter?: (info: {
      principal: PluginPrincipal;
      deviceId?: string;
      metadata?: Readonly<Record<string, unknown>>;
    }) => boolean,
    reason?: string,
  ): number;
  /** Current number of active connections on this registered WebSocket route. */
  activeCount(): number;
}
