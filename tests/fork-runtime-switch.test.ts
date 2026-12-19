import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { MattersClient, createMattersPlugin } from '../plugins/matters/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

const codexSource = 'codex.000000000000000000000001';
const claudeSource = 'claude.000000000000000000000002';

interface CreatedCall {
  agent: string;
  cwd: string;
  text: string;
  settings?: { provider?: string; model?: string };
}

function createAgentAdapter(
  agent: string,
  seeds: Array<{ session: NativeSession; messages: Message[] }>,
) {
  const sessions = new Map<string, { session: NativeSession; messages: Message[] }>(
    seeds.map((seed) => [seed.session.nativeId, seed]),
  );
  const created: CreatedCall[] = [];
  const adapter: Adapter = {
    agent,
    list: async () => [...sessions.values()].map((entry) => ({ ...entry.session })),
    lookup: async (nativeId) => {
      const entry = sessions.get(nativeId);
      if (!entry) throw new Error('session_not_found');
      return { ...entry.session };
    },
    read: async (nativeId) => {
      const entry = sessions.get(nativeId);
      if (!entry) throw new Error('session_not_found');
      return {
        session: { ...entry.session },
        access: { mode: 'reply' as const },
        messages: [...entry.messages],
      };
    },
    create: async (cwd, text, _images, settings) => {
      const nativeId = `${agent}-switch-${randomUUID().slice(0, 8)}`;
      created.push({
        agent,
        cwd,
        text,
        ...(settings && {
          settings: {
            ...(settings.provider && { provider: settings.provider }),
            ...(settings.model && { model: settings.model }),
          },
        }),
      });
      sessions.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: text.slice(0, 40),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        messages: [{ id: 'u1', role: 'user', text, at: new Date().toISOString() }],
      });
      return { nativeId, turnId: `turn-${agent}-create` };
    },
    send: async (nativeId, text) => ({ nativeId, turnId: `turn-${agent}-send` }),
    createModels: async () => ({
      controls: { model: true, effort: false },
      current: { model: `${agent}-default` },
      models: [
        { id: `${agent}-default`, name: `${agent} default`, efforts: [], isDefault: true },
        { id: 'claude-switch-model', name: 'Claude switch', efforts: [] },
        { id: 'claude-cli-model', name: 'Claude CLI', efforts: [] },
        { id: 'claude-no-plugin', name: 'Claude no plugin', efforts: [] },
      ],
    }),
    observe: async () => () => undefined,
  };
  return { adapter, created };
}

async function startHarness(options: { plugins?: Parameters<typeof buildServer>[0]['plugins'] }) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-fork-switch-'));
  const projectDir = await mkdtemp(join(tmpdir(), 'pier-fork-switch-proj-'));
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, process.env);

  const coordinatorNative: NativeSession = {
    nativeId: 'coord-native',
    cwd: projectDir,
    title: 'Quota-exhausted coordinator',
    updatedAt: '2026-12-19T09:00:00.000Z',
    activity: { state: 'idle' },
  };
  const childNative: NativeSession = {
    nativeId: 'child-native',
    cwd: projectDir,
    title: 'Delegated child',
    updatedAt: '2026-12-19T09:05:00.000Z',
    activity: { state: 'idle' },
  };
  const coordMessages: Message[] = [
    { id: 'c1', role: 'user', text: 'Coordinate the release', at: '2026-12-19T09:00:00.000Z' },
    {
      id: 'c2',
      role: 'assistant',
      text: 'Latest progress: migration script drafted, waiting on quota.',
      at: '2026-12-19T09:01:00.000Z',
    },
  ];
  const codex = createAgentAdapter('codex', [
    { session: coordinatorNative, messages: coordMessages },
    {
      session: childNative,
      messages: [{ id: 'k1', role: 'user', text: 'Child task', at: '2026-12-19T09:05:00.000Z' }],
    },
  ]);
  const claude = createAgentAdapter('claude', [
    {
      session: {
        nativeId: 'claude-seed',
        cwd: projectDir,
        title: 'Claude seed',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
      messages: [],
    },
  ]);

  const service = new PierService(
    [
      { source: codexSource, label: 'Codex', adapter: codex.adapter },
      { source: claudeSource, label: 'Claude Code', adapter: claude.adapter },
    ],
    () => true,
  );
  const app = buildServer({ service, journal, providers, plugins: options.plugins });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const owner = new PierClient({ baseUrl, token: journal.token });
  const port = new URL(baseUrl).port;

  // The public session id prefix is a hash of the configured source identity, so
  // resolve the real ids from the catalog instead of assuming the raw source.
  const ids = new Map<string, string>();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const catalog = await owner.list();
    for (const session of catalog.sessions) {
      if (session.nativeId === coordinatorNative.nativeId) ids.set('source', session.id);
      if (session.nativeId === childNative.nativeId) ids.set('child', session.id);
    }
    if (ids.has('source') && ids.has('child')) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const sourceId = ids.get('source');
  const childId = ids.get('child');
  if (!sourceId || !childId) throw new Error('Mock sessions did not appear in the catalog');

  return {
    stateDir,
    projectDir,
    journal,
    app,
    owner,
    baseUrl,
    port,
    sourceId,
    childId,
    codexCreated: codex.created,
    claudeCreated: claude.created,
    async close() {
      await app.close();
      await rm(stateDir, { recursive: true, force: true });
      await rm(projectDir, { recursive: true, force: true });
    },
  };
}

