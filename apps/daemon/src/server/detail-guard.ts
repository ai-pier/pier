import type { Approval, Detail, Message, PendingQuestion, QueuedMessage } from '@ai-pier/core';
import {
  collectBoundedSlice,
  compactLatestPlan,
  compactMessageToBudget,
  compactSessionForBudget,
  estimateJsonBytesBounded,
  estimateMessageBytes,
  estimateStringJsonBytes,
  exactJsonBytes,
  truncateUtf8ToBudget,
} from './detail-guard-sizing.ts';

export { estimateMessageBytes };

/**
 * Default upper bound (in UTF-8 bytes) for unbounded `GET /api/sessions/:id` responses
 * when the caller omitted both `turns` and `full=1`. Prevents multi-tens-of-megabytes
 * synchronous JSON serialization from freezing the Node event loop.
 */
export const DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES = 4 * 1024 * 1024;

const TRUNCATION_HINT =
  'Pass ?turns=<n>&toolBodies=on-demand for windowed pagination or ?full=1 for complete history.';

export interface DetailTruncationMeta {
  reason: 'payload_limit_exceeded';
  totalMessages: number;
  returnedMessages: number;
  estimatedBytes: number;
  maxBytes: number;
  hint: string;
  /** Top-level fields compacted or omitted in addition to messages to enforce `maxBytes`. */
  truncatedFields?: string[];
}

export type GuardedDetail = Detail & {
  truncated?: DetailTruncationMeta;
};

const CANONICAL_CORE_KEYS = new Set<string>(['session', 'access', 'acceptsImages', 'messages']);
const CANONICAL_DETAIL_KEYS = new Set<string>([
  ...CANONICAL_CORE_KEYS,
  'turns',
  'history',
  'latestPlan',
  'steerableTurnId',
  'queueableTurnId',
  'queuedMessages',
  'pendingQuestions',
  'interruptibleTurnId',
  'canReview',
  'approvals',
  'staleApproval',
  'canConfigureReply',
  'canFork',
  'forkRequiresPrompt',
  'provider',
  'replySelection',
  'lastReplyModel',
  'lastFailure',
  'resumesOnSend',
  'queueable',
  'liveVersion',
  'pendingOutputs',
]);

function compactEnvelopeFields(
  rec: Record<string, unknown>,
  maxBytes: number,
  truncatedFields: Set<string>,
): Detail {
  for (const key of Object.keys(rec)) {
    if (!CANONICAL_DETAIL_KEYS.has(key) && estimateJsonBytesBounded(rec[key], 1024) > 1024) {
      delete rec[key];
      truncatedFields.add(key);
    }
  }
  const env = rec as unknown as Detail;
  const share = Math.max(512, Math.min(128 * 1024, Math.floor(maxBytes / 4)));
  const cap = (n: number) => Math.max(64, Math.min(n, Math.floor(share / 4)));
  if (env.latestPlan && estimateJsonBytesBounded(env.latestPlan, share) > share) {
    const compacted = compactLatestPlan(env.latestPlan, share);
    if (compacted) env.latestPlan = compacted;
    else delete env.latestPlan;
    truncatedFields.add('latestPlan');
  }
  if (env.queuedMessages?.length && estimateJsonBytesBounded(env.queuedMessages, share) > share) {
    env.queuedMessages = collectBoundedSlice<QueuedMessage>(env.queuedMessages, share, (q) => ({
      ...q,
      text: truncateUtf8ToBudget(q.text, cap(512)),
    }));
    truncatedFields.add('queuedMessages');
  }
  if (env.approvals?.length && estimateJsonBytesBounded(env.approvals, share) > share) {
    env.approvals = collectBoundedSlice<Approval>(env.approvals, share, (a) => ({
      key: a.key,
      title: truncateUtf8ToBudget(a.title, 256),
      description: truncateUtf8ToBudget(a.description, cap(1024)),
      choices: a.choices,
      ...(a.outcome ? { outcome: a.outcome } : {}),
    }));
    truncatedFields.add('approvals');
  }
  if (
    env.pendingQuestions?.length &&
    estimateJsonBytesBounded(env.pendingQuestions, share) > share
  ) {
    // Never mutate protocol option values or slice required questions[] inside a PendingQuestion:
    // either keep an entire PendingQuestion verbatim if it fits the budget, or omit it whole and
    // advertise 'pendingQuestions' in truncatedFields so clients re-fetch the full prompt.
    const keptQuestions: PendingQuestion[] = [];
    let used = 2;
    let omittedAny = false;
    for (const pq of env.pendingQuestions) {
      const sep = keptQuestions.length > 0 ? 1 : 0;
      const remaining = share - used - sep;
      const itemBytes = remaining > 0 ? estimateJsonBytesBounded(pq, remaining + 1) : remaining + 1;
      if (itemBytes <= remaining) {
        keptQuestions.push(pq);
        used += sep + itemBytes;
      } else {
        omittedAny = true;
      }
    }
    if (keptQuestions.length > 0) {
      env.pendingQuestions = keptQuestions;
    } else {
      delete env.pendingQuestions;
    }
    if (omittedAny) {
      truncatedFields.add('pendingQuestions');
    }
  }
  if (env.lastFailure && estimateJsonBytesBounded(env.lastFailure, 4096) > 4096) {
    const keptLinks = env.lastFailure.links?.slice(0, 2);
    env.lastFailure = {
      ...env.lastFailure,
      detail: truncateUtf8ToBudget(env.lastFailure.detail, 1024),
      ...(keptLinks?.length ? { links: keptLinks } : {}),
    };
    if (!keptLinks?.length && 'links' in env.lastFailure) {
      delete env.lastFailure.links;
    }
    truncatedFields.add('lastFailure');
  }
  if (estimateJsonBytesBounded(env.session, share) > share) {
    env.session = compactSessionForBudget(env.session, share, false);
    truncatedFields.add('session');
  }
  if (env.access.mode === 'read-only' && estimateStringJsonBytes(env.access.reason, 1024) > 1024) {
    env.access = { ...env.access, reason: truncateUtf8ToBudget(env.access.reason, 512) };
    truncatedFields.add('access');
  }
  return env;
}

