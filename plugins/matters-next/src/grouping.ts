import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative } from 'node:path';
import { historyLimits, PierError, type PierEvent, type Receipt } from '@ai-pier/core';
import type { HumanSendLifecycleEvent, PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  collaborationPrompt,
  parse,
  routeSchema,
  type Delegation,
  type Matter,
  type MatterSettings,
  type Route,
} from './model.ts';
import type { MattersStore } from './store.ts';
import { idle, intervene, lastResult } from './engine-helpers.ts';
import { emitDelegation } from './events.ts';
import { git, gitCommonDir } from './worktree.ts';

export interface ProjectRoot {
  matterId: string;
  rootKey: string;
  displayPath: string;
  addedAt: string;
}
export type IntakeSuggestion = Pick<
  Route,
  'matterId' | 'matterIds' | 'targetSupervisorId' | 'reason' | 'title' | 'goal' | 'projectPaths'
> & {
  initiatedBy?: 'agent' | 'after_turn';
  suggestedInputRev?: number;
  queuedClientMessageIds?: string[];
};
export interface PendingIntakeWakeup {
  requestId: string;
  mode: 'apply' | 'dismiss';
  inputRev: number;
  previousDecision?: Route['decision'];
  delegationId?: string;
  failed?: {
    reason: string;
    deliveryUnknown: boolean;
  };
}
interface InFlightHumanSend {
  hadOpenSuggestion: boolean;
  pendingWakeupId?: string;
  countedAtDispatch: boolean;
}
export interface IntakeRecord {
  requestId: string;
  sessionId?: string;
  cwd: string;
  granularity: MatterSettings['autoGroupGranularity'];
  rootKey?: string;
  pending?: Route;
  decision?: Route['decision'];
  targetMatterId?: string;
  targetSupervisorId?: string;
  duplicateSessionId?: string;
  createdMatterId?: string;
  createdTitle?: string;
  createdDelegationId?: string;
  suggestion?: IntakeSuggestion;
  suggestionShownAt?: string;
  suggestionDismissedAt?: string;
  undoneAt?: string;
  lockedStandalone: boolean;
  inputRev: number;
  manualOverride: boolean;
  pendingWakeup?: PendingIntakeWakeup;
  createdAt: string;
  updatedAt: string;
  canUndo?: boolean;
  projectName?: string;
}

export interface ResolvedProjectRoot {
  displayPath: string;
  rootKey: string;
  git: boolean;
  repoRoot?: string;
  projectName?: string;
}

export function resolveProjectName(
  commonDir: string,
  topLevel?: string,
): { repoRoot?: string; projectName?: string } {
  const repoRoot = basename(commonDir) === '.git' ? dirname(commonDir) : topLevel;
  if (!repoRoot) return {};
  const name = basename(repoRoot).trim();
  return { repoRoot, ...(name && { projectName: name }) };
}

function projectRoot(path: string): ResolvedProjectRoot | undefined {
  if (!isAbsolute(path)) return;
  let displayPath: string;
  try {
    if (!statSync(path).isDirectory()) return;
    displayPath = realpathSync(path);
  } catch {
    // Unavailable directories cannot establish a project identity.
    return;
  }
  try {
    const commonDir = gitCommonDir(displayPath);
    let topLevel: string | undefined;
    if (basename(commonDir) !== '.git') {
      try {
        topLevel = realpathSync(git(displayPath, 'rev-parse', '--show-toplevel'));
      } catch (error) {
        if (!(error instanceof PierError && error.code === 'not_a_git_repo')) throw error;
      }
    }
    const { repoRoot, projectName } = resolveProjectName(commonDir, topLevel);
    return { displayPath, rootKey: commonDir, git: true, repoRoot, projectName };
  } catch (error) {
    if (error instanceof PierError && error.code === 'not_a_git_repo')
      return { displayPath, rootKey: displayPath, git: false };
    throw error;
  }
}

const groupedDecisions = new Set<Route['decision']>([
  'create_matter',
  'join_as_coordinator',
  'delegate_to_coordinator',
]);
const dismissibleDecisions = new Set<Route['decision']>([
  'suggest_only',
  'duplicate_in_progress',
  'create_matter',
  'join_as_coordinator',
  'delegate_to_coordinator',
]);

function writeTool(name?: string) {
  return (
    !!name &&
    /^(?:修改文件|fileChange|apply_patch|Write|Edit|MultiEdit|write_file|edit_file|create_file|replace_file_content|multi_replace_file_content)$/i.test(
      name,
    )
  );
}
function stale(): never {
  throw new PierError('intake_stale', '归组建议已失效。', 409);
}
function independent(i: IntakeRecord) {
  return !i.lockedStandalone && !i.undoneAt && !i.manualOverride && !i.decision && !i.pending;
}
function openSuggestion(i: IntakeRecord) {
  return (
    (i.decision === 'suggest_only' || i.decision === 'duplicate_in_progress') &&
    !i.undoneAt &&
    !i.lockedStandalone &&
    !i.manualOverride &&
    !i.suggestionDismissedAt &&
    !i.pending
  );
}
function isDescendantPath(parent: string, child: string): boolean {
  let target = child;
  try {
    target = realpathSync(child);
  } catch {
    // Keep stored display path if currently unavailable.
  }
  const rel = relative(parent, target);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}
function wrapWakeupMessage(
  kind: 'coordinator' | 'delegated' | 'dismiss' | 'continue',
  body: string,
) {
  return `<pier-intake-wakeup kind="${kind}">\n${body}\n</pier-intake-wakeup>`;
}
function wakeupFailureReason(
  delegated: boolean,
  kind: 'unavailable' | 'send_failed' | 'delivery_unknown' | 'recover_unknown',
) {
  if (delegated) {
    if (kind === 'delivery_unknown') return '无法确认自动唤醒是否送达，请核对原生会话后恢复托管。';
    if (kind === 'recover_unknown') return '启动时无法核对自动唤醒状态，请核对原生会话后恢复托管。';
    if (kind === 'unavailable') return '已建立托管但无法自动唤醒子会话，请手动继续后恢复托管。';
    return '已建立托管但自动唤醒子会话失败，请手动继续后恢复托管。';
  }
  if (kind === 'delivery_unknown' || kind === 'recover_unknown') {
    return '归组决定已生效，但无法确认自动唤醒是否送达，请核对原会话后手动继续。';
  }
  return '归组决定已生效，但自动继续失败，请直接发送消息继续。';
}

