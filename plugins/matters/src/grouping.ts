import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { opendir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
import { formatMatterEnvelope } from './model.ts';
import { acknowledge, eligible, prepareCoordinator, roleVersion } from './coordinator.ts';
import { coordinatorGuide } from './intake.ts';
import { stale } from './store-intake.ts';
import type { IntakePlacement, MattersStoreLike } from './store-types.ts';

function itemId(inputId: string, key: string) {
  const hash = createHash('sha256')
    .update(inputId + '\\0' + key)
    .digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '5' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}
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
    const gitOpts = {
      cwd: displayPath,
      timeout: 3000,
      maxBuffer: 32768,
      env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
    };
    const { stdout } = await git(
      'git',
      ['rev-parse', '--is-bare-repository', '--git-common-dir'],
      gitOpts,
    );
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length < 2) {
      throw new Error('unexpected git rev-parse output');
    }
    const [rawIsBare, rawCommon] = lines;
    const common = isAbsolute(rawCommon) ? rawCommon : resolve(displayPath, rawCommon);
    const rootKey = await realpath(common);
    if (rawIsBare === 'true') {
      return { displayPath, rootKey, repoRoot: rootKey, projectName: basename(rootKey) };
    }
    let repoRoot: string;
    if (basename(rootKey) === '.git') {
      repoRoot = dirname(rootKey);
    } else {
      const { stdout: topStdout } = await git('git', ['rev-parse', '--show-toplevel'], gitOpts);
      const rawTop = topStdout.trim();
      if (!rawTop) throw new Error('unexpected git rev-parse --show-toplevel output');
      const top = isAbsolute(rawTop) ? rawTop : resolve(displayPath, rawTop);
      repoRoot = await realpath(top);
    }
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
        instruction: '暂停本需求的修改和派发，说明需确认的选择，等待用户确认。其他工作正常继续。',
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
  return `背景记忆（按需）：仅当归组前已有实质调研/讨论，并形成已确认目标、核实事实、范围或约束时才沉淀；首轮直接开工或尚无明确结论则跳过，不复读 title/goal。先用 ${read} 查上下文，避免与父事项/已有记忆重复，再按需用 ${write} 记录。${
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
  async enabled() {
    const exp = await this.store.getExperimentalSettings();
    return exp.enabled && exp.autoGroupEnabled;
  }

  async prepare(
    input: Parameters<typeof prepareCoordinator>[1],
    binding: Parameters<typeof prepareCoordinator>[2],
  ) {
    if (
      !input.isHumanSend ||
      !input.localAdminInput ||
      input.pierMcp === 'read' ||
      !eligible(binding)
    )
      return;
    const exp = await this.store.getExperimentalSettings();
    if (!exp.enabled || !exp.autoGroupEnabled) return;
    const { sessionId, requestId } = input;
    const text = await this.run(sessionId, () =>
      prepareCoordinator(this.store, input, binding, exp),
    );
    if (text === undefined) return;
    return {
      text,
      onDelivered: () =>
        this.run(sessionId, async () => {
          const state = await this.store.getCoordinator(sessionId);
          if (!state || state.optedOut) return;
          acknowledge(state, requestId);
          await this.store.putCoordinator(state);
        }),
    };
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
    if (!i) throw new PierError('intake_not_found', '会话未启用领航模式。', 404);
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
  private async input(
    ref: string,
    current: boolean,
    caller?: { sessionId?: string; requestId?: string },
  ) {
    const state = await this.store.getCoordinator(ref);
    const id =
      current && state && (state.entryId === ref || state.sessionId === ref)
        ? (state.inputId ?? ref)
        : ref;
    const existing = await this.store.getIntake(id);
    const owner =
      state ??
      (existing?.sessionId ? await this.store.getCoordinator(existing.sessionId) : undefined);
    if (caller?.requestId && owner && caller.requestId !== owner.entryId) {
      // A resumed native chat can still use the credential of its initial creation.
      const op = await this.host.readOperation(caller.requestId);
      if (op?.state !== 'completed' || op.receipt?.sessionId !== owner.sessionId) stale();
    }
    if (
      owner?.optedOut ||
      (caller?.sessionId && caller.sessionId !== (existing?.sessionId ?? owner?.sessionId)) ||
      (caller?.requestId && !owner && caller.requestId !== id)
    )
      stale();
    if (existing) return existing;
    if (!owner || owner.inputId !== id)
      throw new PierError('intake_not_found', '未找到已送达的主控输入。', 404);
    return {
      sessionId: owner.sessionId,
      requestId: id,
      cwd: owner.cwd,
      lockedStandalone: false,
      manualOverride: false,
      inputRev: 0,
      createdAt: '',
      updatedAt: '',
    } satisfies MatterIntakeRecord;
  }

  async candidates(
    ref: string,
    options?: { caller?: { sessionId?: string; requestId?: string }; projectPaths?: string[] },
  ): Promise<MatterIntakeCandidates> {
    const i: MatterIntakeRecord = await this.input(ref, true, options?.caller);
    const intakeId = i.requestId;
    if (
      i.manualOverride ||
      i.lockedStandalone ||
      i.undoneAt ||
      (i.sessionId && !eligible(await this.store.getBinding(i.sessionId)))
    )
      stale();
    const links = i.sessionId ? await this.store.sessionBindings(i.sessionId) : [];
    const pending = i.sessionId
      ? (await this.store.sessionIntakes(i.sessionId, true))
          .filter(needsConfirmation)
          .map((s) => ({ intakeId: s.requestId, version: s.updatedAt, title: s.suggestion?.title }))
      : [];
    const roots = await this.roots(
      i.cwd,
      options?.projectPaths ?? i.suggestion?.projectPaths,
      !options?.projectPaths?.length,
    );
    const { rootKey, repoRoot, projectName } = roots[0];
    const { parentProjectMatter, candidateParentMatters, matched } = await this.matches(roots);
    const matchingMatters: MatterIntakeCandidates['matchingMatters'] = [];
    const rosters = [];
    const ids = new Set<string>();
    for (const m of matched.slice(0, 8)) {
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
      ...(links.length && {
        focusMatterId: links.find((b) => b.focused !== false)?.matterId,
        linkedMatters: links.filter(eligible).map((b) => b.matterId),
      }),
      ...(pending.length && { pending }),
      instruction:
        '新需求用 create_matter 和 title、goal，已有需求用 join_as_coordinator 和 matterId。多个独立目标分别传 itemKey。发现重复用 duplicate_in_progress，归属不明用 suggest_only。只暂停待确认目标。临时操作用 skip_task。跨仓传 projectPaths。',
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
    const binding =
      (await this.store.getBinding(id, choice.matterId)) ?? (await this.store.getBinding(id));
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
    if (sessionId) {
      const state = await this.store.getCoordinator(sessionId);
      if (state?.hasMcp !== undefined) return state.hasMcp;
    }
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
    const [ancestors, memory, open] = await Promise.all([
      this.store.ancestorChain(matter.id),
      this.store.effectiveMemory(matter.id),
      this.store.listDelegations({ matterId, onlyOpen: true }),
    ]);
    const { memoryKeys, counts } = memoryPointers(memory);
    const lines = [coordinatorGuide(hasMcp)];
    if (open.length)
      lines.push(
        '在途任务 ' +
          open
            .slice(0, 5)
            .map((d) => d.id + ' ' + d.status)
            .join(', ') +
          '。先核对当前进度，避免重复派发。',
      );
    const prompt = formatMatterEnvelope(
      baseText,
      {
        matterId: matter.id,
        matterTitle: matter.title,
        goal: matter.summary,
        ancestorTitles: ancestors.map((a) => a.title),
        role: 'coordinator',
        memoryKeys,
        hasMcp,
      },
      { lines },
    );
    return { prompt, counts };
  }
  async route(
    intakeId: string,
    input: unknown,
    options?: { hasMcp?: boolean; caller?: { sessionId?: string; requestId?: string } },
  ) {
    const choice = parseChoice(input);
    const origin = await this.input(intakeId, false, options?.caller);
    const id =
      choice.itemKey && choice.itemKey !== '1' ? itemId(intakeId, choice.itemKey) : intakeId;
    return this.run(id, async () => {
      let i = await this.store.getIntake(id);
      if (!i) {
        if (
          !origin.sessionId ||
          (await this.store.getCoordinator(origin.sessionId))?.inputId !== intakeId
        )
          stale();
        const started = await this.store.startIntake(id, origin.cwd);
        i = await this.store.saveIntake({ ...started, sessionId: origin.sessionId });
      }
      if (choice.expectedVersion && choice.expectedVersion !== i.updatedAt) stale();
      if (
        (!i.manualOverride ||
          (i.sessionId &&
            choice.decision === 'join_as_coordinator' &&
            (await this.store.getBinding(i.sessionId, choice.matterId)))) &&
        !i.undoneAt &&
        i.decision === choice.decision &&
        ((choice.decision === 'create_matter' &&
          i.createdTitle === choice.title &&
          i.createdSummary === (choice.goal ?? '')) ||
          (choice.decision === 'join_as_coordinator' && i.targetMatterId === choice.matterId) ||
          choice.decision === 'skip_task')
      )
        return result(i);
      if (i.sessionId && observing(i)) {
        const state = await this.store.getCoordinator(i.sessionId);
        if (state && state.inputId !== intakeId) stale();
      }
      if (i.pending || (choice.intakeId && choice.intakeId !== intakeId)) stale();
      if (!observing(i) && (!needsConfirmation(i) || !(await this.humanReplied(i)))) stale();
      return this.decide(i, choice, 'agent', options);
    });
  }
  async apply(sessionId: string, input: unknown) {
    const choice = parseChoice(input);
    if (
      choice.decision !== 'join_as_coordinator' &&
      choice.decision !== 'create_matter' &&
      choice.decision !== 'skip_task'
    )
      throw new PierError('invalid_request', '请选择创建事项或加入事项担任主控。', 400);
    return this.confirm(sessionId, choice);
  }
  async dismiss(
    sessionId: string,
    ref?: Pick<MatterIntakeRouteInput, 'intakeId' | 'expectedVersion'>,
  ) {
    return this.confirm(sessionId, { ...ref, decision: 'standalone' });
  }
  private async target(sessionId: string, id?: string) {
    if (id) {
      const target = await this.byId(id);
      if (target.sessionId !== sessionId) stale();
      return target;
    }
    const records = (await this.store.sessionIntakes(sessionId)).filter(
      (i) => !i.manualOverride && !i.undoneAt && i.decision && i.decision !== 'skip_task',
    );
    if (records.length > 1) stale();
    return records[0] ?? (await this.bySession(sessionId));
  }
  private async confirm(sessionId: string, choice: MatterIntakeRouteInput) {
    const { requestId } = await this.target(sessionId, choice.intakeId);
    return this.run(requestId, async () => {
      const i = await this.byId(requestId);
      if (
        (choice.expectedVersion && choice.expectedVersion !== i.updatedAt) ||
        !needsConfirmation(i) ||
        !i.suggestionShownAt ||
        (await this.humanReplied(i)) ||
        (choice.intakeId && choice.intakeId !== requestId)
      )
        stale();
      return this.decide(i, choice, 'card');
    });
  }
  async undo(
    sessionId: string,
    ref?: Pick<MatterIntakeRouteInput, 'intakeId' | 'expectedVersion'>,
  ) {
    const i = await this.target(sessionId, ref?.intakeId);
    if (ref?.expectedVersion && ref.expectedVersion !== i.updatedAt) stale();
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
    if (i.sessionId && !eligible(await this.store.getBinding(i.sessionId))) stale();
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
      if (decision === 'join_as_coordinator' || decision === 'create_matter')
        return {
          ...pending,
          instruction: '主控归组已登记。请等原生会话创建回执确认后，再查询事项和派发。',
        };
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
    if (decision === 'skip_task') {
      next.suggestionDismissedAt = now;
    } else if (decision === 'standalone') {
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
        if (
          decision === 'join_as_coordinator' &&
          matterId &&
          (await this.store.getBinding(i.sessionId, matterId))
        ) {
          placement = { reuse: true, roots: [], summary: '' };
          next.manualOverride = true; // Reusing a prior membership cannot be undone as a new link.
        } else
          placement = {
            parentId,
            roots,
            summary: (goal ?? title ?? '').slice(0, matterLimits.sessionSummaryChars),
          };
      }
    }
    if (source === 'card' && suggested?.initiatedBy === 'agent' && !placement?.reuse)
      next.pendingWakeup = {
        requestId: randomUUID(),
        inputRev: i.inputRev,
        mode: decision === 'standalone' || decision === 'skip_task' ? 'dismiss' : 'apply',
      };
    const saved = await this.store.saveIntake(next, placement);
    if (decision === 'standalone')
      await this.run(i.sessionId, async () => {
        const state = await this.store.getCoordinator(i.sessionId!);
        if (state) await this.store.putCoordinator({ ...state, optedOut: true, claim: undefined });
      });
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
        '已关联事项。请核对上下文，按需组织执行和验收。\n\n' +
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

  async created(requestId: string, sessionId: string, hasMcp?: boolean) {
    await this.run(requestId, async () => {
      let i = await this.store.getIntake(requestId);
      if (!i || i.manualOverride || i.undoneAt || i.lockedStandalone) return;
      if (i.sessionId && i.sessionId !== sessionId) stale();
      if (!i.sessionId) i = await this.store.saveIntake({ ...i, sessionId });
      const settings = await this.store.getExperimentalSettings();
      if (
        settings.enabled &&
        settings.autoGroupEnabled &&
        !(await this.store.getCoordinator(sessionId))
      ) {
        await this.store.putCoordinator({
          sessionId,
          entryId: requestId,
          inputId: requestId,
          cwd: i.cwd,
          // Settings may have changed while the runtime was starting.
          version: i.initialRoleVersion ?? roleVersion(settings),
          hasMcp,
        });
        this.host.notifyWorkspaceChange();
      }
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
    if (!(await this.enabled())) return;
    for (const state of await this.store.claimedCoordinators()) {
      const requestId = state.claim?.requestId;
      if (!requestId) continue;
      const op = await this.host.readOperation(requestId);
      if (op?.state === 'completed') acknowledge(state, requestId);
      else if (op?.state === 'failed' && op.error?.code !== 'delivery_unknown') delete state.claim;
      else continue;
      await this.store.putCoordinator(state);
    }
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
    if (!(await this.enabled())) return i;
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
      const b = await this.store.getBinding(sessionId, i.targetMatterId);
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
        : '用户已确认本次无需归组，请继续完成对应任务。';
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
      if (!(await this.enabled())) return;
      if (event.phase === 'failed' && !event.deliveryUnknown && event.code !== 'delivery_unknown')
        await this.run(sessionId, async () => {
          const state = await this.store.getCoordinator(sessionId);
          if (state?.claim?.requestId === requestId)
            await this.store.putCoordinator({ ...state, claim: undefined });
        });
      const record = await this.store.getSessionIntake(sessionId);
      if (!record || (!needsConfirmation(record) && !record.pendingWakeup && !record.decision))
        return;
      await this.run(record.requestId, async () => {
        const i = await this.byId(record.requestId);
        if (
          i.manualOverride ||
          i.undoneAt ||
          i.decision === 'skip_task' ||
          (i.suggestionDismissedAt && !i.pendingWakeup)
        )
          return;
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
    if (
      type === 'context.compacted' &&
      event.source !== 'plugin' &&
      (event.itemId || event.messageId)
    ) {
      if (!(await this.enabled())) return;
      return this.run(sessionId, async () => {
        const current = await this.store.getCoordinator(sessionId);
        const boundary = event.itemId ?? event.messageId;
        if (
          !current ||
          current.optedOut ||
          event.cursor <= (current.compacted ?? 0) ||
          current.boundary === boundary
        )
          return;
        await this.store.putCoordinator({ ...current, compacted: event.cursor, boundary });
      });
    }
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
      if (!(await this.enabled())) return;
      const coordinator = await this.store.getCoordinator(sessionId);
      if (!coordinator) return;
      let record = await this.store.getSessionIntake(sessionId);
      if (coordinator.optedOut && !record?.pendingWakeup) return;
      const fresh =
        coordinator.inputId &&
        coordinator.inputId !== record?.requestId &&
        !needsConfirmation(record) &&
        !record?.pendingWakeup;
      if (fresh && (await this.store.getBinding(sessionId))) return;
      if (write) {
        if (fresh || (record && observing(record))) {
          if (this.writes.size >= 2048) this.writes.delete(this.writes.keys().next().value!);
          this.writes.set(sessionId, turnId);
        }
        return;
      }
      const wrote =
        this.writes.has(sessionId) &&
        (!turnId || !this.writes.get(sessionId) || turnId === this.writes.get(sessionId));
      this.writes.delete(sessionId);
      if (fresh && coordinator.inputId) {
        if (!wrote || state !== 'idle') return;
        const initial = await this.store.startIntake(coordinator.inputId, coordinator.cwd);
        if (!observing(initial)) return;
        record = await this.store.saveIntake({ ...initial, sessionId });
      }
      if (!record || (!record.pendingWakeup && !observing(record))) return;
      await this.run(record.requestId, async () => {
        const i = await this.byId(record.requestId);
        if (i.pendingWakeup) {
          await this.flush(i);
          return;
        }
        if (state !== 'idle' || !observing(i) || i.inputRev !== record.inputRev) return;
        const settings = await this.store.getExperimentalSettings();
        if (!settings.enabled || !settings.autoGroupEnabled) return;
        if (!wrote && (!turnId || !wroteFiles(await this.host.readSession(sessionId, 1), turnId)))
          return;
        if (!this.closed) await this.decide(i, { decision: 'suggest_only' }, 'after_turn');
      });
    } catch (error) {
      this.warn(event.requestId ?? sessionId, error);
    }
  }
}
