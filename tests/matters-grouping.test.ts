import assert from 'node:assert/strict';
import { CallbackDelivery } from '../plugins/matters/src/callback-delivery.ts';
import { inheritSessionLineage } from '../plugins/matters/src/lineage.ts';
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
import { pickPierSelectOption, readPierSelectValue } from './helpers/pier-select.ts';
import { openSessionMenu } from './helpers/mobile-nav.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { type Adapter, type NativeDetail, type PierMcpAccess } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { PierPlugin, PierPluginServerHost } from '../packages/core/src/plugin.ts';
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

async function fixture(t: TestContext, pg?: PGlite, gateway?: PierPlugin) {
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
      ...(gateway && agent === 'codex' && { supportedWireApis: ['openai-responses'] as const }),
      async createModels() {
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: agent + '-review',
              name: agent + ' Review',
              acceptsImages: true,
              efforts: ['high', 'medium', 'low'].map((id) => ({ id, description: '' })),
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
    plugins: [
      withPluginDatabase(createMattersPlugin(), pg && makeDirectPluginDb(pg, 'public')),
      ...(gateway ? [gateway] : []),
    ],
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
      ...(mode && { pluginData: { matters: { mode } } }),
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
  const { error } = await call('PATCH', 'matters/settings', { enabled: false }, 400);
  assert.match(error.message, /enabled.*已移除.*autoGroupEnabled.*autoWorktreeEnabled/);
  const disabled = await create('claude');
  assert.equal((await create('codex', undefined, undefined, '')).text, 'Task');
  assert.equal(disabled.text, 'Task');
  await call('GET', 'matters/intake/candidates?intakeId=' + disabled.requestId, undefined, 409);
  await assert.rejects(client.routeIntake(disabled.requestId, { decision: 'standalone' }), {
    code: 'pilot_mode_disabled',
  });
  await client.updateSettings({ autoWorktreeEnabled: true });
  const optedOut = await create('future');
  assert.equal(optedOut.text, 'Task');
  await client.updateSettings({ autoGroupEnabled: true });
  const ordinary = await create('codex', undefined, undefined, '');
  assert.equal(ordinary.pierMcp, undefined);
  assert.match(ordinary.text, /pier matter intake candidates/);
  assert.equal((await client.intakeCandidates(ordinary.requestId)).intakeId, ordinary.requestId);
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
    assert.ok(launch.text.includes('pier matter intake route <ID>'));
  }
  for (const mode of ['read-only', 'plan'])
    assert.equal((await create('claude', undefined, mode)).text, 'Task');
  for (const mode of ['organize', 'standalone'])
    assert.equal((await create('pi', undefined, undefined, mode)).text, 'Task');
});