export class Grouping {
  private readonly store: MattersStore;
  private readonly host: PierPluginServerHost;
  private readonly onDelegationUpdated?: (id: string) => Promise<void>;
  private readonly writes = new Map<string, string | undefined>();
  private readonly waking = new Set<string>();
  private readonly wakeupRecheck = new Set<string>();
  private readonly wakeupRetries = new Map<string, NodeJS.Timeout>();
  private readonly humanSending = new Map<string, Map<string, InFlightHumanSend>>();
  private stopped = false;
  constructor(
    store: MattersStore,
    host: PierPluginServerHost,
    onDelegationUpdated?: (id: string) => Promise<void>,
  ) {
    this.store = store;
    this.host = host;
    this.onDelegationUpdated = onDelegationUpdated;
  }
  close() {
    this.stopped = true;
    for (const timer of this.wakeupRetries.values()) clearTimeout(timer);
    this.wakeupRetries.clear();
    this.wakeupRecheck.clear();
    this.humanSending.clear();
  }
  addRoot(matterId: string, path: string) {
    const root = projectRoot(path);
    if (!root) throw new PierError('invalid_root', '请指定可访问的本地绝对目录。');
    return this.store.addRoot(matterId, root.rootKey, root.displayPath);
  }
  start(requestId: string, cwd: string) {
    const prior = this.store.intake(requestId);
    if (prior) {
      if (prior.cwd !== cwd) throw new PierError('request_conflict', '创建目录已变更。', 409);
      return true;
    }
    const settings = this.store.settings();
    if (!settings.autoGroupEnabled) return false;
    this.store.startIntake(requestId, cwd, settings.autoGroupGranularity);
    return true;
  }

  async recover() {
    for (const i of this.store.pendingIntakes()) {
      const sessionId = this.host.readCreatedSessionId?.(i.requestId);
      if (sessionId) await this.created(i.requestId, sessionId);
    }
    for (const i of this.store.pendingWakeupIntakes()) {
      if (this.stopped) return;
      const wakeup = i.pendingWakeup;
      if (!wakeup || wakeup.failed || !i.sessionId) continue;
      if (i.undoneAt || i.lockedStandalone || i.manualOverride) {
        this.clearPendingWakeupOnly(i.requestId, wakeup.requestId, wakeup.delegationId);
        continue;
      }
      try {
        const op = await this.host.readOperation(wakeup.requestId);
        if (this.stopped) return;
        const fresh = this.store.intake(i.requestId);
        if (
          !fresh ||
          !fresh.sessionId ||
          fresh.pendingWakeup?.requestId !== wakeup.requestId ||
          fresh.pendingWakeup.failed
        )
          continue;
        if (op && op.sessionId === fresh.sessionId && op.state === 'completed' && op.receipt) {
          this.acknowledgeWakeup(fresh.requestId, wakeup, op.receipt);
        } else if (!op) {
          await this.flushPendingWakeup(fresh.requestId);
        } else {
          const deliveryUnknown = op.state !== 'failed';
          this.failPendingWakeup(
            fresh.requestId,
            wakeup,
            wakeupFailureReason(
              Boolean(wakeup.delegationId),
              deliveryUnknown ? 'delivery_unknown' : 'send_failed',
            ),
            deliveryUnknown,
          );
        }
      } catch (error) {
        if (this.stopped) return;
        const fresh = this.store.intake(i.requestId);
        if (fresh?.pendingWakeup?.requestId === wakeup.requestId && !fresh.pendingWakeup.failed) {
          this.failPendingWakeup(
            fresh.requestId,
            wakeup,
            wakeupFailureReason(Boolean(wakeup.delegationId), 'recover_unknown'),
            true,
          );
        }
        this.host.log('warn', 'Cannot recover pending intake wakeup', {
          requestId: i.requestId,
          wakeupRequestId: wakeup.requestId,
          sessionId: i.sessionId,
          code: error instanceof PierError ? error.code : 'recover_failed',
        });
      }
    }
  }

