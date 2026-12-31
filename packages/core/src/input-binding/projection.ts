import { PierError, type Message } from '../index.ts';
import {
  isProvableBindingProof,
  type InputBinding,
  type InputBindingLookup,
  type ObservedNativeBindingConfirmation,
} from './contract.ts';
import { reconcileStaleProvisionalUserMessages } from './provisional-reconcile.ts';

function isUserInputMessage(message: Message): boolean {
  return (
    message.role === 'user' && (!message.presentation || message.presentation.kind === 'attachment')
  );
}

function isProvenBinding(binding: InputBinding): boolean {
  if (!isProvableBindingProof(binding.proofKind)) return false;
  return (
    binding.state === 'bound' ||
    binding.state === 'nativeReady' ||
    Boolean(binding.nativeGroupId || binding.nativeInputIds?.length)
  );
}

interface BindingLookupMaps {
  byOperationId: Map<string, InputBinding>;
  byClientMessageId: Map<string, InputBinding>;
  byNativeGroupId: Map<string, InputBinding>;
  byNativeInputId: Map<string, InputBinding>;
}

function buildBindingMaps(bindings: readonly InputBinding[]): BindingLookupMaps {
  const byOperationId = new Map<string, InputBinding>();
  const byClientMessageId = new Map<string, InputBinding>();
  const byNativeGroupId = new Map<string, InputBinding>();
  const byNativeInputId = new Map<string, InputBinding>();

  const keepHigherRevision = (map: Map<string, InputBinding>, key: string, next: InputBinding) => {
    const existing = map.get(key);
    if (!existing || next.revision >= existing.revision) {
      map.set(key, next);
    }
  };

  for (const binding of bindings) {
    if (!isProvenBinding(binding)) continue;
    keepHigherRevision(byOperationId, binding.operationId, binding);
    if (binding.clientMessageId) {
      keepHigherRevision(byClientMessageId, binding.clientMessageId, binding);
    }
    if (binding.nativeGroupId) {
      keepHigherRevision(byNativeGroupId, binding.nativeGroupId, binding);
    }
    for (const inputId of binding.nativeInputIds ?? []) {
      keepHigherRevision(byNativeInputId, inputId, binding);
    }
  }

  return { byOperationId, byClientMessageId, byNativeGroupId, byNativeInputId };
}

function matchProvenBinding(message: Message, maps: BindingLookupMaps): InputBinding | undefined {
  if (!isUserInputMessage(message)) return undefined;
  if (message.operationId) {
    const hit = maps.byOperationId.get(message.operationId);
    if (hit) return hit;
  }
  if (message.sourceMessageId) {
    const byOp = maps.byOperationId.get(message.sourceMessageId);
    if (byOp) return byOp;
    const byClient = maps.byClientMessageId.get(message.sourceMessageId);
    if (byClient) return byClient;
    const byGroup = maps.byNativeGroupId.get(message.sourceMessageId);
    if (byGroup) return byGroup;
  }
  if (message.nativeGroupId) {
    const hit = maps.byNativeGroupId.get(message.nativeGroupId);
    if (hit) return hit;
  }
  return maps.byNativeInputId.get(message.id);
}

function canonicalUserGroupKeys(message: Message): string[] {
  const keys: string[] = [];
  if (message.operationId) keys.push('op:' + message.operationId);
  if (message.sourceMessageId) keys.push('src:' + message.sourceMessageId);
  if (message.nativeGroupId) keys.push('grp:' + message.nativeGroupId);
  return keys;
}

