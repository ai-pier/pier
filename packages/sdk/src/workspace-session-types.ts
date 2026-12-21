import type { Agent, PierMcpAccess, ReplySettings, SessionMention } from '@ai-pier/core';

export interface CreateWorkspaceSessionInput {
  deviceId: string;
  agent: Agent;
  cwd: string;
  text: string;
  requestId: string;
  title?: string;
  pierMcp?: PierMcpAccess;
  settings?: ReplySettings;
  mentions?: readonly SessionMention[];
  pluginData?: Record<string, unknown>;
  callerSessionId?: string;
  supervisorSessionId?: string;
  sourceSessionId?: string;
  lineageKind?: 'fork' | 'switch-runtime';
}