  async created(requestId: string, sessionId: string) {
    const i = this.store.transaction(() => {
      const intake = this.store.intake(requestId);
      if (!intake) return;
      if (!intake.sessionId) return this.store.linkIntake(intake, sessionId);
      if (intake.sessionId !== sessionId) stale();
      if (intake.pending) return intake;
    });
    if (!i?.pending) return i;
    try {
      return await this.decide(i, i.pending, 'pending');
    } catch (error) {
      // A proposed target may have changed while the owning runtime created this session.
      // Losing a stale proposal must never turn a successful native creation into a retry.
      if (!(error instanceof PierError)) throw error;
      const current = this.store.intake(requestId)!;
      if (current.pending) {
        delete current.pending;
        return this.store.saveIntake(current);
      }
      return current;
    }
  }
  private beginHumanSend(sessionId: string, requestId: string, meta: InFlightHumanSend) {
    let inflight = this.humanSending.get(sessionId);
    if (!inflight) {
      inflight = new Map();
      this.humanSending.set(sessionId, inflight);
    }
    inflight.set(requestId, meta);
  }
  private endHumanSend(sessionId: string, requestId: string): InFlightHumanSend | undefined {
    const inflight = this.humanSending.get(sessionId);
    if (!inflight) return undefined;
    const meta = inflight.get(requestId);
    inflight.delete(requestId);
    if (!inflight.size) this.humanSending.delete(sessionId);
    return meta;
  }
  handleHumanSend(event: HumanSendLifecycleEvent) {
    const { sessionId, requestId, phase } = event;
    if (phase === 'failed') {
      this.endHumanSend(sessionId, requestId);
      const i = this.store.sessionIntake(sessionId);
      if (i?.pendingWakeup && !i.pendingWakeup.failed) {
        if (event.deliveryUnknown || event.code === 'delivery_unknown') {
          this.failPendingWakeup(
            i.requestId,
            i.pendingWakeup,
            '新消息投递结果未知，已暂停自动唤醒，请核对原会话后继续。',
            true,
          );
        } else if (!this.humanSending.get(sessionId)?.size) {
          void this.flushPendingWakeup(i.requestId);
        }
      }
      return;
    }
    const i = this.store.sessionIntake(sessionId);
    if (phase === 'dispatching') {
      const countedAtDispatch = Boolean(
        i &&
        !i.manualOverride &&
        !i.lockedStandalone &&
        !i.undoneAt &&
        !i.pendingWakeup &&
        !openSuggestion(i) &&
        !i.decision,
      );
      this.beginHumanSend(sessionId, requestId, {
        hadOpenSuggestion: Boolean(i && openSuggestion(i)),
        pendingWakeupId: i?.pendingWakeup?.requestId,
        countedAtDispatch,
      });
    }
    const sendMeta = phase === 'delivered' ? this.endHumanSend(sessionId, requestId) : undefined;
    if (!i) {
      if (phase === 'dispatching') this.store.interruptIntake(sessionId, 'human');
      return;
    }
    if (i.manualOverride || i.lockedStandalone || i.undoneAt) return;
    if (i.pendingWakeup) {
      if (phase !== 'delivered') return;
      const wakeup = i.pendingWakeup;
      if (!wakeup.failed && sendMeta && sendMeta.pendingWakeupId !== wakeup.requestId) {
        if (!this.humanSending.get(sessionId)?.size) {
          void this.flushPendingWakeup(i.requestId);
        }
        return;
      }
      this.clearWakeupRetry(wakeup.requestId);
      let notified = false;
      this.store.transaction(() => {
        const fresh = this.store.intake(i.requestId);
        if (!fresh) return;
        if (fresh.pendingWakeup?.requestId === wakeup.requestId) {
          if (fresh.pendingWakeup.failed) notified = true;
          delete fresh.pendingWakeup;
          if (wakeup.delegationId) {
            const prev = this.store
              .inputs(wakeup.delegationId)
              .find((entry) => entry.requestId === wakeup.requestId);
            if (prev && prev.state === 'dispatching') {
              this.store.putInput(wakeup.delegationId, { ...prev, state: 'failed' });
            }
          }
        }
        fresh.inputRev++;
        if (
          fresh.decision &&
          groupedDecisions.has(fresh.decision) &&
          !fresh.suggestionDismissedAt
        ) {
          fresh.suggestionDismissedAt = new Date().toISOString();
          notified = true;
        }
        this.store.saveIntake(fresh);
      });
      if (notified) this.host.notifyWorkspaceChange();
      return;
    }
    if (openSuggestion(i)) {
      if (phase !== 'delivered') return;
      if (sendMeta && (!sendMeta.hadOpenSuggestion || sendMeta.countedAtDispatch)) return;
      const queued = event.delivery === 'queue' || Boolean(event.receipt.queuedId);
      if (queued) {
        const cid = event.receipt.clientMessageId ?? requestId;
        if (cid && i.suggestion) {
          const existing = i.suggestion.queuedClientMessageIds ?? [];
          if (!existing.includes(cid)) {
            i.suggestion = { ...i.suggestion, queuedClientMessageIds: [...existing, cid] };
            this.store.saveIntake(i);
            this.host.notifyWorkspaceChange();
          }
        }
        return;
      }
      i.inputRev++;
      this.store.saveIntake(i);
      this.host.notifyWorkspaceChange();
      return;
    }
    if (i.decision && groupedDecisions.has(i.decision)) {
      if (phase !== 'delivered' || i.suggestionDismissedAt) return;
      if (sendMeta && (sendMeta.hadOpenSuggestion || sendMeta.countedAtDispatch)) return;
      i.suggestionDismissedAt = new Date().toISOString();
      this.store.saveIntake(i);
      this.host.notifyWorkspaceChange();
      return;
    }
    if (phase !== 'dispatching' || i.decision) return;
    this.writes.delete(sessionId);
    delete i.pending;
    i.inputRev++;
    this.store.saveIntake(i);
  }
  private bySession(sessionId: string) {
    const i = this.store.sessionIntake(sessionId);
    if (!i) throw new PierError('intake_not_found', '会话未启用自动归组。', 404);
    return i;
  }
  private byRequest(requestId: string) {
    const i = this.store.intake(requestId);
    if (!i) throw new PierError('intake_not_found', '会话未启用自动归组。', 403);
    return i;
  }
  // Pure Q&A doesn't need a git subprocess. Resolve the root on first evidence of work.
  private resolveRoot(i: IntakeRecord) {
    if (i.rootKey) return;
    const root = projectRoot(i.cwd);
    if (root && (root.git || this.store.rootKnown(root.rootKey))) i.rootKey = root.rootKey;
  }
  private intakeProjectName(i: IntakeRecord): string | undefined {
    if (i.granularity !== 'project') return undefined;
    if (i.rootKey && basename(i.rootKey) === '.git') {
      return resolveProjectName(i.rootKey).projectName;
    }
    const resolved = projectRoot(i.cwd);
    return resolved?.git ? resolved.projectName : undefined;
  }
  private resolveProjectPaths(paths?: readonly string[]) {
    if (!paths?.length) return [];
    const seen = new Set<string>();
    const roots: ResolvedProjectRoot[] = [];
    for (const raw of paths) {
      if (!isAbsolute(raw)) throw new PierError('invalid_root', '请指定可访问的本地绝对目录。');
      let resolved: string;
      try {
        if (!statSync(raw).isDirectory())
          throw new PierError('invalid_root', '请指定可访问的本地绝对目录。');
        resolved = realpathSync(raw);
      } catch (error) {
        if (error instanceof PierError) throw error;
        throw new PierError('invalid_root', '请指定可访问的本地绝对目录。');
      }
      this.host.authorizeDirectory?.(resolved);
      const root = projectRoot(resolved);
      if (!root) throw new PierError('invalid_root', '请指定可访问的本地绝对目录。');
      if (!seen.has(root.rootKey)) {
        seen.add(root.rootKey);
        roots.push(root);
      }
    }
    return roots;
  }
  workspaceIntakes(): IntakeRecord[] {
    return this.store
      .intakes()
      .filter((i) => !i.suggestionDismissedAt || Boolean(i.pendingWakeup?.failed))
      .map((i) => {
        const grouped = Boolean(i.decision && groupedDecisions.has(i.decision));
        const needsProjectName = i.decision === 'suggest_only' && openSuggestion(i);
        const projectName = needsProjectName ? this.intakeProjectName(i) : undefined;
        return {
          ...i,
          ...(grouped && { canUndo: this.store.canUndoIntake(i) }),
          ...(projectName && { projectName }),
        };
      });
  }

