import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { routingStandardRoles } from '../packages/core/src/routing.ts';
import { makeDirectPluginDb, withPluginDatabase } from './helpers/plugin-db.ts';
import { chromium } from 'playwright';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type NativeDetail,
  type PierMcpAccess,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  cleanupWorktree,
  collectGitBaseline,
  collectDiffFromCommit,
  normalizeWorktreeBranch,
} from '../plugins/matters/src/worktree.ts';
import {
  createMattersPlugin,
  MattersClient,
  parseMatterEnvelope,
} from '../plugins/matters/src/index.ts';
import { parseExperimentalSettings } from '../plugins/matters/src/store-logic.ts';
import { resolveReadOnlyDispatchPermissionMode } from '../plugins/matters/src/routes/dispatch.ts';

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, timeout: 15_000, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } },
  );
  return stdout.trim();
}

async function fixture(t: TestContext, failure?: string, pg?: PGlite) {
  const dir = await mkdtemp(join(tmpdir(), 'pier-dispatch-'));
  const repo = join(dir, 'repo');
  const worktreeBase = join(dir, 'copies');
  await mkdir(repo);
  await git(repo, 'init');
  await git(repo, 'checkout', '-b', 'main');
  await writeFile(join(repo, 'file.txt'), 'original');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'initial baseline');
  const journal = new SendJournal(dir);
  const sessions = new Map<string, NativeDetail>();
  const unlisted = new Set<string>();
  const launches = new Map<
    string,
    { agent: string; cwd: string; text: string; settings?: ReplySettings; pierMcp?: PierMcpAccess }
  >();
  function adapter(agent: string, modes: string[], supportsPierMcp = true): Adapter {
    const own = new Set<string>();
    return {
      agent,
      supportsPierMcp,
      supportedWireApis: ['openai-responses'],
      async permissionModes() {
        return modes.map((id) => ({ id, label: id, description: id }));
      },
      async list() {
        return [...own].filter((id) => !unlisted.has(id)).map((id) => sessions.get(id)!.session);
      },
      async lookup(id) {
        return sessions.get(id)!.session;
      },
      async read(id) {
        return structuredClone(sessions.get(id)!);
      },
      async create(cwd, text, _images, settings, input) {
        if (failure && text.startsWith('Do task')) throw new PierError(failure, 'test', 500);
        const nativeId = randomUUID();
        own.add(nativeId);
        launches.set(nativeId, { agent, cwd, text, settings, pierMcp: input?.pierMcp });
        sessions.set(nativeId, {
          session: {
            nativeId,
            cwd,
            title: 'fixture',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' },
          },
          access: { mode: 'reply' },
          messages: [{ id: randomUUID(), role: 'user', text }],
          replySelection: settings,
        });
        return { nativeId, turnId: randomUUID() };
      },
      async send(nativeId) {
        return { nativeId, turnId: randomUUID() };
      },
    };
  }
  const planOnly = adapter('plan-only-full', [
    'default',
    'accept-edits',
    'auto',
    'plan',
    'full-access',
  ]);
  const service = new PierService(
    [
      adapter('source', ['full-access', 'plan', 'read-only']),
      adapter('other', ['read-only', 'full-access'], false),
      planOnly,
      adapter('claude-like', ['dontAsk', 'acceptEdits', 'plan', 'bypassPermissions']),
      adapter('plan-no-full', ['default', 'plan']),
      adapter('no-readonly', ['default', 'full-access']),
      adapter('plain', [], false),
    ].map((adapter) => ({ adapter, source: dir })),
    () => true,
  );
  const providers = new ProviderStore(dir, {});
  const server = buildServer({
    providers,
    journal,
    service,
    webRoot: resolve('apps/web/dist'),
    plugins: [
      withPluginDatabase(
        createMattersPlugin({ worktreeBase }),
        pg && makeDirectPluginDb(pg, 'public'),
      ),
    ],
  });
  t.after(async () => {
    await server.close();
    await pg?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const client = new MattersClient(api);
  assert.deepEqual(
    (await api.requestJson<{ failures: unknown[] }>('/api/plugins/diagnostics')).failures,
    [],
  );
  const matterId = (await client.createMatter({ title: 'Example' })).id;
  const { sessionId, nativeId } = await api.requestJson<{ sessionId: string; nativeId: string }>(
    '/api/sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: randomUUID(),
        agent: 'source',
        cwd: repo,
        text: 'Lead',
        settings: {
          provider: 'lead',
          model: 'original',
          effort: 'low',
          permissionMode: 'full-access',
        },
        pluginData: { matters: { matterId, role: 'coordinator' } },
      }),
    },
  );
  const input = {
    matterId,
    supervisorSessionId: sessionId,
    text: 'Do task',
    goal: 'Goal',
    acceptanceCriteria: 'Verified',
  };
  async function dispatch(
    extra: Partial<Parameters<MattersClient['dispatchMatterSession']>[0]> = {},
  ) {
    const result = await client.dispatchMatterSession({ ...input, ...extra });
    assert.ok(result.delegation);
    return {
      ...result,
      delegation: result.delegation,
      launch: launches.get(result.receipt.nativeId)!,
    };
  }
  return {
    dir,
    providers,
    repo,
    worktreeBase,
    api,
    journal,
    baseUrl,
    input,
    client,
    dispatch,
    launches,
    sessions,
    unlisted,
    planOnly,
    lead: sessions.get(nativeId)!,
  };
}

test('unsupported explicit MCP fails before creating a managed worktree', async (t) => {
  const { dispatch, repo, worktreeBase } = await fixture(t);
  const before = await git(repo, 'worktree', 'list', '--porcelain');
  await assert.rejects(dispatch({ agent: 'other', pierMcp: 'read-write', worktree: 'create' }), {
    status: 409,
    code: 'pier_mcp_unavailable',
  });
  assert.equal(await git(repo, 'worktree', 'list', '--porcelain'), before);
  await assert.rejects(readdir(worktreeBase), { code: 'ENOENT' });
});

