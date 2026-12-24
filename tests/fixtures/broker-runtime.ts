import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  PierError,
  type Activity,
  type ForkAdapterOptions,
  type NativeChange,
  type NativeSession,
  type NativeStreamUpdate,
} from '../../packages/core/src/index.ts';
import type { RuntimeExtension } from '../../packages/core/src/runtime.ts';

export default {
  protocolVersion: 1,
  hosting: 'broker',
  id: 'broker-test',
  label: 'Broker fixture',
  create({ env, sessionMcp, providers }) {
    const source = env.HOME!;
    const mcp = sessionMcp(source);
    const registry = providers!(source);
    const native = fileURLToPath(new URL('./broker-stdio.mjs', import.meta.url));
    const child = spawn(process.execPath, [native, join(source, 'writes')], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const replies = new EventEmitter();
    const sessions = new Map<string, NativeSession>();
    let id = 'original';
    let turnId = '';
    let stream: ((update: NativeStreamUpdate) => void) | undefined;
    let observer: ((hint: NativeChange) => void) | undefined;

    function update(state: Activity['state']) {
      sessions.set(id, {
        nativeId: id,
        cwd: source,
        title: String(child.pid),
        updatedAt: new Date().toISOString(),
        activity: { state },
      });
      const type =
        state === 'running'
          ? 'turn.started'
          : state === 'idle'
            ? 'turn.completed'
            : state === 'interrupted'
              ? 'turn.interrupted'
              : undefined;
      observer?.({ nativeId: id, scope: 'session', ...(type && { transition: { type, turnId } }) });
    }
    update('idle');
    createInterface({ input: child.stdout }).on('line', (line) => {
      const { state, delta } = JSON.parse(line);
      if (state === 'running') stream?.({ type: 'start', messageId: 'reply' });
      if (delta) stream?.({ type: 'delta', messageId: 'reply', text: delta });
      if (state === 'idle') {
        stream?.({ type: 'complete', messageId: 'reply', sourceMessageId: 'answer' });
        stream = undefined;
      }
      update(state);
      if (state !== 'running') replies.emit('receipt');
    });
    child.once('exit', (_code, signal) => {
      if (signal !== 'SIGKILL') return;
      stream?.({ type: 'interrupted' });
      update('interrupted');
      replies.emit('error', new PierError('delivery_unknown', 'Native process interrupted', 502));
    });
    async function write(method: string, params: object) {
      const receipt = once(replies, 'receipt');
      child.stdin.write(JSON.stringify({ method, ...params }) + '\n');
      await receipt;
    }
    async function startSession(
      method: 'create' | 'fork',
      text?: string,
      options?: ForkAdapterOptions,
    ) {
      id = method === 'create' ? 'created' : 'forked';
      turnId = options!.requestId!;
      stream = (update) => options?.onStream?.(id, update);
      const access = options!.pierMcp!;
      const server = mcp.servers(access).pier_sessions;
      if (server.args.includes('--restricted')) {
        if (!server.env?.PIER_MCP_SESSION_CREDENTIAL || !server.args.includes('read'))
          throw Error('Missing restricted read credential');
      } else if (!server.args.includes(access)) throw Error('Bad MCP access');
      const provider = options?.settings?.provider;
      if (provider) {
        const available = registry.list({ wireApis: ['openai-chat'] });
        if (!available.some((p) => p.id === provider)) throw Error('Missing provider');
        const resolved = await registry.resolve(provider, ['openai-chat']);
        if (resolved.apiKey !== 'local-fixture-secret') throw Error('Missing host credentials');
      }
      await write(method, { text, requestId: turnId });
      mcp.remember(id, access);
      if (provider) registry.remember(id, provider);
      return { nativeId: id, turnId };
    }
    return {
      source,
      adapter: {
        agent: 'broker-test',
        supportsPierMcp: true,
        supportedWireApis: ['openai-chat'],
        sessionProvider: registry.assigned,
        pierMcpAccess: mcp.access,
        async permissionModes() {
          return [{ id: 'read-only', label: 'Read only', description: 'Read only' }];
        },
        async observe(listener) {
          if (observer) throw Error('Duplicate native observer');
          observer = listener;
          return () => {
            observer = undefined;
          };
        },
        async list() {
          if (existsSync(join(source, 'fail-list'))) {
            throw new PierError('runtime_unavailable', 'Simulated list timeout', 503);
          }
          const checkMcp = join(source, 'check-list-mcp');
          if (existsSync(checkMcp)) {
            const targetId = readFileSync(checkMcp, 'utf8').trim();
            const server = mcp.servers('read-write', { nativeId: targetId }).pier_sessions;
            if (
              !server.args.includes('--restricted') ||
              !server.args.includes('read') ||
              !server.env?.PIER_MCP_SESSION_CREDENTIAL
            ) {
              throw new Error('Missing per-session restricted MCP config during list()');
            }
          }
          return [...sessions.values()];
        },
        async lookup(nativeId) {
          const session = sessions.get(nativeId);
          if (!session) throw new PierError('session_not_found', 'Unknown native session', 404);
          return session;
        },
        async read(nativeId) {
          const session = await this.lookup(nativeId);
          return {
            session,
            access: { mode: 'reply' },
            messages: [],
            ...(session.activity?.state === 'waiting-input' && {
              pendingQuestions: [
                {
                  key: 'question',
                  turnId,
                  blocking: true,
                  skip: 'none',
                  questions: [{ id: 'name', title: 'Name', allowCustom: true }],
                },
              ],
            }),
          };
        },
        async send(nativeId, text, _images, _settings, context) {
          id = nativeId;
          turnId = context!.requestId;
          stream = context!.onStream;
          await write('send', { text, requestId: turnId });
          return { nativeId, turnId };
        },
        create(_cwd, text, _images, settings, options) {
          return startSession('create', text, { ...options, settings });
        },
        fork(_nativeId, options) {
          return startSession('fork', options.text, options);
        },
        async inspectApprovals(nativeId) {
          return sessions.get(nativeId)?.activity?.state === 'waiting-approval'
            ? [
                {
                  key: 'approve',
                  title: 'Private approval',
                  description: 'Continue?',
                  choices: ['accept'],
                },
              ]
            : [];
        },
        decideApproval(nativeId, key, decision) {
          id = nativeId;
          return write('decideApproval', { key, decision });
        },
        answerQuestion(nativeId, response, requestId) {
          id = nativeId;
          return write('answerQuestion', { ...response, requestId });
        },
        async close() {
          if (child.exitCode !== null || child.signalCode) return;
          const exited = once(child, 'exit');
          child.stdin.end();
          await exited;
        },
      },
    };
  },
} satisfies RuntimeExtension;
