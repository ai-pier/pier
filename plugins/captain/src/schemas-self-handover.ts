import { z } from 'zod';
import { agentIdPattern, providerIdPattern } from '@ai-pier/core';
import type { CaptainInstance } from './model.ts';

export const captainSelfHandoverBodySchema = z.strictObject({
  summary: z.string().trim().min(1).max(1000).optional(),
  note: z.string().trim().min(1).max(1500).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  agent: z.string().regex(agentIdPattern).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  permissionMode: z.string().trim().min(1).max(64).optional(),
  cwd: z.string().trim().min(1).max(4096).optional(),
  force: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
});

export type CaptainSelfHandoverInput = z.infer<typeof captainSelfHandoverBodySchema>;

export interface CaptainQuietWindowBlockDetails {
  captainId: string;
  sessionId: string | null;
  activityState?: string;
  pendingApprovals?: number;
  pendingQuestions?: number;
  dispatchingRouteIds: string[];
  blockedReasons: string[];
  selfInitiated: boolean;
  suggestion: string;
}

export interface CaptainSelfHandoverResult {
  ok: true;
  captainId: string;
  captain: CaptainInstance;
  fromSessionId: string | null;
  toSessionId: string;
  fromGeneration: number;
  toGeneration: number;
  requestId: string;
  selfInitiated: boolean;
  forced: boolean;
  replayed: boolean;
  briefIncluded: boolean;
  briefChars: number;
  pendingInboxCount: number;
  activeRoutesCount: number;
  policyCount: number;
  triagePolicyCount: number;
  auditEntryId?: string;
  mappedFromAgyApp?: boolean;
  farewellDelivered?: boolean;
}
