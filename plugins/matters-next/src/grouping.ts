import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { PierError, type PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { parse, routeSchema, type Delegation, type MatterSettings, type Route } from './model.ts';
import type { MattersStore } from './store.ts';
import { emitDelegation } from './events.ts';
import { gitCommonDir } from './worktree.ts';

export interface ProjectRoot {
  matterId: string;
  rootKey: string;
  displayPath: string;
  addedAt: string;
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
  suggestion?: Pick<
    Route,
    'matterId' | 'matterIds' | 'targetSupervisorId' | 'reason' | 'title' | 'goal'
  >;
  suggestionShownAt?: string;
  suggestionDismissedAt?: string;
  undoneAt?: string;
  lockedStandalone: boolean;
  inputRev: number;
  manualOverride: boolean;
  createdAt: string;
  updatedAt: string;
}

function projectRoot(path: string) {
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
    return { displayPath, rootKey: gitCommonDir(displayPath), git: true };
  } catch (error) {
    if (error instanceof PierError && error.code === 'not_a_git_repo')
      return { displayPath, rootKey: displayPath, git: false };
    throw error;
  }
}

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

export class Grouping {
  private readonly store: MattersStore;
  private readonly host: PierPluginServerHost;
  private readonly writes = new Map<string, string | undefined>();
  private stopped = false;
  constructor(store: MattersStore, host: PierPluginServerHost) {
    this.store = store;
    this.host = host;
  }
  close() {
    this.stopped = true;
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
  humanSend(sessionId: string) {
    const i = this.store.sessionIntake(sessionId);
    if (!i) {
      this.store.interruptIntake(sessionId, 'human');
      return;
    }
    if (i.decision || i.manualOverride || i.lockedStandalone) return;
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

  async candidates(requestId: string) {
    const i = this.byRequest(requestId);
    if (!independent(i)) stale();
    if (!i.rootKey) {
      this.resolveRoot(i);
      if (i.rootKey) this.store.saveIntake(i);
    }
    const open = this.store.listDelegations(true);
    const live = new Map((await this.host.listSessions()).sessions.map((s) => [s.id, s]));
    const candidates = this.store
      .listMatters()
      .filter((m) => m.status === 'active')
      .map((m) => {
        const roots = this.store.roots(m.id);
        const active = this.store
          .bindings(m.id)
          .filter((b) => b.workState === 'active' && b.contextMode === 'collaborate');
        return {
          matterId: m.id,
          title: m.title,
          matched: roots.some((r) => r.rootKey === i.rootKey),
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
      .sort((a, b) => Number(b.matched) - Number(a.matched));
    return { granularity: i.granularity, candidates };
  }

  route(requestId: string, input: unknown) {
    return this.decide(this.byRequest(requestId), parse(routeSchema, input), 'route');
  }
  apply(sessionId: string, input: unknown) {
    const choice = parse(routeSchema, input);
    if (choice.decision === 'duplicate_in_progress' || choice.decision === 'suggest_only')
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
    if (choice.decision === 'create_matter') return;
    if (choice.matterId) this.activeMatter(choice.matterId);
    if (choice.decision === 'delegate_to_coordinator')
      this.store.requireSupervisor(choice.matterId!, choice.targetSupervisorId!);
    return choice.matterId;
  }

  private async decide(
    initial: IntakeRecord,
    choice: Route,
    action: 'route' | 'pending' | 'apply',
  ) {
    const { decision } = choice;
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
      if (action === 'apply') {
        if (i.decision !== 'suggest_only' || !i.suggestionShownAt || i.suggestionDismissedAt)
          stale();
      } else {
        if (
          i.decision ||
          !!i.pending !== (action === 'pending') ||
          (i.inputRev > 0 && decision !== 'suggest_only')
        )
          stale();
      }
      const matterId = this.validateTarget(choice);
      if (!i.sessionId) {
        i.pending = choice;
        return this.store.saveIntake(i);
      }
      delete i.pending;
      this.resolveRoot(i);
      i.decision = decision;
      if (decision === 'suggest_only') {
        const { title, goal, reason, targetSupervisorId } = choice;
        const matterIds = choice.matterIds ?? (matterId ? [matterId] : this.matches(i));
        for (const id of matterIds) this.activeMatter(id);
        if (targetSupervisorId)
          this.store.requireSupervisor(matterId ?? matterIds[0], targetSupervisorId);
        i.suggestion = { matterId, matterIds, title, goal, reason, targetSupervisorId };
        i.suggestionShownAt = new Date().toISOString();
      } else if (decision === 'duplicate_in_progress') {
        i.duplicateSessionId = choice.duplicateSessionId;
        i.targetMatterId = matterId;
      } else {
        delegation = this.bind(i, i.sessionId, choice);
      }
      return this.store.saveIntake(i);
    });
    if (delegation) emitDelegation(this.host, delegation, { type: 'delegation.dispatched' });
    return result;
  }

  private bind(i: IntakeRecord, sessionId: string, choice: Route) {
    let matterId = choice.matterId;
    if (choice.decision === 'create_matter') {
      // BEGIN IMMEDIATE covers both the lookup and the insert, including across daemon processes.
      const existing =
        i.granularity === 'project' && i.rootKey && this.store.projectForRoot(i.rootKey);
      if (existing) {
        matterId = existing.id;
        i.decision = 'join_as_coordinator';
      } else {
        matterId = this.store.createMatter({ title: choice.title! }).id;
        i.createdMatterId = matterId;
        i.createdTitle = choice.title;
      }
    }
    if (!matterId) stale();
    i.targetMatterId = matterId;
    if (i.rootKey) this.store.addRoot(matterId, i.rootKey, i.cwd, i.requestId);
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
      i.createdDelegationId = d.id;
      return d;
    }
  }

  dismiss(sessionId: string) {
    const i = this.bySession(sessionId);
    if (!['suggest_only', 'duplicate_in_progress'].includes(i.decision ?? '') || i.undoneAt)
      stale();
    i.suggestionDismissedAt ??= new Date().toISOString();
    return this.store.saveIntake(i);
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
  private matches(i: IntakeRecord) {
    return this.store
      .listMatters()
      .filter(
        (m) => m.status === 'active' && this.store.roots(m.id).some((r) => r.rootKey === i.rootKey),
      )
      .map((m) => m.id);
  }
  handleEvent(event: PierEvent) {
    const { sessionId, turnId, type } = event;
    if (type === 'turn.failed' || type === 'turn.interrupted') {
      this.writes.delete(sessionId);
      return;
    }
    const write =
      type === 'tool.completed' && (writeTool(event.tool?.name) || writeTool(event.nativeType));
    if (
      !write &&
      type !== 'turn.completed' &&
      !(type === 'session.activity' && event.activity?.state === 'idle')
    )
      return;
    const i = this.store.sessionIntake(sessionId);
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
      i.suggestion = { matterId: matterIds[0], matterIds };
      i.suggestionShownAt = new Date().toISOString();
      return this.store.saveIntake(i);
    });
    if (changed) this.host.notifyWorkspaceChange();
  }
}