function enrichMessageWithBinding(
  message: Message,
  binding: InputBinding,
  attachmentOrdinal: number,
): Message {
  const canonicalSourceId = binding.clientMessageId ?? binding.operationId;
  const nativeGroupId =
    message.nativeGroupId ??
    binding.nativeGroupId ??
    (message.sourceMessageId && message.sourceMessageId !== canonicalSourceId
      ? message.sourceMessageId
      : undefined);

  let nextPresentation = message.presentation;
  if (
    nextPresentation?.kind === 'attachment' &&
    !nextPresentation.assetId &&
    !nextPresentation.imageKey &&
    binding.assets &&
    attachmentOrdinal >= 0 &&
    attachmentOrdinal < binding.assets.length
  ) {
    const matchedAsset = binding.assets[attachmentOrdinal];
    if (matchedAsset && matchedAsset.state === 'readable') {
      nextPresentation = {
        ...nextPresentation,
        assetId: matchedAsset.assetId,
        imageKey: matchedAsset.assetId,
      };
    }
  }

  const nextSourceId = canonicalSourceId;

  if (
    message.operationId === binding.operationId &&
    message.nativeGroupId === nativeGroupId &&
    message.sourceMessageId === nextSourceId &&
    nextPresentation === message.presentation
  ) {
    return message;
  }

  return {
    ...message,
    operationId: binding.operationId,
    ...(nativeGroupId && { nativeGroupId }),
    ...(nextSourceId && { sourceMessageId: nextSourceId }),
    ...(nextPresentation !== message.presentation && { presentation: nextPresentation }),
  };
}

/**
 * Pure projection-time user-input deduplication:
 * 1. Whenever a committed (`!provisional`) native user input exists for an operation /
 *    sourceMessageId / nativeGroupId, atomically replaces ALL matching provisional user
 *    text and attachment rows in one pass (covering text, pure-image, multi-image, inline steer).
 * 2. When multiple provisional copies exist for the same operation/source, retains only the
 *    latest provisional group while preserving distinct attachments within that group.
 * 3. Never modifies or drops assistant/tool/system messages.
 */
export function deduplicateProjectedUserInputs(messages: readonly Message[]): Message[] {
  if (!messages.length) return [];

  const committedKeys = new Set<string>();
  const latestProvisionalIndexByKey = new Map<string, number>();

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (!isUserInputMessage(message)) continue;
    const keys = canonicalUserGroupKeys(message);
    if (!keys.length) continue;
    if (!message.provisional) {
      for (const key of keys) committedKeys.add(key);
    } else if (message.presentation?.kind !== 'attachment') {
      for (const key of keys) latestProvisionalIndexByKey.set(key, i);
    }
  }

  let changed = false;
  const seenCommittedIds = new Set<string>();
  const seenCommittedAttachmentsByGroup = new Map<string, Set<string>>();
  const seenProvisionalAttachmentsByGroup = new Map<string, Set<string>>();
  const output: Message[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (!isUserInputMessage(message)) {
      output.push(message);
      continue;
    }

    const keys = canonicalUserGroupKeys(message);

    if (message.provisional) {
      // Atomic replacement: if any committed native row exists for this operation/source/group,
      // drop ALL provisional rows (both text and attachments) belonging to that input.
      if (keys.some((key) => committedKeys.has(key))) {
        changed = true;
        continue;
      }
      // If multiple provisional text copies exist for the same operation, keep only the latest one.
      if (
        message.presentation?.kind !== 'attachment' &&
        keys.some((key) => {
          const latest = latestProvisionalIndexByKey.get(key);
          return latest !== undefined && latest !== i;
        })
      ) {
        changed = true;
        continue;
      }
      // Deduplicate duplicate provisional attachments carrying the same asset/image key within one group.
      if (message.presentation?.kind === 'attachment' && keys.length > 0) {
        const groupKey = keys[0]!;
        const mediaId = message.presentation.assetId ?? message.presentation.imageKey ?? message.id;
        let seen = seenProvisionalAttachmentsByGroup.get(groupKey);
        if (!seen) {
          seen = new Set<string>();
          seenProvisionalAttachmentsByGroup.set(groupKey, seen);
        }
        if (seen.has(mediaId)) {
          changed = true;
          continue;
        }
        seen.add(mediaId);
      }
      output.push(message);
      continue;
    }

    // Committed native user row: deduplicate exact duplicate (turnId, id) rows and duplicate
    // attachments referencing the same asset/image key within the same turn + user group.
    const committedRowKey = `${message.turnId ?? ''}\0${message.id}`;
    if (seenCommittedIds.has(committedRowKey)) {
      changed = true;
      continue;
    }
    seenCommittedIds.add(committedRowKey);

    if (message.presentation?.kind === 'attachment' && keys.length > 0) {
      const groupKey = `${message.turnId ?? ''}\0${keys[0]!}`;
      const mediaId = message.presentation.assetId ?? message.presentation.imageKey;
      if (mediaId) {
        let seen = seenCommittedAttachmentsByGroup.get(groupKey);
        if (!seen) {
          seen = new Set<string>();
          seenCommittedAttachmentsByGroup.set(groupKey, seen);
        }
        if (seen.has(mediaId)) {
          changed = true;
          continue;
        }
        seen.add(mediaId);
      }
    }

    output.push(message);
  }

  const idDeduped = changed ? output : (messages as Message[]);
  return reconcileStaleProvisionalUserMessages(idDeduped);
}

