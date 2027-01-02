import type {
  CaptainDecisionOption,
  CaptainDigestEntry,
  CaptainDigestEntryKind,
  CaptainTriagePolicy,
  CaptainTriagePolicyAction,
  CaptainTriagePolicyPatternKind,
} from '../model.ts';

export interface RawTriagePolicyRow extends Record<string, unknown> {
  id: string;
  owner_subject: string;
  captain_id: string | null;
  matter_id: string | null;
  pattern_kind: string;
  pattern_value: string;
  action: string;
  note: string | null;
  created_at: string;
}

export function mapTriagePolicyRow(row: RawTriagePolicyRow): CaptainTriagePolicy {
  return {
    id: row.id,
    ownerSubject: row.owner_subject,
    ...(row.captain_id && { captainId: row.captain_id }),
    ...(row.matter_id && { matterId: row.matter_id }),
    patternKind: row.pattern_kind as CaptainTriagePolicyPatternKind,
    patternValue: row.pattern_value,
    action: row.action as CaptainTriagePolicyAction,
    ...(row.note && { note: row.note }),
    createdAt: row.created_at,
  };
}

export interface RawDigestArchiveRow extends Record<string, unknown> {
  id: string;
  captain_id: string;
  owner_id: string;
  matter_id: string | null;
  matter_title: string | null;
  session_id: string | null;
  source_turn_id: string | null;
  title: string;
  summary: string;
  kind: string;
  needs_look: number | boolean;
  seen: number | boolean;
  created_at: string;
}

export function mapDigestArchiveRow(row: RawDigestArchiveRow): CaptainDigestEntry {
  return {
    id: row.id,
    captainId: row.captain_id,
    ownerId: row.owner_id,
    ...(row.matter_id && { matterId: row.matter_id }),
    ...(row.matter_title && { matterTitle: row.matter_title }),
    ...(row.session_id && { sessionId: row.session_id }),
    ...(row.source_turn_id && { sourceTurnId: row.source_turn_id }),
    title: row.title,
    summary: row.summary,
    kind: row.kind as CaptainDigestEntryKind,
    needsLook: row.needs_look === true || row.needs_look === 1,
    seen: row.seen === true || row.seen === 1,
    createdAt: row.created_at,
  };
}

export function parseEvidenceJson(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch (error) {
    console.warn(
      '[pier.captain] Ignoring malformed evidence_json:',
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

export function parseDecisionOptionsJson(
  raw: string | null | undefined,
): CaptainDecisionOption[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const out: CaptainDecisionOption[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== 'string' || typeof obj.label !== 'string') continue;
      const action = obj.action === 'dismiss' || obj.action === 'reply' ? obj.action : undefined;
      out.push({
        id: obj.id,
        label: obj.label,
        ...(typeof obj.effect === 'string' && { effect: obj.effect }),
        ...(obj.recommended === true && { recommended: true }),
        ...(action && { action }),
      });
    }
    return out;
  } catch (error) {
    console.warn(
      '[pier.captain] Ignoring malformed options_json:',
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}
