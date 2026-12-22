import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type ReplyModels,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import type { RoutingDecision } from '../packages/core/src/routing.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { registerRouteCommands } from '../apps/daemon/src/cli-route.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { resolveDispatch } from '../plugins/matters-next/src/dispatch.ts';

const daemonRequire = createRequire(new URL('../apps/daemon/package.json', import.meta.url));
const { Command } = daemonRequire('commander') as {
  Command: new () => { parseAsync(argv: string[]): Promise<unknown> };
};

class BoundaryMockAdapter implements Adapter {
  readonly agent: string;
  readonly label: string;
  readonly supportedWireApis?: readonly 'openai-responses'[];
  readonly sessions = new Map<string, NativeSession>();
  readonly selections = new Map<string, ReplySettings>();
  readonly createdCalls: Array<{ settings?: ReplySettings }> = [];
  readonly sentCalls: Array<{ nativeId: string; settings?: ReplySettings }> = [];
  readonly models: ReplyModels;
  private seq = 0;

  constructor(
    agent: string,
    models: ReplyModels,
    supportedWireApis?: readonly 'openai-responses'[],
  ) {
    this.agent = agent;
    this.label = agent;
    this.models = models;
    this.supportedWireApis = supportedWireApis;
  }

  seed(nativeId: string, cwd: string, selection?: ReplySettings) {
    this.sessions.set(nativeId, {
      nativeId,
      title: nativeId,
      cwd,
      updatedAt: '2026-12-22T02:00:00.000Z',
      activity: { state: 'idle' },
    });
    if (selection) this.selections.set(nativeId, selection);
  }

  async list() {
    return [...this.sessions.values()];
  }
  async lookup(nativeId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('not_found', 'Not found', 404);
    return s;
  }
  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    const sel = this.selections.get(nativeId);
    return {
      session,
      messages: [],
      access: { mode: 'reply' as const },
      canConfigureReply: true,
      ...(sel && { replySelection: sel }),
      ...(sel?.provider && { provider: sel.provider }),
    };
  }
  async createModels() {
    return this.models;
  }
  async replyModels(nativeId: string) {
    return { ...this.models, current: this.selections.get(nativeId) };
  }
  async permissionModes() {
    return [{ id: 'auto', label: 'Auto', description: 'Auto', isDefault: true }];
  }
  async create(
    cwd: string,
    _text: string,
    _images?: readonly import('../packages/core/src/index.ts').ReplyImage[],
    settings?: ReplySettings,
  ) {
    const nativeId = `c-${++this.seq}`;
    this.createdCalls.push({ settings });
    this.seed(nativeId, cwd, settings);
    return { nativeId, acceptedAt: '2026-12-22T02:00:01.000Z' };
  }
  async send(
    nativeId: string,
    _text: string,
    _images?: readonly import('../packages/core/src/index.ts').ReplyImage[],
    settings?: ReplySettings,
  ) {
    this.sentCalls.push({ nativeId, settings });
    return { nativeId, acceptedAt: '2026-12-22T02:00:02.000Z' };
  }
}

const sampleModels: ReplyModels = {
  controls: { model: true, effort: true },
  models: [
    {
      id: 'model-alpha',
      name: 'Model Alpha',
      aliases: ['alpha-alias'],
      isDefault: true,
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
      ],
      acceptsImages: true,
    },
    {
      id: 'model-beta',
      name: 'Model Beta',
      aliases: ['beta-alias'],
      defaultEffort: 'medium',
      efforts: [
        { id: 'low', description: 'Low' },
        { id: 'medium', description: 'Medium' },
        { id: 'high', description: 'High' },
      ],
      acceptsImages: true,
    },
  ],
};

