import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { createPierHub } from '../packages/hub/src/index.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import {
  reconcileStartupAgentSkills,
  resolveStartupSkillSyncPolicy,
  scheduleStartupAgentSkillSync,
} from '../apps/daemon/src/auto-update-skill-sync.ts';
import { createCoreCliProgram } from '../apps/daemon/src/cli-program.ts';
import { skillFiles } from '../apps/daemon/src/cli-skill-files.ts';
import { configuration } from '../apps/daemon/src/config.ts';
import type { BrokerStatus } from '../apps/daemon/src/runtime-broker-protocol.ts';
import { buildReloadRequiredError } from '../apps/daemon/src/runtime-broker-status.ts';
import { registerCli as registerCronCli } from '../plugins/cron/src/cli.ts';
import { matterTools } from '../plugins/matters/src/tools.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

type CommanderCommand = ReturnType<typeof createCoreCliProgram>;
const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { Command } = daemonRequire('commander') as { Command: new () => CommanderCommand };

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

async function runCliSubprocess(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...args], {
      env: { ...env, PIER_PORT: env.PIER_PORT ?? '1' },
    });
    return { stdout: res.stdout, stderr: res.stderr, exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

class StaticMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly label = 'Codex';
  readonly sessions = new Map<string, NativeSession>();

  seed(nativeId: string, cwd: string, overrides: Partial<NativeSession> = {}): void {
    this.sessions.set(nativeId, {
      nativeId,
      title: `Session ${nativeId}`,
      cwd,
      updatedAt: '2026-12-23T10:00:00.000Z',
      activity: { state: 'idle' },
      ...overrides,
    });
  }

  async list(): Promise<NativeSession[]> {
    return [...this.sessions.values()];
  }

  async lookup(nativeId: string): Promise<NativeSession> {
    const found = this.sessions.get(nativeId);
    if (!found) throw new Error('not_found');
    return found;
  }

  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return {
      session,
      messages: [
        { id: 'u1', role: 'user' as const, text: 'turn 1', at: '2026-12-23T10:00:00.000Z' },
        { id: 'a1', role: 'assistant' as const, text: 'reply 1', at: '2026-12-23T10:00:01.000Z' },
        { id: 'u2', role: 'user' as const, text: 'turn 2', at: '2026-12-23T10:01:00.000Z' },
        { id: 'a2', role: 'assistant' as const, text: 'reply 2', at: '2026-12-23T10:01:01.000Z' },
        { id: 'u3', role: 'user' as const, text: 'turn 3', at: '2026-12-23T10:02:00.000Z' },
        { id: 'a3', role: 'assistant' as const, text: 'reply 3', at: '2026-12-23T10:02:01.000Z' },
      ],
      access: { mode: 'reply' as const },
    };
  }

  async create(cwd: string) {
    const nativeId = `created-${this.sessions.size + 1}`;
    this.seed(nativeId, cwd);
    return { nativeId };
  }

  async send(nativeId: string) {
    return { nativeId };
  }
}

