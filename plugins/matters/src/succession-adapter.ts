import {
  beginReview,
  scanProgress,
  commitReview,
  type ProgressReviews,
} from './progress-verification.ts';
import {
  PierError,
  isPierTurnTerminal,
  isReadOnlyPermissionMode,
  type Detail,
  type ReplySettings,
  type Session,
} from '@ai-pier/core';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  PierPluginServerHost,
  SessionSuccessionCandidate,
  SessionSuccessionDistillStatus,
  SessionSuccessionVerificationCheck,
} from '@ai-pier/core/plugin';
import type { DeliveryReceipt } from './delivery-receipt.ts';
import { emitMemoryUpserted, memoryPointers } from './events.ts';
import { isPilotCoordinator, roleVersion } from './coordinator.ts';
import { formatIntakePrompt } from './intake.ts';
import type { DispatchPrompt } from './prompts.ts';
import { executeCoordinatorHandover, type HandoverWake } from './handover.ts';
import type { HandoverMemorySummary } from './handover-types.ts';
import { progressMemoryKey, type EffectiveMatterMemory, type Matter } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';
import {
  DISTILL_PROMPT,
  DISTILL_PROMPT_EXTERNAL_ISOLATED,
  buildDegradedFallbackSummary,
  buildSuccessorInitialPrompt,
  deterministicUuid,
  findReusableSessionGroupMemberForSuccession,
  formatNextGenerationTitle,
  inspectMatterSuccession,
  resolveSuccessorPierMcp,
  sanitizeFallbackSummaryText,
  selectDistillationPrompt,
  wrapErrorWithCreatedSessionId,
} from './succession-helpers.ts';

export {
  DISTILL_PROMPT,
  DISTILL_PROMPT_EXTERNAL_ISOLATED,
  buildDegradedFallbackSummary,
  deterministicUuid,
  findReusableSessionGroupMemberForSuccession,
  formatNextGenerationTitle,
  resolveSuccessorPierMcp,
  sanitizeFallbackSummaryText,
  selectDistillationPrompt,
};

const MAX_DISTILL_TIMEOUT_MS = 300_000;

async function collectSubtreeIds(
  store: MattersStoreLike,
  rootMatterId: string,
): Promise<Set<string>> {
  const all = await store.listMatters({ includeArchived: true });
  const childrenByParent = new Map<string, string[]>();
  for (const m of all) {
    if (!m.parentId) continue;
    const list = childrenByParent.get(m.parentId) ?? [];
    list.push(m.id);
    childrenByParent.set(m.parentId, list);
  }
  const ids = new Set<string>([rootMatterId]);
  const queue = [rootMatterId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (!ids.has(childId)) {
        ids.add(childId);
        queue.push(childId);
      }
    }
  }
  return ids;
}

function selectTopMemories(memory: EffectiveMatterMemory): HandoverMemorySummary[] {
  const summaries: HandoverMemorySummary[] = [];
  const seen = new Set<string>();
  const sortedOwn = [...memory.own].sort(
    (a, b) =>
      Number(b.key === progressMemoryKey) - Number(a.key === progressMemoryKey) ||
      b.updatedAt.localeCompare(a.updatedAt),
  );
  for (const entry of sortedOwn) {
    if (summaries.length >= 6) break;
    seen.add(entry.key);
    summaries.push({
      key: entry.key,
      title: entry.title,
      preview: entry.content,
      inherited: false,
    });
  }
  for (const group of [...memory.ancestors].reverse()) {
    for (const entry of group.entries) {
      if (summaries.length >= 6) break;
      if (entry.key === progressMemoryKey || seen.has(entry.key)) continue;
      seen.add(entry.key);
      summaries.push({
        key: entry.key,
        title: entry.title,
        preview: entry.content,
        inherited: true,
      });
    }
  }
  return summaries;
}

interface DistillResult {
  distilled: boolean;
  note: string;
  progressNote?: string;
}