/**
 * Guard unbounded `GET /api/sessions/:id` responses (no `turns` and no `full=1`).
 * Guarantees actual serialized JSON UTF-8 byte length is strictly `<= maxBytes` across every
 * top-level field (`messages`, `turns`, `pendingOutputs`, `latestPlan`, `queuedMessages`,
 * `approvals`, `pendingQuestions`, `lastFailure`, `session`, and passthrough keys).
 */
export function guardUnboundedDetailResponse(
  detail: Detail,
  maxBytes: number = DEFAULT_UNBOUNDED_DETAIL_MAX_BYTES,
): { detail: GuardedDetail; truncated: boolean } {
  const messages = detail.messages;
  if (
    estimateJsonBytesBounded(detail, maxBytes) <= maxBytes &&
    exactJsonBytes(detail) <= maxBytes
  ) {
    return { detail, truncated: false };
  }
  const totalEstimatedBytes = estimateJsonBytesBounded(detail, Number.POSITIVE_INFINITY);
  const truncatedFields = new Set<string>();
  const envelopeRecord: Record<string, unknown> = { ...detail };
  delete envelopeRecord.turns;
  delete envelopeRecord.pendingOutputs;
  delete envelopeRecord.messages;
  const envelope = compactEnvelopeFields(envelopeRecord, maxBytes, truncatedFields);

  let includePendingOutputs = Boolean(detail.pendingOutputs?.length);
  let includeTurns = false;
  let hint = TRUNCATION_HINT;
  const keptMessages: Message[] = [];
  const rebuild = (): GuardedDetail => {
    const keptTurnIds = includeTurns
      ? new Set(
          keptMessages.map((m) => m.turnId).filter((id): id is string => typeof id === 'string'),
        )
      : undefined;
    const keptTurns =
      includeTurns && detail.turns ? detail.turns.filter((t) => keptTurnIds!.has(t.id)) : undefined;
    const fieldsList = truncatedFields.size > 0 ? [...truncatedFields].sort() : undefined;
    return {
      ...envelope,
      messages: [...keptMessages],
      ...(keptTurns ? { turns: keptTurns } : {}),
      ...(includePendingOutputs && detail.pendingOutputs
        ? { pendingOutputs: detail.pendingOutputs }
        : {}),
      truncated: {
        reason: 'payload_limit_exceeded',
        totalMessages: messages.length,
        returnedMessages: keptMessages.length,
        estimatedBytes: totalEstimatedBytes,
        maxBytes,
        hint,
        ...(fieldsList ? { truncatedFields: fieldsList } : {}),
      },
    };
  };

  let baseBytes = exactJsonBytes(rebuild());
  if (baseBytes > maxBytes && includePendingOutputs) {
    includePendingOutputs = false;
    truncatedFields.add('pendingOutputs');
    baseBytes = exactJsonBytes(rebuild());
  }

  const turnsOverheadById = new Map<string, number>();
  for (const turn of detail.turns ?? []) {
    turnsOverheadById.set(turn.id, estimateJsonBytesBounded(turn, maxBytes) + 1);
  }
  const availableForMessages = Math.max(0, maxBytes - baseBytes);
  let keptBytes = 0;
  const accountedTurns = new Set<string>();
  const keptReversed: Message[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    const turnExtra =
      msg.turnId && !accountedTurns.has(msg.turnId) ? (turnsOverheadById.get(msg.turnId) ?? 0) : 0;
    const msgBudgetRemaining = availableForMessages - keptBytes - turnExtra - 1;
    const msgBytes = estimateJsonBytesBounded(msg, Math.max(0, msgBudgetRemaining) + 1);
    if (msgBytes <= msgBudgetRemaining) {
      keptReversed.push(msg);
      keptBytes += msgBytes + 1 + turnExtra;
      if (msg.turnId) accountedTurns.add(msg.turnId);
      continue;
    }
    if (keptReversed.length === 0 && msgBudgetRemaining >= 64) {
      const compacted = compactMessageToBudget(msg, msgBudgetRemaining);
      if (compacted) {
        keptReversed.push(compacted);
        keptBytes += estimateJsonBytesBounded(compacted, msgBudgetRemaining) + 1 + turnExtra;
        if (compacted.turnId) accountedTurns.add(compacted.turnId);
      }
    }
    break;
  }
  keptMessages.push(...keptReversed.reverse());
  includeTurns = Boolean(detail.turns?.length);

  let compactedSessionAggressively = false;
  let strippedOptionalTopLevel = false;
  const droppableFields = [
    'queuedMessages',
    'latestPlan',
    'approvals',
    'pendingQuestions',
  ] as const;
  let candidate = rebuild();
  let actualBytes = exactJsonBytes(candidate);

  while (actualBytes > maxBytes) {
    if (keptMessages.length > 1) {
      keptMessages.shift();
    } else if (keptMessages.length === 1) {
      const tighterBudget = Math.max(
        0,
        maxBytes - (actualBytes - exactJsonBytes(keptMessages[0]!)) - 16,
      );
      const reCompacted =
        tighterBudget >= 64 ? compactMessageToBudget(keptMessages[0]!, tighterBudget) : undefined;
      if (reCompacted && exactJsonBytes(reCompacted) < exactJsonBytes(keptMessages[0]!)) {
        keptMessages[0] = reCompacted;
      } else keptMessages.length = 0;
    } else if (includeTurns) {
      includeTurns = false;
      truncatedFields.add('turns');
    } else if (includePendingOutputs) {
      includePendingOutputs = false;
      truncatedFields.add('pendingOutputs');
    } else {
      const dropKey = droppableFields.find((k) => envelopeRecord[k] !== undefined);
      if (dropKey) {
        delete envelopeRecord[dropKey];
        truncatedFields.add(dropKey);
      } else if (!strippedOptionalTopLevel) {
        strippedOptionalTopLevel = true;
        for (const key of Object.keys(envelopeRecord)) {
          if (!CANONICAL_CORE_KEYS.has(key)) {
            delete envelopeRecord[key];
            truncatedFields.add(key);
          }
        }
      } else if (!compactedSessionAggressively) {
        compactedSessionAggressively = true;
        envelope.session = compactSessionForBudget(
          envelope.session,
          Math.max(128, maxBytes - 256),
          true,
        );
        envelope.access =
          envelope.access.mode === 'read-only'
            ? { mode: 'read-only', reason: '' }
            : { mode: 'reply' };
        truncatedFields.add('session');
      } else if (hint !== '') {
        hint = '';
      } else if (truncatedFields.size > 0) {
        truncatedFields.clear();
      } else break;
    }
    candidate = rebuild();
    actualBytes = exactJsonBytes(candidate);
  }

  const finalBytes = exactJsonBytes(candidate);
  if (finalBytes > maxBytes) {
    throw new Error(`Guarded detail response exceeded maxBytes (${finalBytes} > ${maxBytes})`);
  }
  return { truncated: true, detail: candidate };
}