test('B2-1: startup skill auto-sync isolates non-default PIER_STATE_DIR and honors PIER_DISABLE_AUTO_SKILL_SYNC while manual pier skill sync works', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-b2-1-skill-'));
  const homeDir = join(root, 'home');
  const defaultState = join(homeDir, '.local', 'state', 'ai-pier');
  const isolatedState = join(root, 'isolated-state');
  const customRoot = join(root, 'custom-skills');
  await mkdir(defaultState, { recursive: true, mode: 0o700 });
  await mkdir(isolatedState, { recursive: true, mode: 0o700 });
  await mkdir(customRoot, { recursive: true });
  if (process.platform !== 'win32') {
    await chmod(defaultState, 0o700);
    await chmod(isolatedState, 0o700);
  }
  await mkdir(join(homeDir, '.agents', 'skills', 'ai-pier'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreHomeSkill = join(homeDir, '.agents', 'skills', 'ai-pier', 'SKILL.md');
  const sentinelBody = '<!-- pier-skill: cli=0.16.19 plugins=sentinel@1.0.0 -->\nHOST SENTINEL\n';
  await writeFile(coreHomeSkill, sentinelBody);

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.XDG_STATE_HOME;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
  });

  const samplePlugin: PierPlugin = {
    protocolVersion: 1,
    id: 'sample-b2',
    name: 'Sample B2',
    version: '1.0.0',
    skillSummary: '## Sample B2 Summary',
    skills: [
      {
        name: 'sample-b2-skill',
        description: 'Sample B2 standalone skill',
        body: '# Sample B2',
      },
    ],
  };

  // 1. Non-default stateDir without PIER_SKILL_ROOTS -> skipped completely; host ~/.agents/skills untouched
  const isolatedEnv: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: isolatedState,
  };
  assert.deepEqual(resolveStartupSkillSyncPolicy({ stateDir: isolatedState, env: isolatedEnv }), {
    shouldSync: false,
    includeHomeTargets: false,
    reason: 'non_default_state_dir',
  });
  const skippedHandle = scheduleStartupAgentSkillSync({
    stateDir: isolatedState,
    cliVersion: '0.16.19',
    plugins: [samplePlugin],
    env: isolatedEnv,
  });
  assert.equal(await skippedHandle.done, null);
  assert.equal(await readFile(coreHomeSkill, 'utf8'), sentinelBody);
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'sample-b2-skill')), false);

  // 2. Non-default stateDir WITH explicit PIER_SKILL_ROOTS -> syncs ONLY PIER_SKILL_ROOTS, never host ~/.agents/skills
  const customCoreSkill = join(customRoot, 'ai-pier', 'SKILL.md');
  await mkdir(join(customRoot, 'ai-pier'), { recursive: true });
  await writeFile(customCoreSkill, '<!-- pier-skill: cli=0.0.1 plugins=none -->\nOLD CUSTOM\n');
  const customEnv: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: isolatedState,
    PIER_SKILL_ROOTS: customRoot,
  };
  assert.deepEqual(resolveStartupSkillSyncPolicy({ stateDir: isolatedState, env: customEnv }), {
    shouldSync: true,
    includeHomeTargets: false,
    reason: 'non_default_state_dir',
  });
  const customRes = await reconcileStartupAgentSkills({
    stateDir: isolatedState,
    cliVersion: '0.16.19',
    plugins: [samplePlugin],
    env: customEnv,
  });
  assert.equal(customRes.ok, true);
  assert.ok(customRes.refreshed.includes(customCoreSkill));
  assert.ok(customRes.refreshed.includes(join(customRoot, 'sample-b2-skill', 'SKILL.md')));
  assert.equal(await readFile(coreHomeSkill, 'utf8'), sentinelBody);
  assert.equal(existsSync(join(homeDir, '.agents', 'skills', 'sample-b2-skill')), false);

  // 3. Default stateDir with PIER_DISABLE_AUTO_SKILL_SYNC=1 -> skipped cleanly
  const disabledEnv: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_DISABLE_AUTO_SKILL_SYNC: '1',
  };
  assert.deepEqual(resolveStartupSkillSyncPolicy({ stateDir: defaultState, env: disabledEnv }), {
    shouldSync: false,
    includeHomeTargets: false,
    reason: 'disabled',
  });
  const disabledRes = await reconcileStartupAgentSkills({
    stateDir: defaultState,
    cliVersion: '0.16.19',
    plugins: [samplePlugin],
    env: disabledEnv,
  });
  assert.equal(disabledRes.ok, true);
  assert.deepEqual(disabledRes.refreshed, []);
  assert.equal(await readFile(coreHomeSkill, 'utf8'), sentinelBody);

  // 4. Manual `pier skill sync` still works even with non-default PIER_STATE_DIR
  const manualRes = await runCliSubprocess(['skill', 'sync', '--json'], {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PIER_STATE_DIR: isolatedState,
  });
  assert.equal(manualRes.exitCode, 0, manualRes.stderr);
  const manualJson = JSON.parse(manualRes.stdout) as { refreshed: string[] };
  assert.ok(manualJson.refreshed.includes(coreHomeSkill));
  assert.notEqual(await readFile(coreHomeSkill, 'utf8'), sentinelBody);
});

