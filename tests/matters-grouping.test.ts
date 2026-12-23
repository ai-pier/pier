import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { PGlite } from '@electric-sql/pglite';
import { makeDirectPluginDb, withPluginDatabase } from './helpers/plugin-db.ts';
import { chromium } from 'playwright';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { type Adapter, type NativeDetail, type PierMcpAccess } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { PierPluginServerHost } from '../packages/core/src/plugin.ts';
import {
  createMattersPlugin,
  DEFAULT_ROLE_PROMPTS,
  MattersClient,
  parseIntakeEnvelope,
  parseIntakeWakeupEnvelope,
  Grouping,
  MattersStore,
} from '../plugins/matters/src/index.ts';
import { PierClient, pierMcpServers } from '../packages/sdk/src/index.ts';

async function fixture(t: TestContext, pg?: PGlite) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-intake-'));
  const journal = new SendJournal(dir);
  const sessions = new Map<string, NativeDetail>();
  const launches = new Map<string, { text: string; pierMcp?: PierMcpAccess }>();
  const hooks: { beforeReceipt?: (id: string) => Promise<void> } = {};
  function adapter(agent: string, supportsPierMcp: boolean): Adapter {
    const own = new Set<string>();
    return {
      agent,
      supportsPierMcp,
      async createModels() {
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: agent + '-review',
              name: agent + ' Review',
              efforts: [{ id: 'high', description: '' }],
            },
          ],
        };
      },
      async permissionModes() {
        return ['full-access', 'read-only', 'plan'].map((id) => ({
          id,
          label: id,
          description: id,
        }));
      },
      async list() {
        return [...own].map((id) => sessions.get(id)!.session);
      },
      async lookup(id) {
        return sessions.get(id)!.session;
      },
      async read(id) {
        return structuredClone(sessions.get(id)!);
      },
      async create(cwd, text, _images, _settings, input) {
        const nativeId = randomUUID();
        own.add(nativeId);
        launches.set(input!.requestId!, { text, pierMcp: input?.pierMcp });
        sessions.set(nativeId, {
          session: {
            nativeId,
            cwd,
            title: 'fixture',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          messages: [],
          turns: [],
        });
        await hooks.beforeReceipt?.(input!.requestId!);
        return { nativeId, turnId: randomUUID() };
      },
      async send(nativeId, text) {
        sessions.get(nativeId)!.messages.push({ role: 'user', id: randomUUID(), text });
        return { nativeId, turnId: randomUUID() };
      },
    };
  }
  const service = new PierService(
    ['claude', 'acp', 'codex', 'agy', 'pi', 'zcode', 'agy-app', 'future'].map((agent, n) => ({
      adapter: adapter(agent, n < 4),
      source: dir,
    })),
    () => true,
  );
  const server = buildServer({
    journal,
    service,
    webRoot: resolve('apps/web/dist'),
    plugins: [withPluginDatabase(createMattersPlugin(), pg && makeDirectPluginDb(pg, 'public'))],
  });
  t.after(async () => {
    await server.close();
    await pg?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  assert.deepEqual(await call('GET', 'plugins/diagnostics').then((r) => r.failures), []);
  async function call(
    method: 'GET' | 'PATCH' | 'POST' | 'DELETE',
    path: string,
    payload?: object,
    status = 200,
    token = journal.token,
  ) {
    const res = await server.inject({
      method,
      url: '/api/' + path,
      headers: { authorization: 'Bearer ' + token },
      payload,
    });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  async function create(agent: string, cwd = dir, permissionMode?: string, mode = 'auto') {
    const requestId = randomUUID();
    const { sessionId } = await call('POST', 'sessions', {
      requestId,
      agent,
      cwd,
      text: 'Task',
      ...(permissionMode && { settings: { permissionMode } }),
      pluginData: { matters: { mode } },
    });
    return { requestId, sessionId: sessionId as string, ...launches.get(requestId)! };
  }
  return {
    dir,
    base,
    hooks,
    journal,
    create,
    call,
    sessions,
    client: new MattersClient(new PierClient({ baseUrl: base, token: journal.token })),
  };
}

test('automatic intake follows creation capabilities for all local runtimes, gated by settings and permission', async (t) => {
  const { create, client, call } = await fixture(t);
  const disabled = await create('claude');
  assert.equal(disabled.text, 'Task');
  await call('GET', 'matters/intake/candidates?intakeId=' + disabled.requestId, undefined, 409);
  await assert.rejects(client.routeIntake(disabled.requestId, { decision: 'standalone' }), {
    code: 'experimental_disabled',
  });
  await client.updateExperimentalSettings({ enabled: true, autoGroupEnabled: false });
  const optedOut = await create('future');
  assert.equal(optedOut.text, 'Task');
  await client.updateExperimentalSettings({ autoGroupEnabled: true });
  await assert.rejects(client.intakeCandidates(optedOut.requestId), { code: 'intake_not_found' });
  for (const agent of ['claude', 'acp', 'codex', 'agy']) {
    const launch = await create(agent);
    assert.equal(launch.pierMcp, 'read-write');
    assert.match(launch.text, /matter_intake_candidates/);
    assert.ok(launch.text.includes(launch.requestId));
  }
  for (const agent of ['pi', 'zcode', 'agy-app', 'future']) {
    const launch = await create(agent);
    assert.equal(launch.pierMcp, undefined);
    assert.ok(launch.text.includes('pier matter intake candidates ' + launch.requestId));
    assert.ok(launch.text.includes('pier matter intake route ' + launch.requestId));
  }
  for (const mode of ['read-only', 'plan'])
    assert.equal((await create('claude', undefined, mode)).text, 'Task');
  for (const mode of ['organize', 'standalone'])
    assert.equal((await create('pi', undefined, undefined, mode)).text, 'Task');
});

const execute = promisify(execFile);
test('Git worktrees share identity, requirements inherit only a unique manual parent and can span repositories', async (t) => {
  const { dir, create, client, call } = await fixture(t);
  const repo = join(dir, 'repo'),
    second = join(dir, 'second'),
    linked = join(dir, 'linked');
  for (const path of [repo, second]) {
    await mkdir(path);
    await execute('git', ['init', '-q', path]);
  }
  await execute('git', [
    '-C',
    repo,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-m',
    'init',
  ]);
  await execute('git', ['-C', repo, 'worktree', 'add', '--detach', linked]);
  await client.updateExperimentalSettings({ enabled: true });
  const project = await client.createMatter({ title: 'Project' });
  await client.upsertMatterMemory(project.id, { key: 'memo', title: 'Memo', content: 'inherited' });
  const root = await client.addProjectRoot(project.id, repo);
  const { requestId, sessionId, text } = await create('claude', linked);
  assert.equal(parseIntakeEnvelope(text + '\nappendix').intakeId, requestId);
  assert.match(parseIntakeEnvelope(text + '\nappendix').text, /appendix$/);
  const matches = await client.intakeCandidates(requestId);
  assert.equal(matches.parentProjectMatter?.id, project.id);
  assert.equal(matches.repoRoot, repo);
  assert.equal(matches.projectName, 'repo');
  assert.equal(matches.rootKey, root.rootKey);
  const created = await client.routeIntake(requestId, {
    decision: 'create_matter',
    title: 'New requirement',
    goal: 'Goal',
    projectPaths: [second],
  });
  const child = await client.getMatter(created.createdMatterId!);
  assert.equal(child.matter.parentId, project.id);
  assert.equal(child.memory.ancestors[0].entries[0].content, 'inherited');
  assert.equal(child.members[0].role, 'coordinator');
  assert.equal(child.members[0].contextMode, 'collaborate');
  assert.equal(child.members[0].sessionId, sessionId);
  assert.equal((await client.listProjectRoots(child.matter.id)).length, 2);
  const workspace = await client.mattersWorkspace();
  assert.equal(workspace.experimental?.enabled, true);
  assert.equal(workspace.intakes?.[0].canUndo, true);
  for (const cwd of [dir, repo, second]) {
    const other = await create('pi', cwd);
    const c = await client.intakeCandidates(other.requestId);
    assert.equal(c.matchingMatters[0].matterId, child.matter.id);
    assert.equal(c.matchingMatters[0].coordinators[0].goal, 'Goal');
    if (cwd !== repo) assert.equal(c.parentProjectMatter, undefined);
  }
  const grant = await client.issueMatterGrant(project.id);
  await call('GET', 'matters/' + project.id + '/roots', undefined, 403, grant.token);
  await call('GET', 'matters/sessions/' + sessionId + '/intake', undefined, 403, grant.token);
  await call('GET', 'matters/workspace', undefined, 403, grant.token);
  await client.undoIntake(sessionId);
  assert.equal((await client.getSessionIntake(sessionId)).lockedStandalone, true);
  await assert.rejects(client.getMatter(child.matter.id), { status: 404 });
  const another = await client.createMatter({ title: 'another' });
  await client.addProjectRoot(another.id, repo);
  const fresh = await create('future', repo);
  const flat = await client.routeIntake(fresh.requestId, {
    decision: 'create_matter',
    title: 'Flat',
  });
  assert.equal((await client.getMatter(flat.targetMatterId!)).matter.parentId, null);
  await client.addProjectRoot(flat.targetMatterId!, repo);
  assert.equal((await client.getSessionIntake(fresh.sessionId)).canUndo, false);
  assert.equal((await client.removeProjectRoot(another.id, root.rootKey)).deleted, true);
  assert.equal(
    (await client.intakeCandidates((await create('future', repo)).requestId)).parentProjectMatter
      ?.id,
    project.id,
  );
});

test('non-Git parent directory exposes child repo parent candidates and derives unique parent from projectPaths', async (t) => {
  const { dir, create, client } = await fixture(t);
  const pierRepo = join(dir, 'pier');
  const extRepo = join(dir, 'runtime-extensions');
  const otherRepo = join(dir, 'other-repo');
  const unboundRepo = join(dir, 'my-blog');
  for (const r of [pierRepo, extRepo, otherRepo, unboundRepo]) {
    await mkdir(r, { recursive: true });
    await execute('git', ['init', r]);
  }
  await client.updateExperimentalSettings({ enabled: true });
  const aiPier = await client.createMatter({ title: 'AI Pier', summary: 'Main project' });
  await client.upsertMatterMemory(aiPier.id, {
    key: 'arch',
    title: 'Arch',
    content: 'pier-memory',
  });
  await client.addProjectRoot(aiPier.id, pierRepo);
  await client.addProjectRoot(aiPier.id, extRepo);
  const otherProject = await client.createMatter({ title: 'Other Project' });
  await client.addProjectRoot(otherProject.id, otherRepo);

  // 1. Candidates from non-Git parent dir expose child repo parent projects without setting cwd parentProjectMatter
  const s1 = await create('codex', dir);
  const cand = await client.intakeCandidates(s1.requestId);
  assert.equal(cand.parentProjectMatter, undefined);
  const aiPierCand = cand.candidateParentMatters?.find((c) => c.matterId === aiPier.id);
  assert.ok(aiPierCand);
  assert.deepEqual(new Set(aiPierCand.matchedPaths), new Set([pierRepo, extRepo]));
  assert.ok(cand.candidateParentMatters?.some((c) => c.matterId === otherProject.id));

  // 2. Explicit projectPaths matching a unique parent auto-nests and inherits memory (single or multi-repo under same parent)
  const nested = await client.routeIntake(s1.requestId, {
    decision: 'create_matter',
    title: 'PC PWA enhancement',
    goal: 'Improve desktop PWA',
    projectPaths: [pierRepo, extRepo],
  });
  const nestedDetail = await client.getMatter(nested.createdMatterId!);
  assert.equal(nestedDetail.matter.parentId, aiPier.id);
  assert.equal(nestedDetail.memory.ancestors[0].entries[0].content, 'pier-memory');

  // 3. No projectPaths in non-Git parent stays root (never blindly adopts child repo parent)
  const sNoPaths = await create('codex', dir);
  const noPaths = await client.routeIntake(sNoPaths.requestId, {
    decision: 'create_matter',
    title: 'General scratch work',
    goal: 'Scratch',
  });
  assert.equal((await client.getMatter(noPaths.createdMatterId!)).matter.parentId, null);

  // 4. Unbound repo in projectPaths stays root (no false adoption)
  const sUnbound = await create('codex', dir);
  const unbound = await client.routeIntake(sUnbound.requestId, {
    decision: 'create_matter',
    title: 'Blog post',
    goal: 'Write blog',
    projectPaths: [unboundRepo],
  });
  assert.equal((await client.getMatter(unbound.createdMatterId!)).matter.parentId, null);

  // 5. Cross-project projectPaths (two distinct parent projects) stays root (no forced nesting)
  const sCross = await create('codex', dir);
  const cross = await client.routeIntake(sCross.requestId, {
    decision: 'create_matter',
    title: 'Cross project integration',
    goal: 'Bridge both',
    projectPaths: [pierRepo, otherRepo],
  });
  assert.equal((await client.getMatter(cross.createdMatterId!)).matter.parentId, null);

  // 6. Explicit parentId: null overrides projectPaths parent derivation
  const sExplicitNull = await create('codex', dir);
  const explicitNull = await client.routeIntake(sExplicitNull.requestId, {
    decision: 'create_matter',
    title: 'Standalone root',
    goal: 'Keep root',
    parentId: null,
    projectPaths: [pierRepo],
  });
  assert.equal((await client.getMatter(explicitNull.createdMatterId!)).matter.parentId, null);

  // 7. Card confirm (suggest_only -> apply) carrying suggestion.projectPaths also derives unique parent
  const sCard = await create('codex', dir);
  await client.routeIntake(sCard.requestId, {
    decision: 'suggest_only',
    title: 'Card confirmed requirement',
    goal: 'Confirm via card',
    projectPaths: [pierRepo],
  });
  const applied = await client.applyIntake(sCard.sessionId, {
    decision: 'create_matter',
    title: 'Card confirmed requirement',
    goal: 'Confirm via card',
    projectPaths: [pierRepo],
  });
  assert.equal((await client.getMatter(applied.createdMatterId!)).matter.parentId, aiPier.id);
});

test('duplicate and suggested tasks block dispatch and self-confirmation, then wake exactly once after the card', async (t) => {
  const { create, client, call, sessions } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const lead = await create('pi');
  const matter = await client.routeIntake(lead.requestId, {
    decision: 'create_matter',
    title: 'Existing',
  });
  const matterId = matter.targetMatterId!;
  sessions.get(lead.sessionId.split('.').at(-1)!)!.session.activity = { state: 'running' };
  for (const decision of ['duplicate_in_progress', 'suggest_only'] as const) {
    for (const action of ['join_as_coordinator', 'create_matter', 'dismiss'] as const) {
      const { sessionId, requestId } = await create('acp');
      const waiting = await client.routeIntake(
        requestId,
        decision === 'duplicate_in_progress'
          ? { decision, duplicateSessionId: lead.sessionId }
          : { decision, matterId },
      );
      assert.equal(waiting.status, 'waiting_user_confirmation');
      assert.match(waiting.instruction!, /停手/);
      assert.equal(waiting.targetMatterId, matterId);
      await assert.rejects(client.routeIntake(requestId, { decision: 'standalone' }), {
        code: 'intake_stale',
      });
      const err = await call(
        'POST',
        'matters/dispatch',
        { matterId, supervisorSessionId: sessionId, text: 'work', goal: 'goal' },
        409,
      );
      assert.equal(err.error.code, 'intake_confirmation_required');
      const done =
        action === 'dismiss'
          ? await client.dismissIntake(sessionId)
          : await client.applyIntake(sessionId, { decision: action, title: 'Different' });
      assert.equal(done.decision, action === 'dismiss' ? 'standalone' : action);
      assert.equal(done.pendingWakeup, undefined);
      if (action === 'join_as_coordinator') assert.equal(done.targetMatterId, matterId);
      const messages = sessions.get(sessionId.split('.').at(-1)!)!.messages;
      assert.equal(messages.length, 1);
      assert.equal(
        parseIntakeWakeupEnvelope(messages[0].text + '\nmore').kind,
        action === 'dismiss' ? 'dismiss' : 'coordinator',
      );
      await assert.rejects(client.dismissIntake(sessionId), { code: 'intake_stale' });
      assert.equal(messages.length, 1);
    }
  }
});

function assertBackgroundHint(text: string, matterId: string, hasMcp: boolean, joined: boolean) {
  assert.match(text, /仅当升级前已有实质调研\/讨论/);
  assert.match(text, /已确认目标、核实事实、范围或约束/);
  assert.match(text, /首轮直接开工或尚无明确结论则跳过/);
  assert.match(text, /不复读 title\/goal/);
  assert.match(text, /避免与父事项\/已有记忆重复/);
  assert.match(text, /仅记录客观事实与已定结论，不堆聊天流水账/);
  assert.match(text, /准备派 plan 盲出方案前，勿将主控个人草案或倾向写入共享记忆/);
  if (hasMcp) {
    assert.ok(text.includes(`matter_context({ matterId: "${matterId}" })`));
    assert.ok(text.includes(`matter_memory_upsert({ matterId: "${matterId}"`));
    assert.doesNotMatch(text, /pier matter memory/);
  } else {
    assert.ok(text.includes(`pier matter show ${matterId}`));
    assert.ok(
      text.includes(`pier matter memory ${matterId} --set <key> --title ... --content ...`),
    );
    assert.doesNotMatch(text, /matter_memory_upsert/);
  }
  if (joined) assert.match(text, /仅增量补充本轮新增的已确认结论，不覆盖已有记忆/);
  else assert.doesNotMatch(text, /加入已有事项时/);
}

test('direct and card coordinator promotion give conditional background hints on MCP and CLI without writing memory', async (t) => {
  const { create, client, sessions } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const existing = await client.createMatter({ title: 'Existing', summary: 'Keep scope' });
  await client.upsertMatterMemory(existing.id, {
    key: 'memo',
    title: 'Memo',
    content: 'Keep facts',
  });
  for (const agent of ['codex', 'pi']) {
    for (const decision of ['create_matter', 'join_as_coordinator'] as const) {
      for (const card of [false, true]) {
        const launch = await create(agent);
        const goal = 'Confirmed scope '.repeat(50).trim();
        if (card)
          await client.routeIntake(launch.requestId, {
            decision: 'suggest_only',
            title: 'Suggested requirement',
            goal,
            matterId: existing.id,
          });
        const choice = {
          decision,
          ...(decision === 'join_as_coordinator' && { matterId: existing.id }),
          ...(!card && { title: 'Direct requirement', goal }),
        };
        const direct = card ? undefined : await client.routeIntake(launch.requestId, choice);
        const routed = direct ?? (await client.applyIntake(launch.sessionId, choice));
        const matterId = routed.targetMatterId!;
        const text = card
          ? parseIntakeWakeupEnvelope(
              sessions.get(launch.sessionId.split('.').at(-1)!)!.messages[0].text,
            ).body!
          : direct!.instruction!;
        assertBackgroundHint(text, matterId, agent === 'codex', decision === 'join_as_coordinator');
        const detail = await client.getMatter(matterId);
        if (decision === 'create_matter') {
          assert.equal(detail.matter.summary, goal);
          assert.equal(routed.createdSummary, goal);
          assert.equal(detail.members[0].summary, goal.slice(0, 500));
          assert.deepEqual(detail.memory.own, []);
          assert.equal((await client.getSessionIntake(launch.sessionId)).canUndo, true);
          await client.undoIntake(launch.sessionId);
          await assert.rejects(client.getMatter(matterId), { status: 404 });
          assert.equal(
            (await client.mattersWorkspace()).bindings.some(
              (b) => b.sessionId === launch.sessionId,
            ),
            false,
          );
        } else {
          assert.equal(detail.matter.summary, 'Keep scope');
          assert.equal(detail.memory.own[0].content, 'Keep facts');
        }
      }
    }
  }
});

test('create_matter without goal remains empty and summary edits or clearing block undo through HTTP', async (t) => {
  const { create, client } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const empty = await create('pi');
  const routed = await client.routeIntake(empty.requestId, {
    decision: 'create_matter',
    title: 'No goal',
  });
  assert.equal(routed.createdSummary, '');
  const detail = await client.getMatter(routed.targetMatterId!);
  assert.equal(detail.matter.summary, '');
  assert.equal(detail.members[0].summary, 'No goal');
  assert.equal((await client.getSessionIntake(empty.sessionId)).canUndo, true);
  await client.undoIntake(empty.sessionId);
  await assert.rejects(client.getMatter(routed.targetMatterId!), { status: 404 });
  for (const summary of ['Changed', '']) {
    const launch = await create('pi');
    const created = await client.routeIntake(launch.requestId, {
      decision: 'create_matter',
      title: 'With goal',
      goal: 'Initial scope',
    });
    await client.updateMatter(created.targetMatterId!, { summary });
    assert.equal((await client.getSessionIntake(launch.sessionId)).canUndo, false);
    await assert.rejects(client.undoIntake(launch.sessionId), { code: 'intake_undo_unsafe' });
    assert.equal((await client.getMatter(created.targetMatterId!)).matter.summary, summary);
  }
});

test('auto-grouped coordinators immediately receive coordinator instructions on direct route and card wakeup without duplicate injection', async (t) => {
  const { dir, create, client, call, sessions, hooks } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const parent = await client.createMatter({ title: 'Parent Project' });
  await client.upsertMatterMemory(parent.id, { key: 'memo', title: 'Memo', content: 'shared' });
  await client.addProjectRoot(parent.id, dir);

  const sendHuman = async (sessionId: string, text: string) => {
    await call('POST', 'sessions/' + sessionId + '/messages', {
      requestId: randomUUID(),
      text,
    });
    return sessions.get(sessionId.split('.').at(-1)!)!.messages.at(-1)!.text;
  };

  // 1. Direct route (MCP runtime) immediately returns full <pier-matter> + built-in coordinator prompt and does not double-inject.
  const mcpSession = await create('codex', dir);
  const direct = await client.routeIntake(mcpSession.requestId, {
    decision: 'create_matter',
    title: 'Direct MCP Req',
    goal: 'Build feature',
  });
  assert.ok(direct.instruction);
  assert.match(direct.instruction, /<pier-matter>/);
  assert.ok(direct.instruction.includes(`id=${direct.createdMatterId}`));
  assert.match(direct.instruction, /role=coordinator/);
  assert.match(direct.instruction, /memory_keys=memo/);
  assert.match(direct.instruction, /matter_dispatch/);
  assert.ok(direct.instruction.includes(DEFAULT_ROLE_PROMPTS.coordinator));
  assert.equal(await sendHuman(mcpSession.sessionId, 'Next turn'), 'Next turn');

  // 2. Direct join_as_coordinator (CLI-only runtime) returns CLI coordinator commands without duplicate injection.
  const cliSession = await create('pi', dir);
  const joined = await client.routeIntake(cliSession.requestId, {
    decision: 'join_as_coordinator',
    matterId: direct.createdMatterId!,
  });
  assert.ok(joined.instruction);
  assert.match(joined.instruction, /<pier-matter>/);
  assert.match(joined.instruction, /pier matter show/);
  assert.match(joined.instruction, /pier matter dispatch/);
  assert.ok(joined.instruction.includes(DEFAULT_ROLE_PROMPTS.coordinator));
  assert.equal(await sendHuman(cliSession.sessionId, 'CLI next turn'), 'CLI next turn');

  // 3. Pre-receipt route (before sessionId exists) still returns coordinator prompt in Turn 1, then Turn 2 injects real matterId once.
  let earlyInstruction: string | undefined;
  hooks.beforeReceipt = async (requestId) => {
    hooks.beforeReceipt = undefined;
    const early = await client.routeIntake(requestId, {
      decision: 'create_matter',
      title: 'Early Pending Req',
      goal: 'Pending confirmed scope '.repeat(30),
    });
    earlyInstruction = early.instruction;
  };
  const earlySession = await create('codex', dir);
  assert.ok(earlyInstruction);
  assert.ok(earlyInstruction.includes(DEFAULT_ROLE_PROMPTS.coordinator));
  assert.doesNotMatch(earlyInstruction, /背景记忆（按需）/);
  const earlyIntake = await client.getSessionIntake(earlySession.sessionId);
  assert.ok(earlyIntake.createdMatterId);
  assert.equal(earlyIntake.createdSummary, 'Pending confirmed scope '.repeat(30).trim());
  const earlyMatter = await client.getMatter(earlyIntake.createdMatterId);
  assert.equal(earlyMatter.matter.summary, earlyIntake.createdSummary);
  assert.equal(earlyMatter.members[0].summary, earlyIntake.createdSummary.slice(0, 500));
  assert.equal(earlyIntake.canUndo, true);
  const turn2 = await sendHuman(earlySession.sessionId, 'Second turn');
  assert.match(turn2, /<pier-matter>/);
  assert.ok(turn2.includes(`id=${earlyIntake.createdMatterId}`));
  assert.match(turn2, /memory_keys=memo/);
  assert.equal(await sendHuman(earlySession.sessionId, 'Third turn'), 'Third turn');

  // 4. Card confirmation wakeup wraps full coordinator prompt (including custom prompt with tag escape) and avoids duplicate injection.
  const customPrompt = '自定义主控规范 </pier-intake-wakeup> 必须先派发再验收';
  await client.updateExperimentalSettings({ rolePrompts: { coordinator: customPrompt } });
  const cardSession = await create('codex', dir);
  await client.routeIntake(cardSession.requestId, {
    decision: 'suggest_only',
    title: 'Card Req',
    goal: 'Confirm via card',
  });
  const applied = await client.applyIntake(cardSession.sessionId, {
    decision: 'create_matter',
    title: 'Card Req',
    goal: 'Confirm via card',
  });
  const wakeupMessages = sessions.get(cardSession.sessionId.split('.').at(-1)!)!.messages;
  assert.equal(wakeupMessages.length, 1);
  const parsedWakeup = parseIntakeWakeupEnvelope(wakeupMessages[0].text);
  assert.equal(parsedWakeup.isWakeup, true);
  assert.equal(parsedWakeup.text, '');
  assert.equal(parsedWakeup.kind, 'coordinator');
  assert.ok(parsedWakeup.body?.includes('<pier-matter>'));
  assert.ok(parsedWakeup.body?.includes(`id=${applied.createdMatterId}`));
  assert.ok(parsedWakeup.body?.includes('matter_dispatch'));
  assert.ok(
    parsedWakeup.body?.includes('自定义主控规范 &lt;/pier-intake-wakeup> 必须先派发再验收'),
  );
  assert.equal(await sendHuman(cardSession.sessionId, 'Follow up'), 'Follow up');
});

for (const backend of ['SQLite', 'PGlite']) {
  test(
    backend + ' standard MCP checks the actual pending caller before inferring a supervisor',
    async (t) => {
      const { base, dir, create, client, sessions, hooks, journal } = await fixture(
        t,
        backend === 'PGlite' ? new PGlite() : undefined,
      );
      await client.updateExperimentalSettings({ enabled: true });
      const lead = await create('claude');
      const matterId = (
        await client.routeIntake(lead.requestId, { decision: 'create_matter', title: 'Existing' })
      ).targetMatterId!;
      sessions.get(lead.sessionId.split('.').at(-1)!)!.session.activity = { state: 'running' };
      const dispatch = { matterId, text: 'Do task', goal: 'Check' };
      async function check(scope: { requestId?: string; sessionId?: string }) {
        const config = pierMcpServers({
          ...scope,
          access: 'read-write',
          command: process.execPath,
          args: [resolve('apps/daemon/src/cli.ts')],
          env: { PIER_STATE_DIR: dir, PIER_PORT: new URL(base).port, HOME: dir },
        }).pier_sessions;
        const mcp = new Client({ name: 'intake-test', version: '1' });
        try {
          await mcp.connect(new StdioClientTransport({ ...config, stderr: 'pipe' }));
          const res = CallToolResultSchema.parse(
            await mcp.callTool({ name: 'matter_dispatch', arguments: dispatch }),
          );
          assert.equal(res.isError, true);
          assert.partialDeepStrictEqual(res.structuredContent, {
            error: { code: 'intake_confirmation_required', httpStatus: 409 },
          });
        } finally {
          await mcp.close();
        }
      }
      hooks.beforeReceipt = async (requestId) => {
        hooks.beforeReceipt = undefined;
        await client.routeIntake(requestId, {
          decision: 'duplicate_in_progress',
          duplicateSessionId: lead.sessionId,
        });
        await check({ requestId });
      };
      const second = await create('codex');
      await check({ sessionId: second.sessionId });
      assert.equal(sessions.size, 2);
      // Browser credentials can invoke permitted tools but cannot assert an MCP origin.
      const token = journal.issuePasswordSession(journal.passwordVerifier()!);
      assert.ok(token);
      const origin = { sessionId: second.sessionId, requestId: second.requestId };
      const browser = new PierClient({ baseUrl: base, token });
      await assert.rejects(
        new PierClient({ baseUrl: base }).callPluginAgentTool(
          'matter_dispatch',
          dispatch,
          'read-write',
          origin,
        ),
        { status: 401 },
      );
      await browser.callPluginAgentTool('matter_dispatch', dispatch, 'read-write', origin);
      assert.equal(sessions.size, 3);
    },
  );
}

test('registered MCP and CLI accept the same public creation ID', async (t) => {
  const { base, dir, journal, create, client } = await fixture(t);
  const api = new PierClient({ baseUrl: base, token: journal.token });
  const env = { ...process.env, PIER_STATE_DIR: dir, HOME: dir, PIER_PORT: new URL(base).port };
  const cli = async (...args: string[]) =>
    (await execute(process.execPath, [resolve('apps/daemon/src/cli.ts'), ...args], { env })).stdout;
  await cli('plugin', 'add', resolve('plugins/matters'));
  await client.updateExperimentalSettings({ enabled: true });
  const a = await create('claude');
  const candidates = await api.callPluginAgentTool(
    'matter_intake_candidates',
    { intakeId: a.requestId },
    'read',
  );
  assert.deepEqual(candidates, await client.intakeCandidates(a.requestId));
  const route = { intakeId: a.requestId, decision: 'create_matter', title: 'MCP' };
  await assert.rejects(api.callPluginAgentTool('matter_route', route, 'read'), { status: 403 });
  await api.callPluginAgentTool('matter_route', route, 'read-write');
  const id = (await client.getSessionIntake(a.sessionId)).targetMatterId!;
  const b = await create('future');
  const matter = async (...args: string[]) => JSON.parse(await cli('matter', ...args));
  const found = await matter('intake', 'candidates', b.requestId);
  assert.equal(found.matchingMatters[0].matterId, id);
  await matter(
    'intake',
    'route',
    b.requestId,
    '--decision',
    'join_as_coordinator',
    '--matter-id',
    id,
  );
  assert.equal((await matter('intake', 'show', b.sessionId)).canUndo, true);
  await matter('intake', 'undo', b.sessionId);
  assert.ok((await client.getSessionIntake(b.sessionId)).undoneAt);
  const root = await matter('roots', id, '--add', dir);
  assert.equal((await matter('roots', id))[0].rootKey, root.rootKey);
  assert.ok((await matter('roots', id, '--remove', root.rootKey)).deleted);
});

test('SQLite upgrades a legacy intake table idempotently and keeps NULL summary undo safety', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-intake-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = { notifyWorkspaceChange() {} } as unknown as PierPluginServerHost;
  const original = new MattersStore(dir);
  const grouping = new Grouping(original, host);
  try {
    for (const sessionId of ['legacy-undo', 'legacy-edit']) {
      const requestId = randomUUID();
      original.startIntake(requestId, dir);
      await grouping.created(requestId, sessionId);
      await grouping.route(requestId, { decision: 'create_matter', title: 'Legacy' });
    }
  } finally {
    await grouping.close();
    original.close();
  }
  const db = new DatabaseSync(join(dir, 'matters.sqlite'));
  try {
    db.exec('ALTER TABLE matter_intakes DROP COLUMN created_summary');
    assert.equal(
      db
        .prepare("PRAGMA table_info('matter_intakes')")
        .all()
        .some((c) => c.name === 'created_summary'),
      false,
    );
  } finally {
    db.close();
  }
  // Open twice: migration must add the nullable column exactly once, not rewrite old rows.
  for (let n = 0; n < 2; n++) {
    const migrated = new MattersStore(dir);
    migrated.close();
  }
  const check = new DatabaseSync(join(dir, 'matters.sqlite'));
  try {
    assert.equal(
      check
        .prepare("PRAGMA table_info('matter_intakes')")
        .all()
        .filter((c) => c.name === 'created_summary').length,
      1,
    );
    assert.equal(
      check
        .prepare('SELECT COUNT(*) AS count FROM matter_intakes WHERE created_summary IS NULL')
        .get()!.count,
      2,
    );
  } finally {
    check.close();
  }
  const reopened = new MattersStore(dir);
  const recovered = new Grouping(reopened, host);
  try {
    for (const sessionId of ['legacy-undo', 'legacy-edit']) {
      const intake = reopened.getSessionIntake(sessionId)!;
      assert.equal(intake.createdSummary, undefined);
      assert.equal(reopened.requireMatter(intake.createdMatterId!).summary, '');
      assert.equal((await recovered.show(sessionId)).canUndo, true);
    }
    const untouched = reopened.getSessionIntake('legacy-undo')!;
    await recovered.undo('legacy-undo');
    assert.equal(reopened.getMatter(untouched.createdMatterId!), undefined);
    assert.equal(reopened.getBinding('legacy-undo'), undefined);
    assert.deepEqual(reopened.listProjectRoots(untouched.createdMatterId!), []);
    const edited = reopened.getSessionIntake('legacy-edit')!;
    const writer = new DatabaseSync(join(dir, 'matters.sqlite'));
    try {
      writer
        .prepare('UPDATE matters SET summary=? WHERE id=?')
        .run('New scope', edited.createdMatterId!);
      assert.equal((await recovered.show('legacy-edit')).manualOverride, false);
      assert.equal((await recovered.show('legacy-edit')).canUndo, false);
      assert.throws(() => reopened.undoIntake(edited), { code: 'intake_undo_unsafe' });
      // Exercise the snapshot predicate itself, independently of API manual-override marking.
      for (const summary of ['Changed scope', '']) {
        const sessionId = `snapshot-${summary || 'clear'}`;
        const requestId = randomUUID();
        reopened.startIntake(requestId, dir);
        await recovered.created(requestId, sessionId);
        const created = await recovered.route(requestId, {
          decision: 'create_matter',
          title: 'Snapshot',
          goal: 'Initial scope',
        });
        assert.equal((await recovered.show(sessionId)).canUndo, true);
        writer
          .prepare('UPDATE matters SET summary=? WHERE id=?')
          .run(summary, created.createdMatterId!);
        assert.equal((await recovered.show(sessionId)).manualOverride, false);
        assert.equal((await recovered.show(sessionId)).canUndo, false);
        assert.throws(() => reopened.undoIntake(created), { code: 'intake_undo_unsafe' });
      }
    } finally {
      writer.close();
    }
  } finally {
    await recovered.close();
    reopened.close();
  }
});

async function lifecycle(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-observe-'));
  const store = new MattersStore(dir);
  store.updateExperimentalSettings({ enabled: true });
  const sent: string[] = [];
  const detail: NativeDetail = {
    session: {
      nativeId: 'native',
      cwd: dir,
      title: 'session',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    messages: [],
    turns: [{ id: 'one', status: 'completed' }],
    access: { mode: 'reply' },
  };
  const host = {
    notifyWorkspaceChange() {},
    log() {},
    async readSession() {
      return detail;
    },
    async readSessionConfiguration(id: string) {
      return { session: { ...detail.session, id } };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(_id: string, text: string) {
      sent.push(text);
      return { nativeId: 'native' };
    },
  } as unknown as PierPluginServerHost;
  const grouping = new Grouping(store, host);
  t.after(async () => {
    await grouping.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function start(sessionId: string) {
    const requestId = randomUUID();
    store.startIntake(requestId, dir);
    await grouping.created(requestId, sessionId);
    return requestId;
  }
  const idle = (sessionId: string) =>
    grouping.handleEvent({
      sessionId,
      type: 'turn.completed',
      turnId: 'one',
      source: 'native',
      cursor: 2,
      observedAt: new Date().toISOString(),
      agent: 'future',
    });
  return { dir, store, sent, detail, host, grouping, start, idle };
}

test('only a delivered human reply or a consumed queued user message releases the route guard', async (t) => {
  const { start, grouping, detail } = await lifecycle(t);
  for (const delivery of ['queue', 'start', 'steer'] as const) {
    const sessionId = delivery;
    const intakeId = await start(sessionId);
    await grouping.route(intakeId, { decision: 'suggest_only' });
    const requestId = randomUUID();
    const route = () => grouping.route(intakeId, { decision: 'standalone' });
    await grouping.handleHumanSend({
      sessionId,
      requestId,
      phase: 'dispatching',
      delivery,
      textPreview: 'continue',
    });
    await assert.rejects(route(), { code: 'intake_stale' });
    await grouping.handleHumanSend({
      sessionId,
      requestId,
      phase: 'delivered',
      delivery,
      receipt: { nativeId: 'native', clientMessageId: requestId },
    });
    if (delivery === 'queue') {
      detail.messages.push({
        role: 'user',
        sourceMessageId: requestId,
        provisional: true,
        id: 'x',
        text: 'continue',
      });
      await assert.rejects(route(), { code: 'intake_stale' });
      detail.messages[0].provisional = false;
    }
    await assert.rejects(grouping.dismiss(sessionId), { code: 'intake_stale' });
    assert.equal((await route()).decision, 'standalone');
    await assert.rejects(route(), { code: 'intake_stale' });
  }
});

test('completed writes and timeline changes prompt after a turn, without waking on confirmation', async (t) => {
  const { grouping, store, detail, sent, idle, start } = await lifecycle(t);
  await start('question');
  await idle('question');
  assert.equal((await grouping.show('question')).decision, undefined);
  for (const name of [
    'apply_patch',
    'Write',
    'MultiEdit',
    'write_file',
    'replace_file_content',
    'edit',
    'patch',
    '修改文件',
  ]) {
    await start(name);
    await grouping.handleEvent({
      sessionId: name,
      source: 'native',
      turnId: 'one',
      type: 'tool.completed',
      agent: 'third-party',
      cursor: 1,
      observedAt: new Date().toISOString(),
      tool: { name, status: 'completed' },
    });
    assert.equal((await grouping.show(name)).decision, undefined);
    await idle(name);
    assert.equal((await grouping.show(name)).suggestion?.initiatedBy, 'after_turn');
    await grouping.dismiss(name);
  }
  await start('timeline');
  detail.messages.push({
    id: 'file',
    turnId: 'one',
    role: 'tool',
    text: '',
    presentation: {
      kind: 'tool',
      status: 'completed',
      name: 'custom',
      changes: [{ path: 'index.ts' }],
    },
  });
  await idle('timeline');
  assert.equal((await grouping.show('timeline')).decision, 'suggest_only');
  await grouping.apply('timeline', { decision: 'create_matter', title: 'Task' });
  assert.deepEqual(sent, []);
  assert.equal(store.getIntroductionState('timeline').signature, undefined);
});

test('manual changes cancel pending actions, busy wakeups recover without duplicate delivery', async (t) => {
  const { store, start, grouping, detail, sent, host, idle, dir } = await lifecycle(t);
  const pending = randomUUID();
  store.startIntake(pending, dir);
  const early = await grouping.route(pending, { decision: 'suggest_only' });
  assert.equal(early.status, 'waiting_user_confirmation');
  await grouping.created(pending, 'busy');
  await grouping.created(pending, 'busy');
  detail.session.activity = { state: 'running' };
  const done = await grouping.dismiss('busy');
  assert.ok(done.pendingWakeup);
  assert.equal(sent.length, 0);
  detail.session.activity = { state: 'idle' };
  const restart = new Grouping(store, host);
  await restart.recover();
  await restart.close();
  await idle('busy');
  assert.equal(sent.length, 1);
  detail.session.activity = { state: 'running' };
  await grouping.route(await start('changed'), { decision: 'suggest_only' });
  const bound = await grouping.apply('changed', { decision: 'create_matter', title: 'Test' });
  assert.ok(bound.pendingWakeup);
  store.unassignSession('changed');
  const changed = await grouping.show('changed');
  assert.equal(changed.manualOverride, true);
  assert.equal(changed.pendingWakeup, undefined);
  detail.session.activity = { state: 'idle' };
  await idle('changed');
  assert.equal(sent.length, 1);
  await grouping.route(await start('wait'), { decision: 'suggest_only' });
  detail.session.activity = { state: 'running' };
  await grouping.dismiss('wait');
  detail.session.activity = { state: 'idle' };
  await Promise.all([idle('wait'), idle('wait')]);
  assert.equal(sent.length, 2);
});

test('rejects invalid, inactive and self targets before committing any grouping', async (t) => {
  const { grouping, start, detail, store, dir } = await lifecycle(t);
  const id = await start('self');
  const duplicate = (duplicateSessionId: string) =>
    grouping.route(id, { decision: 'duplicate_in_progress', duplicateSessionId });
  await assert.rejects(duplicate('idle'), { code: 'invalid_target' });
  detail.session.activity = { state: 'running' };
  await assert.rejects(duplicate('self'), { code: 'invalid_target' });
  await assert.rejects(grouping.route(id, { decision: 'create_matter', title: ' ' }), {
    code: 'invalid_request',
  });
  await assert.rejects(
    grouping.route(id, {
      decision: 'create_matter',
      title: 'Invalid',
      projectPaths: [join(dir, 'missing')],
    }),
    { code: 'invalid_root' },
  );
  assert.equal(store.listMatters().length, 0);
  const archived = store.createMatter({ title: 'Old' });
  store.updateMatter(archived.id, { status: 'archived' });
  await assert.rejects(
    grouping.route(id, { decision: 'join_as_coordinator', matterId: archived.id }),
    { code: 'matter_inactive' },
  );
  assert.equal(store.getIntake(id)?.decision, undefined);
  assert.equal(store.getBinding('self'), undefined);
});

test('unknown wakeup delivery survives restart and never resends', async (t) => {
  const { grouping, store, host, start, detail, sent, idle } = await lifecycle(t);
  detail.session.activity = { state: 'running' };
  await grouping.route(await start('interrupted'), { decision: 'suggest_only' });
  const i = await grouping.dismiss('interrupted');
  store.saveIntake({ ...i, pendingWakeup: { ...i.pendingWakeup!, sending: true } });
  detail.session.activity = { state: 'idle' };
  const restart = new Grouping(store, host);
  await restart.recover();
  await restart.close();
  await idle('interrupted');
  assert.ok(store.getSessionIntake('interrupted')?.pendingWakeup?.failed?.deliveryUnknown);
  assert.equal(sent.length, 0);
});

async function browserPage(t: TestContext) {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  return page;
}

test('Web experiments start disabled and persist grouping, native model and role prompt settings', async (t) => {
  const { client, base, journal } = await fixture(t);
  const page = await browserPage(t);
  await page.goto(`${base}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
  const configure = page.getByTestId('plugin-matters').getByRole('button', { name: '配置' });
  await configure.click();
  const enabled = page.getByTestId('matters-exp-enabled');
  const picker = page.getByTestId('matters-profile-picker-review');
  assert.equal(await enabled.isChecked(), false);
  assert.equal(await picker.count(), 0);
  await enabled.check();
  const autoGroup = page.getByTestId('matters-exp-autogroup');
  assert.equal(await autoGroup.isChecked(), true);
  await autoGroup.uncheck();
  const worktree = page.getByTestId('matters-exp-worktree');
  assert.equal(await worktree.isChecked(), false);
  await worktree.check();
  await picker.click();
  await page.getByTestId('matters-profile-picker-review-clear').waitFor();
  await picker.click();
  const panel = page.getByTestId('execution-panel');
  await panel.getByTestId('exec-runtime-codex').click();
  await panel.getByText('codex Review', { exact: true }).click();
  await panel.getByRole('button', { name: '高', exact: true }).click();
  await page.keyboard.press('Escape');
  const prompts = page.getByTestId('matters-role-prompts-toggle');
  await prompts.click();
  await page.getByTestId('matters-prompt-input-review').fill('Check the evidence');
  const save = async () => {
    await page.getByTestId('matters-settings-save').click();
    await page.getByTestId('matters-settings-saved').waitFor();
    return client.getExperimentalSettings();
  };
  const saved = await save();
  assert.equal(saved.enabled, true);
  assert.equal(saved.autoGroupEnabled, false);
  assert.equal(saved.autoWorktreeEnabled, true);
  assert.deepEqual(saved.rolePrompts, { review: 'Check the evidence' });
  assert.deepEqual(saved.dispatchProfiles, {
    review: { agent: 'codex', model: 'codex-review', effort: 'high' },
  });
  await page.reload();
  await configure.click();
  await picker.getByText('高', { exact: true }).waitFor();
  await page.getByTestId('matters-profile-picker-review-clear').click();
  await prompts.click();
  await page.getByTestId('matters-prompt-reset-review').click();
  const reset = await save();
  assert.deepEqual(reset.dispatchProfiles, {});
  assert.deepEqual(reset.rolePrompts, {});
});

test('Web duplicate tasks support viewing, joining with undo, or staying standalone and hide stale actions during replies', async (t) => {
  const { client, base, journal, create, sessions, call } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const lead = await create('codex');
  const { targetMatterId } = await client.routeIntake(lead.requestId, {
    decision: 'create_matter',
    title: 'Reports',
  });
  const detail = (id: string) => sessions.get(id.split('.').at(-1)!)!.session;
  detail(lead.sessionId).activity = { state: 'running' };
  const duplicate = async () => {
    const { sessionId, requestId } = await create('acp');
    await client.routeIntake(requestId, {
      decision: 'duplicate_in_progress',
      duplicateSessionId: lead.sessionId,
    });
    return sessionId;
  };
  const joining = await duplicate();
  const standalone = await duplicate();
  const pending = await duplicate();
  await call('POST', 'sessions/' + pending + '/messages', {
    requestId: randomUUID(),
    text: 'Continue independently',
  });
  detail(pending).activity = { state: 'running' };
  const page = await browserPage(t);
  const open = (id: string) => page.goto(`${base}/#session=${encodeURIComponent(id)}`);
  await page.goto(
    `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(joining)}`,
  );
  const actions = page.getByTestId('matter-intake-duplicate-actions');
  await actions.waitFor();
  assert.equal(await actions.getByRole('button').count(), 3);
  await actions.getByTestId('matter-intake-view-duplicate').click();
  await page.waitForURL((url) => url.hash.includes(lead.sessionId));
  await open(joining);
  await actions.getByTestId('matter-intake-continue-join').click();
  await page
    .getByTestId('matter-intake-undo-bar')
    .getByText(/Reports/)
    .waitFor();
  const binding = async () =>
    (await client.mattersWorkspace()).bindings.find((b) => b.sessionId === joining);
  const joined = await binding();
  assert.equal(joined?.matterId, targetMatterId);
  assert.equal(joined?.role, 'coordinator');
  await page.getByTestId('matter-intake-undo-btn').click();
  await page.getByTestId('matter-intake-dock').waitFor({ state: 'detached' });
  assert.equal(await binding(), undefined);
  await open(standalone);
  await actions.getByTestId('matter-intake-continue-standalone').click();
  await actions.waitFor({ state: 'detached' });
  assert.equal((await client.getSessionIntake(standalone)).decision, 'standalone');
  await open(pending);
  await page.getByTestId('matter-intake-pending-reply').waitFor();
  assert.equal(await actions.count(), 0);
});

test('Web suggestion card create_matter keeps matters.summary empty when suggestion has no goal and preserves suggestion.goal when present', async (t) => {
  const { client, base, journal, create } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true });
  const withoutGoal = await create('codex');
  await client.routeIntake(withoutGoal.requestId, {
    decision: 'suggest_only',
    title: 'Card Without Goal',
  });
  const withGoal = await create('codex');
  await client.routeIntake(withGoal.requestId, {
    decision: 'suggest_only',
    title: 'Card With Goal',
    goal: 'Confirmed card scope',
  });
  const page = await browserPage(t);
  await page.goto(
    `${base}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(withoutGoal.sessionId)}`,
  );
  await page.getByTestId('matter-intake-confirm-create').click();
  await page
    .getByTestId('matter-intake-undo-bar')
    .getByText(/Card Without Goal/)
    .waitFor();
  const emptyIntake = await client.getSessionIntake(withoutGoal.sessionId);
  const emptyMatter = await client.getMatter(emptyIntake.createdMatterId!);
  assert.equal(emptyIntake.createdSummary, '');
  assert.equal(emptyMatter.matter.summary, '');
  assert.equal(emptyMatter.members[0].summary, 'Card Without Goal');
  assert.equal(emptyIntake.canUndo, true);

  await page.goto(`${base}/#session=${encodeURIComponent(withGoal.sessionId)}`);
  await page.getByTestId('matter-intake-confirm-create').click();
  await page
    .getByTestId('matter-intake-undo-bar')
    .getByText(/Card With Goal/)
    .waitFor();
  const goalIntake = await client.getSessionIntake(withGoal.sessionId);
  const goalMatter = await client.getMatter(goalIntake.createdMatterId!);
  assert.equal(goalIntake.createdSummary, 'Confirmed card scope');
  assert.equal(goalMatter.matter.summary, 'Confirmed card scope');
  assert.equal(goalMatter.members[0].summary, 'Confirmed card scope');
  assert.equal(goalIntake.canUndo, true);
});

test('Web sidebar keeps the last archived matter reachable and restores it from a collapsed list', async (t) => {
  const { client, base, journal } = await fixture(t);
  const { id } = await client.createMatter({ title: 'Release' });
  await client.updateMatter(id, { status: 'archived' });
  const page = await browserPage(t);
  await page.goto(`${base}/#token=${encodeURIComponent(journal.token)}`);
  const toggle = page.getByTestId('matter-archived-fold-toggle');
  const list = page.getByTestId('matter-archived-list');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await list.count(), 0);
  await toggle.click();
  await list.getByText('Release').waitFor();
  await list.getByTestId('matter-restore-' + id).click();
  await toggle.waitFor({ state: 'detached' });
  await page.getByTestId('matter-picker-btn').getByText('Release').waitFor();
  assert.equal((await client.getMatter(id)).matter.status, 'active');
});
