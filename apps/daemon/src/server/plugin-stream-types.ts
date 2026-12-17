import type {
  PierPluginWebSocketHandler,
  PluginPrincipal,
  PluginResourceAction,
  PluginWebSocketOptions,
} from '@ai-pier/core/plugin';
export interface ActivePluginWsEntry {
  principal: PluginPrincipal;
  getDeviceId(): string | undefined;
  metadata?: Readonly<Record<string, unknown>>;
  revoke(code: number, reason: string): void;
}
export interface ExtensionWebSocketRegistration {
  pluginId: string;
  path: string;
  fullUrl: string;
  handler: PierPluginWebSocketHandler;
  allowUserPrincipals: boolean;
  requireTicket: boolean;
  ticketQueryParam: string;
  resourceAction: PluginResourceAction;
  allowOfflineDevice: boolean;
  authorize?: PluginWebSocketOptions['authorize'];
  activeConnections: Set<ActivePluginWsEntry>;
}