test('P0-3 & P1-4: delegate=false, manual /api/sessions, and reply preserve user settings while enforcing forbid; unsupported wireApi excludes proxies', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-bound-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-bound-cwd-'));
  const adapterWithProxy = new BoundaryMockAdapter('runtime-a', sampleModels, ['openai-responses']);
  const adapterNoProxy = new BoundaryMockAdapter('runtime-noproxy', sampleModels);
  adapterWithProxy.seed('s-existing', workDir, {
    provider: 'native',
    model: 'model-alpha',
    effort: 'high',
  });

  const service = new PierService(
    [
      { adapter: adapterWithProxy, source: join(stateDir, 'src-a') },
      { adapter: adapterNoProxy, source: join(stateDir, 'src-b') },
    ],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});
  providers.upsert({
    id: 'gw-a',
    label: 'Gateway A',
    wireApi: 'openai-responses',
    baseUrl: 'https://example.invalid/v1',
    models: ['model-alpha'],
  });
  const app = buildServer({ service, journal, providers, plugins: [createMattersPlugin()] });
  await app.ready();
  const auth = { authorization: 'Bearer ' + journal.token };

  try {
    const existingId = (await service.list()).sessions.find((s) => s.nativeId === 's-existing')!.id;

    // P1-4: runtime-noproxy has no supportedWireApis -> gw-a MUST NOT be offered for it
    const noProxyRec = await app.inject({
      method: 'POST',
      url: '/api/routing/recommend',
      headers: auth,
      payload: {
        operation: 'create',
        explicit: { agent: 'runtime-noproxy', provider: 'gw-a' },
        target: { cwd: workDir },
      },
    });
    assert.equal(noProxyRec.statusCode, 200);
    assert.equal(noProxyRec.json<RoutingDecision>().status, 'blocked');
    assert.equal(noProxyRec.json<RoutingDecision>().reasons[0], 'explicit_channel_unavailable');

    // Set preference favoring model-beta AND forbid model-alpha-forbid? Let's prefer model-beta,
    // then verify delegate=false and manual /api/sessions do NOT auto-rewrite settings to model-beta!
    await app.inject({
      method: 'POST',
      url: '/api/routing/preferences',
      headers: auth,
      payload: { action: 'prefer', model: 'model-beta', effort: 'low' },
    });

    const mRes = await app.inject({
      method: 'POST',
      url: '/api/matters',
      headers: auth,
      payload: { title: 'No-Delegate Matter' },
    });
    assert.equal(mRes.statusCode, 200);
    const matterId = mRes.json<{ id: string }>().id;

    // P0-3: delegate=false (no supervisor) MUST NOT auto-recommend/rewrite omitted settings
    const nonDelegated = await app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: auth,
      payload: {
        matterId,
        delegate: false,
        agent: 'runtime-a',
        cwd: workDir,
        goal: 'Manual task',
        text: 'Do manual task',
      },
    });
    assert.equal(nonDelegated.statusCode, 200);
    assert.equal(adapterWithProxy.createdCalls[0]?.settings?.model, undefined);

    // P0-3: Manual /api/sessions creation does NOT auto-rewrite settings
    const manualCreate = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: auth,
      payload: {
        agent: 'runtime-a',
        cwd: workDir,
        text: 'Manual direct session',
        requestId: randomUUID(),
      },
    });
    assert.equal(manualCreate.statusCode, 200);
    assert.equal(adapterWithProxy.createdCalls[1]?.settings?.model, undefined);

    // P0-3: Follow-up reply does NOT auto-rewrite existing session settings
    const replyOk = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(existingId)}/messages`,
      headers: auth,
      payload: { text: 'Continue', requestId: randomUUID() },
    });
    assert.equal(replyOk.statusCode, 200);
    assert.equal(adapterWithProxy.sentCalls[0]?.settings?.model, undefined);

    // Now forbid model-beta -> ALL paths (delegate=false, manual /api/sessions, reply) MUST block!
    await app.inject({
      method: 'POST',
      url: '/api/routing/preferences',
      headers: auth,
      payload: { action: 'forbid', model: 'model-beta' },
    });

    const nonDelegatedForbid = await app.inject({
      method: 'POST',
      url: '/api/matters/dispatch',
      headers: auth,
      payload: {
        matterId,
        delegate: false,
        agent: 'runtime-a',
        cwd: workDir,
        goal: 'Forbidden manual',
        text: 'Try beta',
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(nonDelegatedForbid.statusCode, 403);
    assert.equal(
      nonDelegatedForbid.json<{ error: { code: string } }>().error.code,
      'route_forbidden',
    );

    const manualForbid = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: auth,
      payload: {
        agent: 'runtime-a',
        cwd: workDir,
        text: 'Forbidden direct',
        requestId: randomUUID(),
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(manualForbid.statusCode, 403);

    const replyForbid = await app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(existingId)}/messages`,
      headers: auth,
      payload: {
        text: 'Switch to forbidden model',
        requestId: randomUUID(),
        settings: { model: 'beta-alias' },
      },
    });
    assert.equal(replyForbid.statusCode, 403);

    // P2: reply/fork recommend without sessionId returns 400 invalid_request
    const badReplyRec = await app.inject({
      method: 'POST',
      url: '/api/routing/recommend',
      headers: auth,
      payload: { operation: 'reply' },
    });
    assert.equal(badReplyRec.statusCode, 400);
  } finally {
    await app.close();
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('P1-7: matters-next restricted MCP failure rejects before creating any git worktree', async () => {
  const repoDir = await mkdtemp(join(tmpdir(), 'pier-wt-leak-'));
  const worktreeBase = await mkdtemp(join(tmpdir(), 'pier-wt-base-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await writeFile(join(repoDir, 'README.md'), 'init\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const beforeWorktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
    });

    const host = {
      async listDevices() {
        return [
          {
            id: 'local',
            name: 'local',
            local: true,
            online: true,
            role: 'hub',
            plugins: [],
            capabilities: {},
          },
        ];
      },
      async creationCapabilities() {
        return { pierMcp: true };
      },
      async permissionModes() {
        return [{ id: 'auto', label: 'Auto', description: 'Auto', isDefault: true }];
      },
    } as never;

    const lead = {
      session: { id: 'codex.src.lead', agent: 'codex', cwd: repoDir },
      replySelection: { permissionMode: 'auto' },
    } as never;

    await assert.rejects(
      () =>
        resolveDispatch(
          host,
          {
            matterId: 'm-1',
            supervisorSessionId: 'codex.src.lead',
            agent: 'claude', // unsupported for restrictedMcp intake
            mode: 'work',
            worktree: 'create',
            goal: 'Work',
            text: 'Run work',
          },
          {
            autoGroupEnabled: false,
            autoGroupGranularity: 'project',
            dispatchProfiles: {},
          },
          lead,
          worktreeBase,
          { restrictedMcp: true },
        ),
      (err: unknown) => err instanceof PierError && err.code === 'pier_mcp_unavailable',
    );

    const afterWorktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    assert.equal(afterWorktrees, beforeWorktrees, 'must leave zero orphan worktrees on failure');
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreeBase, { recursive: true, force: true });
  }
});

