import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { opendir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { historyLimits, PierError, type PierEvent, type Detail } from '@ai-pier/core';
import type { HumanSendLifecycleEvent, PierPluginServerHost } from '@ai-pier/core/plugin';
import { blocksReview, eventActivityState, isTerminalActivityState } from './child-round.ts';
import { emitMemoryInjected, memoryPointers, type MemoryCounts } from './events.ts';
import {
  intakeRouteSchema,
  matterLimits,
  type Matter,
  type MatterIntakeRecord,
  type MatterIntakeCandidates,
  type MatterIntakeResult,
  type MatterIntakeRouteInput,
} from './model.ts';
import { collaborationPrompt, DEFAULT_ROLE_PROMPTS } from './prompts.ts';
import { stale } from './store-intake.ts';
import type { IntakePlacement, MattersStoreLike } from './store-types.ts';

const git = promisify(execFile);
type Root = { rootKey: string; displayPath: string; repoRoot?: string; projectName: string };

async function projectRoot(host: PierPluginServerHost, path: string): Promise<Root> {
  const invalid = new PierError('invalid_root', '请指定可访问的本机绝对目录。', 400);
  if (!isAbsolute(path)) throw invalid;
  const displayPath = await realpath(path).catch(() => {
    throw invalid;
  });
  host.authorizeDirectory?.(displayPath);
  if (!(await stat(displayPath).catch(() => undefined))?.isDirectory()) throw invalid;
  try {
    const { stdout } = await git(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'],
      {
        cwd: displayPath,
        timeout: 3000,
        maxBuffer: 32768,
        env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
      },
    );
    const [common, top] = stdout.trimEnd().split('\n');
    const rootKey = await realpath(common);
    const repoRoot = basename(rootKey) === '.git' ? dirname(rootKey) : await realpath(top);
    return { displayPath, rootKey, repoRoot, projectName: basename(repoRoot) };
  } catch (error) {
    if (
      !(
        error &&
        typeof error === 'object' &&
        'stderr' in error &&
        String(error.stderr).includes('not a git repository')
      )
    )
      throw new PierError('git_failed', '无法识别本机 Git 仓库。', 409);
    return { displayPath, rootKey: displayPath, projectName: basename(displayPath) };
  }
}

async function childRepos(host: PierPluginServerHost, root: Root) {
  const repos: Root[] = [];
  let entries = 0;
  for await (const entry of await opendir(root.displayPath)) {
    if (++entries > 64 || repos.length >= 12) break;
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const path = join(root.displayPath, entry.name);
    try {
      host.authorizeDirectory?.(path);
      await stat(join(path, '.git'));
      repos.push(await projectRoot(host, path));
    } catch {
      /* Skip inaccessible or non-repository children. */
    }
  }
  return repos;
}

export function needsConfirmation(i?: MatterIntakeRecord) {
  const decision = i?.decision ?? i?.pending?.decision;
  return (
    !!i &&
    !i.manualOverride &&
    !i.undoneAt &&
    !i.lockedStandalone &&
    !i.suggestionDismissedAt &&
    (decision === 'duplicate_in_progress' || decision === 'suggest_only')
  );
}
function observing(i: MatterIntakeRecord) {
  return !i.manualOverride && !i.undoneAt && !i.lockedStandalone && !i.decision && !i.pending;
}
function parseChoice(input: unknown) {
  const result = intakeRouteSchema.safeParse(input);
  if (!result.success) throw new PierError('invalid_request', '归组参数无效。', 400);
  return result.data;
}
function result(i: MatterIntakeRecord): MatterIntakeResult {
  return needsConfirmation(i)
    ? {
        ...i,
        status: 'waiting_user_confirmation',
        instruction: '请立刻停手，不要修改代码或派发子任务，简述原因等待用户点击卡片或回复。',
      }
    : i;
}
function writeTool(name?: string) {
  return (
    !!name &&
    /^(?:修改文件|filechange|apply_?patch|patch|write|edit|multiedit|notebookedit|(?:write|edit|patch|create)_?file|(?:multi_)?replace_file_content|str_replace_editor|replace)$/i.test(
      name,
    )
  );
}
function wroteFiles(detail: Detail, turnId?: string) {
  const last = detail.turns?.at(-1);
  if (last && (last.status !== 'completed' || (turnId && last.id !== turnId))) return false;
  const id = turnId ?? last?.id;
  return detail.messages.some((m) => {
    if (m.provisional || (id && m.turnId && m.turnId !== id)) return false;
    const tool = m.presentation;
    if (!tool) return m.role === 'tool' && writeTool(m.nativeType);
    return (
      tool.kind === 'tool' &&
      tool.status === 'completed' &&
      Boolean(tool.changes?.length || writeTool(tool.name) || writeTool(m.nativeType))
    );
  });
}

function backgroundMemoryHint(matterId: string, hasMcp: boolean, joinedExisting: boolean) {
  const read = hasMcp
    ? `matter_context({ matterId: "${matterId}" })`
    : `pier matter show ${matterId}`;
  const write = hasMcp
    ? `matter_memory_upsert({ matterId: "${matterId}", key: "<key>", title: "...", content: "..." })`
    : `pier matter memory ${matterId} --set <key> --title ... --content ...`;
  return `背景记忆（按需）：仅当升级前已有实质调研/讨论，并形成已确认目标、核实事实、范围或约束时才沉淀；首轮直接开工或尚无明确结论则跳过，不复读 title/goal。先用 ${read} 查上下文，避免与父事项/已有记忆重复，再按需用 ${write} 记录。${
    joinedExisting ? '加入已有事项时，仅增量补充本轮新增的已确认结论，不覆盖已有记忆。' : ''
  }仅记录客观事实与已定结论，不堆聊天流水账；准备派 plan 盲出方案前，勿将主控个人草案或倾向写入共享记忆。`;
}

export class Grouping {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly writes = new Map<string, string | undefined>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly sending = new Map<string, Set<string>>();
  private readonly jobs = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(store: MattersStoreLike, host: PierPluginServerHost) {
    this.store = store;
    this.host = host;
  }

  // Serialize receipt, human input and decision transitions per creation. Database
  // compare-and-set also rejects a stale write from another daemon.
  private async run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.jobs.get(id);
    const job = (async () => {
      if (previous) await previous.catch(() => {});
      if (this.closed) stale();
      return fn();
    })();
    this.jobs.set(id, job);
    try {
      return await job;
    } finally {
      if (this.jobs.get(id) === job) this.jobs.delete(id);
    }
  }
  async close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(this.jobs.values());
  }
  private warn(id: string, err: unknown) {
    this.host.log('warn', 'Matter intake operation failed', {
      requestId: id,
      code: err instanceof PierError ? err.code : 'intake_failed',
    });
  }
  private async byId(id: string) {
    const i = await this.store.getIntake(id);
    if (!i) throw new PierError('intake_not_found', '未找到自动归组记录。', 404);
    return i;
  }
  private async bySession(sessionId: string) {
    const i = await this.store.getSessionIntake(sessionId);
    if (!i) throw new PierError('intake_not_found', '会话未启用自动归组。', 404);
    return i;
  }
  async show(sessionId: string) {
    const i = await this.bySession(sessionId);
    return { ...i, canUndo: await this.store.canUndoIntake(i) };
  }
  async addRoot(matterId: string, path: string) {
    await this.store.requireMatter(matterId);
    const r = await projectRoot(this.host, path);
    return this.store.addProjectRoot(matterId, r.rootKey, r.displayPath);
  }
  private async roots(cwd: string, paths: string[] = [], scan = false) {
    const root = await projectRoot(this.host, cwd);
    const roots = new Map([[root.rootKey, root]]);
    for (const p of paths) {
      const extra = await projectRoot(this.host, p);
      if (!roots.has(extra.rootKey)) roots.set(extra.rootKey, extra);
    }
    if (scan && !root.repoRoot) {
      for (const child of await childRepos(this.host, root)) roots.set(child.rootKey, child);
    }
    return [...roots.values()];
  }
  private async matches(roots: Root[]) {
    const matched = new Map<string, Matter>();
    const candidateParents = new Map<string, { matter: Matter; matchedPaths: Set<string> }>();
    let parentProjectMatter;
    let primaryParentCount = 0;
    for (const [index, root] of roots.entries()) {
      const bindings = await this.store.listRootBindingsByRootKey(root.rootKey);
      const parents = bindings.filter((b) => !b.addedByRequestId && !b.createdByIntake);
      if (index === 0) {
        primaryParentCount = parents.length;
        if (parents.length === 1) parentProjectMatter = parents[0].matter;
      }
      if (index > 0) {
        for (const p of parents) {
          const existing = candidateParents.get(p.matter.id);
          if (existing) {
            existing.matchedPaths.add(root.displayPath);
          } else if (candidateParents.size < 20) {
            candidateParents.set(p.matter.id, {
              matter: p.matter,
              matchedPaths: new Set([root.displayPath]),
            });
          }
        }
      }
      for (const b of bindings) {
        if ((b.addedByRequestId || b.createdByIntake) && matched.size < 20)
          matched.set(b.matter.id, b.matter);
      }
    }
    const candidateParentMatters = [...candidateParents.values()].map(
      ({ matter, matchedPaths }) => ({
        matterId: matter.id,
        title: matter.title,
        summary: matter.summary,
        matchedPaths: [...matchedPaths],
      }),
    );
    return {
      parentProjectMatter,
      primaryParentCount,
      candidateParentMatters,
      matched: [...matched.values()],
    };
  }
  async candidates(intakeId: string): Promise<MatterIntakeCandidates> {
    const i = await this.byId(intakeId);
    if (
      (!observing(i) && !needsConfirmation(i)) ||
      (i.sessionId && (await this.store.getBinding(i.sessionId)))
    )
      stale();
    const roots = await this.roots(i.cwd, i.suggestion?.projectPaths, true);
    const { rootKey, repoRoot, projectName } = roots[0];
    const { parentProjectMatter, candidateParentMatters, matched } = await this.matches(roots);
    const matchingMatters: MatterIntakeCandidates['matchingMatters'] = [];
    const rosters = [];
    const ids = new Set<string>();
    for (const m of matched) {
      const members = await this.store.listIntakeMembers(m.id);
      rosters.push({ m, members });
      for (const b of members) ids.add(b.sessionId);
    }
    const sessions = ids.size ? (await this.host.listSessions()).sessions : [];
    const live = new Map(sessions.filter((s) => ids.has(s.id)).map((s) => [s.id, s]));
    for (const { m, members } of rosters) {
      const coordinators = [],
        runningSessions = [];
      for (const member of members) {
        const s = live.get(member.sessionId);
        if (s?.visibility === 'hidden' || s?.device?.online === false) continue;
        const entry = { sessionId: member.sessionId, goal: member.summary || s?.title || '' };
        if (member.role === 'coordinator' && coordinators.length < 8) coordinators.push(entry);
        if (
          (s?.activity.state === 'running' || s?.activity.state === 'waiting-approval') &&
          runningSessions.length < 8
        )
          runningSessions.push(entry);
      }
      matchingMatters.push({
        matterId: m.id,
        title: m.title,
        summary: m.summary,
        coordinators,
        runningSessions,
      });
    }
    return {
      intakeId,
      cwd: i.cwd,
      rootKey,
      repoRoot,
      projectName,
      parentProjectMatter,
      ...(candidateParentMatters.length > 0 && { candidateParentMatters }),
      matchingMatters,
    };
  }

  private async active(id: string) {
    const m = await this.store.requireMatter(id);
    if (m.status !== 'active') throw new PierError('matter_inactive', '事项已归档。', 409);
    return m;
  }
  private async duplicate(i: MatterIntakeRecord, choice: MatterIntakeRouteInput) {
    const id = choice.duplicateSessionId;
    const invalid = new PierError('invalid_target', '重复任务必须指向另一个活跃会话。', 409);
    if (!id || id === i.sessionId) throw invalid;
    const { session } = await this.host.readSessionConfiguration(id).catch((error) => {
      if (error instanceof PierError && error.status === 404) throw invalid;
      throw error;
    });
    const binding = await this.store.getBinding(id);
    if (
      session.id !== id ||
      session.device?.online === false ||
      session.visibility === 'hidden' ||
      !['running', 'waiting-approval', 'waiting-input'].includes(session.activity.state) ||
      (binding &&
        (binding.workState !== 'active' ||
          (choice.matterId && binding.matterId !== choice.matterId)))
    )
      throw invalid;
    return choice.matterId ?? binding?.matterId;
  }
  private async humanReplied(i: MatterIntakeRecord) {
    if (i.inputRev > (i.suggestion?.suggestedInputRev ?? 0)) return true;
    const ids = i.suggestion?.queuedClientMessageIds;
    if (!ids?.length || !i.sessionId) return false;
    const detail = await this.host.readSession(i.sessionId, historyLimits.maxTurns);
    return detail.messages.some(
      (m) =>
        m.role === 'user' && !m.provisional && m.sourceMessageId && ids.includes(m.sourceMessageId),
    );
  }
  private async sessionSupportsMcp(
    sessionId?: string,
    session?: { agent?: string; device?: { id?: string } },
  ) {
    if (typeof this.host.creationCapabilities !== 'function') return false;
    let agent = session?.agent;
    const deviceId = session?.device?.id;
    if (!agent && sessionId) {
      const parts = sessionId.split('.');
      if (parts.length >= 3) agent = parts[0];
    }
    if (!agent) return false;
    try {
      return Boolean((await this.host.creationCapabilities(agent, deviceId)).pierMcp);
    } catch {
      return false;
    }
  }
  private async coordinatorPrompt(
    matterId: string,
    hasMcp: boolean,
    baseText = '',
  ): Promise<{ prompt: string; counts: MemoryCounts } | undefined> {
    const matter = await this.store.getMatter(matterId);
    if (!matter || matter.status !== 'active') return undefined;
    const [ancestors, memory, experimental] = await Promise.all([
      this.store.ancestorChain(matter.id),
      this.store.effectiveMemory(matter.id),
      this.store.getExperimentalSettings(),
    ]);
    const { memoryKeys, counts } = memoryPointers(memory);
    const prompt = collaborationPrompt(
      baseText,
      {
        matterId: matter.id,
        matterTitle: matter.title,
        ancestorTitles: ancestors.map((a) => a.title),
        role: 'coordinator',
        memoryKeys,
        hasMcp,
      },
      { experimental },
      false,
    );
    return { prompt, counts };
  }
  async route(intakeId: string, input: unknown, options?: { hasMcp?: boolean }) {
    const choice = parseChoice(input);
    return this.run(intakeId, async () => {
      const i = await this.byId(intakeId);
      if (i.pending || (choice.intakeId && choice.intakeId !== intakeId)) stale();
      if (!observing(i) && (!needsConfirmation(i) || !(await this.humanReplied(i)))) stale();
      return this.decide(i, choice, 'agent', options);
    });
  }
  async apply(sessionId: string, input: unknown) {
    const choice = parseChoice(input);
    if (choice.decision !== 'join_as_coordinator' && choice.decision !== 'create_matter')
      throw new PierError('invalid_request', '请选择创建事项或加入事项担任主控。', 400);
    return this.confirm(sessionId, choice);
  }
  async dismiss(sessionId: string) {
    return this.confirm(sessionId, { decision: 'standalone' });
  }
  private async confirm(sessionId: string, choice: MatterIntakeRouteInput) {
    const { requestId } = await this.bySession(sessionId);
    return this.run(requestId, async () => {
      const i = await this.byId(requestId);
      if (
        !needsConfirmation(i) ||
        !i.suggestionShownAt ||
        (await this.humanReplied(i)) ||
        (choice.intakeId && choice.intakeId !== requestId)
      )
        stale();
      return this.decide(i, choice, 'card');
    });
  }
  async undo(sessionId: string) {
    const i = await this.bySession(sessionId);
    return this.run(i.requestId, async () => {
      const saved = await this.store.undoIntake(i);
      this.host.notifyWorkspaceChange();
      return saved;
    });
  }
  private async decide(
    i: MatterIntakeRecord,
    choice: MatterIntakeRouteInput,
    source: 'agent' | 'card' | 'after_turn' | 'pending',
    options?: { hasMcp?: boolean },
  ) {
    if (i.sessionId && (await this.store.getBinding(i.sessionId))) stale();
    const { decision } = choice;
    const suggested = i.suggestion;
    const title = choice.title ?? suggested?.title;
    const goal = choice.goal ?? suggested?.goal;
    let matterId = choice.matterId;
    if (decision === 'duplicate_in_progress') matterId = await this.duplicate(i, choice);
    if (decision === 'join_as_coordinator') {
      matterId ??= i.targetMatterId;
      if (!matterId) throw new PierError('invalid_request', '加入事项需要 matterId。', 400);
    }
    if (decision === 'create_matter' && !title)
      throw new PierError('invalid_request', '请提供需求名称 title。', 400);
    if (matterId) await this.active(matterId);
    if (decision === 'suggest_only') for (const id of choice.matterIds ?? []) await this.active(id);
    if (!i.sessionId) {
      const pending = await this.store.saveIntake({ ...i, pending: choice });
      if (source === 'agent' && decision === 'join_as_coordinator' && matterId) {
        const intro = await this.coordinatorPrompt(
          matterId,
          Boolean(options?.hasMcp),
          '已登记加入本事项担任主控（会话初始化完成后自动落库），请立即按以下协议与角色要求推进：',
        );
        if (intro) return { ...pending, instruction: intro.prompt };
      }
      if (source === 'agent' && decision === 'create_matter') {
        const exp = await this.store.getExperimentalSettings();
        const rolePrompt =
          (exp.enabled && exp.rolePrompts.coordinator?.trim()) || DEFAULT_ROLE_PROMPTS.coordinator;
        return {
          ...pending,
          instruction: `已登记创建事项「${title}」并由你担任主控（会话初始化完成后自动落库），请立即按以下主控角色要求推进：\n\n${rolePrompt}`,
        };
      }
      return result(pending);
    }
    const now = new Date().toISOString();
    const next: MatterIntakeRecord = {
      ...i,
      decision,
      pending: undefined,
      suggestion: undefined,
      duplicateSessionId: undefined,
      targetMatterId: undefined,
    };
    let placement: IntakePlacement | undefined;
    if (decision === 'standalone') {
      next.lockedStandalone = true;
      next.suggestionDismissedAt = now;
    } else {
      const projectPaths = choice.projectPaths ?? suggested?.projectPaths;
      const roots = await this.roots(i.cwd, projectPaths, decision === 'suggest_only');
      next.rootKey = roots[0].rootKey;
      if (decision === 'suggest_only' || decision === 'duplicate_in_progress') {
        const ids = new Set([...(matterId ? [matterId] : []), ...(choice.matterIds ?? [])]);
        if (decision === 'suggest_only')
          for (const m of (await this.matches(roots)).matched) ids.add(m.id);
        const { decision: _, intakeId: __, ...fields } = choice;
        next.suggestion = {
          ...fields,
          matterId,
          matterIds: [...ids].slice(0, 20),
          projectPaths,
          initiatedBy: source === 'after_turn' ? 'after_turn' : 'agent',
          suggestedInputRev: i.inputRev,
        };
        next.duplicateSessionId = choice.duplicateSessionId;
        next.targetMatterId = matterId;
        next.suggestionShownAt = now;
      } else {
        let parentId = choice.parentId === undefined ? suggested?.parentId : choice.parentId;
        if (decision === 'create_matter') {
          if (parentId === undefined) {
            const matchedRoots = await this.matches(roots);
            parentId = matchedRoots.parentProjectMatter?.id;
            if (
              parentId === undefined &&
              matchedRoots.primaryParentCount === 0 &&
              matchedRoots.candidateParentMatters.length === 1
            ) {
              parentId = matchedRoots.candidateParentMatters[0].matterId;
            }
          }
          if (parentId) {
            await this.active(parentId);
            if ((await this.store.ancestorChain(parentId)).length + 1 >= matterLimits.maxDepth)
              throw new PierError('matter_depth_limit', '事项嵌套层级已达上限。', 400);
          }
          matterId = randomUUID();
          next.createdMatterId = matterId;
          next.createdTitle = title;
          next.createdSummary = (goal ?? '').slice(0, matterLimits.summaryChars);
        }
        next.targetMatterId = matterId;
        placement = {
          parentId,
          roots,
          summary: (goal ?? title ?? '').slice(0, matterLimits.sessionSummaryChars),
        };
      }
    }
    if (source === 'card' && suggested?.initiatedBy === 'agent')
      next.pendingWakeup = {
        requestId: randomUUID(),
        inputRev: i.inputRev,
        mode: decision === 'standalone' ? 'dismiss' : 'apply',
      };
    const saved = await this.store.saveIntake(next, placement);
    if (
      source === 'agent' &&
      !saved.pendingWakeup &&
      (decision === 'create_matter' || decision === 'join_as_coordinator') &&
      matterId
    ) {
      const hasMcp = Boolean(options?.hasMcp) || (await this.sessionSupportsMcp(i.sessionId));
      const intro = await this.coordinatorPrompt(
        matterId,
        hasMcp,
        '你已升级为本事项主控，请立即按以下协议与角色要求推进（先查询事项上下文，再按分工原则统筹派发与验收）：\n\n' +
          backgroundMemoryHint(matterId, hasMcp, decision === 'join_as_coordinator'),
      );
      if (intro) {
        const targetSig = `${matterId}:coordinator`;
        const prevIntro = await this.store.getIntroductionState(i.sessionId);
        await this.store.markSessionIntroduced(i.sessionId, targetSig, i.requestId);
        if (prevIntro.signature !== targetSig && typeof this.host.emitPluginEvent === 'function') {
          emitMemoryInjected(this.host, i.sessionId, matterId, 'coordinator', intro.counts);
        }
        this.host.notifyWorkspaceChange();
        return { ...saved, instruction: intro.prompt };
      }
    }
    this.host.notifyWorkspaceChange();
    return result(saved.pendingWakeup ? await this.flush(saved) : saved);
  }

  async created(requestId: string, sessionId: string) {
    await this.run(requestId, async () => {
      let i = await this.store.getIntake(requestId);
      if (!i || i.manualOverride || i.undoneAt || i.lockedStandalone) return;
      if (i.sessionId && i.sessionId !== sessionId) stale();
      if (!i.sessionId) i = await this.store.saveIntake({ ...i, sessionId });
      if (await this.store.getBinding(sessionId)) {
        if (i.pending || !i.decision) await this.store.markIntakeManualOverride(sessionId);
        return;
      }
      if (i.pending) {
        const exp = await this.store.getExperimentalSettings();
        if (!exp.enabled || !exp.autoGroupEnabled) return;
        try {
          await this.decide(i, i.pending, 'pending');
        } catch (error) {
          if (!(error instanceof PierError) || error.status >= 500) throw error;
          // A target can disappear between the first tool call and the native receipt.
          this.warn(requestId, error);
          await this.store.saveIntake({ ...i, pending: undefined });
        }
      }
    });
  }

  async recover() {
    for (const i of await this.store.listPendingIntakes()) {
      try {
        const op = i.sessionId ? undefined : await this.host.readOperation(i.requestId);
        const id = i.sessionId ?? (op?.state === 'completed' ? op.receipt?.sessionId : undefined);
        if (id) await this.created(i.requestId, id);
        else if (op?.state === 'failed' && op.error?.code !== 'delivery_unknown')
          await this.store.saveIntake({ ...i, pending: undefined, lockedStandalone: true });
        else if (
          !op &&
          !i.sessionId &&
          !i.pending &&
          !i.decision &&
          Date.now() - Date.parse(i.createdAt) >= 24 * 60 * 60_000
        )
          await this.store.removeEmptyIntake(i.requestId, i.updatedAt);
      } catch (err) {
        this.warn(i.requestId, err);
      }
    }
    for (const i of await this.store.listPendingWakeupIntakes()) {
      try {
        await this.run(i.requestId, async () => {
          const current = await this.byId(i.requestId);
          const wake = current.pendingWakeup;
          if (!wake || wake.failed) return;
          const op = await this.host.readOperation(wake.requestId);
          if (op?.state === 'completed') {
            if (wake.mode === 'apply' && current.sessionId && current.targetMatterId) {
              await this.store.markSessionIntroduced(
                current.sessionId,
                `${current.targetMatterId}:coordinator`,
                wake.requestId,
              );
            }
            await this.finishWake(current);
          } else if (op || wake.sending) await this.finishWake(current, op?.state !== 'failed');
          else await this.flush(current);
        });
      } catch (err) {
        this.warn(i.requestId, err);
      }
    }
  }
  private async finishWake(i: MatterIntakeRecord, unknown?: boolean) {
    const pendingWakeup =
      unknown === undefined
        ? undefined
        : {
            ...i.pendingWakeup!,
            failed: {
              deliveryUnknown: unknown,
              reason: unknown
                ? '无法确认自动唤醒是否送达，请核对会话。'
                : '未能自动唤醒，请手动继续。',
            },
          };
    const saved = await this.store.saveIntake({ ...i, pendingWakeup });
    this.host.notifyWorkspaceChange();
    return saved;
  }
  private async flush(i: MatterIntakeRecord) {
    const wake = i.pendingWakeup;
    const { sessionId, requestId } = i;
    if (
      !wake ||
      wake.failed ||
      wake.sending ||
      !sessionId ||
      i.manualOverride ||
      i.undoneAt ||
      this.closed
    )
      return i;
    clearTimeout(this.timers.get(requestId));
    this.timers.delete(requestId);
    if (wake.inputRev !== i.inputRev) return this.finishWake(i);
    const current = await this.host.readSessionConfiguration(sessionId).catch((error) => {
      this.warn(wake.requestId, error);
    });
    if (!current) return this.finishWake(i, false);
    const { session } = current;
    if (session.id !== sessionId) return this.finishWake(i, false);
    if (
      blocksReview(session.activity) ||
      session.activity.state === 'waiting-input' ||
      this.sending.has(sessionId)
    ) {
      if (!this.closed)
        this.timers.set(
          requestId,
          setTimeout(() => {
            this.timers.delete(requestId);
            void this.run(requestId, async () => this.flush(await this.byId(requestId))).catch(
              (err) => this.warn(requestId, err),
            );
          }, 5000).unref(),
        );
      return i;
    }
    if (
      session.activity.state !== 'idle' ||
      session.visibility === 'hidden' ||
      session.device?.online === false
    )
      return this.finishWake(i, false);
    if (wake.mode === 'apply') {
      const b = await this.store.getBinding(sessionId);
      if (b?.role !== 'coordinator' || b.matterId !== i.targetMatterId || b.workState !== 'active')
        return this.finishWake(i);
    }
    if (this.closed || this.sending.has(sessionId)) return i;
    const claimed = await this.store.saveIntake({
      ...i,
      pendingWakeup: { ...wake, sending: true },
    });
    const hasMcp = wake.mode === 'apply' && (await this.sessionSupportsMcp(sessionId, session));
    const baseText =
      wake.mode === 'apply'
        ? `用户已确认，你是事项 ${i.targetMatterId} 的主控。请先查询事项上下文，继续完成上一轮任务。\n\n` +
          backgroundMemoryHint(i.targetMatterId!, hasMcp, i.decision === 'join_as_coordinator')
        : '用户已确认在这里独立继续，请继续完成上一轮任务，无需再次归组。';
    let body = baseText;
    let intro: { prompt: string; counts: MemoryCounts } | undefined;
    if (wake.mode === 'apply' && i.targetMatterId) {
      intro = await this.coordinatorPrompt(i.targetMatterId, hasMcp, baseText);
      if (intro) body = intro.prompt;
    }
    const safeBody = body.replace(
      /<\/?pier-intake-wakeup\b[^>]*>/gi,
      (tag) => '&lt;' + tag.slice(1),
    );
    try {
      await this.host.sendSystemMessage(
        sessionId,
        `<pier-intake-wakeup kind="${wake.mode === 'apply' ? 'coordinator' : 'dismiss'}">\n${safeBody}\n</pier-intake-wakeup>`,
        wake.requestId,
      );
    } catch (error) {
      this.warn(wake.requestId, error);
      return this.finishWake(
        claimed,
        !(error instanceof PierError) || error.code === 'delivery_unknown',
      );
    }
    if (wake.mode === 'apply' && i.targetMatterId && intro) {
      const targetSig = `${i.targetMatterId}:coordinator`;
      const prevIntro = await this.store.getIntroductionState(sessionId);
      await this.store.markSessionIntroduced(sessionId, targetSig, wake.requestId);
      if (prevIntro.signature !== targetSig && typeof this.host.emitPluginEvent === 'function') {
        emitMemoryInjected(this.host, sessionId, i.targetMatterId, 'coordinator', intro.counts);
      }
    }
    return this.finishWake(claimed);
  }
  async handleHumanSend(event: HumanSendLifecycleEvent) {
    const { sessionId, requestId, phase } = event;
    if (phase === 'dispatching') {
      this.writes.delete(sessionId);
      const inFlight = this.sending.get(sessionId) ?? new Set<string>();
      inFlight.add(requestId);
      this.sending.set(sessionId, inFlight);
      return;
    }
    try {
      const record = await this.store.getSessionIntake(sessionId);
      if (!record) return;
      await this.run(record.requestId, async () => {
        const i = await this.byId(record.requestId);
        if (i.manualOverride || i.undoneAt) return;
        if (event.phase === 'failed') {
          if (i.pendingWakeup && (event.deliveryUnknown || event.code === 'delivery_unknown'))
            await this.finishWake(i, true);
          return;
        }
        if (
          needsConfirmation(i) &&
          i.suggestion &&
          (event.delivery === 'queue' || event.receipt.queuedId)
        ) {
          const ids = new Set(i.suggestion.queuedClientMessageIds);
          ids.add(event.receipt.clientMessageId ?? requestId);
          i.suggestion.queuedClientMessageIds = [...ids].slice(-64);
        } else {
          if (i.lockedStandalone && !i.pendingWakeup) return;
          i.inputRev++;
          i.pendingWakeup = undefined;
          if (i.decision && !needsConfirmation(i))
            i.suggestionDismissedAt = new Date().toISOString();
        }
        await this.store.saveIntake(i);
        this.host.notifyWorkspaceChange();
      });
    } catch (error) {
      this.warn(requestId, error);
    } finally {
      const set = this.sending.get(sessionId);
      set?.delete(requestId);
      if (!set?.size) this.sending.delete(sessionId);
    }
  }
  async handleEvent(event: PierEvent) {
    const { sessionId, turnId, type } = event;
    const state = eventActivityState(event);
    if (type === 'session.removed') {
      this.writes.delete(sessionId);
      return;
    }
    const write =
      type === 'tool.completed' &&
      (!event.tool || event.tool.status === 'completed') &&
      (writeTool(event.tool?.name) || writeTool(event.nativeType));
    if (!write && (!isTerminalActivityState(state) || type === 'session.discovered')) return;
    try {
      const record = await this.store.getSessionIntake(sessionId);
      if (!record) return;
      if (write) {
        if (observing(record)) {
          if (this.writes.size >= 2048) this.writes.delete(this.writes.keys().next().value!);
          this.writes.set(sessionId, turnId);
        }
        return;
      }
      const wrote =
        this.writes.has(sessionId) &&
        (!turnId || !this.writes.get(sessionId) || turnId === this.writes.get(sessionId));
      this.writes.delete(sessionId);
      if (!record.pendingWakeup && !observing(record)) return;
      await this.run(record.requestId, async () => {
        const i = await this.byId(record.requestId);
        if (i.pendingWakeup) {
          await this.flush(i);
          return;
        }
        if (state !== 'idle' || !observing(i) || i.inputRev !== record.inputRev) return;
        const settings = await this.store.getExperimentalSettings();
        if (!settings.enabled || !settings.autoGroupEnabled) return;
        if (!wrote && !wroteFiles(await this.host.readSession(sessionId, 1), turnId)) return;
        if (!this.closed) await this.decide(i, { decision: 'suggest_only' }, 'after_turn');
      });
    } catch (error) {
      this.warn(event.requestId ?? sessionId, error);
    }
  }
}