async function runBoundedDistillation(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  matter: Matter,
  input: ExecuteSessionSuccessionInput,
  reviews: ProgressReviews,
): Promise<DistillResult> {
  const { fromSessionId, requestId } = input;
  const timeout = Math.max(
    1_000,
    Math.min(MAX_DISTILL_TIMEOUT_MS, input.distillTimeoutMs ?? MAX_DISTILL_TIMEOUT_MS),
  );
  const signal = AbortSignal.timeout(timeout);
  const timedOut: DistillResult = { distilled: false, note: 'distill_timeout_fail_open' };
  const expired = new Promise<DistillResult>((resolve) =>
    signal.addEventListener('abort', () => resolve(timedOut), { once: true }),
  );
  const scan = () => scanProgress(host, store, matter, fromSessionId, input.request, signal);
  async function run(): Promise<DistillResult> {
    const previous = await store.progressCheckpoint(matter.id);
    if (previous?.requestId === requestId && previous.fromSessionId === fromSessionId) {
      const partial = previous.sources.some((s) => s.pending);
      return {
        distilled: !partial,
        note: partial ? 'distill_pending' : 'already_committed',
        progressNote: '[交接进度] 已恢复本次核实记录。',
      };
    }
    let detail: Detail | undefined;
    try {
      detail = await host.readSession(fromSessionId, 1);
    } catch (error) {
      return {
        distilled: false,
        note: `skip_unreadable:${error instanceof PierError ? error.code : 'read_failed'}`,
      };
    }
    const state = detail.session.activity.state;
    if (detail.access.mode !== 'reply' || state !== 'idle' || detail.session.lastFailure) {
      return {
        distilled: false,
        note:
          detail.access.mode !== 'reply'
            ? `skip_read_only:${detail.access.reasonCode ?? 'read_only'}`
            : detail.session.lastFailure
              ? 'skip_last_failure'
              : `skip_state_${state}`,
      };
    }

    const before = await scan();
    signal.throwIfAborted();
    const review = beginReview(
      before,
      matter.id,
      fromSessionId,
      input.externalInputObserved === true,
      reviews,
    );
    let result: DistillResult;
    try {
      result = await waitForReview(host, fromSessionId, requestId, review.prompt, signal);
    } finally {
      reviews.delete(review.reviewId);
    }
    if (!result.distilled) return result;
    const submission = review.submission();
    if (!submission) return { distilled: false, note: 'distill_missing_submission' };
    const after = await scan();
    signal.throwIfAborted();
    const { pending, total, checkedAt } = await commitReview(
      store,
      before,
      after,
      submission,
      fromSessionId,
      requestId,
    );
    emitMemoryUpserted(host, matter);
    host.notifyWorkspaceChange();
    return {
      distilled: pending.length === 0,
      note: pending.length ? 'distill_pending' : 'distill_verified',
      progressNote: `[交接进度] 核实截至 ${checkedAt}，覆盖 ${total} 项，待核实 ${pending.length} 项。${pending.join('、').slice(0, 200)}`,
    };
  }
  try {
    return await Promise.race([run(), expired]);
  } catch (error) {
    return signal.aborted
      ? timedOut
      : {
          distilled: false,
          note: error instanceof PierError ? error.code : 'distill_review_failed',
        };
  }
}

function waitForReview(
  host: PierPluginServerHost,
  fromSessionId: string,
  requestId: string,
  distillPrompt: string,
  signal: AbortSignal,
): Promise<DistillResult> {
  const distillReqId = deterministicUuid(`succession-distill:${requestId}:${fromSessionId}`);

  return new Promise<{ distilled: boolean; note: string }>((resolve) => {
    let settled = false;
    let sawRunning = false;
    let turnId: string | undefined;
    const abort = () => finish(false, 'distill_timeout_fail_open');
    let unsubscribe: (() => void) | undefined;

    const finish = (distilled: boolean, note: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      unsubscribe?.();
      resolve({ distilled, note });
    };

    unsubscribe = host.onEvent((event) => {
      if (event.sessionId !== fromSessionId || (turnId && event.turnId && event.turnId !== turnId))
        return;
      if (event.type === 'session.activity' && event.activity?.state === 'running') {
        sawRunning = true;
        return;
      }
      if (isPierTurnTerminal(event.type)) {
        finish(event.type === 'turn.completed', event.type);
        return;
      }
      if (sawRunning && event.type === 'session.activity' && event.activity?.state === 'idle') {
        finish(true, 'returned_idle');
      }
    });

    signal.addEventListener('abort', abort, { once: true });
    void host
      .sendSystemMessage(fromSessionId, distillPrompt, distillReqId, { skipTargetRedirect: true })
      .then((receipt) => {
        turnId = receipt.turnId;
        if (receipt.turnStatus === 'failed') {
          finish(false, 'distill_turn_failed');
        }
      })
      .catch((error) => {
        finish(false, `distill_send_failed:${error instanceof PierError ? error.code : 'error'}`);
      });
  });
}