test('cross-runtime fork (agent + model) switches runtime and inherits matter lineage', async (t) => {
  const h = await startHarness({ plugins: [createMattersPlugin({ coalesceMs: 600_000 })] });
  t.after(() => h.close());
  const matters = new MattersClient(h.owner);

  const matter = await matters.createMatter({ title: 'Switch Inheritance Matter' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: h.sourceId,
    role: 'coordinator',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: h.childId,
    role: 'member',
  });
  const delegation = await matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: h.sourceId,
    childSessionId: h.childId,
    goal: 'Finish quota recovery',
    acceptanceCriteria: 'Successor owns the callback chain',
  });

  const requestId = randomUUID();
  const receipt = await h.owner.fork(h.sourceId, requestId, {
    agent: 'claude',
    text: 'Take over now',
    settings: { provider: 'native', model: 'claude-switch-model' },
  });
  assert.ok(receipt.sessionId, 'fork returns a session id');
  assert.notEqual(receipt.sessionId, h.sourceId);

  // The target runtime adapter received the switch with cwd/model and handoff context.
  assert.equal(h.claudeCreated.length, 1);
  const created = h.claudeCreated[0];
  assert.equal(created.agent, 'claude');
  assert.equal(created.cwd, h.projectDir, 'cwd reused from source');
  assert.equal(created.settings?.provider, 'native');
  assert.equal(created.settings?.model, 'claude-switch-model');
  assert.match(created.text, /跨 Runtime 接续/);
  assert.match(created.text, new RegExp(h.sourceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(created.text, /migration script drafted/);
  assert.match(created.text, /Take over now/);

  const detail = await h.owner.read(receipt.sessionId);
  assert.equal(detail.session.agent, 'claude');
  assert.equal(detail.session.cwd, h.projectDir);

  // Matter membership and open delegation chain were inherited synchronously.
  const delegations = await matters.listDelegations({ matterId: matter.id });
  const rebound = delegations.find((d) => d.id === delegation.id);
  assert.ok(rebound);
  assert.equal(rebound.supervisorSessionId, receipt.sessionId);
  assert.equal(rebound.childSessionId, h.childId);
  assert.equal(rebound.goal, 'Finish quota recovery');
  assert.equal(rebound.acceptanceCriteria, 'Successor owns the callback chain');

  const context = await matters.sessionMatterContext(receipt.sessionId);
  assert.equal(context.bound, true);

  // CLI parity: `pier fork <id> --agent claude --model ...` drives the same switch.
  const cliReqId = randomUUID();
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      cliEntry,
      'fork',
      h.sourceId,
      '--agent',
      'claude',
      '--model',
      'claude-cli-model',
      '--request-id',
      cliReqId,
    ],
    { env: { ...process.env, PIER_PORT: h.port, PIER_STATE_DIR: h.stateDir } },
  );
  const cliReceipt = JSON.parse(stdout) as { sessionId?: string };
  assert.ok(cliReceipt.sessionId);
  assert.notEqual(cliReceipt.sessionId, h.sourceId);
  assert.equal(h.claudeCreated.length, 2);
  assert.equal(h.claudeCreated[1].settings?.model, 'claude-cli-model');
});

test('cross-runtime fork with no matters plugin works and exposes no matter surface', async (t) => {
  const h = await startHarness({ plugins: [] });
  t.after(() => h.close());
  const matters = new MattersClient(h.owner);

  const receipt = await h.owner.fork(h.sourceId, randomUUID(), {
    agent: 'claude',
    settings: { provider: 'native', model: 'claude-no-plugin' },
  });
  assert.ok(receipt.sessionId);
  assert.equal(h.claudeCreated.length, 1);
  assert.equal(h.claudeCreated[0].settings?.model, 'claude-no-plugin');

  await assert.rejects(
    () => matters.mattersWorkspace(),
    (error: unknown) => error instanceof PierClientError && error.status === 404,
  );
});