test('disabled experiments keep ordinary prompts and inheritance, explicit modes are always read-only', async (t) => {
  const { repo, client, dispatch, launches, lead } = await fixture(t);
  await client.updateExperimentalSettings({
    autoGroupEnabled: true,
    dispatchProfiles: { work: { agent: 'other', provider: 'override' } },
    rolePrompts: { work: 'ignored' },
  });
  const work = await dispatch();
  assert.equal(work.launch.cwd, repo);
  assert.equal(work.delegation.worktreeManaged, false);
  assert.equal(work.launch.agent, 'source');
  assert.deepEqual(work.launch.settings, lead.replySelection);
  assert.match(work.launch.text, /执行成员/);
  assert.doesNotMatch(work.launch.text, /ignored/);
  const before = launches.size;
  for (const mode of ['review', 'plan'] as const) {
    await assert.rejects(dispatch({ agent: 'plain', mode }), {
      code: 'permission_mode_unavailable',
      status: 409,
    });
  }
  assert.equal(launches.size, before);
  const plan = await dispatch({
    mode: 'plan',
    settings: { permissionMode: 'full-access' },
    pierMcp: 'read-write',
  });
  assert.equal(plan.launch.settings?.permissionMode, 'plan');
  assert.equal(plan.launch.pierMcp, 'read');
  assert.match(plan.launch.text, /当前为只读权限，严禁修改文件或调用写工具/);
  assert.match(plan.launch.text, /initial baseline/);
  assert.equal((await dispatch({ mode: 'review' })).launch.settings?.permissionMode, 'read-only');
  const fallback = await dispatch({ agent: 'other', mode: 'plan' });
  assert.equal(fallback.launch.settings?.permissionMode, 'read-only');
  assert.equal(fallback.launch.pierMcp, undefined);
  assert.match(fallback.launch.text, /pier matter show/);
  lead.replySelection = { permissionMode: 'read-only' };
  await assert.rejects(dispatch({ settings: { permissionMode: 'full-access' } }), { status: 409 });
  await assert.rejects(dispatch({ agent: 'plain' }), { status: 409 });
});

test('analysis modes use independent presets, stay read-only and supply their report to review', async (t) => {
  const { client, dispatch, repo, sessions, planOnly } = await fixture(t);
  await client.updateExperimentalSettings({
    enabled: true,
    dispatchProfiles: { work: { agent: 'other' } },
    rolePrompts: { work: 'Implementation only' },
  });
  for (const mode of ['debug', 'triage', 'visual', 'architecture'] as const) {
    const child = await dispatch({ mode, worktree: 'auto', pierMcp: 'read-write' });
    assert.equal(child.delegation.dispatchMode, mode);
    assert.equal(child.launch.agent, 'source');
    assert.equal(child.launch.settings?.permissionMode, 'read-only');
    assert.equal(child.launch.pierMcp, 'read');
    assert.equal(child.launch.cwd, repo);
    assert.equal(child.worktree?.managed, false);
    assert.ok(child.launch.text.includes('mode=' + mode));
    assert.match(child.launch.text, /当前为只读权限/);
    assert.doesNotMatch(child.launch.text, /Implementation only/);
  }
  planOnly.createModels = async () => ({
    controls: { model: true, effort: true },
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Neon',
        defaultEffort: 'medium',
        efforts: [
          { id: 'medium', description: 'Medium' },
          { id: 'high', description: 'High' },
        ],
      },
    ],
  });
  await client.updateExperimentalSettings({
    dispatchProfiles: {
      debug: { agent: 'plan-only-full', model: 'gemini-4-neon', effort: 'high' },
    },
    rolePrompts: { debug: 'Trace the cause' },
  });
  await assert.rejects(dispatch({ mode: 'debug', agent: 'no-readonly' }), {
    code: 'permission_mode_unavailable',
  });
  const debug = await dispatch({ mode: 'debug' });
  assert.equal(debug.launch.agent, 'plan-only-full');
  assert.equal(debug.launch.settings?.model, 'gemini-4-neon');
  assert.equal(debug.launch.settings?.effort, 'high');
  assert.equal(debug.launch.settings?.permissionMode, 'plan');
  assert.equal(debug.launch.pierMcp, 'read');
  assert.match(debug.launch.text, /Trace the cause/);
  assert.match(debug.launch.text, /当前为只读权限/);
  assert.equal((await dispatch({ mode: 'debug', agent: 'source' })).launch.agent, 'source');
  sessions.get(debug.receipt.nativeId)!.messages.push({
    id: randomUUID(),
    role: 'assistant',
    text: 'Evidence from logs',
  });
  const review = await dispatch({ mode: 'review', targetDelegationId: debug.delegation.id });
  assert.match(review.launch.text, /Evidence from logs/);
  await client.updateExperimentalSettings({ enabled: false });
  const disabled = await dispatch({ mode: 'debug' });
  assert.equal(disabled.launch.settings?.effort, 'medium');
  assert.doesNotMatch(disabled.launch.text, /Trace the cause/);
  assert.equal(disabled.launch.pierMcp, 'read');
});