  async candidates(requestId: string) {
    const i = this.byRequest(requestId);
    if (
      (!independent(i) && !openSuggestion(i)) ||
      (i.sessionId && this.store.getBinding(i.sessionId))
    )
      stale();
    const resolved = projectRoot(i.cwd);
    if (!i.rootKey && resolved && (resolved.git || this.store.rootKnown(resolved.rootKey))) {
      i.rootKey = resolved.rootKey;
      this.store.saveIntake(i);
    }
    const open = this.store.listDelegations(true);
    const live = new Map((await this.host.listSessions()).sessions.map((s) => [s.id, s]));
    const matchKeys = new Set<string>();
    if (i.rootKey) matchKeys.add(i.rootKey);
    if (openSuggestion(i) && i.suggestion?.projectPaths?.length) {
      for (const path of i.suggestion.projectPaths) {
        const extra = projectRoot(path);
        if (extra) matchKeys.add(extra.rootKey);
      }
    }
    const nonGitParent = resolved && !resolved.git ? resolved.displayPath : undefined;
    const candidates = this.store
      .listMatters()
      .filter((m) => m.status === 'active')
      .map((m) => {
        const roots = this.store.roots(m.id);
        const matched = roots.some((r) => matchKeys.has(r.rootKey));
        const containsRoots =
          !matched &&
          Boolean(nonGitParent) &&
          roots.some((r) => {
            if (isDescendantPath(nonGitParent!, r.displayPath)) return true;
            const repoRoot = basename(r.rootKey) === '.git' ? dirname(r.rootKey) : undefined;
            return Boolean(repoRoot && isDescendantPath(nonGitParent!, repoRoot));
          });
        const active = this.store
          .bindings(m.id)
          .filter((b) => b.workState === 'active' && b.contextMode === 'collaborate');
        return {
          matterId: m.id,
          title: m.title,
          matched,
          ...(containsRoots && { containsRoots: true }),
          roots: roots.map((r) => r.displayPath),
          coordinators: active
            .filter((b) => {
              if (b.role !== 'coordinator') return false;
              const session = live.get(b.sessionId);
              return !session || (!session.device && session.pierMcp !== 'read');
            })
            .map((b) => ({
              sessionId: b.sessionId,
              goal: b.summary ?? '',
            })),
          tasks: open
            .filter(
              (d) => d.matterId === m.id && active.some((b) => b.sessionId === d.childSessionId),
            )
            .map((d) => ({
              sessionId: d.childSessionId,
              goal: d.goal,
              supervisorSessionId: d.supervisorSessionId,
            })),
        };
      })
      .sort(
        (a, b) =>
          Number(b.matched) - Number(a.matched) ||
          Number(Boolean(b.containsRoots)) - Number(Boolean(a.containsRoots)),
      );
    return {
      granularity: i.granularity,
      ...(resolved?.git && resolved.projectName && { projectName: resolved.projectName }),
      ...(resolved?.git && resolved.repoRoot && { projectRoot: resolved.repoRoot }),
      candidates,
    };
  }

  route(requestId: string, input: unknown) {
    return this.decide(this.byRequest(requestId), parse(routeSchema, input), 'route');
  }
  apply(sessionId: string, input: unknown) {
    const choice = parse(routeSchema, input);
    if (
      choice.decision === 'duplicate_in_progress' ||
      choice.decision === 'suggest_only' ||
      choice.decision === 'standalone'
    )
      throw new PierError('invalid_request', '请选择创建、加入或托管。');
    return this.decide(this.bySession(sessionId), choice, 'apply');
  }

  private activeMatter(id: string) {
    const m = this.store.requireMatter(id);
    if (m.status !== 'active') throw new PierError('matter_inactive', '事项已归档。', 409);
    return m;
  }
  private validateTarget(choice: Route) {
    if (choice.decision === 'duplicate_in_progress') {
      const b = this.store.getBinding(choice.duplicateSessionId!);
      if (
        !b ||
        b.workState !== 'active' ||
        b.contextMode !== 'collaborate' ||
        (choice.matterId && choice.matterId !== b.matterId) ||
        (b.role === 'member' && !this.store.forChild(b.sessionId))
      )
        throw new PierError('invalid_duplicate', '重复任务须为活跃的协作会话。', 409);
      return this.activeMatter(b.matterId).id;
    }
    if (choice.decision === 'create_matter' || choice.decision === 'standalone') return;
    if (choice.matterId) this.activeMatter(choice.matterId);
    if (choice.decision === 'delegate_to_coordinator')
      this.store.requireSupervisor(choice.matterId!, choice.targetSupervisorId!);
    return choice.matterId;
  }

  private clearWakeupRetry(wakeupRequestId: string) {
    this.wakeupRecheck.delete(wakeupRequestId);
    const timer = this.wakeupRetries.get(wakeupRequestId);
    if (timer) {
      clearTimeout(timer);
      this.wakeupRetries.delete(wakeupRequestId);
    }
  }

  private clearPendingWakeupOnly(
    intakeRequestId: string,
    wakeupRequestId: string,
    delegationId?: string,
  ) {
    this.clearWakeupRetry(wakeupRequestId);
    this.store.transaction(() => {
      const fresh = this.store.intake(intakeRequestId);
      if (fresh?.pendingWakeup?.requestId === wakeupRequestId) {
        delete fresh.pendingWakeup;
        this.store.saveIntake(fresh);
      }
      if (delegationId) {
        const prev = this.store
          .inputs(delegationId)
          .find((entry) => entry.requestId === wakeupRequestId);
        if (prev && prev.state === 'dispatching') {
          this.store.putInput(delegationId, { ...prev, state: 'failed' });
        }
      }
    });
  }

  private acknowledgeWakeup(
    intakeRequestId: string,
    wakeup: PendingIntakeWakeup,
    receipt: Receipt,
  ) {
    this.clearWakeupRetry(wakeup.requestId);
    let escalated: Delegation | undefined;
    this.store.transaction(() => {
      const fresh = this.store.intake(intakeRequestId);
      const matched = fresh?.pendingWakeup?.requestId === wakeup.requestId;
      if (matched && fresh) {
        delete fresh.pendingWakeup;
        this.store.saveIntake(fresh);
      }
      if (wakeup.delegationId) {
        const d = this.store.getDelegation(wakeup.delegationId);
        if (d && d.status !== 'completed' && d.status !== 'cancelled') {
          const prev = this.store
            .inputs(d.id)
            .find((entry) => entry.requestId === wakeup.requestId);
          if (!prev || prev.state === 'dispatching' || prev.state === 'failed') {
            const prevEscalationRev = d.escalation?.escalationRevision;
            this.store.putInput(d.id, {
              requestId: wakeup.requestId,
              state: 'delivered',
              turnId: receipt.turnId,
              queuedId: receipt.queuedId,
              clientMessageId: receipt.clientMessageId,
              delivery: 'start',
            });
            d.inputRev++;
            if (receipt.turnStatus === 'failed') {
              intervene(d, '自动唤醒子会话执行失败。');
              if (d.escalation?.escalationRevision !== prevEscalationRev) escalated = d;
            }
            this.store.save(d);
          }
        }
      }
      if (wakeup.mode === 'apply' && matched && fresh?.sessionId && fresh.targetMatterId) {
        const binding = this.store.getBinding(fresh.sessionId);
        if (binding && binding.matterId === fresh.targetMatterId && !binding.introducedRequestId) {
          this.store.markIntroduced(binding, wakeup.requestId);
        }
      }
    });
    if (escalated) {
      this.host.notifyWorkspaceChange();
      emitDelegation(this.host, escalated, { type: 'delegation.escalated' });
    }
  }

