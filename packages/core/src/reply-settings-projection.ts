/**
 * Single source of truth for composer reply-settings projection and delivery
 * policy shared across Web, React Embed, and ExecutionPanel.
 *
 * Distinguishes four independent setting states:
 * - applied: runtime's currently effective `replySelection`
 * - staged: user's unsubmitted draft overrides that actually differ from `applied`
 * - submitted: settings bound to an in-flight `requestId`
 * - queued: settings attached to a queued item (never applied until that turn starts)
 *
 * Preserves explicit `serviceTier` revocation semantics: a missing or cleared
 * `serviceTier` is never falsely re-inherited from an unrelated model or old tier.
 */
import type { ReplySettings, TurnDelivery } from './index.ts';

export const SETTINGS_CONFLICT_CODE = 'reply_settings_unavailable';

export interface ReplySubmissionFacts {
  steerableTurnId?: string;
  queueableTurnId?: string;
  /** Daemon-level durable FIFO queueing available while the session is busy. */
  canDaemonQueue?: boolean;
  activityState?: string;
  /** User delivery preference; true means queue when a queue target exists. */
  preferQueue?: boolean;
  /** User explicitly armed interrupt-and-send for this single message. */
  sendNowIfBusy?: boolean;
}

/** Compact a settings object, dropping empty fields so inheritance stays intact. */
export function compactReplySettings(settings?: ReplySettings | null): ReplySettings | undefined {
  if (!settings) return undefined;
  const next: ReplySettings = {};
  if (typeof settings.provider === 'string' && settings.provider.trim()) {
    next.provider = settings.provider.trim();
  }
  if (typeof settings.model === 'string' && settings.model.trim()) {
    next.model = settings.model.trim();
  }
  if (typeof settings.effort === 'string' && settings.effort.trim()) {
    next.effort = settings.effort.trim();
  }
  if (typeof settings.serviceTier === 'string' && settings.serviceTier.trim()) {
    next.serviceTier = settings.serviceTier.trim();
  }
  if (typeof settings.permissionMode === 'string' && settings.permissionMode.trim()) {
    next.permissionMode = settings.permissionMode.trim();
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Resolve the explicit steer/queue target for the current turn. */
export function resolveCurrentDelivery(facts: ReplySubmissionFacts): TurnDelivery | undefined {
  const { steerableTurnId, queueableTurnId, canDaemonQueue, preferQueue, sendNowIfBusy } = facts;
  if (sendNowIfBusy) return undefined;
  if (preferQueue) {
    if (queueableTurnId) return { mode: 'queue', turnId: queueableTurnId };
    if (canDaemonQueue) return { mode: 'queue' };
    if (steerableTurnId) return { mode: 'steer', turnId: steerableTurnId };
    return undefined;
  }
  if (steerableTurnId) return { mode: 'steer', turnId: steerableTurnId };
  if (queueableTurnId) return { mode: 'queue', turnId: queueableTurnId };
  if (canDaemonQueue) return { mode: 'queue' };
  return undefined;
}

/**
 * Whether the next outbound message is consumed by a live turn. A running
 * activity without a resolvable steer id is still an active-turn input because
 * adapters classify the implicit send as a steer themselves.
 *
 * Daemon-level queue entries (`mode: 'queue'` with no native `turnId`) and
 * interrupt-and-send dispatches start a fresh next turn, so staged next-turn
 * settings may travel with them when the route is configurable.
 */
export function isActiveTurnInput(facts: ReplySubmissionFacts): boolean {
  if (facts.sendNowIfBusy) return false;
  const delivery = resolveCurrentDelivery(facts);
  if (delivery) return !(delivery.mode === 'queue' && !delivery.turnId);
  return facts.activityState === 'running';
}

export interface ResolveReplySubmissionInput extends ReplySubmissionFacts {
  /** Snapshot capability: the route is start/resume and may configure reply settings. */
  canConfigureReply?: boolean;
  /** User-staged settings kept in the draft for the next turn. */
  stagedSettings?: ReplySettings | null;
  /** Outstanding envelope id (reused for idempotent replay). */
  requestId?: string;
  requestSettings?: ReplySettings | null;
  requestDelivery?: TurnDelivery;
  requestSendNowIfBusy?: boolean;
  /** Last definitive error code for the outstanding envelope. */
  errorCode?: string;
  /** Fresh operation id for a new/conflict-recovered attempt. */
  newRequestId: string;
}

export interface ResolvedReplySubmission {
  requestId: string;
  delivery?: TurnDelivery;
  sendNowIfBusy?: boolean;
  settings?: ReplySettings;
  /** Settings intentionally withheld from this send and retained for the next turn. */
  heldSettings?: ReplySettings;
  /** Replaying an outstanding envelope with the same idempotent payload. */
  replay: boolean;
  /** Built after a definitive settings-conflict rejection. */
  settingsConflictRecovery: boolean;
}

function nextTurnSettings(
  facts: ReplySubmissionFacts,
  canConfigureReply: boolean | undefined,
  staged: ReplySettings | undefined,
): { settings?: ReplySettings; heldSettings?: ReplySettings } {
  const active = isActiveTurnInput(facts);
  if (active || !canConfigureReply) {
    return { heldSettings: active ? staged : undefined };
  }
  return { settings: staged };
}

export interface BuildModelSettingsInput {
  /** Incoming model/effort selection from the panel. */
  next?: ReplySettings | null;
  /** Permission mode already staged and retained across model changes. */
  retainedPermissionMode?: string;
  /** Effective inherited selection (`detail.replySelection`). */
  effective?: ReplySettings | null;
}

/**
 * Compute the subset of staged settings that actually differs from the session's
 * currently applied `detail.replySelection`.
 *
 * A choice that merely duplicates the inherited effective selection on the SAME
 * model is not an explicit override and is dropped; once the user switches to a
 * different model, explicit effort and serviceTier selections are preserved for
 * that target model.
 */
export function effectiveStagedSettings(
  staged?: ReplySettings | null,
  effective?: ReplySettings | null,
): ReplySettings | undefined {
  const compact = compactReplySettings(staged);
  if (!compact) return undefined;
  const applied = compactReplySettings(effective);
  const remaining: ReplySettings = { ...compact };
  const sameModel = !remaining.model || applied?.model === remaining.model;
  if (remaining.model && applied?.model === remaining.model) delete remaining.model;
  if (sameModel) {
    if (remaining.effort && applied?.effort === remaining.effort) delete remaining.effort;
    if (remaining.serviceTier && applied?.serviceTier === remaining.serviceTier) {
      delete remaining.serviceTier;
    }
  }
  if (remaining.permissionMode && applied?.permissionMode === remaining.permissionMode) {
    delete remaining.permissionMode;
  }
  return compactReplySettings(remaining);
}

/**
 * Strip fields from `staged` that were already delivered with the exact same value
 * in `delivered` (`requestSettings`), preserving any newer mid-flight edits and
 * retaining all staged settings untouched when `delivered` is empty (e.g. steer).
 */
export function stripDeliveredSettings(
  staged?: ReplySettings | null,
  delivered?: ReplySettings | null,
): ReplySettings | undefined {
  const compactStaged = compactReplySettings(staged);
  if (!compactStaged) return undefined;
  const compactDelivered = compactReplySettings(delivered);
  if (!compactDelivered) return compactStaged;
  const remaining: ReplySettings = { ...compactStaged };
  if (remaining.model && remaining.model === compactDelivered.model) delete remaining.model;
  if (remaining.effort && remaining.effort === compactDelivered.effort) delete remaining.effort;
  if (remaining.serviceTier && remaining.serviceTier === compactDelivered.serviceTier) {
    delete remaining.serviceTier;
  }
  if (remaining.permissionMode && remaining.permissionMode === compactDelivered.permissionMode) {
    delete remaining.permissionMode;
  }
  return compactReplySettings(remaining);
}

/**
 * Build the staged settings for a model/effort/serviceTier change. A choice that
 * merely duplicates the inherited effective selection on the SAME model is not an
 * explicit override and is dropped; once the user switches to a different model,
 * explicit effort and serviceTier selections are preserved for that target model.
 */
export function buildModelSettings(input: BuildModelSettingsInput): ReplySettings | undefined {
  const modelDiff = effectiveStagedSettings(
    input.next
      ? {
          model: input.next.model,
          effort: input.next.effort,
          serviceTier: input.next.serviceTier,
        }
      : undefined,
    input.effective,
  );
  const merged: ReplySettings = {
    ...(modelDiff ?? {}),
    ...(input.retainedPermissionMode && { permissionMode: input.retainedPermissionMode }),
  };
  return compactReplySettings(merged);
}

export interface ProjectComposerSettingsInput extends ReplySubmissionFacts {
  rawDraftSettings?: ReplySettings | null;
  appliedSettings?: ReplySettings | null;
  canConfigureReply?: boolean;
}

export interface ComposerSettingsProjection {
  applied?: ReplySettings;
  staged?: ReplySettings;
  stagedModelSettings?: ReplySettings;
  stagedPermissionMode?: string;
  hasStagedSettings: boolean;
  hasAnyOverride: boolean;
  settingsHeldForNextTurn: boolean;
}

/**
 * Unified composer settings projection consumed by `useReplyComposer`,
 * `ComposerForm`, `ExecutionPanel`, and Embed composer views so staged notice,
 * reset button (`hasAnyOverride`), and outbound settings never diverge.
 */
export function projectComposerSettings(
  input: ProjectComposerSettingsInput,
): ComposerSettingsProjection {
  const applied = compactReplySettings(input.appliedSettings);
  const staged = effectiveStagedSettings(input.rawDraftSettings, applied);
  const stagedModelSettings =
    staged?.model || staged?.effort || staged?.serviceTier
      ? {
          ...(staged.model && { model: staged.model }),
          ...(staged.effort && { effort: staged.effort }),
          ...(staged.serviceTier && { serviceTier: staged.serviceTier }),
        }
      : undefined;
  const stagedPermissionMode = staged?.permissionMode;
  const hasStagedSettings = Boolean(staged);
  const hasAnyOverride = Boolean(stagedModelSettings || stagedPermissionMode);
  const settingsHeldForNextTurn =
    Boolean(input.canConfigureReply) && hasStagedSettings && isActiveTurnInput(input);
  return {
    applied,
    staged,
    stagedModelSettings,
    stagedPermissionMode,
    hasStagedSettings,
    hasAnyOverride,
    settingsHeldForNextTurn,
  };
}

export function resolveReplySubmission(
  input: ResolveReplySubmissionInput,
): ResolvedReplySubmission {
  const staged = compactReplySettings(input.stagedSettings);

  if (input.errorCode === SETTINGS_CONFLICT_CODE) {
    const facts: ReplySubmissionFacts = {
      steerableTurnId: input.steerableTurnId,
      queueableTurnId: input.queueableTurnId,
      canDaemonQueue: input.canDaemonQueue,
      activityState: input.activityState,
      preferQueue: input.preferQueue,
    };
    const delivery = resolveCurrentDelivery(facts);
    const { settings, heldSettings } = nextTurnSettings(facts, input.canConfigureReply, staged);
    return {
      requestId: input.newRequestId,
      delivery,
      settings,
      heldSettings,
      replay: false,
      settingsConflictRecovery: true,
    };
  }

  if (input.requestId) {
    return {
      requestId: input.requestId,
      delivery: input.requestDelivery,
      ...(input.requestSendNowIfBusy && { sendNowIfBusy: true }),
      settings: compactReplySettings(input.requestSettings),
      replay: true,
      settingsConflictRecovery: false,
    };
  }

  const facts: ReplySubmissionFacts = {
    steerableTurnId: input.steerableTurnId,
    queueableTurnId: input.queueableTurnId,
    canDaemonQueue: input.canDaemonQueue,
    activityState: input.activityState,
    preferQueue: input.preferQueue,
    sendNowIfBusy: input.sendNowIfBusy,
  };
  const delivery = resolveCurrentDelivery(facts);
  const { settings, heldSettings } = nextTurnSettings(facts, input.canConfigureReply, staged);
  return {
    requestId: input.newRequestId,
    ...(delivery && { delivery }),
    ...(input.sendNowIfBusy && !delivery && { sendNowIfBusy: true }),
    ...(settings && { settings }),
    ...(heldSettings && { heldSettings }),
    replay: false,
    settingsConflictRecovery: false,
  };
}

/**
 * Lock-escape queue delivery MUST use daemon-side `{ mode: 'queue' }` (no `turnId`) so the
 * daemon hits `explicitDaemonQueue` and bypasses `journal.dispatch()` completely.
 */
export function resolveForcedQueueDelivery(input: {
  canDaemonQueueEscape: boolean;
  fallback?: TurnDelivery;
}): TurnDelivery | undefined {
  if (input.canDaemonQueueEscape) return { mode: 'queue' };
  return input.fallback;
}