/**
 * Apply persisted, causally proven `InputBinding` records onto a transcript snapshot
 * and atomically deduplicate superseded provisional user inputs.
 *
 * Unproven bindings (`provisional`, `unconfirmed`) never rewrite native messages.
 * Assistant messages are never modified.
 */
export function projectInputBindingsOntoMessages(
  messages: readonly Message[],
  bindings: readonly InputBinding[],
): Message[] {
  if (!messages.length) return [];
  if (!bindings.length) return deduplicateProjectedUserInputs(messages);

  const maps = buildBindingMaps(bindings);
  const hasAnyProven =
    maps.byOperationId.size > 0 ||
    maps.byClientMessageId.size > 0 ||
    maps.byNativeGroupId.size > 0 ||
    maps.byNativeInputId.size > 0;
  if (!hasAnyProven) {
    return deduplicateProjectedUserInputs(messages);
  }

  // First pass: stamp proven bindings onto matching user rows (including contiguous attachments
  // sharing the same turn + sourceMessageId/nativeGroupId).
  const attachmentCounters = new Map<string, number>();
  let enrichedAny = false;
  const enriched: Message[] = new Array<Message>(messages.length);
  let activeGroupBinding: {
    binding: InputBinding;
    turnId?: string;
    sourceId?: string;
    nativeGroupId?: string;
    provisional: boolean;
  } | null = null;

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (!isUserInputMessage(message)) {
      activeGroupBinding = null;
      enriched[i] = message;
      continue;
    }

    let binding = matchProvenBinding(message, maps);
    if (!binding && message.presentation?.kind === 'attachment' && activeGroupBinding) {
      const sameTurn = message.turnId === activeGroupBinding.turnId;
      const sameProvisional = Boolean(message.provisional) === activeGroupBinding.provisional;
      const sameIdentity =
        (message.sourceMessageId && message.sourceMessageId === activeGroupBinding.sourceId) ||
        (message.nativeGroupId && message.nativeGroupId === activeGroupBinding.nativeGroupId) ||
        (!message.sourceMessageId && !message.nativeGroupId);
      if (sameTurn && sameProvisional && sameIdentity) {
        binding = activeGroupBinding.binding;
      }
    }

    if (!binding) {
      activeGroupBinding = null;
      enriched[i] = message;
      continue;
    }

    let attachmentOrdinal = -1;
    if (message.presentation?.kind === 'attachment') {
      const counterKey = `${message.provisional ? 'p' : 'n'}:${binding.operationId}`;
      attachmentOrdinal = attachmentCounters.get(counterKey) ?? 0;
      attachmentCounters.set(counterKey, attachmentOrdinal + 1);
    }

    const next = enrichMessageWithBinding(message, binding, attachmentOrdinal);
    if (next !== message) enrichedAny = true;
    enriched[i] = next;
    activeGroupBinding = {
      binding,
      turnId: message.turnId,
      sourceId: message.sourceMessageId,
      nativeGroupId: message.nativeGroupId,
      provisional: Boolean(message.provisional),
    };
  }

  return deduplicateProjectedUserInputs(enrichedAny ? enriched : messages);
}

/**
 * Inspect committed (`!provisional`) native user messages against existing unbound
 * non-terminal `InputBinding` records for the same session.
 *
 * When a runtime echoes `operationId` or `sourceMessageId` on committed native user
 * messages (including via transient in-memory overlays), collecting and persisting the
 * observed native IDs (`nativeGroupId`, `nativeInputIds`, `nativeTurnId`) preserves
 * exact causal linkage across daemon restarts even if the runtime later falls back to
 * synthetic native step identifiers.
 */