  private failPendingWakeup(
    intakeRequestId: string,
    wakeup: PendingIntakeWakeup,
    reason: string,
    deliveryUnknown: boolean,
  ) {
    this.clearWakeupRetry(wakeup.requestId);
    let changed = false;
    let escalated: Delegation | undefined;
    this.store.transaction(() => {
      const fresh = this.store.intake(intakeRequestId);
      if (fresh?.pendingWakeup?.requestId === wakeup.requestId) {
        if (wakeup.delegationId) {
          delete fresh.pendingWakeup;
        } else {
          fresh.pendingWakeup = {
            ...fresh.pendingWakeup,
            failed: { reason, deliveryUnknown },
          };
          changed = true;
        }
        this.store.saveIntake(fresh);
      }
      if (wakeup.delegationId) {
        const d = this.store.getDelegation(wakeup.delegationId);
        if (d && d.status !== 'completed' && d.status !== 'cancelled') {
          const prevEscalationRev = d.escalation?.escalationRevision;
          const prev = this.store
            .inputs(d.id)
            .find((entry) => entry.requestId === wakeup.requestId);
          if (prev && prev.state === 'dispatching') {
            this.store.putInput(d.id, {
              ...prev,
              state: deliveryUnknown ? 'unknown' : 'failed',
            });
          }
          intervene(d, reason);
          if (d.escalation?.escalationRevision !== prevEscalationRev) escalated = d;
          this.store.save(d);
          changed = true;
        }
      }
    });
    if (changed) this.host.notifyWorkspaceChange();
    if (escalated) emitDelegation(this.host, escalated, { type: 'delegation.escalated' });
  }

  private buildWakeupMessage(
    record: IntakeRecord,
    wakeup: PendingIntakeWakeup,
  ): string | undefined {
    const sessionId = record.sessionId;
    if (!sessionId) return;
    if (wakeup.mode === 'apply') {
      const binding = this.store.getBinding(sessionId);
      if (!binding || binding.contextMode !== 'collaborate' || binding.workState !== 'active')
        return;
      const matter = this.store.requireMatter(binding.matterId);
      if (matter.status !== 'active') return;
      const d = this.store.forChild(sessionId);
      const kind = record.decision === 'delegate_to_coordinator' ? 'delegated' : 'coordinator';
      const summary =
        record.decision === 'create_matter'
          ? `用户已确认归组：新建事项「${matter.title}」并由当前会话担任主控。请继续处理上一轮任务。`
          : record.decision === 'delegate_to_coordinator'
            ? `用户已确认归组：当前会话已加入事项「${matter.title}」并由主控托管执行。请按目标继续处理上一轮任务。`
            : `用户已确认归组：当前会话作为主控加入事项「${matter.title}」。请先用 matter_context 核对事项上下文，然后继续处理上一轮任务。`;
      return collaborationPrompt(wrapWakeupMessage(kind, summary), {
        ...binding,
        supervisorSessionId: d?.supervisorSessionId,
        goal: d?.goal,
      });
    }
    if (wakeup.previousDecision === 'duplicate_in_progress') {
      return wrapWakeupMessage(
        'continue',
        '用户已确认忽略重复提醒，选择仍在当前会话继续。请直接继续处理上一轮任务，无需再次调用归组工具。',
      );
    }
    return wrapWakeupMessage(
      'dismiss',
      '用户已确认不归组，按独立会话继续。请直接继续处理上一轮任务，无需再次调用归组工具。',
    );
  }

  private async flushPendingWakeup(intakeRequestId: string, attempt = 0) {
    if (this.stopped) return;
    const start = this.store.intake(intakeRequestId);
    const wakeup = start?.pendingWakeup;
    const sessionId = start?.sessionId;
    if (!start || !wakeup || wakeup.failed || !sessionId) return;
    if (start.undoneAt || start.lockedStandalone || start.manualOverride) {
      this.clearPendingWakeupOnly(intakeRequestId, wakeup.requestId, wakeup.delegationId);
      return;
    }
    if (this.humanSending.get(sessionId)?.size) return;
    if (this.waking.has(wakeup.requestId)) {
      this.wakeupRecheck.add(wakeup.requestId);
      return;
    }
    if (this.wakeupRetries.has(wakeup.requestId)) return;
    this.wakeupRecheck.delete(wakeup.requestId);
    this.waking.add(wakeup.requestId);
    const current = () => {
      if (this.stopped) return;
      const i = this.store.intake(intakeRequestId);
      if (
        !i ||
        i.undoneAt ||
        i.lockedStandalone ||
        i.manualOverride ||
        i.pendingWakeup?.requestId !== wakeup.requestId ||
        i.pendingWakeup.failed
      )
        return;
      return i;
    };
    try {
      await this.tryFlushPendingWakeup(intakeRequestId, wakeup, sessionId, attempt, current);
    } finally {
      this.waking.delete(wakeup.requestId);
    }
    if (
      this.wakeupRecheck.delete(wakeup.requestId) &&
      !this.stopped &&
      !this.wakeupRetries.has(wakeup.requestId) &&
      current()
    ) {
      await this.flushPendingWakeup(intakeRequestId, 0);
    }
  }

