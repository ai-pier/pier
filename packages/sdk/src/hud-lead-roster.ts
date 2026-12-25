import type { Session } from '@ai-pier/core';
import {
  countHudStatuses,
  sortHudEntries,
  type HudSessionEntry,
  type HudSessionStatus,
  type HudStatusCounts,
} from './hud-classify.ts';

export type HudLeadPredicate = (session: Session, entry: HudSessionEntry) => boolean;

export interface DeriveLeadRosterOptions {
  /** Explicit predicate determining whether a session is a lead session. */
  isLead?: HudLeadPredicate;
  /** Explicit set/list of lead session IDs (used when `isLead` is omitted). */
  leadIds?: ReadonlySet<string> | readonly string[];
  /** When true, `entries` contains only lead sessions; when false, all sessions. */
  onlyLeads?: boolean;
  /** Optional status filter applied after lead filtering. */
  statusFilter?: HudSessionStatus | 'all';
}

export interface LeadRosterSnapshot {
  /** Visible entries in HUD priority order (`waiting → unread → working → cooldown → idle`). */
  entries: readonly HudSessionEntry[];
  /** Lead entries in HUD priority order (always computed for counters/badges). */
  leadEntries: readonly HudSessionEntry[];
  /** All entries in HUD priority order. */
  allEntries: readonly HudSessionEntry[];
  onlyLeads: boolean;
  statusFilter: HudSessionStatus | 'all';
  /** Counts for the currently visible `entries`. */
  counts: HudStatusCounts;
  /** Counts for `leadEntries`. */
  leadCounts: HudStatusCounts;
  /** Counts for `allEntries`. */
  allCounts: HudStatusCounts;
  /** Unread session IDs within the currently visible `entries`. */
  unreadIds: readonly string[];
}

/**
 * Default lead predicate when neither `isLead` nor `leadIds` is supplied:
 * - Prefers topology role when present (`topology.role === 'lead'`, excluding `managed_child`).
 * - Falls back gracefully to non-ephemeral, non-hidden sessions when no topology is provided.
 */
export function defaultIsLeadSession(session: Session, entry?: HudSessionEntry): boolean {
  const topology = entry?.topology;
  if (topology) {
    if (topology.role === 'lead') return true;
    if (topology.role === 'managed_child' || topology.isManagedChild === true) return false;
    if (topology.role === 'member') return false;
  }
  return !session.ephemeral && session.visibility !== 'hidden';
}

function resolveLeadMatcher(options: DeriveLeadRosterOptions): HudLeadPredicate {
  if (options.isLead) return options.isLead;
  if (options.leadIds !== undefined) {
    const set = options.leadIds instanceof Set ? options.leadIds : new Set<string>(options.leadIds);
    return (session) => set.has(session.id);
  }
  return (session, entry) => defaultIsLeadSession(session, entry);
}

/**
 * Pure lead-roster projection over already-classified `HudSessionEntry` items.
 * Guarantees strict priority ordering (`waiting → unread → working → cooldown → idle`).
 */
export function deriveLeadRoster(
  inputEntries: readonly HudSessionEntry[],
  options: DeriveLeadRosterOptions = {},
): LeadRosterSnapshot {
  const onlyLeads = options.onlyLeads ?? false;
  const statusFilter = options.statusFilter ?? 'all';
  const matchLead = resolveLeadMatcher(options);

  const allEntries = sortHudEntries(inputEntries);
  const leadEntries = allEntries.filter((entry) => matchLead(entry.session, entry));
  const base = onlyLeads ? leadEntries : allEntries;
  const entries =
    statusFilter === 'all' ? base : base.filter((entry) => entry.status === statusFilter);
  const unreadIds = entries.filter((entry) => entry.status === 'unread').map((entry) => entry.id);

  return {
    entries,
    leadEntries,
    allEntries,
    onlyLeads,
    statusFilter,
    counts: countHudStatuses(entries),
    leadCounts: countHudStatuses(leadEntries),
    allCounts: countHudStatuses(allEntries),
    unreadIds,
  };
}