export function collectObservedNativeBindings(
  messages: readonly Message[],
  bindings: readonly InputBinding[],
): ObservedNativeBindingConfirmation[] {
  if (!messages.length || !bindings.length) return [];

  const unboundByKey = new Map<string, InputBinding>();
  const boundNativeIds = new Set<string>();
  let hasUnbound = false;

  for (const binding of bindings) {
    if (isProvenBinding(binding)) {
      if (binding.nativeGroupId) boundNativeIds.add(binding.nativeGroupId);
      for (const inputId of binding.nativeInputIds ?? []) boundNativeIds.add(inputId);
      continue;
    }
    if (binding.state === 'failed' || binding.state === 'cancelled') continue;
    hasUnbound = true;
    const prevOp = unboundByKey.get(binding.operationId);
    if (!prevOp || binding.revision >= prevOp.revision) {
      unboundByKey.set(binding.operationId, binding);
    }
    if (binding.clientMessageId) {
      const prevClient = unboundByKey.get(binding.clientMessageId);
      if (!prevClient || binding.revision >= prevClient.revision) {
        unboundByKey.set(binding.clientMessageId, binding);
      }
    }
  }
  if (!hasUnbound) return [];

  const grouped = new Map<string, { binding: InputBinding; messages: Message[] }>();
  for (const message of messages) {
    if (!isUserInputMessage(message) || message.provisional) continue;
    const binding =
      (message.operationId ? unboundByKey.get(message.operationId) : undefined) ??
      (message.sourceMessageId ? unboundByKey.get(message.sourceMessageId) : undefined);
    if (!binding) continue;
    let entry = grouped.get(binding.operationId);
    if (!entry) {
      entry = { binding, messages: [] };
      grouped.set(binding.operationId, entry);
    }
    entry.messages.push(message);
  }

  const confirmations: ObservedNativeBindingConfirmation[] = [];
  for (const { binding, messages: group } of grouped.values()) {
    const first = group[0];
    if (!first) continue;
    // Refuse to confirm if the same operation key spans multiple distinct turns.
    if (group.some((item) => item.turnId !== first.turnId)) continue;
    const nativeGroupId = first.nativeGroupId?.trim() || first.id.trim();
    if (!nativeGroupId) continue;
    const nativeInputIds = [...new Set(group.map((item) => item.id).filter(Boolean))];
    if (
      boundNativeIds.has(nativeGroupId) ||
      nativeInputIds.some((inputId) => boundNativeIds.has(inputId))
    ) {
      continue;
    }
    boundNativeIds.add(nativeGroupId);
    for (const inputId of nativeInputIds) boundNativeIds.add(inputId);
    const nativeTurnId = first.turnId ?? binding.nativeTurnId;
    confirmations.push({
      workspaceId: binding.workspaceId,
      source: binding.source,
      sessionId: binding.sessionId,
      nativeSessionId: binding.nativeSessionId,
      operationId: binding.operationId,
      ordinal: binding.ordinal,
      clientMessageId: binding.clientMessageId ?? binding.operationId,
      nativeGroupId,
      ...(nativeTurnId && { nativeTurnId }),
      ...(nativeInputIds.length ? { nativeInputIds } : {}),
      proofKind: 'native-echo',
      state: 'bound',
    });
  }

  return confirmations;
}

/**
 * Persist any newly observed causal native bindings for a session and return the
 * updated binding list. Concurrent 409 binding conflicts are ignored so reads remain
 * fail-open while unexpected storage errors propagate cleanly.
 */
export async function syncObservedNativeBindings(
  lookup: InputBindingLookup,
  messages: readonly Message[],
  bindings: readonly InputBinding[],
): Promise<readonly InputBinding[]> {
  if (!bindings.length || !lookup.confirmNativeBinding) return bindings;
  const observed = collectObservedNativeBindings(messages, bindings);
  if (!observed.length) return bindings;

  const updated = [...bindings];
  for (const confirmation of observed) {
    try {
      const saved = await lookup.confirmNativeBinding(confirmation);
      const idx = updated.findIndex(
        (item) => item.operationId === saved.operationId && item.ordinal === saved.ordinal,
      );
      if (idx >= 0) updated[idx] = saved;
      else updated.push(saved);
    } catch (error) {
      if (!(error instanceof PierError && error.status === 409)) throw error;
    }
  }
  return updated;
}