  private async tryFlushPendingWakeup(
    intakeRequestId: string,
    wakeup: PendingIntakeWakeup,
    sessionId: string,
    attempt: number,
    current: () => IntakeRecord | undefined,
  ) {
    try {
      const detail = await this.host.readSession(sessionId, 1);
      const fresh = current();
      if (!fresh) return;
      if (this.humanSending.get(sessionId)?.size) return;
      const state = detail.session.activity.state;
      const lastTurnStatus = detail.turns?.at(-1)?.status;
      if (
        detail.session.device?.online === false ||
        state === 'failed' ||
        state === 'interrupted' ||
        state === 'unknown' ||
        lastTurnStatus === 'failed' ||
        lastTurnStatus === 'interrupted'
      ) {
        this.failPendingWakeup(
          intakeRequestId,
          wakeup,
          wakeupFailureReason(Boolean(wakeup.delegationId), 'unavailable'),
          false,
        );
        return;
      }
      if (!idle(detail)) return;
      if (wakeup.delegationId) {
        const d = this.store.getDelegation(wakeup.delegationId);
        if (!d || !['active', 'waiting-approval'].includes(d.status)) {
          this.clearPendingWakeupOnly(intakeRequestId, wakeup.requestId, wakeup.delegationId);
          return;
        }
        const wakeupInput = this.store
          .inputs(d.id)
          .find((entry) => entry.requestId === wakeup.requestId);
        const latestId = lastResult(detail)?.id;
        let updated = false;
        if (d.status === 'waiting-approval') {
          d.status = 'active';
          updated = true;
        }
        if (
          latestId &&
          wakeupInput?.state === 'dispatching' &&
          d.reviewRev === 0 &&
          (d.reviewedResultTurnId !== latestId || d.reviewedResultRev < d.inputRev)
        ) {
          d.resultTurnId = latestId;
          d.reviewedResultTurnId = latestId;
          d.resultRev = d.inputRev;
          d.reviewedResultRev = d.inputRev;
          updated = true;
        }
        if (updated) this.store.save(d);
      }
      const text = this.buildWakeupMessage(fresh, wakeup);
      if (!text) {
        this.clearPendingWakeupOnly(intakeRequestId, wakeup.requestId, wakeup.delegationId);
        return;
      }
      const receipt = await this.host.sendSystemMessage(sessionId, text, wakeup.requestId);
      this.acknowledgeWakeup(intakeRequestId, wakeup, receipt);
      if (wakeup.delegationId && !this.stopped) {
        await this.onDelegationUpdated?.(wakeup.delegationId);
      }
    } catch (error) {
      const fresh = current();
      if (!fresh) return;
      if (error instanceof PierError && error.code === 'send_in_progress' && attempt < 5) {
        const timer = setTimeout(
          () => {
            this.wakeupRetries.delete(wakeup.requestId);
            if (!this.stopped && current())
              void this.flushPendingWakeup(intakeRequestId, attempt + 1);
          },
          250 * 2 ** attempt,
        );
        timer.unref();
        this.wakeupRetries.set(wakeup.requestId, timer);
      } else {
        const deliveryUnknown = error instanceof PierError && error.code === 'delivery_unknown';
        this.failPendingWakeup(
          intakeRequestId,
          wakeup,
          wakeupFailureReason(
            Boolean(wakeup.delegationId),
            deliveryUnknown ? 'delivery_unknown' : 'send_failed',
          ),
          deliveryUnknown,
        );
        this.host.log('warn', 'Cannot wake up session after intake confirmation', {
          requestId: intakeRequestId,
          wakeupRequestId: wakeup.requestId,
          sessionId,
          code: error instanceof PierError ? error.code : 'wakeup_failed',
        });
      }
    }
  }

  private async decide(
    initial: IntakeRecord,
    choice: Route,
    action: 'route' | 'pending' | 'apply',
  ) {
    const { decision } = choice;
    const rawProjectPaths =
      decision === 'standalone' || decision === 'duplicate_in_progress'
        ? undefined
        : choice.projectPaths !== undefined
          ? choice.projectPaths
          : action === 'apply' || openSuggestion(initial)
            ? initial.suggestion?.projectPaths
            : undefined;
    const extraRoots = this.resolveProjectPaths(rawProjectPaths);
    let baselineTurnId: string | undefined;
    if (
      action === 'apply' &&
      decision === 'delegate_to_coordinator' &&
      initial.suggestion?.initiatedBy === 'agent' &&
      initial.sessionId
    ) {
      try {
        const detail = await this.host.readSession(initial.sessionId, 1);
        baselineTurnId = lastResult(detail)?.id ?? detail.turns?.at(-1)?.id;
      } catch {
        // Best effort: flushPendingWakeup also records the baseline turn before sending.
      }
    }
    let queuedReplyObserved = false;
    if (
      action === 'route' &&
      decision !== 'suggest_only' &&
      decision !== 'duplicate_in_progress' &&
      openSuggestion(initial) &&
      initial.suggestion?.initiatedBy === 'agent' &&
      initial.inputRev <= (initial.suggestion.suggestedInputRev ?? 0) &&
      initial.suggestion.queuedClientMessageIds?.length &&
      initial.sessionId
    ) {
      const detail = await this.host.readSession(initial.sessionId, historyLimits.maxTurns);
      const pendingIds = new Set(initial.suggestion.queuedClientMessageIds);
      queuedReplyObserved = detail.messages.some(
        (m) =>
          m.role === 'user' &&
          !m.provisional &&
          Boolean(m.sourceMessageId && pendingIds.has(m.sourceMessageId)),
      );
    }
    const target =
      decision === 'delegate_to_coordinator'
        ? choice.targetSupervisorId
        : decision === 'duplicate_in_progress'
          ? choice.duplicateSessionId
          : undefined;
    if (target) {
      this.validateTarget(choice);
      const { session } = await this.host.readSessionConfiguration(target);
      if (
        session.id !== target ||
        session.device?.online === false ||
        session.visibility === 'hidden' ||
        ['failed', 'interrupted', 'unknown'].includes(session.activity.state) ||
        (decision === 'delegate_to_coordinator' &&
          (session.pierMcp === 'read' || Boolean(session.device)))
      )
        throw new PierError('invalid_target', '目标会话不可用。', 409);
    }
    let delegation: Delegation | undefined;
    const result = this.store.transaction(() => {
      const i = this.byRequest(initial.requestId);
      if (
        i.inputRev !== initial.inputRev ||
        i.undoneAt ||
        i.lockedStandalone ||
        i.manualOverride ||
        (i.sessionId && this.store.getBinding(i.sessionId))
      )
        stale();
      let resolvingSuggestion = false;
      if (action === 'apply') {
        if (i.decision !== 'suggest_only' || !i.suggestionShownAt || i.suggestionDismissedAt)
          stale();
      } else if (action === 'pending') {
        if (i.decision || !i.pending || i.inputRev > 0) stale();
      } else {
        const canResolveByChat =
          i.suggestion?.initiatedBy !== 'agent' ||
          i.inputRev > (i.suggestion.suggestedInputRev ?? 0) ||
          (queuedReplyObserved && Boolean(i.suggestion.queuedClientMessageIds?.length));
        resolvingSuggestion =
          openSuggestion(i) &&
          canResolveByChat &&
          decision !== 'suggest_only' &&
          decision !== 'duplicate_in_progress';
        if (i.pending || (i.decision && !resolvingSuggestion)) stale();
      }
      const matterId = this.validateTarget(choice);
      if (!i.sessionId) {
        i.pending = choice;
        return this.store.saveIntake(i);
      }
      const shownMatterIds = new Set(
        [i.suggestion?.matterId, ...(i.suggestion?.matterIds ?? [])].filter((id): id is string =>
          Boolean(id),
        ),
      );
      const shouldWakeup = action === 'apply' && i.suggestion?.initiatedBy === 'agent';
      delete i.pending;
      this.resolveRoot(i);
      i.decision = decision;
      if (decision === 'suggest_only') {
        const { title, goal, reason, targetSupervisorId } = choice;
        const explicitIds = choice.matterIds ?? (matterId ? [matterId] : []);
        const matchedIds =
          i.granularity === 'project'
            ? this.projectMatchIds(i, extraRoots)
            : choice.matterIds === undefined && !matterId
              ? this.matches(i, extraRoots)
              : [];
        const matterIds = [...new Set([...explicitIds, ...matchedIds])];
        for (const id of matterIds) this.activeMatter(id);
        if (targetSupervisorId)
          this.store.requireSupervisor(matterId ?? matterIds[0], targetSupervisorId);
        i.suggestion = {
          matterId: matterId ?? matterIds[0],
          matterIds,
          title,
          goal,
          reason,
          targetSupervisorId,
          ...(extraRoots.length && { projectPaths: extraRoots.map((r) => r.displayPath) }),
          initiatedBy: 'agent',
          suggestedInputRev: i.inputRev,
        };
        i.suggestionShownAt = new Date().toISOString();
      } else if (decision === 'duplicate_in_progress') {
        i.duplicateSessionId = choice.duplicateSessionId;
        i.targetMatterId = matterId;
        i.suggestion = {
          matterId,
          ...(choice.reason && { reason: choice.reason }),
          initiatedBy: 'agent',
          suggestedInputRev: i.inputRev,
        };
        i.suggestionShownAt = new Date().toISOString();
      } else if (decision === 'standalone') {
        delete i.suggestion;
        delete i.duplicateSessionId;
        delete i.targetMatterId;
        delete i.targetSupervisorId;
        delete i.pendingWakeup;
        i.suggestionDismissedAt ??= new Date().toISOString();
      } else {
        delete i.suggestion;
        delete i.duplicateSessionId;
        delegation = this.bind(
          i,
          i.sessionId,
          choice,
          extraRoots,
          action,
          resolvingSuggestion,
          shownMatterIds,
          shouldWakeup ? baselineTurnId : undefined,
        );
        if (shouldWakeup) {
          const wakeupRequestId = randomUUID();
          i.pendingWakeup = {
            requestId: wakeupRequestId,
            mode: 'apply',
            inputRev: i.inputRev,
            ...(delegation && { delegationId: delegation.id }),
          };
          if (delegation) {
            this.store.putInput(delegation.id, {
              requestId: wakeupRequestId,
              state: 'dispatching',
              delivery: 'start',
            });
          }
        }
      }
      return this.store.saveIntake(i);
    });
    if (delegation) emitDelegation(this.host, delegation, { type: 'delegation.dispatched' });
    if (result.pendingWakeup) await this.flushPendingWakeup(result.requestId);
    return result;
  }

