import { createHash } from 'node:crypto';
import {
  routingPreferenceRuleSchema,
  type RoutingPreferenceAction,
  type RoutingPreferenceRule,
} from '@ai-pier/core/routing';

export interface SetRoutingPreferenceInput {
  id?: string;
  scope: string;
  scopeId: string;
  action: RoutingPreferenceAction;
  role?: string;
  agent?: string;
  provider?: string;
  model?: string;
  effort?: string;
  note?: string;
  updatedBy: string;
  nowIso?: string;
}

export interface ListRoutingPreferencesFilter {
  scope?: string;
  scopeId?: string;
  scopeIds?: readonly string[];
  action?: RoutingPreferenceAction;
  role?: string;
}

export interface ResetRoutingPreferencesInput {
  scope: string;
  scopeId: string;
  updatedBy: string;
  nowIso?: string;
}

export interface SetRoutingPreferenceResult {
  rule: RoutingPreferenceRule;
  revision: string;
}

export interface DeleteRoutingPreferenceResult {
  deleted: RoutingPreferenceRule;
  revision: string;
}

export interface ResetRoutingPreferencesResult {
  deletedCount: number;
  scope: string;
  scopeId: string;
  revision: string;
}

export interface RoutingPreferenceScopeRef {
  scope: string;
  scopeId: string;
}

export interface RoutingPreferenceSnapshot {
  rules: RoutingPreferenceRule[];
  revision: string;
}

export interface RoutingPreferenceStoreLike {
  list(filter?: ListRoutingPreferencesFilter): Promise<RoutingPreferenceRule[]>;
  get(id: string): Promise<RoutingPreferenceRule | undefined>;
  /** Atomically upsert rule and return both the persisted rule and latest scope revision in the same write transaction. */
  set(input: SetRoutingPreferenceInput): Promise<SetRoutingPreferenceResult>;
  /** Atomically delete rule and return both the deleted rule and latest scope revision in the same write transaction. */
  delete(id: string): Promise<DeleteRoutingPreferenceResult | undefined>;
  reset(input: ResetRoutingPreferencesInput): Promise<ResetRoutingPreferencesResult>;
  revision(scopes: readonly RoutingPreferenceScopeRef[]): Promise<string>;
  /** Atomically read both rules and revision for the given scopes from one consistent snapshot. */
  snapshotForScopes(
    scopes: readonly RoutingPreferenceScopeRef[],
  ): Promise<RoutingPreferenceSnapshot>;
  close(): void | Promise<void>;
}

export function preferenceMatcherKey(input: {
  scope: string;
  scopeId: string;
  action: RoutingPreferenceAction;
  role?: string;
  agent?: string;
  provider?: string;
  model?: string;
  effort?: string;
}): string {
  return JSON.stringify([
    input.scope,
    input.scopeId,
    input.action,
    input.role ?? '',
    input.agent ?? '',
    input.provider ?? '',
    input.model ?? '',
    input.effort ?? '',
  ]);
}

export function isPreferenceRuleContentEqual(
  existing: RoutingPreferenceRule,
  input: SetRoutingPreferenceInput,
): boolean {
  return (
    existing.scope === input.scope &&
    existing.scopeId === input.scopeId &&
    existing.action === input.action &&
    existing.role === input.role &&
    existing.agent === input.agent &&
    existing.provider === input.provider &&
    existing.model === input.model &&
    existing.effort === input.effort &&
    existing.note === input.note
  );
}

export function rowToPreferenceRule(row: Record<string, unknown>): RoutingPreferenceRule {
  return routingPreferenceRuleSchema.parse({
    id: String(row.id),
    scope: String(row.scope),
    scopeId: String(row.scope_id),
    action: String(row.action),
    ...(row.role != null && { role: String(row.role) }),
    ...(row.agent != null && { agent: String(row.agent) }),
    ...(row.provider != null && { provider: String(row.provider) }),
    ...(row.model != null && { model: String(row.model) }),
    ...(row.effort != null && { effort: String(row.effort) }),
    ...(row.note != null && { note: String(row.note) }),
    version: Number(row.version),
    previousVersion: row.previous_version == null ? null : Number(row.previous_version),
    updatedAt: String(row.updated_at),
    updatedBy: String(row.updated_by),
  });
}

export function computePreferenceRevision(
  seqs: ReadonlyArray<{ scope: string; scopeId: string; seq: number }>,
  rules: readonly RoutingPreferenceRule[],
): string {
  if (seqs.length === 0 && rules.length === 0) return 'pref:0';
  const hash = createHash('sha256');
  const sortedSeqs = [...seqs].sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.scopeId.localeCompare(b.scopeId),
  );
  for (const item of sortedSeqs) {
    hash.update(`s:${item.scope}:${item.scopeId}:${item.seq}\n`);
  }
  const sortedRules = [...rules].sort((a, b) => a.id.localeCompare(b.id));
  for (const rule of sortedRules) {
    hash.update(`r:${rule.id}:${rule.version}:${rule.updatedAt}\n`);
  }
  const totalSeq = sortedSeqs.reduce((sum, item) => sum + item.seq, 0);
  return `pref:${totalSeq}:${hash.digest('hex').slice(0, 8)}`;
}
