export type SystemEnvelopeKind =
  | 'events'
  | 'alert'
  | 'handover'
  | 'context'
  | 'wakeup'
  | 'cron'
  | 'memory-updates'
  | 'generic';

export type SystemEnvelopeTone = 'neutral' | 'info' | 'positive' | 'warning' | 'danger';

export interface SystemEnvelopeEventItem {
  title: string;
  scopeTitle?: string;
  scopeId?: string;
  sessionId?: string;
  supervisorSessionId?: string;
  delegationId?: string;
  status?: string;
  rounds?: string;
  eventType?: string;
  goal?: string;
  doneWhen?: string;
  digest?: string;
  reason?: string;
  raisedBy?: string;
  escalationRevision?: string;
  failureKind?: string;
  code?: string;
  resetsAt?: string;
  escalation?: string;
  options?: string[];
  rawFields: Record<string, string>;
}

export interface SystemEnvelopeSection {
  id?: string;
  title: string;
  body: string;
  kind: 'report' | 'guidance' | 'pack' | 'memory-refs' | 'session-refs' | 'detail';
}

export interface SystemEnvelopeTraceMeta {
  tagName: string;
  requestId?: string;
  sessionIds: string[];
  delegationIds: string[];
  scopeIds: string[];
  attributes: Record<string, string>;
}

export interface ParsedSystemEnvelope {
  kind: SystemEnvelopeKind;
  tone: SystemEnvelopeTone;
  tagName: string;
  attributes: Record<string, string>;
  redirectNotice?: string;
  title: string;
  scopeTitle?: string;
  status?: string;
  summary: string;
  items: SystemEnvelopeEventItem[];
  role?: string;
  fromSessionIds?: string[];
  toSessionId?: string;
  note?: string;
  memoryKeys?: string[];
  sections: SystemEnvelopeSection[];
  trace: SystemEnvelopeTraceMeta;
  raw: string;
}

export interface ParsedSystemEnvelopesResult {
  envelopes: ParsedSystemEnvelope[];
  humanBody: string;
  hasSystemEnvelope: boolean;
  isStandalone: boolean;
}
