import type { Message, Presentation } from './index.ts';

export interface PlanStepItem {
  text: string;
  status: string;
}

export type NormalizedPlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export type StepsPlanPresentation = {
  kind: 'plan';
  steps: PlanStepItem[];
};

export interface ActivePlan {
  messageId: string;
  exchangeId: string;
  turnId?: string;
  text: string;
  steps: readonly PlanStepItem[];
}

/** Normalize provider-specific plan step statuses into Pier's canonical UI state set. */
export function normalizePlanStepStatus(status: string): NormalizedPlanStepStatus | 'unknown' {
  const trimmed = status.trim();
  switch (trimmed) {
    case 'pending':
    case 'todo':
      return 'pending';
    case 'in_progress':
    case 'inProgress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'done':
      return 'completed';
    case 'skipped':
      return 'skipped';
    case 'failed':
      return 'failed';
    case 'cancelled':
    case 'canceled':
    case 'interrupted':
      return 'cancelled';
    default: {
      const lower = trimmed.toLowerCase();
      if (lower === 'pending' || lower === 'todo') return 'pending';
      if (lower === 'in_progress' || lower === 'inprogress' || lower === 'running')
        return 'in_progress';
      if (lower === 'completed' || lower === 'done') return 'completed';
      if (lower === 'skipped') return 'skipped';
      if (lower === 'failed') return 'failed';
      if (lower === 'cancelled' || lower === 'canceled' || lower === 'interrupted')
        return 'cancelled';
      return 'unknown';
    }
  }
}

/** True only for structured step checklists (`steps` is a non-empty array), not pure Markdown plan docs. */
export function isStepsPlanPresentation(
  presentation: Presentation | undefined,
): presentation is StepsPlanPresentation {
  return (
    presentation?.kind === 'plan' &&
    Array.isArray(presentation.steps) &&
    presentation.steps.length > 0
  );
}

export function isStepsPlan(
  message: Pick<Message, 'presentation'>,
): message is Message & { presentation: StepsPlanPresentation } {
  return isStepsPlanPresentation(message.presentation);
}

/** Identify earlier structured steps-plan snapshots superseded by a later snapshot in the same sequence. */
export function supersededPlanIds(messages: readonly Message[]): Set<string> {
  let latestId: string | undefined;
  const superseded = new Set<string>();
  for (const m of messages) {
    if (!isStepsPlan(m)) continue;
    if (latestId !== undefined) superseded.add(latestId);
    latestId = m.id;
  }
  return superseded;
}