test('Pilot behavior is present before grouping and refreshed only when the coordinator prompt changes', async (t) => {
  const { create, client, call, sessions, hooks } = await fixture(t);
  await client.updateSettings({ autoGroupEnabled: true });
  const first = await create('codex');
  assert.match(first.text, /先说结论/);
  assert.doesNotMatch(first.text, /quota_exhausted|--ref-session|盲出第二视角/);
  const custom = '先报风险，再说结果。\n' + '保留整段偏好'.repeat(120) + ' 保留末尾';
  await client.updateSettings({ rolePrompts: { coordinator: custom } });
  hooks.beforeReceipt = async () => {
    hooks.beforeReceipt = undefined;
    await client.updateSettings({
      rolePrompts: { coordinator: '使用中文，附验证结果' },
    });
  };
  const chat = await create('pi');
  assert.ok(chat.text.includes(custom));
  assert.match(chat.text, /你是用户主控/);
  assert.doesNotMatch(chat.text, /先说结论/);
  async function send(text: string) {
    await call('POST', 'sessions/' + chat.sessionId + '/messages', {
      text,
      requestId: randomUUID(),
    });
    return sessions.get(chat.sessionId.split('.').at(-1)!)!.messages.at(-1)!.text;
  }
  const updated = await send('next');
  assert.match(updated, /使用中文，附验证结果/);
  assert.doesNotMatch(updated, /保留末尾/);
  assert.equal(await send('again'), 'again');
  await client.updateSettings({ rolePrompts: { work: 'Only for the worker' } });
  assert.equal(await send('same lead'), 'same lead');
  await client.updateSettings({ rolePrompts: { coordinator: '' } });
  const reset = await send('reset');
  assert.match(reset, /先说结论/);
  assert.doesNotMatch(reset, /使用中文，附验证结果/);
  assert.equal(await send('after reset'), 'after reset');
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
  await client.updateSettings({ autoGroupEnabled: true });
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
  assert.equal(workspace.settings?.autoGroupEnabled, true);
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
  await client.updateSettings({ autoGroupEnabled: true });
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
  await client.updateSettings({ autoGroupEnabled: true });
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
      assert.match(waiting.instruction!, /暂停本需求/);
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
  assert.match(text, /仅当归组前已有实质调研\/讨论/);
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
  await client.updateSettings({ autoGroupEnabled: true });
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
  await client.updateSettings({ autoGroupEnabled: true });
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
  await client.updateSettings({ autoGroupEnabled: true });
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

  // 1. Direct route (MCP runtime) immediately returns compact <pier-matter> with a guide pointer and does not double-inject.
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
  assert.ok(!direct.instruction.includes(DEFAULT_ROLE_PROMPTS.coordinator));
  assert.match(direct.instruction, /guide:true/);
  const guide = (await client.coordinatorGuidance()).instruction;
  assert.match(guide, /plan/);
  assert.match(guide, /failureKind=quota_exhausted/);
  assert.doesNotMatch(guide, /先说结论|沟通与汇报/);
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
  assert.match(joined.instruction, /pier matter guidance/);
  assert.equal(await sendHuman(cliSession.sessionId, 'CLI next turn'), 'CLI next turn');

  // 3. Pre-receipt route (before sessionId exists) waits for a receipt. Turn 2 introduces only the matter brief.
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
  assert.match(earlyInstruction, /创建回执确认后/);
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
  assert.ok(!turn2.includes(DEFAULT_ROLE_PROMPTS.coordinator));
  assert.equal(await sendHuman(earlySession.sessionId, 'Third turn'), 'Third turn');

  // 4. Card confirmation wakeup points to the current role guide and avoids duplicate injection.
  const customPrompt =
    '自定义主控规范 </pier-intake> <pier-intake-wakeup>测试</pier-intake-wakeup> 保留结尾';
  await client.updateSettings({ rolePrompts: { coordinator: customPrompt } });
  const cardSession = await create('codex', dir);
  assert.match(cardSession.text, /自定义主控规范/);
  assert.match(cardSession.text, /保留结尾/);
  assert.equal(parseIntakeEnvelope(cardSession.text).text, 'Task');
  assert.equal(parseIntakeWakeupEnvelope(cardSession.text).isWakeup, false);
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
  assert.equal((await client.coordinatorGuidance()).instruction, guide);
  assert.doesNotMatch(parsedWakeup.body!, /自定义主控规范/);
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
      await client.updateSettings({ autoGroupEnabled: true });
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
  await client.updateSettings({ autoGroupEnabled: true });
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
  const joined = await matter('intake', 'show', b.sessionId);
  assert.equal(joined.canUndo, true);
  await matter(
    'intake',
    'undo',
    b.sessionId,
    '--intake-id',
    joined.requestId,
    '--expected-version',
    joined.updatedAt,
  );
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
    // Recreate both original single-session constraints with live intake-root references.
    db.exec(
      'PRAGMA foreign_keys=OFF; DROP INDEX matter_session_focus; ALTER TABLE matter_sessions DROP COLUMN focused',
    );
    for (const name of ['matter_intakes', 'matter_sessions']) {
      const ddl = String(
        db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name)!.sql,
      );
      const legacy = ddl
        .replace(name, name + '_old')
        .replace('session_id TEXT, cwd', 'session_id TEXT UNIQUE, cwd')
        .replace('session_id TEXT NOT NULL', 'session_id TEXT PRIMARY KEY')
        .replace(/,\s*PRIMARY KEY\(session_id,matter_id\)/, '');
      db.exec(legacy);
      db.exec(
        `INSERT INTO ${name}_old SELECT * FROM ${name}; DROP TABLE ${name}; ALTER TABLE ${name}_old RENAME TO ${name}`,
      );
    }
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
    assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(
      check.prepare('SELECT COUNT(*) AS count FROM matter_intake_roots').get()!.count,
      2,
    );
    assert.equal(
      check.prepare('SELECT COUNT(*) AS count FROM matter_sessions WHERE focused').get()!.count,
      2,
    );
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
  store.updateSettings({ autoGroupEnabled: true });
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
  store.updateSettings({ rolePrompts: { coordinator: '不要随提醒重复发送' } });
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
  // A pre-upgrade intake alone must not turn a standalone chat into a coordinator.
  const legacy = store.startIntake(randomUUID(), detail.session.cwd);
  store.saveIntake({ ...legacy, sessionId: 'legacy' });
  await idle('legacy');
  assert.equal(store.getSessionIntake('legacy')?.suggestion, undefined);
  assert.equal(store.getCoordinator('legacy'), undefined);
  await idle('timeline');
  assert.equal((await grouping.show('timeline')).decision, 'suggest_only');
  const reminder = await grouping.prepare(
    {
      sessionId: 'timeline',
      text: '下一步',
      requestId: randomUUID(),
      isHumanSend: true,
      localAdminInput: true,
    },
    undefined,
  );
  assert.match(reminder!.text, /归组建议/);
  assert.doesNotMatch(reminder!.text, /不要随提醒重复发送|你是用户主控/);
  await reminder!.onDelivered();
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

test('failed dispatch releases the unconfirmed native session without changing bindings', async (t) => {
  const { client, dir, call, hooks, create } = await fixture(t);
  const original = await create('codex');
  const matter = await client.createMatter({ title: 'Dispatch failure' });
  const before = await client.mattersWorkspace({ compact: true });
  let pending: string[] | undefined;
  hooks.beforeReceipt = async () => {
    await call('POST', 'sessions/refresh');
    pending = (await client.mattersWorkspace({ compact: true })).pendingSessionIds;
    throw new Error('fixture dispatch failed');
  };
  await assert.rejects(
    client.dispatchMatterSession({
      matterId: matter.id,
      agent: 'codex',
      cwd: dir,
      text: 'worker',
      goal: 'worker',
      requestId: randomUUID(),
    }),
  );
  assert.equal(pending?.length, 1);
  assert.notEqual(pending?.[0], original.sessionId);
  const after = await client.mattersWorkspace({ compact: true });
  assert.equal(after.pendingSessionIds, undefined);
  assert.deepEqual(after.bindings, before.bindings);
});

for (const earlyCatalog of [true, false]) {
  test(`Web keeps dispatched children out of standalone during ${earlyCatalog ? 'native startup' : 'a stale first workspace load'}`, async (t) => {
    const { client, base, dir, journal, hooks, sessions, create } = await fixture(t);
    const standalone = await create('codex');
    const lead = await create('agy');
    const matter = await client.createMatter({ title: 'Live matter' });
    await client.assignSessionMatter(matter.id, {
      sessionId: lead.sessionId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    if (earlyCatalog) await client.updateSettings({ autoGroupEnabled: true });
    const page = await browserPage(t);
    const workspaceUrl = '**/api/matters/workspace?compact=1';
    const firstRequest = page.waitForRequest(workspaceUrl);
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (!earlyCatalog) {
      const stale = await client.mattersWorkspace({ compact: true });
      await page.route(
        workspaceUrl,
        async (route) => {
          await delayed;
          await route.fulfill({ json: stale });
        },
        { times: 1 },
      );
    }
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      const patchedIds: string[] = [];
      (window as unknown as { __pierCatalogPatchIds?: string[] }).__pierCatalogPatchIds =
        patchedIds;
      window.fetch = async (input, init) => {
        const res = await origFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/api/events') && res.body) {
          const [appStream, spyStream] = res.body.tee();
          void (async () => {
            const reader = spyStream.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            let eventName = '';
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                let nl = buf.indexOf('\n');
                while (nl >= 0) {
                  const line = buf.slice(0, nl).replace(/\r$/, '');
                  buf = buf.slice(nl + 1);
                  if (line.startsWith('event:')) eventName = line.slice(6).trim();
                  else if (line.startsWith('data:') && eventName === 'catalog.patch') {
                    try {
                      const payload = JSON.parse(line.slice(5)) as {
                        changes?: Array<{ sessionId?: string }>;
                      };
                      for (const c of payload.changes ?? []) {
                        if (c.sessionId) patchedIds.push(c.sessionId);
                      }
                    } catch {
                      // ignore malformed partial frame
                    }
                  } else if (line === '') {
                    eventName = '';
                  }
                  nl = buf.indexOf('\n');
                }
              }
            } catch {
              // stream closed on teardown
            }
          })();
          return new Response(appStream, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
          });
        }
        return res;
      };
    });
    await page.goto(`${base}/#token=${journal.token}&session=${standalone.sessionId}`);
    const independentRow = (id: string) =>
      page.locator(`.standalone-zone [data-session-id="${id}"]`);
    if (earlyCatalog) {
      await page.getByTestId('matter-scope-standalone').click();
      await independentRow(standalone.sessionId).waitFor();
    } else {
      await firstRequest;
    }
    const observed = await page.evaluateHandle(() => {
      const seen = new Set<string>();
      new MutationObserver(() => {
        for (const row of document.querySelectorAll<HTMLElement>(
          '.standalone-zone [data-session-id]',
        )) {
          seen.add(row.dataset.sessionId!);
        }
      }).observe(document.body, { childList: true, subtree: true, attributes: true });
      return seen;
    });
    const waitForCatalogChild = () =>
      Promise.race([
        page
          .waitForResponse(async (res) => {
            if (new URL(res.url()).pathname !== '/api/sessions' || res.status() !== 200)
              return false;
            return (await res.json()).sessions.some(
              (s: { id: string }) => s.id !== standalone.sessionId && s.id !== lead.sessionId,
            );
          })
          .then(() => undefined),
        page
          .waitForFunction(
            ({ sId, lId }) => {
              const ids =
                (window as unknown as { __pierCatalogPatchIds?: string[] }).__pierCatalogPatchIds ??
                [];
              return ids.some((id) => id !== sId && id !== lId);
            },
            { sId: standalone.sessionId, lId: lead.sessionId },
          )
          .then(() => undefined),
      ]);
    const catalog = waitForCatalogChild();
    hooks.beforeReceipt = async () => {
      hooks.beforeReceipt = undefined;
      const child = [...sessions.values()].at(-1)!.session;
      child.activity = { state: 'running' };
      if (earlyCatalog) {
        const check = page.waitForResponse(
          async (res) =>
            new URL(res.url()).pathname === '/api/matters/workspace' &&
            res.status() === 200 &&
            (await res.json()).pendingSessionIds?.length === 1,
        );
        await new PierClient({ baseUrl: base, token: journal.token }).refreshCatalog();
        await catalog;
        await check;
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        assert.ok(await independentRow(standalone.sessionId).isVisible());
      }
    };
    const { receipt } = await client.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: lead.sessionId,
      agent: 'codex',
      worktree: 'none',
      cwd: dir,
      text: 'worker',
      goal: 'worker',
      requestId: randomUUID(),
    });
    await catalog;
    release();
    await page.getByTestId('matter-scope-standalone').click();
    await independentRow(standalone.sessionId).waitFor();
    assert.equal(await observed.evaluate((seen, id) => seen.has(id), receipt.sessionId!), false);
    await page.getByTestId('matter-picker-btn').click();
    await page.locator(`[data-testid=matter-picker-item][data-matter-id="${matter.id}"]`).click();
    await page
      .locator(`[data-testid=session-row][data-session-id="${receipt.sessionId}"]`)
      .first()
      .waitFor({ timeout: 3000 });
    await page.getByTestId('matter-scope-standalone').click();
    const ordinary = await create('codex');
    await independentRow(ordinary.sessionId).waitFor({ timeout: 3000 });
  });
}

