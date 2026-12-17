import type { PierMcpAccess, StdioMcpServer } from '@ai-pier/core';

export interface PierMcpConfigOptions {
  access?: PierMcpAccess;
  /** Local public ID of the runtime session owning this MCP process. */
  sessionId?: string;
  command?: string;
  /** Arguments before the `mcp` subcommand, such as a bundled entry point for Node. */
  args?: readonly string[];
  env?: Record<string, string>;
}

/** MCP host configuration for runtimes managed by the caller. */
export function pierMcpServers({
  access = 'read',
  sessionId,
  command = 'pier',
  args = [],
  env,
}: PierMcpConfigOptions = {}): Record<string, StdioMcpServer> {
  return {
    pier_sessions: {
      command,
      args: [...args, 'mcp', '--access', access],
      ...((env || sessionId) && {
        env: { ...env, ...(sessionId && { PIER_SESSION_ID: sessionId }) },
      }),
    },
  };
}