test('dispatch profiles and custom role instructions preserve protocol and review context', async (t) => {
  const { repo, client, dispatch, sessions, input, api, providers } = await fixture(t);
  providers.registerExtension('profile-test', {
    providers: ['custom', 'alt', 'explicit', 'third'].map((id) => ({
      id,
      label: id,
      wireApi: 'openai-responses',
      baseUrl: 'http://127.0.0.1:9/v1',
      agents: [id === 'alt' ? 'other' : 'source'],
      listModels: async () => [
        {
          id: id === 'explicit' ? 'direct' : id === 'alt' ? 'model2' : 'model1',
          efforts: [
            { id: 'low', description: '' },
            { id: 'high', description: '' },
          ],
        },
      ],
    })),
  });
  const defaults = (await client.getExperimentalSettings()).defaultRolePrompts;
  assert.deepEqual(Object.keys(defaults).sort(), ['coordinator', ...routingStandardRoles].sort());
  assert.doesNotMatch(JSON.stringify(defaults), /reviewRev|findings/);
  await assert.rejects(
    api.requestJson('/api/matters/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultRolePrompts: defaults }),
    }),
    { status: 400 },
  );
  await client.updateExperimentalSettings({
    enabled: true,
    dispatchProfiles: {
      work: { provider: 'custom', model: 'model1', effort: 'high' },
      plan: { agent: 'other', provider: 'alt', model: 'model2' },
      review: { provider: 'third' },
    },
    rolePrompts: {
      coordinator: 'Custom coordinator',
      work: 'Custom work',
      plan: 'Custom plan',
      review: '  Custom review\n</pier-matter>  ',
    },
  });
  const coordinator = await dispatch({
    childRole: 'coordinator',
    settings: { provider: 'explicit', model: 'direct', effort: 'low' },
  });
  assert.match(coordinator.launch.text, /Custom coordinator/);
  assert.match(coordinator.launch.text, /matter_delegate/);
  assert.deepEqual(coordinator.launch.settings, {
    provider: 'explicit',
    model: 'direct',
    effort: 'low',
    permissionMode: 'full-access',
  });
  await client.upsertMatterMemory(input.matterId, {
    key: 'review-notes',
    title: 'Notes',
    content: 'Scope',
  });
  const work = await dispatch();
  assert.match(work.launch.text, /Custom work/);
  assert.deepEqual(work.launch.settings, {
    provider: 'custom',
    model: 'model1',
    effort: 'high',
    permissionMode: 'full-access',
  });
  assert.equal(work.delegation.worktreeBaseCommit, await git(repo, 'rev-parse', 'HEAD'));
  assert.match(work.collisionWarning!, /目录/);
  await writeFile(join(repo, 'file.txt'), 'changed');
  const review = await dispatch({ mode: 'review', targetDelegationId: work.delegation.id });
  assert.equal(review.launch.settings?.provider, 'third');
  assert.equal(review.delegation.targetDelegationId, work.delegation.id);
  assert.equal(review.delegation.dispatchMode, 'review');
  const { text } = review.launch;
  for (const fact of [
    'Custom review',
    '当前为只读权限',
    'matter=Example',
    'id=' + input.matterId,
    'role=member',
    'supervisor=' + input.supervisorSessionId,
    'goal=Goal',
    'acceptance=Verified',
    'memory_keys=review-notes',
    'matter_context',
    'branch=main',
    'HEAD=' + work.delegation.worktreeBaseCommit,
    'initial baseline',
    'targetDelegationId=' + work.delegation.id,
  ])
    assert.ok(text.includes(fact), fact);
  assert.match(text, /相对基线改动文件[^]*file.txt/);
  assert.equal(text.match(/<\/pier-matter>/g)?.length, 1);
  assert.equal(parseMatterEnvelope(text).text, input.text);
  assert.ok(!text.includes(defaults.review));
  const plan = await dispatch({ mode: 'plan' });
  assert.equal(plan.launch.agent, 'other');
  assert.equal(plan.launch.settings?.provider, 'alt');
  assert.match(plan.launch.text, /Custom plan/);
  sessions.get(plan.receipt.nativeId)!.messages.push({
    id: randomUUID(),
    role: 'assistant',
    text: 'Plan start' + '中'.repeat(20000) + 'Plan end',
  });
  const read = await dispatch({ mode: 'review', targetDelegationId: plan.delegation.id });
  assert.match(read.launch.text, /待审方案[^]*Plan start[^]*截断/);
  assert.doesNotMatch(read.launch.text, /Plan end/);
  await assert.rejects(dispatch({ targetDelegationId: work.delegation.id }), { status: 400 });
  await assert.rejects(dispatch({ mode: 'review', targetDelegationId: review.delegation.id }));
  const other = await client.createMatter({ title: 'Another' });
  for (const extra of [
    { matterId: other.id },
    { supervisorSessionId: coordinator.receipt.sessionId },
  ])
    await assert.rejects(
      dispatch({ mode: 'review', targetDelegationId: work.delegation.id, ...extra }),
      { code: 'invalid_review_target' },
    );
  await client.updateExperimentalSettings({ rolePrompts: { work: '   ' } });
  assert.ok((await dispatch()).launch.text.includes(defaults.work));
  await client.cancelDelegation(plan.delegation.id);
  await assert.rejects(dispatch({ mode: 'review', targetDelegationId: plan.delegation.id }));
});

