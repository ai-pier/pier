import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RuntimeExtension } from '../../packages/core/src/runtime.ts';

// As in the terminal plugin, a fresh process group alone does not escape a PPID walk.
function descendants(root: number) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = new Set([root]);
  for (const parent of tree) {
    for (const [pid, ppid] of rows) if (parent === ppid) tree.add(pid);
  }
  tree.delete(root);
  return [...tree];
}

export default {
  protocolVersion: 1,
  id: 'restart-test',
  label: 'Restart fixture',
  create({ env, options }) {
    const state = env.PIER_STATE_DIR!;
    appendFileSync(
      join(state, 'instances'),
      JSON.stringify({ pid: process.pid, parent: process.ppid }) + '\n',
    );
    if (options.failStartup) {
      // Single-runtime throws are isolated at startup; simulate a fatal child
      // process crash to verify detached startup reaping and lock cleanup.
      process.stderr.write('intentional daemon startup failure\n');
      process.exit(1);
    }
    let caller: ChildProcess | undefined;
    process.once('SIGUSR2', () => {
      caller = spawn(process.execPath, [process.argv[1], 'connect', '--restart'], {
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
    });
    return {
      source: 'restart',
      adapter: {
        agent: 'restart-test',
        async list() {
          return [];
        },
        async lookup() {
          throw new Error('no sessions');
        },
        async read() {
          throw new Error('no sessions');
        },
        async send() {
          throw new Error('no sessions');
        },
        async close() {
          if (!caller?.pid) return;
          const pid = caller.pid;
          const children = descendants(pid);
          const exited = once(caller, 'exit');
          for (const child of children) process.kill(child, 'SIGTERM');
          process.kill(-pid, 'SIGTERM');
          const [code, signal] = await exited;
          // Simulate an extension that leaked a referenced handle after close.
          // The daemon must still flush its logs and exit normally.
          setInterval(() => {}, 60_000);
          writeFileSync(
            join(state, 'caller-exit'),
            JSON.stringify({ pid, code, signal, children }),
          );
        },
      },
    };
  },
} satisfies RuntimeExtension;
