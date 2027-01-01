import type {
  CatalogDeltaResponse,
  CatalogFullSyncResponse,
  Detail,
  DetailReadOptions,
  HistoryPage,
  SessionHistoryRequest,
  LiveConversation,
  Operation,
  PierObservation,
  SessionList,
  SessionPromptsResponse,
  ToolBody,
  ToolBodyRef,
} from '@ai-pier/core';
import type { ConversationRead, PierSubscriptionOptions } from '../index.ts';

export type LifecycleReadOptions = { signal?: AbortSignal };

export type LifecycleReadResource =
  | 'catalog'
  | 'detail'
  | 'history'
  | 'prompts'
  | 'tool-body'
  | 'live'
  | 'conversation'
  | 'operation';

export interface PierLifecycleSource<Snapshot = Detail, Catalog = SessionList> {
  list?(options: LifecycleReadOptions): Promise<Catalog>;
  listDelta?(
    sinceRevision: number,
    options: LifecycleReadOptions,
  ): Promise<CatalogDeltaResponse | CatalogFullSyncResponse>;
  read(id: string, options: LifecycleReadOptions & DetailReadOptions): Promise<Snapshot>;
  readHistory?(
    id: string,
    options: LifecycleReadOptions & SessionHistoryRequest,
  ): Promise<HistoryPage>;
  readPrompts?(id: string, options: LifecycleReadOptions): Promise<SessionPromptsResponse>;
  readToolBody?(id: string, ref: ToolBodyRef, options: LifecycleReadOptions): Promise<ToolBody>;
  readLive?(id: string, options: LifecycleReadOptions): Promise<LiveConversation>;
  operation?(id: string, options: LifecycleReadOptions): Promise<Operation>;
  readConversation?(
    id: string,
    options: LifecycleReadOptions & { turns: number; ifRevision?: string },
  ): Promise<ConversationRead>;
  subscribe?(
    listener: (event: PierObservation) => void,
    options: PierSubscriptionOptions,
  ): () => void;
}

export type PierConnection =
  | { state: 'connecting' }
  | { state: 'connected'; cursor: number; reset: boolean }
  | { state: 'reconnecting' | 'closed'; status?: number };

export interface PierReadOutcome {
  resource: LifecycleReadResource;
  sessionId?: string;
  durationMs: number;
  outcome: 'updated' | 'unchanged' | 'error' | 'aborted';
  status?: number;
}