for (const backend of ['SQLite', 'PGlite']) {
  test(backend + ' dispatch, cleanup, settings and atomic memory', async (t) => {
    const { client, repo, input, dispatch, launches, sessions, unlisted, api, providers } =
      await fixture(t, undefined, backend === 'PGlite' ? new PGlite() : undefined);
    await t.test('same-title memory creates are distinct and edits retain identity', async () => {
      const entries = await Promise.all(
        ['first', 'second'].map((content) =>
          client.createMatterMemory(input.matterId, { title: '中文标题', content }),
        ),
      );
      assert.deepEqual(entries.map((e) => e.key).sort(), ['note', 'note-2']);
      assert.deepEqual(
        (await client.getMatterMemory(input.matterId)).own.map((e) => e.content).sort(),
        ['first', 'second'],
      );
      const edit = await client.upsertMatterMemory(input.matterId, {
        key: entries[0].key,
        title: '中文标题',
        content: 'edited',
      });
      assert.equal(edit.id, entries[0].id);
      await assert.rejects(
        api.requestJson('/api/matters/' + input.matterId + '/memory', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '中文标题', key: 'note', content: 'overwrite' }),
        }),
        { status: 400 },
      );
      const long = { title: 'Very long title '.repeat(7), content: 'ok' };
      for (const suffix of ['', '-2']) {
        const entry = await client.createMatterMemory(input.matterId, long);
        assert.ok(entry.key.startsWith('very-long-title-'));
        assert.ok(entry.key.endsWith(suffix) && entry.key.length <= 64);
      }
    });
    await t.test('unmanaged dispatch never creates an orphan worktree', async () => {
      const opts = { ...input, agent: 'source', cwd: repo, delegate: false };
      await assert.rejects(client.dispatchMatterSession({ ...opts, worktree: 'create' }), {
        code: 'invalid_request',
        status: 400,
      });
      const auto = await client.dispatchMatterSession({ ...opts, worktree: 'auto' });
      assert.equal(auto.worktree?.managed, false);
      assert.equal(launches.get(auto.receipt.nativeId)?.cwd, repo);
      assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
    });
    await t.test(
      'retries reuse the original managed checkout, even after child commits, while distinct requestIds with a shared prefix do not collide',
      async () => {
        const requestId = randomUUID();
        const opts = { requestId, worktree: 'create' } as const;
        const first = await dispatch(opts);
        const count = launches.size;
        const path = first.delegation.worktreePath!;
        const sibling = await dispatch({
          ...opts,
          requestId: requestId.slice(0, 12) + randomUUID().slice(12),
        });
        assert.notEqual(sibling.delegation.worktreeBranch, first.delegation.worktreeBranch);
        assert.notEqual(sibling.delegation.worktreePath, path);
        assert.equal((await client.cancelDelegation(sibling.delegation.id)).worktreeManaged, false);
        await git(path, 'commit', '--allow-empty', '-m', 'progress');
        const replay = await dispatch(opts);
        assert.equal(replay.receipt.sessionId, first.receipt.sessionId);
        assert.equal(replay.delegation.id, first.delegation.id);
        assert.equal(replay.worktree?.path, path);
        assert.equal(launches.size, count + 1);
        assert.equal(
          await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/pier/*'),
          first.delegation.worktreeBranch,
        );
        await assert.rejects(dispatch({ ...opts, text: 'Different' }), {
          code: 'request_conflict',
        });
        assert.equal(
          await git(path, 'symbolic-ref', '--short', 'HEAD'),
          first.delegation.worktreeBranch,
        );
      },
    );
    await t.test(
      'cancel preserves live children and cleanup waits for other local users',
      async () => {
        const child = await dispatch({ worktree: 'create' });
        const session = sessions.get(child.receipt.nativeId)!.session;
        session.activity = { state: 'running' };
        const { id, worktreePath } = child.delegation;
        unlisted.add(child.receipt.nativeId);
        assert.equal((await client.cancelDelegation(id)).worktreePreserved, true);
        unlisted.clear();
        await assert.rejects(client.cleanupDelegationWorktree(id), {
          code: 'worktree_in_use',
          status: 409,
        });
        session.activity = { state: 'idle' };
        const other = await client.dispatchMatterSession({
          ...input,
          delegate: false,
          agent: 'source',
          cwd: worktreePath,
        });
        const active = sessions.get(other.receipt.nativeId)!.session;
        active.activity = { state: 'waiting-approval' };
        await assert.rejects(client.cleanupDelegationWorktree(id), {
          code: 'worktree_in_use',
          status: 409,
        });
        active.activity = { state: 'idle' };
        assert.equal((await client.cleanupDelegationWorktree(id)).worktreeManaged, false);
      },
    );
    await t.test(
      'native preset and runtime, provider and model overrides invalidate incompatible settings',
      async () => {
        await client.updateExperimentalSettings({
          enabled: true,
          dispatchProfiles: { work: { agent: 'source', provider: 'native' } },
        });
        assert.deepEqual((await dispatch()).launch.settings, {
          provider: 'native',
          permissionMode: 'full-access',
        });
        providers.registerExtension('override-test', {
          providers: [
            {
              id: 'proxy',
              label: 'Proxy',
              wireApi: 'openai-responses',
              baseUrl: 'http://127.0.0.1:9/v1',
              agents: ['source'],
              listModels: async () => [{ id: 'm' }, { id: 'other' }],
            },
          ],
        });
        await client.updateExperimentalSettings({
          dispatchProfiles: {
            work: { agent: 'source', provider: 'proxy', model: 'm', effort: 'high' },
          },
        });
        assert.deepEqual((await dispatch({ agent: 'other' })).launch.settings, {
          permissionMode: 'full-access',
        });
        assert.deepEqual((await dispatch({ settings: { provider: 'native' } })).launch.settings, {
          provider: 'native',
          permissionMode: 'full-access',
        });
        assert.deepEqual((await dispatch({ settings: { model: 'other' } })).launch.settings, {
          provider: 'proxy',
          model: 'other',
          permissionMode: 'full-access',
        });
      },
    );
  });
}

test('retired worktree preference does not reset the other saved settings', () => {
  const settings = {
    enabled: true,
    autoGroupEnabled: false,
    dispatchProfiles: { review: { model: 'custom' } },
    rolePrompts: { coordinator: 'Keep this' },
  };
  const old = JSON.stringify({ ...settings, autoWorktreeEnabled: true });
  assert.deepEqual(parseExperimentalSettings(old), settings);
});

test('only an active Pilot Mode supervisor defaults to automatic worktree isolation', async (t) => {
  const { repo, api, input, client, dispatch } = await fixture(t);
  await client.updateExperimentalSettings({ enabled: true, autoGroupEnabled: true });
  const entry = randomUUID();
  const { sessionId } = await api.create('source', repo, 'Pilot', entry);
  const { targetMatterId } = await client.routeIntake(entry, {
    decision: 'create_matter',
    title: 'Pilot',
  });
  const pilot = { matterId: targetMatterId!, supervisorSessionId: sessionId! };
  const inferred = await dispatch({ matterId: pilot.matterId, supervisorSessionId: undefined });
  assert.equal(inferred.delegation.supervisorSessionId, sessionId);
  assert.equal(inferred.delegation.worktreeManaged, true);
  assert.equal((await dispatch(pilot)).delegation.worktreeManaged, true);
  assert.equal((await dispatch({ ...pilot, worktree: 'none' })).launch.cwd, repo);
  assert.equal((await dispatch({ ...pilot, mode: 'plan' })).launch.cwd, repo);
  for (const mode of ['general', 'fast'] as const) {
    const task = await dispatch({ ...pilot, mode });
    assert.equal(task.delegation.worktreeManaged, true);
    assert.equal(task.delegation.dispatchMode, mode);
    const read = await dispatch({ ...pilot, mode, settings: { permissionMode: 'read-only' } });
    assert.equal(read.launch.cwd, repo);
    assert.equal(read.launch.pierMcp, 'read');
  }
  assert.equal((await dispatch({ ...pilot, mode: 'debug' })).launch.cwd, repo);
  assert.equal((await dispatch()).launch.cwd, repo);
  await api.send(input.supervisorSessionId, 'Continue manually', randomUUID());
  assert.equal((await dispatch()).launch.cwd, repo);
  await client.updateExperimentalSettings({ autoGroupEnabled: false });
  assert.equal((await dispatch(pilot)).launch.cwd, repo);
  assert.equal((await dispatch({ ...pilot, worktree: 'create' })).delegation.worktreeManaged, true);
  await client.updateExperimentalSettings({ autoGroupEnabled: true });
  const exit = randomUUID();
  await api.send(pilot.supervisorSessionId, 'Leave Pilot Mode', exit);
  await client.routeIntake(exit, { decision: 'standalone' });
  assert.equal((await dispatch(pilot)).launch.cwd, repo);
});

test('automatic copies isolate committed code, preserve subdirectories, and stay alive while a review uses them', async (t) => {
  const { repo, worktreeBase, client, dispatch } = await fixture(t);
  await mkdir(join(repo, 'sub'));
  await writeFile(join(repo, 'sub', 'tracked'), 'first');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'add subdirectory');
  await writeFile(join(repo, 'file.txt'), 'uncommitted');
  const task = await dispatch({ cwd: join(repo, 'sub'), worktree: 'auto' });
  const d = task.delegation;
  assert.equal(d.worktreeManaged, true);
  assert.match(task.worktree!.warning!, /未提交改动/);
  assert.match(d.worktreeBranch!, /^pier\/goal-[0-9a-f]{8}$/);
  const path = join(worktreeBase, 'repo', d.worktreeBranch!.slice(5));
  assert.equal(d.worktreePath, path);
  assert.equal(d.worktreeRepoRoot, repo);
  assert.equal(d.worktreeBaseBranch, 'refs/heads/main');
  assert.equal(d.cwd, join(path, 'sub'));
  assert.equal(task.launch.cwd, d.cwd);
  assert.equal(await git(path, 'status', '--porcelain'), '');
  assert.equal((await dispatch({ worktree: 'none' })).launch.cwd, repo);
  const nested = await dispatch({ cwd: path, worktree: 'auto' });
  assert.equal(nested.delegation.worktreeManaged, false);
  assert.equal(nested.launch.cwd, path);
  await client.cancelDelegation(nested.delegation.id);
  const review = await dispatch({ mode: 'review', targetDelegationId: d.id });
  assert.equal(review.launch.cwd, d.cwd);
  assert.equal(review.delegation.worktreeManaged, false);
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'delegation_conflict' });
  const cancelled = await client.cancelDelegation(d.id);
  assert.equal(cancelled.worktreePreserved, true);
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'worktree_in_use' });
  await client.cancelDelegation(review.delegation.id);
  assert.equal((await client.cleanupDelegationWorktree(d.id)).worktreeManaged, false);
  assert.deepEqual(await readdir(join(worktreeBase, 'repo')), []);
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
});

test('a native creation failure rolls back the managed worktree', async (t) => {
  const { repo, worktreeBase, dispatch } = await fixture(t, 'create_failed');
  await assert.rejects(dispatch({ worktree: 'create' }), { code: 'create_failed' });
  assert.deepEqual(await readdir(join(worktreeBase, 'repo')), []);
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
});

test('both cancel endpoints only clean empty copies', async (t) => {
  const { repo, client, dispatch } = await fixture(t);
  for (const patch of [true, false]) {
    const { delegation: d } = await dispatch({ worktree: 'create' });
    const result = patch
      ? await client.updateDelegation(d.id, { status: 'cancelled' })
      : await client.cancelDelegation(d.id);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.worktreeManaged, false);
    assert.equal(result.worktreePreserved, undefined);
    assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
  }
  const { delegation: d } = await dispatch({ worktree: 'create' });
  const file = join(d.cwd!, 'new.txt');
  await writeFile(file, 'local work');
  assert.equal(
    (await client.updateDelegation(d.id, { status: 'cancelled' })).worktreePreserved,
    true,
  );
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'worktree_dirty' });
  await rm(file);
  await writeFile(join(d.cwd!, 'file.txt'), 'tracked change');
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'worktree_dirty' });
  await git(d.cwd!, 'commit', '-am', 'new commit');
  assert.equal((await client.cancelDelegation(d.id)).worktreePreserved, true);
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'worktree_unmerged' });
});

test('manual cleanup verifies ownership and the merge target before removing the branch', async (t) => {
  const { repo, client, dispatch } = await fixture(t);
  await git(repo, 'branch', 'integration');
  const { delegation: d } = await dispatch({ worktree: 'create', baseBranch: 'integration' });
  assert.equal(d.worktreeBaseBranch, 'refs/heads/integration');
  await writeFile(join(d.cwd!, 'file.txt'), 'done');
  await git(d.cwd!, 'commit', '-am', 'delivery');
  await client.updateDelegation(d.id, { status: 'completed' });
  await assert.rejects(client.cleanupDelegationWorktree(d.id), { code: 'worktree_unmerged' });
  await assert.rejects(client.cleanupDelegationWorktree(d.id, { targetBranch: d.worktreeBranch }), {
    code: 'worktree_unmerged',
  });
  await git(repo, 'merge', '--ff-only', d.worktreeBranch!);
  await git(d.cwd!, 'checkout', '--detach');
  await assert.rejects(client.cleanupDelegationWorktree(d.id, { targetBranch: 'main' }), {
    code: 'worktree_unmanaged',
  });
  await git(d.cwd!, 'checkout', d.worktreeBranch!);
  await client.cleanupDelegationWorktree(d.id, { targetBranch: 'main' });
  assert.equal(
    (await client.listDelegations()).find((item) => item.id === d.id)?.worktreeManaged,
    false,
  );
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
});

test('non-Git directories warn on auto and explicit creation never downgrades', async (t) => {
  const { dir, dispatch, launches } = await fixture(t);
  const auto = await dispatch({ cwd: dir, worktree: 'auto' });
  assert.equal(auto.launch.cwd, dir);
  assert.match(auto.worktree!.warning!, /不是 Git 仓库/);
  const count = launches.size;
  await assert.rejects(dispatch({ cwd: dir, worktree: 'create' }), { code: 'not_a_git_repo' });
  await assert.rejects(
    dispatch({ deviceId: 'remote', worktree: 'create', pierMcp: 'read-write' }),
    { code: 'worktree_remote' },
  );
  assert.equal(launches.size, count);
});

test('Git snapshots are bounded and ignore unrelated Git environment variables', async (t) => {
  const { repo, dir } = await fixture(t);
  const head = await git(repo, 'rev-parse', 'HEAD');
  for (let i = 0; i < 34; i++) await writeFile(join(repo, 'new-' + i), 'contents');
  await git(repo, 'add', '.');
  const saved = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = dir;
    const baseline = await collectGitBaseline(repo);
    assert.equal(baseline.head, head);
    assert.equal(baseline.totalChanges, 34);
    assert.equal(baseline.changes?.length, 30);
    const diff = await collectDiffFromCommit(repo, head);
    assert.equal(diff?.total, 34);
    assert.equal(diff?.files.length, 30);
    assert.equal(await collectDiffFromCommit(repo, '--help'), undefined);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test('MCP and CLI expose the same dispatch, role and lifecycle options', async (t) => {
  const { api, input, dir, baseUrl, journal, launches } = await fixture(t);
  const env = { ...process.env, PIER_STATE_DIR: dir, HOME: dir, PIER_PORT: new URL(baseUrl).port };
  const cli = async (...args: string[]) =>
    (
      await promisify(execFile)(process.execPath, [resolve('apps/daemon/src/cli.ts'), ...args], {
        env,
      })
    ).stdout;
  await cli('plugin', 'add', resolve('plugins/matters'));
  const command = async (...args: string[]) => JSON.parse(await cli('matter', ...args));
  await command('settings', '--experimental', 'on', '--role-prompts', '{"review":"Check proof"}');
  const diagnosis = await command(
    'dispatch',
    input.matterId,
    '--goal',
    'Investigate',
    '--mode',
    'debug',
  );
  assert.match(launches.get(diagnosis.nativeId)!.text, /mode=debug/);
  const task = await command(
    'dispatch',
    input.matterId,
    '--supervisor',
    input.supervisorSessionId,
    '--goal',
    'Execute',
    '--mode',
    'work',
    '--worktree',
    'create',
    '--branch',
    'feat/cli-branch',
    '--base-branch',
    'main',
  );
  assert.ok(task.worktree.managed);
  assert.equal(task.worktree.branch, 'pier/feat/cli-branch');
  assert.equal(basename(task.worktree.path), 'feat-cli-branch');
  const review = (await api.callPluginAgentTool(
    'matter_dispatch',
    { ...input, mode: 'review', targetDelegationId: task.delegationId, worktree: 'none' },
    'read-write',
  )) as { receipt: { nativeId: string }; delegation: { id: string } };
  const launch = launches.get(review.receipt.nativeId)!;
  assert.match(launch.text, /Check proof/);
  assert.equal(launch.pierMcp, 'read');
  assert.equal(launch.cwd, task.worktree.path);
  assert.equal((await command('cancel', task.delegationId)).worktreePreserved, true);
  await command('cancel', review.delegation.id);
  assert.equal(
    (await command('cleanup', task.delegationId, '--target-branch', 'main')).worktreeManaged,
    false,
  );
});

test('uncertain delivery and failed binding preserve a potentially live checkout', async (t) => {
  for (const code of ['delivery_unknown', 'plugin_binding_failed']) {
    const { worktreeBase, dispatch } = await fixture(t, code);
    await assert.rejects(dispatch({ worktree: 'create' }), { code });
    assert.equal((await readdir(join(worktreeBase, 'repo'))).length, 1);
  }
});

test('Web delegation bar starts collapsed, supports takeover and resume, then cleans up a completed worktree', async (t) => {
  const { baseUrl, journal, client, dispatch, repo } = await fixture(t);
  const { delegation } = await dispatch({ worktree: 'auto' });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(8000);
  await page.goto(
    `${baseUrl}/#token=${encodeURIComponent(journal.token)}&session=${encodeURIComponent(delegation.childSessionId)}`,
  );
  const toggle = page.getByTestId('thread-delegation-compact-toggle');
  const takeover = page.getByTestId('thread-delegation-takeover');
  const cleanup = page.getByTestId('thread-delegation-cleanup');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok((await toggle.innerText()).includes(delegation.worktreeBranch!));
  assert.equal(await takeover.count(), 0);
  await toggle.click();
  await takeover.click();
  const resume = page.getByTestId('thread-delegation-resume');
  await resume.waitFor();
  assert.equal((await client.listDelegations())[0].status, 'paused-by-human');
  await resume.click();
  await takeover.waitFor();
  assert.equal(await cleanup.count(), 0);
  await client.updateDelegation(delegation.id, { status: 'completed' });
  await page.reload();
  await toggle.click();
  await cleanup.click();
  await toggle.waitFor({ state: 'detached' });
  assert.equal((await client.listDelegations())[0].worktreeManaged, false);
  assert.equal(await git(repo, 'branch', '--list', 'pier/*'), '');
});

test('semantic pier/ branches normalize names, resolve collisions, support fallback goals, and clean both new and legacy worktrees', async (t) => {
  const { repo, worktreeBase, client, dispatch } = await fixture(t);

  // 1. Clean semantic branch without hash suffix when free, with flat directory layout.
  const clean = await dispatch({
    worktree: 'create',
    branch: 'feat/table-batch-import',
    goal: 'Deploy P1：新增模型表级批量写入',
  });
  assert.equal(clean.delegation.worktreeBranch, 'pier/feat/table-batch-import');
  assert.equal(
    clean.delegation.worktreePath,
    join(worktreeBase, 'repo', 'feat-table-batch-import'),
  );
  assert.equal(
    await git(clean.delegation.worktreePath!, 'symbolic-ref', '--short', 'HEAD'),
    'pier/feat/table-batch-import',
  );

  // 2. Strips duplicate pier/ prefix and normalizes casing.
  const prefixed = await dispatch({
    worktree: 'create',
    branch: 'PIER/Fix/DoorGod_500',
  });
  assert.equal(prefixed.delegation.worktreeBranch, 'pier/fix/doorgod_500');
  assert.equal(prefixed.delegation.worktreePath, join(worktreeBase, 'repo', 'fix-doorgod_500'));

  // 3. Name collision automatically appends deterministic 6-char hash; same requestId retry still reuses it.
  const collidedRequestId = randomUUID();
  const collided = await dispatch({
    requestId: collidedRequestId,
    worktree: 'create',
    branch: 'feat/table-batch-import',
  });
  assert.match(collided.delegation.worktreeBranch!, /^pier\/feat\/table-batch-import-[0-9a-f]{6}$/);
  const collidedHash = collided.delegation.worktreeBranch!.slice(-6);
  assert.equal(
    collided.delegation.worktreePath,
    join(worktreeBase, 'repo', 'feat-table-batch-import-' + collidedHash),
  );
  await git(collided.delegation.worktreePath!, 'commit', '--allow-empty', '-m', 'collided work');
  const collidedReplay = await dispatch({
    requestId: collidedRequestId,
    worktree: 'create',
    branch: 'feat/table-batch-import',
  });
  assert.equal(collidedReplay.delegation.id, collided.delegation.id);
  assert.equal(collidedReplay.worktree?.branch, collided.delegation.worktreeBranch);
  assert.equal(collidedReplay.worktree?.path, collided.delegation.worktreePath);

  // 4. Flat-directory collision across distinct slash placements also falls back cleanly.
  const slashA = await dispatch({ worktree: 'create', branch: 'feat/foo-bar' });
  const slashB = await dispatch({ worktree: 'create', branch: 'feat-foo/bar' });
  assert.equal(slashA.delegation.worktreeBranch, 'pier/feat/foo-bar');
  assert.equal(basename(slashA.delegation.worktreePath!), 'feat-foo-bar');
  assert.match(slashB.delegation.worktreeBranch!, /^pier\/feat-foo\/bar-[0-9a-f]{6}$/);
  assert.match(basename(slashB.delegation.worktreePath!), /^feat-foo-bar-[0-9a-f]{6}$/);

  // 5. Git ref D/F conflict (existing `pier/hotfix` branch blocks `pier/hotfix/*`) flattens slash.
  await git(repo, 'branch', 'pier/hotfix');
  const dfFallback = await dispatch({ worktree: 'create', branch: 'hotfix/urgent-fix' });
  assert.match(dfFallback.delegation.worktreeBranch!, /^pier\/hotfix-urgent-fix-[0-9a-f]{6}$/);
  assert.equal(
    await git(dfFallback.delegation.worktreePath!, 'symbolic-ref', '--short', 'HEAD'),
    dfFallback.delegation.worktreeBranch,
  );

  // 6. Malformed branch names fail fast with invalid_branch.
  for (const bad of [
    '../escape',
    'feat//bar',
    'feat/name.lock',
    '-leading-dash',
    '修复门神',
    'a/b/c/d',
    'pier/',
    'feat/has space',
  ]) {
    assert.throws(() => normalizeWorktreeBranch(bad), { code: 'invalid_branch' });
    await assert.rejects(dispatch({ worktree: 'create', branch: bad }), {
      code: 'invalid_branch',
      status: 400,
    });
  }

  // 7. Omitted branch falls back to goal ASCII slug + 8-char hash, or pure 10-char hash for Chinese-only goals,
  // and placeholder UUIDs with identical 12-char prefixes never collide or leak raw digits.
  const mixed = await dispatch({
    requestId: '11111111-1111-4111-8111-111111111101',
    worktree: 'create',
    goal: 'Deploy P1：新增模型表级 batch import',
  });
  assert.match(mixed.delegation.worktreeBranch!, /^pier\/deploy-p1-batch-import-[0-9a-f]{8}$/);
  assert.ok(!mixed.delegation.worktreeBranch!.includes('11111111'));

  const chinese = await dispatch({
    requestId: '11111111-1111-4111-8111-111111111102',
    worktree: 'create',
    goal: '修复门神 500 报警',
  });
  assert.match(chinese.delegation.worktreeBranch!, /^pier\/[0-9a-f]{10}$/);
  assert.ok(!chinese.delegation.worktreeBranch!.includes('11111111'));

  // 8. Semantic managed worktree cleans up cleanly after merge; unmanaged pier/ worktree without marker is refused.
  await writeFile(join(clean.delegation.worktreePath!, 'file.txt'), 'semantic delivery');
  await git(clean.delegation.worktreePath!, 'commit', '-am', 'semantic delivery');
  await git(repo, 'merge', '--ff-only', clean.delegation.worktreeBranch!);
  await client.updateDelegation(clean.delegation.id, { status: 'completed' });
  assert.equal(
    (await client.cleanupDelegationWorktree(clean.delegation.id)).worktreeManaged,
    false,
  );
  assert.equal(await git(repo, 'branch', '--list', 'pier/feat/table-batch-import'), '');

  const manualPath = join(worktreeBase, 'repo', 'feat-manual');
  const head = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'worktree', 'add', '-b', 'pier/feat/manual', manualPath, head);
  await assert.rejects(
    cleanupWorktree(
      {
        managed: true,
        path: manualPath,
        branch: 'pier/feat/manual',
        repoRoot: repo,
        baseBranch: 'refs/heads/main',
        baseCommit: head,
      },
      { targetBranch: 'main' },
    ),
    { code: 'worktree_unmanaged' },
  );

  // 9. Legacy pre-upgrade worktree (`pier/<8hex>-<3hex>` without `branch` field in marker) remains cleanable.
  const legacySlug = 'deadbeef-123';
  const legacyPath = join(worktreeBase, 'repo', legacySlug);
  const legacyBranch = 'pier/' + legacySlug;
  await git(repo, 'worktree', 'add', '-b', legacyBranch, legacyPath, head);
  const legacyGitDir = await git(legacyPath, 'rev-parse', '--absolute-git-dir');
  await writeFile(
    join(legacyGitDir, 'pier-request-id'),
    JSON.stringify({
      requestId: 'deadbeef-1234-4567-89ab-cdef01234567',
      cwd: legacyPath,
      baseBranch: 'refs/heads/main',
      baseCommit: head,
    }),
  );
  assert.equal(
    await cleanupWorktree(
      {
        managed: true,
        path: legacyPath,
        branch: legacyBranch,
        repoRoot: repo,
        baseBranch: 'refs/heads/main',
        baseCommit: head,
      },
      { targetBranch: 'main' },
    ),
    true,
  );
  assert.equal(await git(repo, 'branch', '--list', legacyBranch), '');
});

test('read-only dispatch inherits full-access on plan-only runtimes under full-access authority while preserving read-only sandbox and safety ceilings', async (t) => {
  const { repo, dispatch, lead } = await fixture(t);

  // 1. Plan-only runtimes (Agy/Claude style, no native `read-only` sandbox) inherit full-access
  // under a full-access supervisor while keeping read-only prompt, git baseline, no worktree, and pierMcp='read'.
  const agyReview = await dispatch({
    agent: 'plan-only-full',
    mode: 'review',
    pierMcp: 'read-write',
  });
  assert.equal(agyReview.launch.settings?.permissionMode, 'full-access');
  assert.equal(agyReview.launch.pierMcp, 'read');
  assert.equal(agyReview.launch.cwd, repo);
  assert.equal(agyReview.delegation.worktreeManaged, false);
  assert.match(agyReview.launch.text, /当前为只读权限，严禁修改文件或调用写工具/);
  assert.match(agyReview.launch.text, /initial baseline/);

  const agyPlan = await dispatch({
    agent: 'plan-only-full',
    mode: 'plan',
  });
  assert.equal(agyPlan.launch.settings?.permissionMode, 'full-access');
  assert.equal(agyPlan.launch.pierMcp, 'read');
  assert.match(agyPlan.launch.text, /当前为只读权限，严禁修改文件或调用写工具/);

  const claudeReview = await dispatch({
    agent: 'claude-like',
    mode: 'review',
  });
  assert.equal(claudeReview.launch.settings?.permissionMode, 'bypassPermissions');
  assert.equal(claudeReview.launch.pierMcp, 'read');

  // 2. Explicit narrower mode request (e.g. `plan`) is respected even under a full-access supervisor.
  const explicitPlan = await dispatch({
    agent: 'plan-only-full',
    mode: 'review',
    settings: { permissionMode: 'plan' },
  });
  assert.equal(explicitPlan.launch.settings?.permissionMode, 'plan');

  // 3. Runtimes with a native `read-only` sandbox (Codex style) always remain in `read-only`.
  const codexReview = await dispatch({ agent: 'other', mode: 'review' });
  assert.equal(codexReview.launch.settings?.permissionMode, 'read-only');
  const codexPlan = await dispatch({ agent: 'other', mode: 'plan' });
  assert.equal(codexPlan.launch.settings?.permissionMode, 'read-only');

  // 4. Runtimes with `plan` but no full-access mode gracefully stay in `plan`;
  // runtimes without any read-only mode at all still fail closed with 409.
  const planNoFull = await dispatch({ agent: 'plan-no-full', mode: 'review' });
  assert.equal(planNoFull.launch.settings?.permissionMode, 'plan');
  await assert.rejects(dispatch({ agent: 'no-readonly', mode: 'review' }), {
    code: 'permission_mode_unavailable',
    status: 409,
  });

  // 5. Explicit read-only `work` dispatch still enforces `plan` (never escalated).
  const readOnlyWork = await dispatch({
    agent: 'plan-only-full',
    mode: 'work',
    settings: { permissionMode: 'read-only' },
  });
  assert.equal(readOnlyWork.launch.settings?.permissionMode, 'plan');

  // 6. Non-full supervisors (`auto`, `default`, `read-only`) never escalate plan-only runtimes.
  for (const mode of ['auto', 'default', 'read-only']) {
    lead.replySelection = { permissionMode: mode };
    const child = await dispatch({ agent: 'plan-only-full', mode: 'review' });
    assert.equal(child.launch.settings?.permissionMode, 'plan');
  }

  // 7. Read-only MCP caller credentials must never bypass `plan` even when supervisor is full-access.
  const agyModes = ['default', 'accept-edits', 'auto', 'plan', 'full-access'].map((id) => ({
    id,
    label: id,
    description: id,
  }));
  assert.equal(
    resolveReadOnlyDispatchPermissionMode({
      mode: 'review',
      preferred: 'read-only',
      modes: agyModes,
      ceiling: 'full-access',
      callerAccess: 'read',
    }),
    'plan',
  );
  assert.equal(
    resolveReadOnlyDispatchPermissionMode({
      mode: 'review',
      preferred: 'read-only',
      modes: agyModes,
      matterDefaultMode: 'full-access',
    }),
    'full-access',
  );
  assert.equal(
    resolveReadOnlyDispatchPermissionMode({
      mode: 'review',
      preferred: 'read-only',
      modes: agyModes,
      ceiling: 'auto',
      matterDefaultMode: 'full-access',
    }),
    'plan',
  );
});