test('B2-1: composedSkill separates plugin skillSummary sections with blank lines and guarantees trailing newline', async () => {
  const pluginA: PierPlugin = {
    protocolVersion: 1,
    id: 'alpha',
    name: 'Alpha',
    version: '1.0.0',
    skillSummary: '## Alpha Plugin\nAlpha line without trailing newline',
  };
  const pluginB: PierPlugin = {
    protocolVersion: 1,
    id: 'beta',
    name: 'Beta',
    version: '2.0.0',
    skillSummary: '## Beta Plugin\nBeta line without trailing newline',
  };
  const tools = skillFiles({ cliVersion: '0.16.19', plugins: [pluginA, pluginB] });
  const content = await tools.composedSkill();
  assert.ok(content.endsWith('\n'), 'composedSkill must always end with a newline');
  assert.ok(
    content.includes(
      'Alpha line without trailing newline\n\n## Beta Plugin\nBeta line without trailing newline\n',
    ),
    'plugin summaries must be separated by \\n\\n and not glued together',
  );
});

test('B2-2: Core CLI accepts --json idempotently, supports route pref alias, intuitive list/find/read flags, connect uplink options, and actionable runtime_reload_required errors', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-b2-2-cli-'));
  const repoA = join(stateDir, 'repo-a');
  const repoASub = join(repoA, 'packages', 'app');
  const repoB = join(stateDir, 'repo-b');
  await mkdir(repoASub, { recursive: true });
  await mkdir(repoB, { recursive: true });

  const adapter = new StaticMockAdapter();
  adapter.seed('s-a1', repoA, { title: 'Alpha Root Task', updatedAt: '2026-12-23T10:03:00.000Z' });
  adapter.seed('s-a2', repoASub, {
    title: 'Alpha Sub Task',
    updatedAt: '2026-12-23T10:02:00.000Z',
  });
  adapter.seed('s-b1', repoB, { title: 'Beta Repo Task', updatedAt: '2026-12-23T10:01:00.000Z' });

  const hub = await createPierHub({
    stateDir,
    bindings: [{ adapter, source: join(stateDir, 'codex-home') }],
  });
  const baseUrl = await hub.listen();
  const port = Number(new URL(baseUrl).port);
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(stateDir, 'home'),
    USERPROFILE: join(stateDir, 'home'),
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
  };

  // 1. Subprocess `--json` idempotency on status, list, devices, plugin list, runtime list/status, and root `--json`
  for (const args of [
    ['status', '--json'],
    ['--json', 'status'],
    ['list', '--json'],
    ['devices', '--json'],
    ['plugin', 'list', '--json'],
    ['runtime', 'list', '--json'],
    ['runtime', 'status', '--json'],
    ['route', 'pref', 'list', '--json'],
    ['--json', 'route', 'pref', 'list'],
  ]) {
    const res = await runCliSubprocess(args, env);
    assert.equal(res.exitCode, 0, `Command \`pier ${args.join(' ')}\` failed: ${res.stderr}`);
    assert.doesNotThrow(() => JSON.parse(res.stdout), `Expected JSON for pier ${args.join(' ')}`);
  }

  // 2. `pier list` intuitive filters: --cwd, --agent, --limit
  const runCore = async (argv: string[]) => {
    const outputs: unknown[] = [];
    const program = createCoreCliProgram({
      config: configuration({ PIER_PORT: String(port), PIER_STATE_DIR: stateDir }),
      base: baseUrl,
      client: () => api,
      output: (val) => outputs.push(val),
      exitOverride: true,
    });
    await program.parseAsync(['node', 'pier', ...argv]);
    return outputs;
  };

  const [listCwd] = (await runCore(['list', '--cwd', repoA, '--agent', 'codex', '--json'])) as [
    { sessions: Array<{ nativeId: string }> },
  ];
  assert.deepEqual(listCwd.sessions.map((s) => s.nativeId).sort(), ['s-a1', 's-a2']);

  const [listLimit] = (await runCore(['list', '--cwd', repoA, '--limit', '1'])) as [
    { sessions: Array<{ nativeId: string }> },
  ];
  assert.equal(listLimit.sessions.length, 1);

  const [listOtherAgent] = (await runCore(['list', '--agent', 'claude'])) as [
    { sessions: Array<{ nativeId: string }> },
  ];
  assert.equal(listOtherAgent.sessions.length, 0);

  // 3. `pier find --cwd` filters results accurately
  const [foundA] = (await runCore(['find', '--cwd', repoA, '--limit', '5', '--json'])) as [
    { sessions: Array<{ nativeId: string }>; totalMatches: number },
  ];
  assert.deepEqual(foundA.sessions.map((s) => s.nativeId).sort(), ['s-a1', 's-a2']);
  assert.equal(foundA.totalMatches, 2);

  // 4. `pier read --tail` alias matches `--turns` and rejects mismatched `--turns` + `--tail`
  const sessionId = (await api.list()).sessions.find((s) => s.nativeId === 's-a1')!.id;
  const [readTail] = (await runCore(['read', sessionId, '--tail', '1', '--json'])) as [
    { conversation: { exchanges: unknown[] } },
  ];
  assert.equal(readTail.conversation.exchanges.length, 1);
  await assert.rejects(() => runCore(['read', sessionId, '--turns', '1', '--tail', '2']), {
    message: /--turns 与 --tail/,
  });

  // 5. `pier route pref` alias can set and list preferences
  const [savedPref] = (await runCore([
    'route',
    'pref',
    'set',
    '--action',
    'prefer',
    '--role',
    'review',
    '--agent',
    'codex',
    '--json',
  ])) as [{ rule: { id: string; action: string } }];
  assert.equal(savedPref.rule.action, 'prefer');
  const [listedPrefs] = (await runCore(['route', 'pref', 'list', '--json'])) as [
    { rules: Array<{ id: string }> },
  ];
  assert.ok(listedPrefs.rules.some((r) => r.id === savedPref.rule.id));

  // 6. `pier connect --help` documents coordinator_inbox, --allow-session, --disallow-tool
  const connectHelp = await runCliSubprocess(['connect', '--help'], env);
  assert.equal(connectHelp.exitCode, 0);
  assert.match(connectHelp.stdout, /coordinator_inbox/);
  assert.match(connectHelp.stdout, /--allow-session/);
  assert.match(connectHelp.stdout, /--disallow-tool/);

  // 7. `buildReloadRequiredError` includes executable recovery commands in all 4 branches
  const baseBrokerStatus: BrokerStatus = {
    pid: 1234,
    epoch: 'e1',
    socketPath: '/tmp/broker.sock',
    startedAt: '2026-12-23T10:00:00.000Z',
    brokerVersion: '0.16.19',
    running: true,
    runtimeFingerprints: [],
    agents: ['codex'],
    activeOperations: 0,
    unsettledReceipts: 0,
    activeSessions: 0,
    unknownRuntimes: 0,
    unackedDurableEvents: 0,
    pendingBindings: 0,
    pendingApprovals: 0,
    pendingQuestions: 0,
    pendingUpgrade: false,
    reloadRecommended: true,
    blockingRuntimes: [],
    blockingSessions: [],
  };
  for (const variant of [
    {
      ...baseBrokerStatus,
      activeSessions: 1,
      blockingRuntimes: [{ agent: 'codex', reason: 'active-session' as const, activeSessions: 1 }],
    },
    {
      ...baseBrokerStatus,
      unknownRuntimes: 1,
      blockingRuntimes: [{ agent: 'claude', reason: 'list-timeout' as const }],
    },
    { ...baseBrokerStatus, activeOperations: 1 },
    baseBrokerStatus,
  ]) {
    const err = buildReloadRequiredError(variant);
    assert.equal(err.code, 'runtime_reload_required');
    assert.equal(err.status, 409);
    assert.match(err.message, /pier runtime status/);
    assert.match(err.message, /pier runtime reload/);
    assert.match(err.message, /pier runtime reload --force/);
  }
});