test('P2 CLI: unknown --needs fails explicitly and capEffort works via pier route preference set', async () => {
  const requests: Array<{ path: string; body?: unknown }> = [];
  const makeProgram = () => {
    const program = new Command();
    registerRouteCommands({
      program,
      client: () =>
        ({
          async requestJson(path: string, init?: { body?: string }) {
            requests.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
            if (path.includes('/preferences')) {
              return {
                rule: {
                  id: 'r-1',
                  scope: 'workspace',
                  scopeId: 'default',
                  action: 'capEffort',
                  effort: 'medium',
                  version: 1,
                  previousVersion: null,
                  updatedAt: '2026-12-22T02:00:00.000Z',
                  updatedBy: 'admin',
                },
                revision: 'pref:1',
              };
            }
            return {
              status: 'recommended',
              reasons: ['role_work_default'],
              quota: { state: 'unknown', binding: 'none' },
              revision: { catalog: 'c1', policy: 'default', preference: 'pref:0' },
              validForSeconds: 30,
            };
          },
        }) as never,
      output: () => {},
    } as never);
    return program;
  };

  await assert.rejects(
    () =>
      makeProgram().parseAsync(['node', 'pier', 'route', 'recommend', '--needs', 'unknown-cap']),
    /未知的 --needs 值/,
  );

  await assert.rejects(
    () => makeProgram().parseAsync(['node', 'pier', 'route', 'recommend', '--operation', 'reply']),
    /必须同时提供 --session/,
  );

  await makeProgram().parseAsync([
    'node',
    'pier',
    'route',
    'preference',
    'set',
    '--action',
    'capEffort',
    '--effort',
    'medium',
    '--json',
  ]);
  assert.equal((requests[0]?.body as { action?: string })?.action, 'capEffort');
  assert.equal((requests[0]?.body as { effort?: string })?.effort, 'medium');
});
