import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { projectPolicy } from '../apps/daemon/src/config.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  PierError,
  type Adapter,
  type NativeChange,
  type NativeDetail,
  type SessionMcpProvider,
  type StdioMcpServer,
} from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { pierMcpServers } from '../packages/sdk/src/mcp-config.ts';
import { createMattersNextPlugin } from '../plugins/matters-next/src/index.ts';

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// Only the native source is simulated. Requests pass through the real daemon and plugin registry.
export async function groupingFixture(
  t: TestContext,
  options: { allowedDirs?: (state: string, repo: string, otherRepo: string) => string[] } = {},
) {
  const state = realpathSync(mkdtempSync(join(tmpdir(), 'pier-grouping-')));
  const repo = join(state, 'a', 'demo');
  const otherRepo = join(state, 'b', 'demo');
  const worktree = join(state, 'linked');
  for (const path of [repo, otherRepo]) {
    mkdirSync(path, { recursive: true });
    git(path, 'init', '-q');
    git(path, 'commit', '--allow-empty', '-m', 'base');
  }
  git(repo, 'worktree', 'add', '--detach', worktree);
  let baseUrl: string;
  let journal: SendJournal;
  let service: PierService;
  let provider: SessionMcpProvider;
  let server: ReturnType<typeof buildServer>;
  let publish: ((event: NativeChange) => void) | undefined;
  let beforeReceipt: ((credential: string, sessionId: string) => Promise<void>) | undefined;
  const details = new Map<string, NativeDetail>();
  const launched = new Map<string, StdioMcpServer>();
  function detail(id: string) {
    const record = details.get(id.split('.').at(-1)!);
    if (!record) throw new PierError('session_not_found', 'Missing', 404);
    return record;
  }
  function turn(nativeId: string, text: string, requestId?: string) {
    const record = detail(nativeId);
    const at = new Date().toISOString();
    const turnId = randomUUID();
    record.messages.push({
      id: randomUUID(),
      role: 'user',
      turnId,
      text,
      at,
      sourceMessageId: requestId,
    });
    if (text === 'edit') {
      record.messages.push({
        id: randomUUID(),
        role: 'tool',
        turnId,
        nativeType: 'fileChange',
        text: 'updated file',
        at,
      });
    }
    record.messages.push({
      id: randomUUID(),
      role: 'assistant',
      turnId,
      text: 'private response',
      at,
    });
    record.turns!.push({ id: turnId, status: 'completed' });
    record.session.updatedAt = at;
    publish?.({ scope: 'messages', nativeId, transition: { type: 'turn.completed', turnId } });
    return { nativeId, turnId, clientMessageId: requestId };
  }
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    pierMcpAccess: (id) => provider.access(id),
    async permissionModes() {
      return ['full-access', 'read-only'].map((id) => ({ id, label: id, description: id }));
    },
    async list() {
      return [...details.values()].map((d) => d.session);
    },
    async lookup(id) {
      return detail(id).session;
    },
    async read(id) {
      return structuredClone(detail(id));
    },
    async create(cwd, text, _images, _settings, input) {
      const nativeId = randomUUID();
      const scope = { requestId: input?.requestId };
      if (input?.pierMcp) {
        const { pier_sessions } = provider.servers(input.pierMcp, scope);
        // Legacy adapters rely on the service to propagate the same creation scope.
        provider.remember(nativeId, input.pierMcp);
        launched.set(nativeId, pier_sessions);
      }
      details.set(nativeId, {
        session: {
          nativeId,
          cwd,
          title: text.split('\n')[0].slice(0, 40),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        },
        messages: [],
        turns: [],
        access: { mode: 'reply' },
        replySelection: { permissionMode: 'full-access' },
      });
      const receipt = turn(nativeId, text, input?.requestId);
      if (beforeReceipt)
        await beforeReceipt(
          credential(nativeId),
          service.runtimeRoots()[0].sourcePrefix + '.' + nativeId,
        );
      return receipt;
    },
    async fork(id, options) {
      return adapter.create!(detail(id).session.cwd, options.text ?? 'fork', [], undefined, {
        requestId: options.requestId,
        pierMcp: options.pierMcp ?? provider.access(id),
      });
    },
    async send(id, text, _images, _settings, input) {
      return turn(id, text, input?.requestId);
    },
    async observe(listener) {
      publish = listener;
      return () => {
        publish = undefined;
      };
    },
  };
  function launch(id: string) {
    return launched.get(detail(id).session.nativeId);
  }
  function credential(id: string) {
    const value = launch(id)?.env?.PIER_MCP_SESSION_CREDENTIAL;
    assert.ok(value, 'no session credential in MCP launch');
    return value;
  }
  async function open() {
    journal = new SendJournal(state);
    provider = journal.sessionMcp(state, (access) =>
      pierMcpServers({
        access,
        command: process.execPath,
        args: [resolve('apps/daemon/src/cli.ts')],
        env: {
          PIER_STATE_DIR: state,
          PIER_PORT: new URL(baseUrl).port,
          HOME: state,
          PATH: process.env.PATH!,
        },
      }),
    );
    const allow = options.allowedDirs
      ? projectPolicy(options.allowedDirs(state, repo, otherRepo))
      : () => true;
    service = new PierService([{ adapter, source: state }], allow);
    server = buildServer({
      journal,
      service,
      webRoot: resolve('apps/web/dist'),
      plugins: [
        createMattersNextPlugin({ worktreeBase: join(state, 'worktrees') }),
        {
          id: 'unrelated',
          name: 'Unrelated',
          protocolVersion: 1,
          server(host) {
            host.registerAgentTool({
              name: 'unrelated_tool',
              title: 'unrelated',
              description: 'unrelated',
              access: 'read',
              inputSchema: { type: 'object' },
              handler: () => ({}),
            });
            host.registerRoutes((api) =>
              (api as typeof server).get('/unrelated', async () => ({})),
            );
          },
        },
      ],
    });
    baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  }
  await open();
  t.after(async () => {
    await server.close();
    rmSync(state, { recursive: true, force: true });
  });
  async function call(
    method: Method,
    path: string,
    payload?: object,
    scoped?: string,
    status = 200,
  ) {
    const response = await server.inject({
      method,
      url: path.startsWith('/api/') ? path : '/api/matters-next' + path,
      payload,
      headers: scoped
        ? { 'x-pier-mcp-session-credential': scoped }
        : { authorization: 'Bearer ' + journal.token },
    });
    assert.equal(response.statusCode, status, method + ' ' + path + ' ' + response.body);
    return status >= 400 ? response.json().error : response.json();
  }
  async function create(
    cwd = repo,
    text = 'question',
    mode = 'auto',
    requestId = randomUUID(),
    extra?: { pierMcp?: 'read' | 'read-write'; settings?: { permissionMode?: string } },
  ) {
    const receipt = await call('POST', '/api/sessions', {
      requestId,
      agent: 'codex',
      text,
      cwd,
      ...extra,
      pluginData: { 'matters-next': { mode } },
    });
    return String(receipt.sessionId);
  }
  return {
    state,
    repo,
    otherRepo,
    worktree,
    get baseUrl() {
      return baseUrl;
    },
    token: journal!.token,
    detail,
    launch,
    credential,
    call,
    create,
    async restart() {
      await server.close();
      await open();
    },
    resumed(id: string) {
      const nativeId = detail(id).session.nativeId;
      return provider.servers(provider.access(nativeId)!, { nativeId }).pier_sessions;
    },
    beforeReceipt(fn?: typeof beforeReceipt) {
      beforeReceipt = fn;
    },
    send(id: string, text: string) {
      return call('POST', '/api/sessions/' + id + '/messages', { text, requestId: randomUUID() });
    },
    tool(id: string, name: string, body: object, status = 200) {
      return call('POST', '/api/agent/tools/' + name, body, credential(id), status);
    },
  };
}