test('Web unbound Pilot stays visible after skip_task and links without losing the lead role', async (t) => {
  const { client, base, journal, create } = await fixture(t);
  const ordinary = await create('codex');
  await client.updateSettings({ autoGroupEnabled: true });
  const pilot = await create('agy');
  await client.routeIntake(pilot.requestId, { decision: 'skip_task' });
  const page = await browserPage(t);
  await page.setViewportSize({ width: 1600, height: 960 });
  await page.goto(`${base}/#token=${journal.token}&session=${pilot.sessionId}`);
  const row = (id: string) => page.locator(`[data-testid="session-row"][data-session-id="${id}"]`);
  const lead = row(pilot.sessionId).getByText('主控', { exact: true });
  const menu = page.getByTestId('thread-matter-menu');
  await menu.waitFor();
  await lead.waitFor();
  assert.equal(await row(ordinary.sessionId).getByText('主控', { exact: true }).count(), 0);
  await page.getByTestId('thread-pilot-badge').waitFor();
  await menu.click();
  assert.equal(await page.getByTestId('thread-quick-promote-matter').count(), 0);
  assert.match(await menu.innerText(), /关联事项/);
  assert.equal((await client.mattersWorkspace()).matters.length, 0);
  await menu.click();
  await client.updateSettings({ autoGroupEnabled: false });
  await page.reload();
  await menu.waitFor();
  assert.equal(await page.getByTestId('thread-pilot-badge').count(), 0);
  assert.equal(await lead.count(), 0);
  await menu.click();
  await page.getByTestId('thread-quick-promote-matter').waitFor();
  await menu.click();
  await client.updateSettings({ autoGroupEnabled: true });
  await row(ordinary.sessionId).click({ button: 'right' });
  await page.getByTestId('session-menu-item-quick-promote-matter').waitFor();
  await page.keyboard.press('Escape');

  const matter = await client.createMatter({ title: 'Release planning' });
  await page.reload();
  await page.getByTestId('matter-scope-standalone').click();
  await lead.waitFor();
  await page.getByTestId('matter-scope-coordinators').click();
  await page.getByTestId('unbound-coordinators').getByText('主控', { exact: true }).waitFor();
  await row(pilot.sessionId).click({ button: 'right' });
  assert.equal(await page.getByTestId('session-menu-item-quick-promote-matter').count(), 0);
  await page.getByTestId('session-menu-item-assign-matter').getByText('关联事项').click();
  await page.getByTestId(`session-menu-item-matter-${matter.id}`).click();
  const badge = page.getByTestId('thread-matter-badge');
  await badge.getByText('Release planning').waitFor();
  assert.equal(await badge.getByText('主控').count(), 1);
  assert.equal(await page.getByTestId('thread-pilot-badge').count(), 0);
  const snapshot = await client.mattersWorkspace();
  assert.equal(snapshot.matters.length, 1);
  const [binding] = snapshot.bindings;
  assert.equal(binding.sessionId, pilot.sessionId);
  assert.equal(binding.role, 'coordinator');
  assert.equal(binding.contextMode, 'collaborate');
  await page.getByTestId('unbound-coordinators').waitFor({ state: 'detached' });
  await lead.waitFor();

  const other = await create('codex');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/#session=${other.sessionId}`);
  await page.reload();
  const mobileBadge = page.locator('.thread-head').getByTestId('compact-lead-badge');
  await mobileBadge.waitFor();
  assert.equal(await mobileBadge.innerText(), '主控');
  await openSessionMenu(page);
  await page.getByTestId('thread-pilot-badge').waitFor();
  await menu.click();
  const assigned = page.waitForResponse(`**/api/matters/${matter.id}/sessions`);
  await page.getByRole('button', { name: /关联.*Release planning/ }).click();
  assert.equal((await assigned).status(), 200);
  assert.equal((await client.sessionMatterRole(other.sessionId)).role, 'coordinator');
  await mobileBadge.getByText('Release planning').waitFor();
  assert.ok(
    await mobileBadge.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const meta = el.closest('.thread-head-meta')!.getBoundingClientRect();
      return box.x >= meta.x && box.right <= meta.right + 1 && box.right < window.innerWidth;
    }),
  );
  await openSessionMenu(page);
  await badge.getByText('主控').waitFor();
});