export function registerMatterSuccessionHooks(
  host: PierPluginServerHost,
  store: MattersStoreLike,
  wake: HandoverWake,
  dispatchPrompts: WeakMap<object, DispatchPrompt>,
): ProgressReviews {
  const reviews: ProgressReviews = new Map();
  // 1. Durable target redirect resolver backed by persisted matter_sessions.handed_over_to.
  host.registerSessionTargetResolver?.(async (sessionId) => {
    const binding = await store.getBinding(sessionId);
    if (!binding?.handedOverTo) return undefined;
    return {
      targetSessionId: binding.handedOverTo,
      reason: 'matter_coordinator_handover',
    };
  });

  // 2. Generic succession adapter for listing active coordinators & executing clean Gen-N+1 cutovers.
  host.registerSessionSuccessionAdapter?.({
    async listCandidates(): Promise<readonly SessionSuccessionCandidate[]> {
      const [matters, bindings, openDelegations] = await Promise.all([
        store.listMatters({ includeArchived: false }),
        store.listBindings(),
        store.listDelegations({ onlyOpen: true }),
      ]);
      const matterById = new Map(matters.map((m) => [m.id, m]));
      const candidates: SessionSuccessionCandidate[] = [];

      for (const binding of bindings) {
        if (binding.role !== 'coordinator' || binding.workState === 'archived') continue;
        const matter = matterById.get(binding.matterId);
        if (!matter || matter.status === 'archived') continue;
        const subtreeIds = await collectSubtreeIds(store, matter.id);
        const supervised = openDelegations.filter(
          (d) => d.supervisorSessionId === binding.sessionId && subtreeIds.has(d.matterId),
        );
        const hasEscalationInProgress = supervised.some((d) => Boolean(d.pendingEscalationClaim));
        candidates.push({
          sessionId: binding.sessionId,
          groupId: matter.id,
          groupTitle: matter.title,
          isCutoverBlocked: hasEscalationInProgress,
          ...(hasEscalationInProgress && { blockedReason: 'escalation_resolve_in_progress' }),
          openWorkCount: supervised.length,
          ...(matter.ownerId && { ownerId: matter.ownerId }),
          ...(matter.scopeKey && { scopeKey: matter.scopeKey }),
        });
      }
      return candidates;
    },

    async execute(
      input: ExecuteSessionSuccessionInput,
    ): Promise<ExecuteSessionSuccessionResult | undefined> {
      const binding = await store.getBinding(input.fromSessionId);
      if (!binding) return undefined;
      if (input.groupId && binding.matterId !== input.groupId) return undefined;

      const matter = await store.getMatter(binding.matterId);
      if (!matter || matter.status === 'archived') return undefined;

      // Idempotent retry: already handed over.
      if (binding.role !== 'coordinator' && binding.handedOverTo) {
        return {
          fromSessionId: input.fromSessionId,
          toSessionId: binding.handedOverTo,
          groupId: matter.id,
          groupTitle: matter.title,
          distilled: false,
          distillStatus: 'skipped',
          fallbackSummaryUsed: false,
          transferredWorkCount: 0,
          reboundDirectoryCount: 0,
          alreadyCompleted: true,
        };
      }
      if (binding.role !== 'coordinator') return undefined;

      // Step 0: Resume from an already-committed successor creation for this requestId
      // (e.g. retry after handover failure or process crash after createSession succeeded).
      // Once readOperation confirms a created session ID, any subsequent failure (including a
      // transient 503 on readSession) MUST propagate createdSessionId so retries never duplicate it.
      const createReqId = deterministicUuid(
        `succession-create:${input.requestId}:${input.fromSessionId}`,
      );
      let existingCreatedSessionId: string | undefined;
      if (typeof host.readOperation === 'function') {
        const existingOp = await host.readOperation(createReqId);
        if (existingOp?.state === 'completed' && existingOp.receipt?.sessionId) {
          const confirmedSessionId = existingOp.receipt.sessionId;
          try {
            await host.readSession(confirmedSessionId, 1);
          } catch (error) {
            throw wrapErrorWithCreatedSessionId(
              error,
              confirmedSessionId,
              'succession_resume_read_failed',
            );
          }
          existingCreatedSessionId = confirmedSessionId;
        } else if (
          existingOp?.state === 'failed' &&
          existingOp.error &&
          existingOp.error.code !== 'delivery_unknown'
        ) {
          const existingDetails =
            existingOp.error.details && typeof existingOp.error.details === 'object'
              ? (existingOp.error.details as Record<string, unknown>)
              : {};
          throw new PierError(
            existingOp.error.code || 'succession_create_failed',
            existingOp.error.message || '创建新一代主控会话失败。',
            existingOp.error.status ?? 500,
            undefined,
            { ...existingDetails, creationConfirmedFailed: true },
          );
        } else if (existingOp?.state === 'unknown' || existingOp?.state === 'submitted') {
          throw new PierError(
            'delivery_unknown',
            existingOp.error?.message || '创建新一代主控会话的结果尚未确认。',
            502,
          );
        }
      }

      // Step 1: Bounded pre-retirement memory distillation (fail-open with structured fallback summary).
      const externalObserved = input.externalInputObserved === true;
      let distilled = false;
      let distillNote: string | undefined;
      let progressNote: string | undefined;
      let distillStatus: SessionSuccessionDistillStatus = 'skipped';
      let degradedReason: string | undefined;
      let fallbackSummary: string | undefined;
      let fallbackSummaryUsed = false;

      if (existingCreatedSessionId && input.distillBeforeCutover !== false) {
        const saved = await store.progressCheckpoint(matter.id);
        if (saved?.requestId === input.requestId && saved.fromSessionId === input.fromSessionId) {
          distilled = !saved.sources.some((source) => source.pending);
          distillStatus = distilled ? 'ok' : 'degraded';
          if (!distilled) degradedReason = 'distill_pending';
        }
      } else if (input.distillBeforeCutover !== false) {
        const distillRes = await runBoundedDistillation(host, store, matter, input, reviews);
        progressNote = distillRes.progressNote ?? '[交接进度] 本轮未完成，全部进度待核实。';
        distilled = distillRes.distilled;
        distillNote = distillRes.note;
        if (distillRes.distilled) {
          distillStatus = 'ok';
        } else {
          distillStatus = 'degraded';
          degradedReason = distillRes.note;
          if (!distillRes.progressNote)
            fallbackSummary = await buildDegradedFallbackSummary(
              host,
              input.fromSessionId,
              externalObserved,
            );
          fallbackSummaryUsed = Boolean(fallbackSummary);
        }
      }

      // Step 2: Create clean Gen-N+1 session inheriting runtime configuration and capabilities,
      // unless a successor was already durably created for this execution request or an
      // eligible dormant member in the coordinator's logical SessionGroup matches the escape target.
      let toSessionId = existingCreatedSessionId;
      if (
        !toSessionId &&
        input.reason === 'escape' &&
        input.distillBeforeCutover === false &&
        input.targetOverride
      ) {
        toSessionId = await findReusableSessionGroupMemberForSuccession(
          host,
          store,
          matter.id,
          input.fromSessionId,
          input.targetOverride,
        );
      }
      let pilotEnrollment:
        | {
            cwd: string;
            hasMcp: boolean;
            version: string;
          }
        | undefined;
      if (!toSessionId) {
        const config = await host.readSessionConfiguration(input.fromSessionId);
        const targetOverride = input.targetOverride;
        const agent = targetOverride?.agent ?? config.session.agent;
        const cwd = targetOverride?.cwd ?? config.session.cwd;
        const deviceId = targetOverride?.deviceId ?? config.session.device?.id;
        const inheritedSettings: ReplySettings = {
          ...(config.replySelection?.model && { model: config.replySelection.model }),
          ...(config.replySelection?.effort && { effort: config.replySelection.effort }),
          ...(config.replySelection?.permissionMode && {
            permissionMode: config.replySelection.permissionMode,
          }),
          ...(config.provider && { provider: config.provider }),
          ...(targetOverride?.provider && { provider: targetOverride.provider }),
          ...(targetOverride?.model && { model: targetOverride.model }),
          ...(targetOverride?.effort && { effort: targetOverride.effort }),
          ...(targetOverride?.permissionMode && { permissionMode: targetOverride.permissionMode }),
        };
        const settings = Object.keys(inheritedSettings).length > 0 ? inheritedSettings : undefined;
        const nextTitle = formatNextGenerationTitle(config.session.title, matter.title);

        const { pierMcp, supportsPierMcp } = await resolveSuccessorPierMcp(
          host,
          agent,
          deviceId,
          config.session.pierMcp,
        );

        const subtreeIds = await collectSubtreeIds(store, matter.id);
        const [effectiveMemory, allOpen, allBindings, listed] = await Promise.all([
          store.effectiveMemory(matter.id),
          store.listDelegations({ onlyOpen: true }),
          store.listBindings(matter.id),
          host.listSessions().catch((error) => {
            host.log?.('warn', 'pier.matters.succession_catalog_unavailable', {
              matterId: matter.id,
              code: error instanceof PierError ? error.code : 'catalog_failed',
            });
            return { sessions: [] as Session[], issues: [] };
          }),
        ]);
        const sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
        const childReceipts = new Map<string, DeliveryReceipt>();
        for (const b of allBindings) {
          if (b.receipt) childReceipts.set(b.sessionId, b.receipt);
        }
        const openDelegations = allOpen.filter(
          (d) => d.supervisorSessionId === input.fromSessionId && subtreeIds.has(d.matterId),
        );
        const initialPrompt = buildSuccessorInitialPrompt({
          matter,
          fromSessionId: input.fromSessionId,
          nextTitle,
          toSessionHint: nextTitle,
          memoryKeys: memoryPointers(effectiveMemory).memoryKeys,
          memorySummaries: selectTopMemories(effectiveMemory).filter(
            (m) =>
              !progressNote ||
              (m.key === progressMemoryKey && (distilled || degradedReason === 'distill_pending')),
          ),
          openDelegations,
          sessionsById,
          childReceipts,
          supportsPierMcp,
          note: input.note,
          progressNote,
          ...(distillStatus === 'degraded' &&
            degradedReason !== 'distill_pending' && {
              degradedDistill: {
                reason: degradedReason ?? 'distill_failed',
                ...(fallbackSummary && { summary: fallbackSummary }),
                externalInputObserved: externalObserved,
              },
            }),
        });

        const pluginData = {
          matters: {
            matterId: matter.id,
            role: 'coordinator',
            contextMode: 'collaborate',
          },
        };
        const matterSettings = await store.getSettings();
        const pilot =
          matterSettings.autoGroupEnabled &&
          !deviceId &&
          pierMcp !== 'read' &&
          !isReadOnlyPermissionMode(settings?.permissionMode) &&
          isPilotCoordinator(await store.getCoordinator(input.fromSessionId), binding);
        // The creation contributor should add the matter brief only. The handoff
        // carries the same role instruction as a fresh local Pilot chat.
        if (pilot) {
          dispatchPrompts.set(pluginData, { matterSettings, briefCoordinator: true });
          pilotEnrollment = {
            cwd,
            hasMcp: supportsPierMcp,
            version: roleVersion(matterSettings),
          };
        }

        const receipt = await host.createSession({
          ...(deviceId && { deviceId }),
          agent,
          cwd,
          text: pilot
            ? formatIntakePrompt(initialPrompt, createReqId, {
                hasMcp: supportsPierMcp,
                behavior: matterSettings.rolePrompts.coordinator,
              })
            : initialPrompt,
          requestId: createReqId,
          ...(pierMcp && { pierMcp }),
          ...(settings && { settings }),
          pluginData,
          ...(input.request !== undefined && { request: input.request }),
          callerSessionId: input.fromSessionId,
        });
        toSessionId = receipt.sessionId;
        if (!toSessionId) {
          throw new PierError(
            'succession_create_failed',
            '创建新一代主控会话失败，未返回有效会话 ID。',
            500,
          );
        }
      }

      if (pilotEnrollment && !(await store.getCoordinator(toSessionId))) {
        await store.putCoordinator({
          sessionId: toSessionId,
          entryId: createReqId,
          cwd: pilotEnrollment.cwd,
          hasMcp: pilotEnrollment.hasMcp,
          version: pilotEnrollment.version,
        });
      }

      // Step 3: Atomic coordinator handover (notify: false because Gen-N+1 already got its handover card).
      // Preserve createdSessionId on any handover failure so retries resume handover without duplicating createSession.
      // Only sync into a Core SessionGroup for Standby/escape failovers or when one of the
      // sessions already belongs to a SessionGroup; standalone generational retirements keep
      // their transparent handedOverTo redirect chain without locking retired generations into a group.
      const shouldSyncSessionGroup =
        input.reason === 'escape' ||
        Boolean(
          host.sessionGroups &&
          ((await host.sessionGroups.getBySessionId(input.fromSessionId)) ||
            (await host.sessionGroups.getBySessionId(toSessionId))),
        );
      let handoverResult: Awaited<ReturnType<typeof executeCoordinatorHandover>>;
      try {
        handoverResult = await executeCoordinatorHandover({ store, host, wake }, matter.id, {
          toSessionId,
          fromSessionId: input.fromSessionId,
          note: input.note,
          notify: false,
          requestId: input.requestId,
          ...(!shouldSyncSessionGroup && { skipSessionGroupSync: true }),
        });
      } catch (error) {
        throw wrapErrorWithCreatedSessionId(error, toSessionId, 'succession_handover_failed');
      }

      return {
        fromSessionId: input.fromSessionId,
        toSessionId,
        groupId: matter.id,
        groupTitle: matter.title,
        distilled,
        ...(distillNote && { distillNote }),
        distillStatus,
        ...(degradedReason && { degradedReason }),
        fallbackSummaryUsed,
        transferredWorkCount: handoverResult.transferredDelegations.length,
        reboundDirectoryCount: handoverResult.reboundDirectoryIds.length,
        alreadyCompleted: handoverResult.alreadySoleCoordinator,
      };
    },

    inspect(input) {
      return inspectMatterSuccession(host, store, input);
    },
  });

  // 3. Post-succession integrity verifier.
  host.registerSessionSuccessionVerifier?.(async ({ fromSessionId, toSessionId, groupId }) => {
    const checks: Array<Omit<SessionSuccessionVerificationCheck, 'verifierId'>> = [];
    const oldBinding = await store.getBinding(fromSessionId);
    const newBinding = await store.getBinding(toSessionId);
    const matterId = groupId ?? newBinding?.matterId ?? oldBinding?.matterId;

    const oldDemoted = Boolean(
      oldBinding && oldBinding.role !== 'coordinator' && oldBinding.handedOverTo === toSessionId,
    );
    checks.push({
      name: 'old_demoted',
      ok: oldDemoted,
      remainingCount: oldDemoted ? 0 : 1,
      detail: oldDemoted
        ? `old coordinator demoted -> ${toSessionId}`
        : `old binding role=${oldBinding?.role ?? 'missing'} handedOverTo=${oldBinding?.handedOverTo ?? 'none'}`,
    });

    const newActive = Boolean(
      newBinding && newBinding.role === 'coordinator' && newBinding.workState === 'active',
    );
    checks.push({
      name: 'new_active',
      ok: newActive,
      remainingCount: newActive ? 0 : 1,
      detail: newActive
        ? `new coordinator active in ${newBinding!.matterId}`
        : `new binding role=${newBinding?.role ?? 'missing'} state=${newBinding?.workState ?? 'missing'}`,
    });

    const subtreeIds = matterId ? await collectSubtreeIds(store, matterId) : undefined;
    const openDelegations = await store.listDelegations({
      supervisorSessionId: fromSessionId,
      onlyOpen: true,
    });
    const remainingSubtree = subtreeIds
      ? openDelegations.filter((d) => subtreeIds.has(d.matterId))
      : openDelegations;
    checks.push({
      name: 'subtree_delegations_migrated',
      ok: remainingSubtree.length === 0,
      remainingCount: remainingSubtree.length,
      detail:
        remainingSubtree.length === 0
          ? '0 open delegations left on retired coordinator'
          : `${remainingSubtree.length} open delegations still point to ${fromSessionId}`,
    });

    const externalEntries = await store.listExternalCoordinators();
    const remainingDir = externalEntries.filter((e) => e.sessionId === fromSessionId);
    checks.push({
      name: 'directory_rebound',
      ok: remainingDir.length === 0,
      remainingCount: remainingDir.length,
      detail:
        remainingDir.length === 0
          ? '0 external coordinator entries left on retired coordinator'
          : `${remainingDir.length} external coordinator entries still point to ${fromSessionId}`,
    });

    const resolved = await host.resolveSessionTarget?.(fromSessionId);
    const redirectOk = resolved?.targetSessionId === toSessionId;
    checks.push({
      name: 'redirect_resolves_to_new',
      ok: redirectOk,
      remainingCount: redirectOk ? 0 : 1,
      detail: redirectOk
        ? `redirect chain resolves to ${toSessionId}`
        : `resolved=${resolved?.targetSessionId ?? 'none'} expected=${toSessionId}`,
    });

    return checks;
  });
  return reviews;
}
