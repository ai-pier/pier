/// <reference lib="es2024.promise" />
// A test runtime extension backed by real Codex CLI threads. Persist the CLI event
// projection beside (never inside) the native profile for cold daemon lookups.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  PierError,
  type Adapter,
  type Message,
  type ReplySettings,
} from '../../packages/core/src/index.ts';
import { resolveCodexSpawnPath } from './v5-codex-shim.ts';

interface Thread {
  id: string;
  title: string;
  cwd: string;
  settings?: ReplySettings;
  at: string;
  messages: Message[];
  turns: { id: string; status: 'running' | 'completed' | 'failed' }[];
}
interface Options {
  root: string;
  mcp: boolean;
}
export function runtime({ root, mcp }: Options): Adapter & { drain(): Promise<void> } {
  const home = join(root, 'home');
  const records = join(root, 'records');
  const file = (id: string) => join(records, id + '.json');
  const load = (id: string): Thread => {
    if (!/^[a-f0-9-]{36}$/.test(id))
      throw new PierError('session_not_found', 'Unknown thread', 404);
    return JSON.parse(readFileSync(file(id), 'utf8'));
  };
  const pending = new Set<Promise<void>>();
  let notify: Parameters<NonNullable<Adapter['observe']>>[0] | undefined;
  const persist = (thread: Thread) => {
    thread.at = new Date().toISOString();
    const dest = file(thread.id);
    writeFileSync(dest + '.tmp', JSON.stringify(thread));
    renameSync(dest + '.tmp', dest);
    const current = thread.turns.at(-1)!;
    notify?.({
      nativeId: thread.id,
      scope: 'messages',
      transition: {
        type:
          current.status === 'running'
            ? 'turn.started'
            : current.status === 'completed'
              ? 'turn.completed'
              : 'turn.failed',
        turnId: current.id,
      },
    });
  };
  const project = (thread: Thread) => {
    const status = thread.turns.at(-1)?.status;
    return {
      nativeId: thread.id,
      title: thread.title,
      cwd: thread.cwd,
      updatedAt: thread.at,
      activity:
        status === 'running'
          ? { state: 'running' as const, since: thread.at }
          : status === 'failed'
            ? { state: 'failed' as const, message: 'Native turn failed' }
            : { state: 'idle' as const },
    };
  };
  async function run(
    cwd: string,
    text: string,
    requestId?: string,
    settings?: ReplySettings,
    previous?: Thread,
  ) {
    const args = [
      'exec',
      ...(previous ? ['resume'] : []),
      '--json',
      '--skip-git-repo-check',
      ...(settings?.model ? ['--model', settings.model] : []),
      ...(previous ? [previous.id] : []),
      '-',
    ];
    const child = spawn('codex', args, {
      cwd,
      env: {
        PATH: resolveCodexSpawnPath(root),
        HOME: home,
        CODEX_HOME: join(home, '.codex'),
        LANG: 'C.UTF-8',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1',
      },
      timeout: 30000,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    const turnId = randomUUID();
    const turn: Thread['turns'][number] = { id: turnId, status: 'running' };
    const accepted = Promise.withResolvers<string>();
    const lines = createInterface({ input: child.stdout });
    child.stdin.end(text);
    async function consume() {
      let thread: Thread | undefined;
      let completed = false;
      for await (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === 'thread.started') {
          const id: string = event.thread_id;
          if (previous) assert.equal(id, previous.id);
          thread = previous ?? {
            id,
            cwd,
            title: text.split('\n')[0]!.slice(0, 80),
            settings,
            at: '',
            messages: [],
            turns: [],
          };
          thread.turns.push(turn);
          thread.messages.push({
            id: randomUUID(),
            turnId,
            role: 'user',
            text,
            sourceMessageId: requestId,
            at: new Date().toISOString(),
          });
          persist(thread);
          accepted.resolve(id);
        }
        if (thread && event.type === 'item.completed' && event.item.type === 'agent_message') {
          thread.messages.push({
            id: randomUUID(),
            turnId,
            role: 'assistant',
            text: event.item.text,
            at: new Date().toISOString(),
          });
        }
        if (event.type === 'turn.completed') completed = true;
        if (event.type === 'error') stderr += event.message;
      }
      const code = await closed;
      if (thread) {
        turn.status = code === 0 && completed ? 'completed' : 'failed';
        persist(thread);
      }
      assert.ok(thread && completed && code === 0, 'Codex failed: ' + stderr.slice(-700));
    }
    const finished = consume();
    // Only designated in-flight turns return at the native acceptance boundary.
    if (text.includes('HOLD-') && !text.includes('<pier-matter-events')) {
      pending.add(finished);
      void finished.then(
        () => pending.delete(finished),
        (error) => accepted.reject(error),
      );
    } else await finished;
    return { nativeId: await accepted.promise, turnId, clientMessageId: requestId };
  }
  return {
    agent: 'codex',
    supportsPierMcp: mcp,
    supportedWireApis: ['openai-responses'],
    async drain() {
      await Promise.all(pending);
    },
    async observe(listener) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
    async list() {
      return readdirSync(records)
        .filter((f) => f.endsWith('.json'))
        .map((f) => project(load(f.slice(0, -5))));
    },
    async lookup(id) {
      return project(load(id));
    },
    sessionProvider(id) {
      return load(id).settings?.provider;
    },
    async read(id) {
      const thread = load(id);
      const session = project(thread);
      return {
        session,
        messages: thread.messages,
        turns: thread.turns,
        replySelection: thread.settings,
        provider: thread.settings?.provider,
        access:
          session.activity.state === 'running'
            ? { mode: 'read-only', reason: 'busy', reasonCode: 'session_in_use' }
            : { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, settings, options) {
      return run(cwd, text, options?.requestId, settings);
    },
    async send(id, text, _images, settings, context) {
      const thread = load(id);
      if (thread.turns.at(-1)?.status === 'running')
        throw new PierError('session_in_use', 'Busy', 409);
      return run(thread.cwd, text, context?.requestId, settings ?? thread.settings, thread);
    },
  };
}
export default {
  protocolVersion: 1,
  id: 'codex',
  label: 'Codex',
  create({ options }: { options: Options }) {
    return {
      source: join(options.root, 'home', '.codex'),
      adapter: runtime(options),
      trustDomain: 'internal',
    };
  },
};
