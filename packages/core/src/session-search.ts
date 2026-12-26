import type { Agent, Session } from './index.ts';

export const sessionSearchScopes = ['meta', 'content', 'all'] as const;
export type SessionSearchScope = (typeof sessionSearchScopes)[number];

export interface SessionContentMatchRange {
  start: number;
  end: number;
}

export interface SessionContentMatch {
  sessionId: string;
  messageId: string;
  role: 'user' | 'assistant';
  snippet: string;
  matchRanges: SessionContentMatchRange[];
  matchedAt?: string;
  sessionTitle: string;
  agent: Agent;
  cwd: string;
  device?: Session['device'];
}

export interface SessionContentIndexStatus {
  indexedSessions: number;
  totalSessions: number;
  indexing: boolean;
}