  private bind(
    i: IntakeRecord,
    sessionId: string,
    choice: Route,
    extraRoots: readonly ResolvedProjectRoot[],
    action: 'route' | 'pending' | 'apply',
    resolvingSuggestion: boolean,
    shownMatterIds: ReadonlySet<string>,
    baselineTurnId?: string,
  ) {
    let matterId = choice.decision === 'create_matter' ? undefined : choice.matterId;
    if (choice.decision === 'create_matter') {
      // BEGIN IMMEDIATE covers both the lookup and the insert, including across daemon processes.
      if (i.granularity === 'project') {
        const ownMatches = i.rootKey ? this.store.mattersForRoot(i.rootKey) : [];
        const extraMatches = new Map<string, Matter>();
        for (const root of extraRoots) {
          for (const m of this.store.mattersForRoot(root.rootKey)) extraMatches.set(m.id, m);
        }
        const allMatches = new Map<string, Matter>(extraMatches);
        for (const m of ownMatches) allMatches.set(m.id, m);
        const explicitSeparate =
          (action === 'apply' || resolvingSuggestion) &&
          allMatches.size > 0 &&
          [...allMatches.keys()].every((id) => shownMatterIds.has(id));
        if (!explicitSeparate) {
          if (allMatches.size > 1) {
            throw new PierError(
              'project_root_conflict',
              '所选目录分别关联了多个活跃事项，请先确认要归入的事项或拆分目录。',
              409,
            );
          }
          if (allMatches.size === 1) {
            const [existing] = allMatches.values();
            if (action === 'apply' || resolvingSuggestion) stale();
            matterId = existing.id;
            i.decision = 'join_as_coordinator';
          }
        }
      }
      if (!matterId) {
        matterId = this.store.createMatter({ title: choice.title! }).id;
        i.createdMatterId = matterId;
        i.createdTitle = choice.title;
      }
    }
    if (!matterId) stale();
    i.targetMatterId = matterId;
    const canAttachRoot = (rootKey: string) =>
      i.granularity !== 'project' ||
      this.store.mattersForRoot(rootKey).every((m) => m.id === matterId);
    if (i.rootKey && canAttachRoot(i.rootKey))
      this.store.addRoot(matterId, i.rootKey, i.cwd, i.requestId);
    for (const root of extraRoots) {
      if (canAttachRoot(root.rootKey))
        this.store.addRoot(matterId, root.rootKey, root.displayPath, i.requestId);
    }
    const delegated = choice.decision === 'delegate_to_coordinator';
    this.store.assign(
      sessionId,
      {
        matterId,
        role: delegated ? 'member' : 'coordinator',
        contextMode: 'collaborate',
      },
      undefined,
      'intake',
    );
    const summary = choice.goal ?? choice.title;
    if (summary)
      this.store.note(
        sessionId,
        { summary: summary.slice(0, 500), indexedBy: 'intake' },
        new Date().toISOString(),
      );
    if (delegated) {
      i.targetSupervisorId = choice.targetSupervisorId;
      const d = this.store.createDelegation(
        {
          matterId,
          supervisorSessionId: choice.targetSupervisorId!,
          childSessionId: sessionId,
          goal: choice.goal!,
          acceptanceCriteria: choice.acceptanceCriteria,
        },
        { cwd: i.cwd },
      );
      if (baselineTurnId) {
        d.resultTurnId = baselineTurnId;
        d.reviewedResultTurnId = baselineTurnId;
        d.resultRev = d.inputRev;
        d.reviewedResultRev = d.inputRev;
        this.store.save(d);
      }
      i.createdDelegationId = d.id;
      return d;
    }
  }

