import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { isProcessAlive, stopBackgroundDaemon } from '../../../apps/daemon/src/daemon-control.ts';

export interface IsolatedUpgradeWorkspace {
  readonly root: string;
  readonly stateDir: string;
  readonly port: number;
  readonly env: Record<string, string>;
}

/** Allocate an OS-assigned loopback port, strictly refusing port 4477. */
export async function allocateIsolatedPort(): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const srv = createServer();
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const addr = srv.address();
    srv.close();
    await once(srv, 'close');
    if (addr && typeof addr === 'object' && addr.port !== 4477) {
      return addr.port;
    }
  }
  throw new Error('Failed to allocate isolated loopback port distinct from 4477');
}

/**
 * Create a strictly isolated temporary workspace root for Wave 8 upgrade/lifecycle tests.
 * Validates realpath isolation, allocates an ephemeral port != 4477, and guarantees cleanup.
 */
export async function createIsolatedUpgradeWorkspace(
  t: TestContext,
  prefix = 'pier-wave8-sys-',
): Promise<IsolatedUpgradeWorkspace> {
  const rawRoot = await mkdtemp(join(tmpdir(), prefix));
  const root = await realpath(rawRoot);
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const port = await allocateIsolatedPort();
  assert.notEqual(port, 4477, 'Isolated tests must never bind port 4477');

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'xdg-state'),
    XDG_CACHE_HOME: join(root, 'cache'),
    PIER_STATE_DIR: stateDir,
    PIER_PORT: String(port),
    PIER_PROJECTS: JSON.stringify([root]),
    PIER_LOG_LEVEL: 'info',
  };

  t.after(async () => {
    try {
      await stopBackgroundDaemon(stateDir);
    } catch {
      // No managed daemon running or already stopped.
    }
    await rm(root, { recursive: true, force: true });
  });

  return { root, stateDir, port, env };
}

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

export function assertPidExited(pid: number): void {
  assert.equal(isProcessAlive(pid), false, `Expected PID ${pid} to have exited`);
}