test('B2-2: pier cron add supports --schedule and --run-at aliases and rejects conflicting options', async () => {
  const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fakeClient = {
    async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      captured.push({ path, body });
      return {
        job: {
          id: 'job-1',
          name: String(body.name ?? 'test'),
          nextRunAt: '2026-12-24T00:00:00.000Z',
        },
      } as T;
    },
  };

  const runCron = async (argv: string[]) => {
    const outputs: unknown[] = [];
    const program = new Command().name('pier').exitOverride();
    registerCronCli({
      program,
      client: () => fakeClient as unknown as PierClient,
      output: (val) => outputs.push(val),
      config: { port: 4477, state: '/tmp', baseUrl: 'http://127.0.0.1:4477' },
      pluginDataDir: () => '/tmp',
      env: {},
      options: {},
    });
    await program.parseAsync(['node', 'pier', ...argv]);
    return outputs;
  };

  await runCron([
    'cron',
    'add',
    '--name',
    'Morning Digest',
    '--schedule',
    '0 9 * * *',
    '--session',
    'codex.abc.1',
    '--prompt',
    'Summarize updates',
    '--json',
  ]);
  assert.equal(captured[0]?.body.kind, 'cron');
  assert.equal(captured[0]?.body.cron, '0 9 * * *');

  await runCron([
    'cron',
    'add',
    '--name',
    'One-shot Reminder',
    '--run-at',
    '2026-12-25T09:00:00+08:00',
    '--session',
    'codex.abc.1',
    '--prompt',
    'Check deployment',
    '--json',
  ]);
  assert.equal(captured[1]?.body.kind, 'once');
  assert.equal(captured[1]?.body.runAt, '2026-12-25T09:00:00+08:00');

  await assert.rejects(
    () =>
      runCron([
        'cron',
        'add',
        '--name',
        'Conflict',
        '--cron',
        '0 9 * * *',
        '--schedule',
        '0 10 * * *',
        '--session',
        'codex.abc.1',
        '--prompt',
        'x',
      ]),
    { message: /--schedule and --cron disagree/ },
  );
});

