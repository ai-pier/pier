import { createHash } from 'node:crypto';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { formatIntakePrompt, pilotBehavior } from './intake.ts';
import type { MatterExperimentalSettings, MatterSessionBinding } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import type { CoordinatorState } from './store-intake.ts';

type Send = Parameters<Parameters<PierPluginServerHost['registerSendPromptContributor']>[0]>[0];

export function roleVersion(settings: MatterExperimentalSettings) {
  return (
    '2-' +
    createHash('sha256')
      .update(pilotBehavior(settings.rolePrompts.coordinator))
      .digest('hex')
      .slice(0, 12)
  );
}

export function eligible(binding?: MatterSessionBinding) {
  return (
    !binding ||
    (binding.role === 'coordinator' &&
      binding.contextMode === 'collaborate' &&
      binding.workState === 'active' &&
      !binding.handedOverTo)
  );
}

export function isPilotCoordinator(
  state: CoordinatorState | undefined,
  binding?: MatterSessionBinding,
) {
  return !!state?.version && !state.optedOut && eligible(binding);
}

export function acknowledge(state: CoordinatorState, requestId: string) {
  const claim = state.claim;
  if (claim?.requestId === requestId) {
    if (claim.version) state.version = claim.version;
    if (claim.through) state.covered = claim.through;
    if (claim.reminder) state.reminded = claim.reminder;
    delete state.claim;
  }
  state.inputId = requestId;
}

// The caller serializes preparation and settlement per session. No LLM call or
// history read is needed to identify a new compaction boundary.
export async function prepareCoordinator(
  store: MattersStoreLike,
  input: Send,
  binding: MatterSessionBinding | undefined,
  settings: MatterExperimentalSettings,
) {
  const { sessionId, requestId, pierMcp, text } = input;
  const state = await store.getCoordinator(sessionId);
  if (!state || state.optedOut) return;
  const version = roleVersion(settings);
  const latest = await store.getSessionIntake(sessionId);
  const reminder =
    latest?.suggestion?.initiatedBy === 'after_turn' &&
    !latest.manualOverride &&
    !latest.suggestionDismissedAt &&
    state.reminded !== latest.requestId
      ? latest.requestId
      : undefined;
  const hasMcp = pierMcp === undefined ? (state.hasMcp ?? false) : Boolean(pierMcp);
  const restore =
    state.version !== version ||
    (state.hasMcp !== undefined && state.hasMcp !== hasMcp) ||
    (state.compacted ?? 0) > (state.covered ?? 0);
  if (!state.claim && (restore || reminder)) {
    state.hasMcp = hasMcp;
    state.claim = { requestId, ...(restore && { version, through: state.compacted }), reminder };
    await store.putCoordinator(state);
  }
  const claim = state.claim?.requestId === requestId ? state.claim : undefined;
  return claim
    ? formatIntakePrompt(text, state.entryId, {
        hasMcp,
        restore: !!claim.version,
        behavior: settings.rolePrompts.coordinator,
        // A new successor receives its matter brief from the introduction hook.
        focus: state.version ? binding?.matterId : undefined,
        reminder: claim.reminder,
      })
    : text;
}
