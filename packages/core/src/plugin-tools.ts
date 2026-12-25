import type { PierMcpAccess } from './adapter.ts';

export const PIER_TOOLS_SEARCH_NAME = 'pier_tools_search';
export const PIER_TOOL_CALL_NAME = 'pier_tool_call';

/** Built-in MCP meta tool names reserved for on-demand deferred tool discovery. */
export const reservedMcpMetaToolNames: ReadonlySet<string> = new Set([
  PIER_TOOLS_SEARCH_NAME,
  PIER_TOOL_CALL_NAME,
]);

export const pluginAgentToolExposures = ['eager', 'deferred'] as const;
export type PluginAgentToolExposure = (typeof pluginAgentToolExposures)[number];

/** Completion metadata only. Access is the tool's declared permission requirement. */
export interface AgentToolCallEvent {
  readonly toolName: string;
  readonly pluginId?: string;
  readonly access: PierMcpAccess;
  readonly sessionId?: string;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly at: string;
}

export interface PluginAgentToolDescriptor {
  name: string;
  title: string;
  description: string;
  access: PierMcpAccess;
  /** Default MCP visibility in `compact` mode; defaults to `'deferred'` when omitted. */
  exposure?: PluginAgentToolExposure;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface PluginAgentToolContext {
  access: PierMcpAccess;
  /** Authenticated caller session ID when attested by a restricted session credential or trusted daemon master MCP call; undefined otherwise. */
  readonly callerSessionId?: string;
  request(input: {
    method: 'POST' | 'PATCH' | 'GET' | 'PUT' | 'DELETE';
    url: string;
    payload?: object;
  }): Promise<object>;
}

export interface PluginAgentToolDefinition extends PluginAgentToolDescriptor {
  handler(args: Record<string, unknown>, ctx: PluginAgentToolContext): object | Promise<object>;
}