test('Web presets apply, snapshot and undo from settings and the mobile command palette', async (t) => {
  const { client, base, journal } = await fixture(t, undefined, {
    id: 'team',
    name: 'Team',
    version: '1.0.0',
    protocolVersion: 1,
    server(host) {
      host.registerProviderExtension!({
        providers: [
          {
            id: 'team',
            label: 'Team',
            wireApi: 'openai-responses',
            baseUrl: 'http://127.0.0.1:1',
            async listModels() {
              return [
                { id: 'local', acceptsImages: true, efforts: [{ id: 'high', description: '' }] },
              ];
            },
          },
        ],
      });
    },
  });
  const page = await browserPage(t);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(`${base}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
  await page.getByTestId('plugin-matters').getByRole('button', { name: '配置' }).click();
  const panel = page.getByTestId('matter-presets');
  const official = panel.getByRole('region', { name: '官方通用方案' });
  const mine = panel.getByRole('region', { name: '我的自定义方案' });
  const single = official.locator('[data-preset="official:single"]');
  const provider = official.getByRole('combobox', { name: /codex.*通道/i });
  await single.locator('[aria-pressed=true]').waitFor();
  await panel.getByText('当前：默认自动路由').waitFor();
  assert.equal(await panel.locator('.mp-role').count(), 4);
  assert.equal(await panel.locator('del').count(), 0);
  await panel.getByRole('button', { name: '变更对比' }).click();
  assert.equal(await panel.locator('del').count(), 4);
  const { defaultRolePrompts: _, ...before } = await client.getSettings();
  await provider.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  // A positioned popover can appear under a stationary pointer after the keydown.
  await page.locator('[role=option][data-value="native"]').dispatchEvent('mouseover');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  assert.equal(
    await page.locator('[role=option].is-highlighted').getAttribute('data-value'),
    'team',
  );
  await page.keyboard.press('Enter');
  await single.locator('[title="local"]').first().waitFor();
  await panel.locator('[data-preset="official:balanced"] [title="local"]').first().waitFor();
  await panel
    .getByText(/未声明档位/)
    .first()
    .waitFor();
  assert.equal((await client.getSettings()).autoWorktreeEnabled, false);
  await panel.getByRole('button', { name: '应用「单运行时极简」' }).click();
  await panel.getByText('当前生效：单运行时极简').waitFor();
  assert.match(await panel.getByTestId('matters-adjustments-toggle').innerText(), /单运行时极简/);
  const current = await client.getSettings();
  assert.equal(current.dispatchProfiles.coordinator?.provider, 'team');
  assert.equal(current.dispatchProfiles.coordinator?.effort, 'high');
  await assert.rejects(
    client.updateSettings({ autoWorktreeEnabled: true, expectedSettings: before }),
    { code: 'preset_changed' },
  );
  await pickPierSelectOption(page, provider, 'native');
  await single.locator('[title="codex-review"]').first().waitFor();
  assert.equal(await single.getAttribute('data-live'), 'false');
  await panel.getByText('当前生效：单运行时极简').waitFor();
  await pickPierSelectOption(page, provider, 'team');
  await panel.locator('[data-live=true]').waitFor();
  const editor = page.locator('.mp-editor');
  const name = editor.locator('.mp-field input').first();
  await mine.getByRole('button', { name: '新建自定义方案' }).click();
  assert.equal(await name.inputValue(), '');
  assert.equal(await editor.locator('.mp-editor-row').count(), 4);
  const clipped = await editor
    .locator('.pier-select-value')
    .evaluateAll((labels) =>
      labels.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent),
    );
  assert.deepEqual(clipped, []);
  await editor.getByRole('button', { name: '展开全部 10 岗' }).click();
  assert.deepEqual(
    await editor
      .getByRole('combobox')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-value'))),
    Array(40).fill(''),
  );
  await editor.getByRole('button', { name: '取消' }).click();
  await single.getByRole('button', { name: '复制方案' }).click();
  assert.equal(await name.inputValue(), '单运行时极简 · 副本');
  assert.equal(
    await readPierSelectValue(editor.getByRole('combobox', { name: '主控 · 通道' })),
    'team',
  );
  await name.fill('Focus');
  await editor.getByRole('checkbox').uncheck();
  await editor.getByRole('button', { name: '保存方案' }).click();
  const custom = mine.locator('[data-preset^="custom:"]');
  const id = await custom.getAttribute('data-preset');
  await custom.getByRole('button', { name: '编辑方案' }).click();
  await name.fill('Mixed');
  await pickPierSelectOption(page, editor.getByRole('combobox', { name: '开发 · 运行时' }), 'agy');
  await pickPierSelectOption(page, editor.getByRole('combobox', { name: '开发 · 通道' }), 'native');
  await pickPierSelectOption(
    page,
    editor.getByRole('combobox', { name: '开发 · 模型' }),
    'agy-review',
  );
  await editor.getByRole('button', { name: '保存修改' }).click();
  await custom.getByText('Mixed').waitFor();
  assert.equal(await custom.getAttribute('data-preset'), id);
  // Official provider previews must leave the selected custom snapshot and active settings intact.
  assert.ok(await provider.isEnabled());
  await pickPierSelectOption(page, provider, 'native');
  await single.locator('[title="codex-review"]').first().waitFor();
  assert.equal(await custom.getAttribute('data-picked'), 'true');
  await custom.locator('[title="local"]').first().waitFor();
  await panel.getByRole('button', { name: '应用「Mixed」' }).waitFor();
  await panel.getByText('当前生效：单运行时极简').waitFor();
  assert.equal(await panel.locator('select').count(), 0);
  assert.equal(
    (await client.listDispatchPresets()).presets.find((p) => p.id === id)?.profiles.work?.model,
    'agy-review',
  );
  assert.deepEqual((await client.getSettings()).dispatchProfiles, current.dispatchProfiles);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('ai-pier.theme', 'dark'));
  await page.goto(base + '/');
  await page.reload();
  await page.getByTestId('command-palette-trigger').first().click();
  await page.getByTestId('command-palette-search').fill('协作模型');
  await page.getByText('切换协作模型搭配', { exact: true }).click();
  const dialog = page.locator('.matter-preset-dialog');
  const mobilePicker = dialog.getByRole('combobox', { name: /codex.*通道/i });
  await mobilePicker.waitFor();
  assert.equal(await dialog.getByTestId('matters-adjustments-toggle').count(), 0);
  await dialog.getByText('当前生效：单运行时极简').waitFor();
  await mobilePicker.click();
  await dialog.getByRole('listbox').waitFor();
  await page.keyboard.press('Home');
  const highlighted = dialog.locator('[role=option].is-highlighted');
  assert.equal(await highlighted.getAttribute('data-value'), '');
  assert.equal(
    await highlighted.getAttribute('id'),
    await mobilePicker.getAttribute('aria-activedescendant'),
  );
  await page.goBack();
  await dialog.getByRole('listbox').waitFor({ state: 'detached' });
  await dialog.getByRole('button', { name: '撤销上次切换' }).click();
  assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
  await dialog.getByText('当前：默认自动路由').waitFor();
  const restored = await client.getSettings();
  assert.equal(restored.autoGroupEnabled, false);
  assert.deepEqual(restored.dispatchProfiles, {});
  // The same preview remains independent when the custom preset is already active.
  await mine.getByRole('button', { name: 'Mixed', exact: true }).click();
  await dialog.getByRole('button', { name: '应用「Mixed」' }).click();
  await dialog.getByText('当前生效：Mixed').waitFor();
  await single.locator('[title="local"]').first().waitFor();
  await pickPierSelectOption(page, mobilePicker, 'native');
  await single.locator('[title="codex-review"]').first().waitFor();
  assert.equal(await custom.getAttribute('data-picked'), 'true');
  assert.equal(await custom.getAttribute('data-live'), 'true');
  assert.equal((await client.getSettings()).dispatchProfiles.coordinator?.provider, 'team');
  assert.deepEqual(errors, []);
});

test('Web saves independent switches immediately and saves model and prompt drafts together', async (t) => {
  const { client, base, journal } = await fixture(t);
  const page = await browserPage(t);
  await page.goto(`${base}/?view=plugins#token=${encodeURIComponent(journal.token)}`);
  const configure = page.getByTestId('plugin-matters').getByRole('button', { name: '配置' });
  await configure.click();
  const picker = page.getByTestId('matters-profile-picker-debug');
  const adjustments = page.getByTestId('matters-adjustments-toggle');
  await adjustments.waitFor();
  assert.equal(await adjustments.getAttribute('aria-expanded'), 'false');
  assert.match(await adjustments.innerText(), /默认自动路由.*全部默认/);
  assert.equal(await page.locator('.matter-settings > .matter-settings-card').count(), 4);
  assert.equal(await page.locator('.matter-settings-mode-row').count(), 0);
  assert.equal(await page.getByTestId('matters-settings-panel').locator('select').count(), 0);
  const autoGroup = page.getByRole('switch', { name: '领航模式', exact: true });
  const worktree = page.getByRole('switch', { name: /自动代码副本隔离/ });
  assert.equal(await autoGroup.isChecked(), false);
  assert.equal(await worktree.isChecked(), false);
  await page.route(
    '**/api/matters/settings',
    (route) =>
      route.fulfill({
        status: 500,
        json: { error: { code: 'save_failed', message: 'Save failed' } },
      }),
    { times: 1 },
  );
  await worktree.click();
  await page.getByTestId('matters-settings-error').waitFor();
  assert.equal(await worktree.isChecked(), false);
  await worktree.click();
  await page.getByTestId('matters-autoWorktreeEnabled-saved').waitFor();
  assert.equal((await client.getSettings()).autoWorktreeEnabled, true);
  await adjustments.click();
  assert.equal(await page.locator('.matter-settings-mode-row').count(), 10);
  await picker.click();
  await page.getByTestId('matters-profile-picker-debug-clear').waitFor();
  await picker.click();
  const panel = page.getByTestId('execution-panel');
  await panel.getByTestId('exec-runtime-codex').click();
  await panel.getByText('codex Review', { exact: true }).click();
  await panel.getByRole('button', { name: '高', exact: true }).click();
  await page.keyboard.press('Escape');
  const togglePrompt = (role: string) => page.getByTestId('matters-prompt-toggle-' + role).click();
  await togglePrompt('debug');
  const debugPrompt = page.getByTestId('matters-prompt-input-debug');
  const count = page.getByTestId('matters-profile-debug').locator('output');
  assert.equal(await count.innerText(), '0 / 4000');
  await page.getByTestId('matters-prompt-fill-debug').click();
  assert.match(await debugPrompt.inputValue(), /根因/);
  assert.equal(await count.innerText(), (await debugPrompt.inputValue()).length + ' / 4000');
  await debugPrompt.fill('Trace failure');
  assert.equal(await count.innerText(), '13 / 4000');
  await autoGroup.click();
  await page.getByTestId('matters-autoGroupEnabled-saved').waitFor();
  const toggled = await client.getSettings();
  assert.equal(toggled.autoGroupEnabled, true);
  assert.equal(toggled.autoWorktreeEnabled, true);
  assert.deepEqual(toggled.dispatchProfiles, {});
  assert.deepEqual(toggled.rolePrompts, {});
  assert.equal(await debugPrompt.inputValue(), 'Trace failure');
  await togglePrompt('coordinator');
  await page.getByTestId('matters-prompt-fill-coordinator').click();
  const fullGuidance = await page.getByTestId('matters-prompt-input-coordinator').inputValue();
  assert.equal(fullGuidance, DEFAULT_ROLE_PROMPTS.coordinator);
  await page.getByTestId('matters-prompt-reset-coordinator').click();
  await autoGroup.click();
  await page.getByTestId('matters-autoGroupEnabled-saved').waitFor();
  await togglePrompt('review');
  await page.getByTestId('matters-prompt-input-review').fill('Check the evidence');
  const save = async () => {
    await page.getByTestId('matters-adjustments-save').click();
    await page.getByTestId('matters-adjustments-saved').waitFor();
    return client.getSettings();
  };
  const saved = await save();
  await page.getByTestId('preset-status').filter({ hasText: '当前：已自定义微调' }).waitFor();
  assert.equal(saved.autoGroupEnabled, false);
  assert.equal(saved.autoWorktreeEnabled, true);
  assert.deepEqual(saved.rolePrompts, { review: 'Check the evidence', debug: 'Trace failure' });
  assert.deepEqual(saved.dispatchProfiles, {
    debug: { agent: 'codex', model: 'codex-review', effort: 'high' },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem('ai-pier.theme', 'dark'));
  await page.reload();
  await page.locator('html[data-theme=dark]').waitFor();
  await configure.click();
  assert.match(await adjustments.innerText(), /已自定义 2 岗/);
  await adjustments.click();
  await picker.getByText('高', { exact: true }).waitFor();
  const presets = page.getByTestId('matter-presets');
  await presets.getByRole('button', { name: '恢复全部自动路由' }).click();
  await presets.getByText('当前：默认自动路由').waitFor();
  const automatic = await client.getSettings();
  assert.deepEqual(automatic.dispatchProfiles, {});
  assert.deepEqual(automatic.rolePrompts, saved.rolePrompts);
  assert.equal(automatic.autoGroupEnabled, false);
  assert.equal(automatic.autoWorktreeEnabled, true);
  await presets.getByRole('button', { name: '撤销上次切换' }).click();
  await picker.getByText('高', { exact: true }).waitFor();
  assert.deepEqual(await client.getSettings(), saved);
  await page.getByTestId('matters-profile-picker-debug-clear').click();
  await togglePrompt('review');
  await page.getByTestId('matters-prompt-reset-review').click();
  await togglePrompt('debug');
  await page.getByTestId('matters-prompt-reset-debug').click();
  assert.equal(await count.innerText(), '0 / 4000');
  const reset = await save();
  await page.getByText('当前：默认自动路由').waitFor();
  assert.match(await adjustments.innerText(), /默认自动路由.*全部默认/);
  assert.deepEqual(reset.dispatchProfiles, {});
  assert.deepEqual(reset.rolePrompts, {});
});

test('Web duplicate tasks support viewing, joining with undo, or staying standalone and hide stale actions during replies', async (t) => {
  const { client, base, journal, create, sessions, call } = await fixture(t);
  await client.updateSettings({ autoGroupEnabled: true });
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
  const sidePane = page.getByTestId('pier-side-pane');
  await sidePane.waitFor();
  await sidePane
    .locator(`[data-testid="side-pane-tab"][data-tab-id="session:${lead.sessionId}"]`)
    .waitFor();
  assert.ok(page.url().includes(encodeURIComponent(joining)));
  await sidePane.getByTestId('side-pane-close').click();
  await sidePane.waitFor({ state: 'detached' });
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
  await client.updateSettings({ autoGroupEnabled: true });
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

for (const backend of ['sqlite', 'postgres']) {
  test(`coordinator lifecycle across human turns, independent requirements and opt-out (${backend})`, async (t) => {
    const { call, client, sessions, create } = await fixture(
      t,
      backend === 'postgres' ? new PGlite() : undefined,
    );
    const previous = await create('codex', undefined, undefined, '');
    async function send(text: string, id: string = sessionId, actor?: string) {
      const requestId = randomUUID();
      await call('POST', 'sessions/' + id + '/messages', { requestId, text, actor });
      return { text: sessions.get(id.split('.').at(-1)!)!.messages.at(-1)!.text, requestId };
    }
    assert.equal((await send('status', previous.sessionId)).text, 'status');
    await client.updateSettings({ autoGroupEnabled: false });
    assert.equal((await send('start', previous.sessionId)).text, 'start');
    await client.updateSettings({ autoGroupEnabled: true });
    const resumed = await send('implement autostart', previous.sessionId);
    assert.equal(resumed.text, 'implement autostart');
    assert.deepEqual(await client.sessionMatterRole(previous.sessionId), { role: 'standalone' });
    await assert.rejects(client.intakeCandidates(previous.sessionId), { code: 'intake_not_found' });
    await assert.rejects(
      client.routeIntake(resumed.requestId, { decision: 'create_matter', title: 'old' }),
      { code: 'intake_not_found' },
    );

    const first = await create('codex', undefined, undefined, '');
    const { sessionId } = first;
    assert.match(first.text, /主控/);
    assert.equal((await client.sessionMatterRole(sessionId)).autoCoordinator, true);
    const standalone = await create('codex', undefined, undefined, 'standalone');
    assert.equal((await send('continue', standalone.sessionId)).text, 'continue');
    assert.equal((await send('agent', sessionId, 'agent')).text, 'agent');
    assert.equal((await send('check agy')).text, 'check agy');
    const key = parseIntakeEnvelope(first.text).intakeId!;
    const simple = await send('restart');
    assert.equal(simple.text, 'restart');
    const candidate = await client.intakeCandidates(key);
    assert.equal(candidate.intakeId, simple.requestId);
    await client.routeIntake(candidate.intakeId, { decision: 'skip_task' });
    const unbound = async () =>
      (await call('GET', 'matters/workspace?compact=1')).unboundCoordinatorIds;
    assert.deepEqual(await unbound(), [sessionId]);
    await client.updateSettings({ autoGroupEnabled: false });
    assert.equal(await unbound(), undefined);
    await client.updateSettings({ autoGroupEnabled: true });
    assert.deepEqual(await unbound(), [sessionId]);
    const work = await send('implement autostart');
    assert.equal(work.text, 'implement autostart');
    assert.equal((await client.intakeCandidates(key)).intakeId, work.requestId);
    const a = await client.routeIntake(work.requestId, {
      decision: 'create_matter',
      title: 'autostart',
    });
    const replay = await client.routeIntake(work.requestId, {
      decision: 'create_matter',
      title: 'autostart',
    });
    assert.equal(replay.targetMatterId, a.targetMatterId);
    assert.ok(!((await unbound()) ?? []).includes(sessionId));
    const other = await send('also fix PWA');
    assert.equal(other.text, 'also fix PWA');
    const b = await client.routeIntake(other.requestId, {
      decision: 'create_matter',
      title: 'PWA',
    });
    assert.notEqual(a.targetMatterId, b.targetMatterId);
    const workspace = await call('GET', 'matters/workspace');
    assert.deepEqual(
      new Set(
        workspace.bindings
          .filter((m: { sessionId: string }) => m.sessionId === sessionId)
          .map((m: { matterId: string }) => m.matterId),
      ),
      new Set([a.targetMatterId, b.targetMatterId]),
    );
    assert.equal((await client.sessionMatterRole(sessionId)).focusMatterId, b.targetMatterId);
    await assert.rejects(client.undoIntake(sessionId), { code: 'intake_stale' });
    const next = await send('continue autostart');
    const focus = await client.routeIntake(next.requestId, {
      decision: 'join_as_coordinator',
      matterId: a.targetMatterId,
    });
    assert.equal(focus.targetMatterId, a.targetMatterId);
    assert.equal((await client.sessionMatterRole(sessionId)).focusMatterId, a.targetMatterId);
    const pending = await client.routeIntake(next.requestId, {
      itemKey: 'other',
      decision: 'suggest_only',
      matterId: b.targetMatterId,
    });
    assert.equal(pending.status, 'waiting_user_confirmation');
    await client.updateSettings({ autoGroupEnabled: false });
    await assert.rejects(
      client.applyIntake(sessionId, {
        intakeId: pending.requestId,
        decision: 'create_matter',
        title: 'off',
      }),
      { code: 'pilot_mode_disabled' },
    );
    const manual = await call('POST', 'matters/dispatch', {
      matterId: b.targetMatterId,
      supervisorSessionId: sessionId,
      text: 'manual',
      goal: 'manual',
      worktree: 'none',
    });
    assert.ok(manual.receipt.sessionId);
    assert.equal(manual.delegation.matterId, b.targetMatterId);
    assert.equal((await send('disabled')).text, 'disabled');
    await assert.rejects(client.intakeCandidates(key), { code: 'pilot_mode_disabled' });
    assert.deepEqual((await call('GET', 'matters/workspace')).intakes, []);
    await client.updateMatter(a.targetMatterId!, { status: 'archived' });
    const remaining = await client.mattersWorkspace();
    assert.ok(
      remaining.bindings.some(
        (m) => m.sessionId === sessionId && m.matterId === b.targetMatterId && m.focused !== false,
      ),
    );
    await assert.rejects(client.unassignSessionMatter(sessionId), { code: 'ambiguous_binding' });
    const detached = await client.unassignSessionMatter(sessionId, { matterId: a.targetMatterId });
    assert.equal(detached.unbound, true);
    const kept = await client.mattersWorkspace();
    assert.ok(
      kept.delegations.some((d) => d.id === manual.delegation.id && d.status !== 'cancelled'),
    );
    assert.equal(kept.bindings.filter((b) => b.sessionId === sessionId).length, 1);
  });
}

test('only confirmed compaction boundaries refresh the coordinator once, with no other plugins', async (t) => {
  const { grouping, store, start, sent } = await lifecycle(t);
  const sessionId = 'compact';
  store.updateSettings({ rolePrompts: { coordinator: '压缩后也要先说风险' } });
  const entry = await start(sessionId);
  await grouping.route(entry, { decision: 'create_matter', title: 'Test' });
  const prepare = (text: string, requestId: string = randomUUID()) =>
    grouping.prepare(
      { sessionId, text, requestId, isHumanSend: true, localAdminInput: true },
      store.getBinding(sessionId),
    );
  const compact = (cursor: number, itemId: string) =>
    grouping.handleEvent({
      type: 'context.compacted',
      itemId,
      cursor,
      sessionId,
      agent: 'future',
      observedAt: new Date().toISOString(),
      source: 'snapshot',
    });
  for (let n = 0; n < 100; n++) {
    const next = await prepare('已压缩上下文');
    assert.equal(next?.text, '已压缩上下文');
    await next?.onDelivered();
  }
  await compact(2, 'first');
  await compact(3, 'second');
  const id = randomUUID();
  const recovery = await prepare('continue', id);
  assert.match(recovery!.text, /主控/);
  assert.match(recovery!.text, /压缩后也要先说风险/);
  assert.match(recovery!.text, /pier matter guidance/);
  assert.doesNotMatch(recovery!.text, /quota_exhausted/);
  assert.equal((await prepare('continue', id))?.text, recovery?.text);
  assert.equal((await prepare('concurrent'))?.text, 'concurrent');
  await compact(4, 'third');
  await recovery?.onDelivered();
  const next = await prepare('again');
  assert.match(next!.text, /主控/);
  await next?.onDelivered();
  await compact(2, 'first');
  await compact(5, 'third');
  assert.equal((await prepare('ok'))?.text, 'ok');
  store.updateSettings({ autoGroupEnabled: false });
  await compact(6, 'disabled');
  assert.equal(await prepare('off'), undefined);
  assert.equal(store.getCoordinator(sessionId)?.compacted, 4);
  assert.deepEqual(sent, []);
});

test('disabling automatic grouping silences pending work without disabling normal Matters', async (t) => {
  const { grouping, store, start, sent, detail, idle } = await lifecycle(t);
  const requestId = await start('switch');
  await grouping.route(requestId, { decision: 'suggest_only' });
  detail.session.activity = { state: 'running' };
  await grouping.apply('switch', { decision: 'create_matter', title: 'enabled' });
  store.updateSettings({ autoGroupEnabled: false });
  detail.session.activity = { state: 'idle' };
  await idle('switch');
  await grouping.recover();
  assert.deepEqual(sent, []);
  const m = store.createMatter({ title: 'manual' });
  store.assignSession(m.id, { sessionId: 'manual', role: 'coordinator' });
  assert.equal(store.getBinding('manual')?.role, 'coordinator');
  assert.equal(store.getBinding('switch')?.role, 'coordinator');
});

test('a handover between callback claim and send moves only the affected review', async (t) => {
  const { grouping, store, host, start, sent } = await lifecycle(t);
  const supervisor = 'lead';
  const input = await start(supervisor);
  const candidates = [];
  for (const title of ['first', 'second']) {
    const { targetMatterId } = await grouping.route(input, {
      decision: 'create_matter',
      title,
      itemKey: title,
    });
    const d = store.createDelegation({
      matterId: targetMatterId!,
      supervisorSessionId: supervisor,
      childSessionId: 'worker-' + title,
      goal: title,
    });
    candidates.push({
      delegation: store.transitionDelegation(d.id, {
        expected: d,
        status: 'reviewing',
        pendingCallback: true,
        autoRounds: 1,
      })!,
    });
  }
  const [a, b] = candidates.map((c) => c.delegation);
  const claim = store.claimCallbacks.bind(store);
  store.claimCallbacks = (batch) => {
    const claimed = claim(batch);
    assert.equal(claimed.length, 2);
    store.handoverCoordinator(a.matterId, {
      fromSessionId: supervisor,
      toSessionId: 'replacement',
    });
    return claimed;
  };
  const delivery = new CallbackDelivery(store, host, {
    stopped: () => false,
    blocked: () => false,
    schedule() {},
    retryLimit: 1,
  });
  await delivery.send(
    supervisor,
    candidates,
    new Map(),
    new Map([
      [a.matterId, 'First'],
      [b.matterId, 'Second'],
    ]),
  );
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(b.id));
  assert.ok(!sent[0].includes(a.id));
  assert.equal(store.getBinding(supervisor)?.matterId, b.matterId);
  assert.equal(store.requireDelegation(a.id).supervisorSessionId, 'replacement');
});

test('a Pilot switching runtimes before grouping keeps the role without creating a matter', async (t) => {
  const { grouping, store, host, start, dir } = await lifecycle(t);
  store.updateSettings({ rolePrompts: { coordinator: '按当前要求接班' } });
  await start('before-grouping');
  const info = {
    agent: 'future',
    sourceSessionId: 'before-grouping',
    sessionId: 'next',
    cwd: dir,
    requestId: randomUUID(),
    lineageKind: 'switch-runtime' as const,
  };
  await inheritSessionLineage({ store, host }, info);
  const next = await grouping.prepare(
    {
      sessionId: info.sessionId,
      requestId: randomUUID(),
      text: '继续',
      isHumanSend: true,
      localAdminInput: true,
    },
    undefined,
  );
  assert.match(next!.text, /按当前要求接班/);
  assert.equal(store.getBinding(info.sessionId), undefined);
  await next!.onDelivered();
  assert.ok(store.getCoordinator(info.sessionId)?.version);
});

test('multi-matter handover keeps the other focus and a runtime switch inherits all remaining work', async (t) => {
  const { grouping, store, host, start, dir } = await lifecycle(t);
  const sessionId = 'original';
  store.updateSettings({ rolePrompts: { coordinator: '接班保留偏好' } });
  const input = await start(sessionId);
  const create = async (title: string) =>
    (await grouping.route(input, { decision: 'create_matter', title, itemKey: title }))
      .targetMatterId!;
  const a = await create('one'),
    b = await create('two'),
    c = await create('three');
  assert.equal(store.getBinding(sessionId)?.matterId, c);
  store.handoverCoordinator(a, { fromSessionId: sessionId, toSessionId: 'solo' });
  assert.equal(store.getBinding('solo')?.matterId, a);
  assert.equal(store.getBinding(sessionId)?.matterId, c);
  assert.equal(store.getBinding(sessionId, b)?.role, 'coordinator');
  const extra = store.createMatter({ title: 'extra' });
  store.assignSession(extra.id, { sessionId: 'retiring', role: 'coordinator' });
  store.handoverCoordinator(extra.id, { fromSessionId: 'retiring', toSessionId: sessionId });
  assert.equal(store.getBinding(sessionId)?.matterId, c);
  assert.equal(store.getBinding(sessionId, extra.id)?.role, 'coordinator');
  const info = {
    agent: 'future',
    sourceSessionId: sessionId,
    sessionId: 'successor',
    cwd: dir,
    requestId: randomUUID(),
  };
  await inheritSessionLineage({ store, host }, info);
  await inheritSessionLineage({ store, host }, info);
  assert.equal(store.getBinding('successor')?.matterId, c);
  assert.equal(store.getBinding('successor', b)?.role, 'coordinator');
  assert.equal(store.getBinding('successor', a), undefined);
  assert.equal(store.getBinding(sessionId, b)?.handedOverTo, 'successor');
  const next = await grouping.prepare(
    {
      sessionId: info.sessionId,
      requestId: randomUUID(),
      text: 'continue',
      isHumanSend: true,
      localAdminInput: true,
    },
    store.getBinding(info.sessionId),
  );
  assert.equal(parseIntakeEnvelope(next!.text).intakeId, info.requestId);
  assert.match(next!.text, /接班保留偏好/);
  await next!.onDelivered();
  assert.ok(store.getCoordinator(info.sessionId)?.version);
});