test('B2-3: plugin-matters CLI (update --title/--status, show/get alias, list --help, --json, delegation read/delete, delegations --stale) & MCP tools (matter_update, matter_unassign, matter_delegations)', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-b2-3-matters-'));
  const workDir = join(stateDir, 'work');
  await mkdir(workDir, { recursive: true });
  const adapter = new StaticMockAdapter();
  adapter.seed('lead-1', workDir, { title: 'Lead Session' });
  adapter.seed('child-live', workDir, { title: 'Live Child' });

  const mattersPlugin = createMattersPlugin();
  const hub = await createPierHub({
    stateDir,
    bindings: [{ adapter, source: join(stateDir, 'codex-home') }],
    plugins: [mattersPlugin],
  });
  const baseUrl = await hub.listen();
  const port = Number(new URL(baseUrl).port);
  t.after(async () => {
    await hub.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const api = new PierClient({ baseUrl, token: hub.masterToken });
  const mattersClient = new MattersClient(api);
  const sessions = (await api.list()).sessions;
  const leadId = sessions.find((s) => s.nativeId === 'lead-1')!.id;
  const liveChildId = sessions.find((s) => s.nativeId === 'child-live')!.id;

  const runMatterCli = async (argv: string[]) => {
    const outputs: unknown[] = [];
    const program = new Command().name('pier').exitOverride();
    await mattersPlugin.cli!({
      program,
      client: () => api,
      output: (val) => outputs.push(val),
      config: { port, state: stateDir, baseUrl },
      pluginDataDir: () => join(stateDir, 'plugins', 'matters'),
      env: {},
      options: {},
    });
    await program.parseAsync(['node', 'pier', ...argv]);
    return { outputs, program };
  };

  // 1. Create matter, then update --title and --status via CLI with --json
  const created = await mattersClient.createMatter({ title: 'Original Title', summary: 'Initial' });
  const { outputs: updatedOut } = await runMatterCli([
    'matter',
    'update',
    created.id,
    '--title',
    'Renamed Title',
    '--status',
    'archived',
    '--json',
  ]);
  const updated = updatedOut[0] as { title: string; status: string };
  assert.equal(updated.title, 'Renamed Title');
  assert.equal(updated.status, 'archived');

  // Restore to active via MCP `matter_update`
  const mcpUpdated = (await api.callPluginAgentTool(
    'matter_update',
    { matterId: created.id, title: 'MCP Updated Title', status: 'active' },
    'read-write',
  )) as { title: string; status: string };
  assert.equal(mcpUpdated.title, 'MCP Updated Title');
  assert.equal(mcpUpdated.status, 'active');

  // 2. `pier matter get` alias & `pier matter list --json`
  const { outputs: getOut } = await runMatterCli(['matter', 'get', created.id, '--json']);
  assert.equal((getOut[0] as { matter: { id: string } }).matter.id, created.id);

  const { outputs: listOut, program: helpProg } = await runMatterCli(['matter', 'list', '--json']);
  assert.ok(Array.isArray((listOut[0] as { matters: unknown[] }).matters));
  const matterCmd = helpProg.commands.find((c: CommanderCommand) => c.name() === 'matter')!;
  const listHelp = matterCmd.commands
    .find((c: CommanderCommand) => c.name() === 'list')!
    .helpInformation();
  assert.match(listHelp, /--parent/);
  assert.match(listHelp, /数组/);
  const delegationHelp = matterCmd.commands
    .find((c: CommanderCommand) => c.name() === 'delegation')!
    .helpInformation();
  assert.match(delegationHelp, /\bdelete\b/);

  // 3. Assign sessions, create one live delegation and one zombie delegation (missing child session)
  await mattersClient.assignSessionMatter(created.id, { sessionId: leadId, role: 'coordinator' });
  await mattersClient.assignSessionMatter(created.id, { sessionId: liveChildId, role: 'member' });
  const liveDel = await mattersClient.createDelegation({
    matterId: created.id,
    supervisorSessionId: leadId,
    childSessionId: liveChildId,
    goal: 'Active live task',
  });
  const zombieDel = await mattersClient.createDelegation({
    matterId: created.id,
    supervisorSessionId: leadId,
    childSessionId: 'codex.missing.999',
    goal: 'Orphaned zombie task',
  });

  // 4. `pier matter delegation <id>` without update flags performs read-only query
  const { outputs: readDelOut } = await runMatterCli([
    'matter',
    'delegation',
    liveDel.id,
    '--json',
  ]);
  assert.equal((readDelOut[0] as { id: string; goal: string }).id, liveDel.id);
  assert.equal((readDelOut[0] as { goal: string }).goal, 'Active live task');

  // `pier matter delegation update <id>` without flags still rejects
  await assert.rejects(() => runMatterCli(['matter', 'delegation', 'update', liveDel.id]), {
    message: /请至少指定一个更新项/,
  });

  // 5. `pier matter delegations --stale` returns ONLY the zombie delegation with staleReasons
  const { outputs: staleOut } = await runMatterCli([
    'matter',
    'delegations',
    created.id,
    '--stale',
    '--json',
  ]);
  const staleList = staleOut[0] as Array<{ id: string; staleReasons: string[] }>;
  assert.equal(staleList.length, 1);
  assert.equal(staleList[0]!.id, zombieDel.id);
  assert.ok(staleList[0]!.staleReasons.includes('child_session_missing'));

  // 6. MCP `matter_delegations` works under read-only mode; `matter_update` / `matter_unassign` denied under read mode
  const mcpDelegations = (await api.callPluginAgentTool(
    'matter_delegations',
    { matterId: created.id, onlyOpen: true },
    'read',
  )) as { delegations: Array<{ id: string }> };
  assert.equal(mcpDelegations.delegations.length, 2);
  await assert.rejects(
    () => api.callPluginAgentTool('matter_update', { matterId: created.id, title: 'No' }, 'read'),
    { status: 403 },
  );
  await assert.rejects(
    () => api.callPluginAgentTool('matter_unassign', { sessionId: liveChildId }, 'read'),
    { status: 403 },
  );

  // 7. `pier matter delegation delete <id>` deletes the zombie delegation
  const { outputs: deletedDelOut } = await runMatterCli([
    'matter',
    'delegation',
    'delete',
    zombieDel.id,
    '--json',
  ]);
  assert.deepEqual(deletedDelOut[0], { deleted: true, delegationId: zombieDel.id });

  // 8. MCP `matter_unassign` unbinds child session and cancels open delegation
  const unassigned = (await api.callPluginAgentTool(
    'matter_unassign',
    { sessionId: liveChildId },
    'read-write',
  )) as { unbound: boolean; sessionId: string; cancelledDelegationIds: string[] };
  assert.equal(unassigned.unbound, true);
  assert.equal(unassigned.sessionId, liveChildId);
  assert.ok(unassigned.cancelledDelegationIds.includes(liveDel.id));
});

test('B2-4: open-source Skills stay synchronized with Core CLI, Matters tools, and read-only plugin boundaries', async () => {
  const aiPierSkill = await readFile(resolve('skills/ai-pier/SKILL.md'), 'utf8');
  assert.doesNotMatch(aiPierSkill, /8 built-in official plugin aliases/);
  assert.match(aiPierSkill, /10 built-in official plugin aliases/);
  for (const snippet of [
    'pier route recommend',
    'pier route preference',
    'pier route pref',
    'pier route policy',
    'pier quota',
    'pier runtime status',
    'pier runtime reload',
    'pier runtime stop',
    'pier runtime list',
    'pier runtime remove',
    'runtime_reload_required',
    'pier doctor report',
    'pier expose lan ca',
    'pier upgrade',
    'pier provider probe',
    'pier provider test',
    'pier provider models',
    'pier plugin enable',
    'pier plugin disable',
    'pier plugin source',
    'pier grant',
    'pier events',
    'coordinator_inbox',
    '--allow-session',
    '--clear-allowed-sessions',
    '--disallow-tool',
    '--auth-command',
    'open\\\\\\|show\\\\\\|send\\\\\\|resize',
  ]) {
    assert.match(aiPierSkill, new RegExp(snippet), `skills/ai-pier/SKILL.md missing "${snippet}"`);
  }

  const mattersSkill = await readFile(
    resolve('plugins/matters/skills/pier-matters/SKILL.md'),
    'utf8',
  );
  for (const tool of matterTools) {
    assert.ok(mattersSkill.includes('`' + tool.name + '`'), 'Missing Matters tool ' + tool.name);
  }
  for (const snippet of [
    'matter_update',
    'matter_unassign',
    'matter_delegations',
    'matter_global_memory_list',
    'matter_global_memory_get',
    'matter_global_memory_upsert',
    'matter_global_memory_delete',
    'matter_progress',
    'matter_distill_submit',
    'pier matter get',
    'pier matter delegations --stale',
    'pier matter delegation delete',
    '--title',
    '--status archived',
  ]) {
    assert.ok(mattersSkill.includes(snippet), `pier-matters/SKILL.md missing "${snippet}"`);
  }

  const filesSkill = await readFile(resolve('plugins/files/SKILL.md'), 'utf8');
  assert.match(filesSkill, /read-only/i);
  assert.match(filesSkill, /Web UI.*HTTP API/i);

  const gitSkill = await readFile(resolve('plugins/git/SKILL.md'), 'utf8');
  assert.match(gitSkill, /read-only/i);
  assert.match(gitSkill, /Web UI.*HTTP API/i);
});