  async dismiss(sessionId: string) {
    const result = this.store.transaction(() => {
      const i = this.bySession(sessionId);
      if (
        !i.decision ||
        !dismissibleDecisions.has(i.decision) ||
        i.undoneAt ||
        i.lockedStandalone ||
        i.manualOverride
      )
        stale();
      const previousDecision = i.decision;
      const alreadyDismissed = Boolean(i.suggestionDismissedAt);
      const shouldWakeup =
        !alreadyDismissed &&
        (previousDecision === 'suggest_only' || previousDecision === 'duplicate_in_progress') &&
        i.suggestion?.initiatedBy === 'agent';
      if (i.pendingWakeup?.failed) {
        delete i.pendingWakeup;
      }
      if (shouldWakeup) {
        i.pendingWakeup = {
          requestId: randomUUID(),
          mode: 'dismiss',
          inputRev: i.inputRev,
          previousDecision,
        };
      }
      i.suggestionDismissedAt ??= new Date().toISOString();
      return this.store.saveIntake(i);
    });
    if (result.pendingWakeup && !result.pendingWakeup.failed) {
      await this.flushPendingWakeup(result.requestId);
    }
    return result;
  }
  undo(sessionId: string) {
    return this.store.transaction(() => {
      const i = this.store.sessionIntake(sessionId);
      if (!i) {
        if (!this.store.interruptIntake(sessionId, 'undo'))
          throw new PierError('intake_not_found', '会话未启用自动归组。', 404);
        return;
      }
      if (i.undoneAt) return i;
      return this.store.undoIntake(i);
    });
  }
  private projectMatchIds(i: IntakeRecord, extraRoots: readonly ResolvedProjectRoot[] = []) {
    const ids = new Set<string>();
    for (const key of [i.rootKey, ...extraRoots.map((r) => r.rootKey)]) {
      if (!key) continue;
      for (const m of this.store.mattersForRoot(key)) ids.add(m.id);
    }
    return [...ids];
  }
  private matches(i: IntakeRecord, extraRoots: readonly ResolvedProjectRoot[] = []) {
    const keys = new Set<string>(
      [i.rootKey, ...extraRoots.map((r) => r.rootKey)].filter((k): k is string => Boolean(k)),
    );
    if (!keys.size) return [];
    return this.store
      .listMatters()
      .filter(
        (m) => m.status === 'active' && this.store.roots(m.id).some((r) => keys.has(r.rootKey)),
      )
      .map((m) => m.id);
  }
  handleEvent(event: PierEvent) {
    const { sessionId, turnId, type } = event;
    if (type === 'turn.failed' || type === 'turn.interrupted') {
      this.writes.delete(sessionId);
      const i = this.store.sessionIntake(sessionId);
      if (i?.pendingWakeup && !i.pendingWakeup.failed) {
        this.failPendingWakeup(
          i.requestId,
          i.pendingWakeup,
          wakeupFailureReason(Boolean(i.pendingWakeup.delegationId), 'unavailable'),
          false,
        );
      }
      return;
    }
    const activity = type === 'session.activity' ? event.activity?.state : undefined;
    const write =
      type === 'tool.completed' && (writeTool(event.tool?.name) || writeTool(event.nativeType));
    if (
      !write &&
      type !== 'turn.completed' &&
      activity !== 'idle' &&
      activity !== 'failed' &&
      activity !== 'interrupted'
    )
      return;
    const i = this.store.sessionIntake(sessionId);
    if (
      i?.pendingWakeup &&
      !i.pendingWakeup.failed &&
      (type === 'turn.completed' ||
        activity === 'idle' ||
        activity === 'failed' ||
        activity === 'interrupted')
    ) {
      void this.flushPendingWakeup(i.requestId);
    }
    if (activity === 'failed' || activity === 'interrupted') return;
    if (!i || !independent(i)) {
      this.writes.delete(sessionId);
      return;
    }
    if (write) {
      this.writes.set(sessionId, turnId);
      return;
    }
    const wrote =
      this.writes.has(sessionId) &&
      (!turnId || !this.writes.get(sessionId) || this.writes.get(sessionId) === turnId);
    this.writes.delete(sessionId);
    void this.afterTurn(i, sessionId, turnId, wrote).catch((error) => {
      this.host.log('warn', 'Cannot check intake suggestion', {
        requestId: i.requestId,
        code: error instanceof PierError ? error.code : 'check_failed',
      });
    });
  }

  private async afterTurn(
    start: IntakeRecord,
    sessionId: string,
    turnId: string | undefined,
    wrote: boolean,
  ) {
    if (!wrote) {
      const detail = await this.host.readSession(sessionId, 1);
      if (this.stopped) return;
      const latest = detail.turns?.at(-1);
      if (latest && (latest.status !== 'completed' || (turnId && turnId !== latest.id))) return;
      const last = turnId ?? latest?.id;
      if (
        !detail.messages.some((m) => {
          const tool = m.presentation;
          if (m.provisional || (last && m.turnId && m.turnId !== last)) return false;
          if (!tool) return m.role === 'tool' && writeTool(m.nativeType);
          return (
            tool.kind === 'tool' &&
            tool.status === 'completed' &&
            (tool.changes?.length || writeTool(tool.name) || writeTool(m.nativeType))
          );
        })
      )
        return;
    }
    const changed = this.store.transaction(() => {
      const i = this.byRequest(start.requestId);
      if (i.inputRev !== start.inputRev || !independent(i) || this.store.getBinding(sessionId))
        return;
      this.resolveRoot(i);
      const matterIds = this.matches(i);
      i.decision = 'suggest_only';
      i.suggestion = {
        matterId: matterIds[0],
        matterIds,
        initiatedBy: 'after_turn',
        suggestedInputRev: i.inputRev,
      };
      i.suggestionShownAt = new Date().toISOString();
      return this.store.saveIntake(i);
    });
    if (changed) this.host.notifyWorkspaceChange();
  }
}
