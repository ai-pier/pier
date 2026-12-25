import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { MattersStore } from '../plugins/matters/src/store.ts';
import type { CanaryHealthReport } from '../scripts/release-confidence/slo.ts';
import { findFreePort, waitForCondition } from '../scripts/release-confidence/process-harness.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const canaryScript = resolve(repoRoot, 'scripts/release-canary.mjs');

interface DirFingerprintEntry {
  relPath: string;
  size: number;
  sha256: string;
}

async function fingerprintDirectory(rootDir: string, prefix = ''): Promise<DirFingerprintEntry[]> {
  const entries = await readdir(join(rootDir, prefix), { withFileTypes: true });
  const results: DirFingerprintEntry[] = [];
  for (const entry of entries) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absPath = join(rootDir, relPath);
    if (entry.isDirectory()) {
      const nested = await fingerprintDirectory(rootDir, relPath);
      results.push(...nested);
    } else if (entry.isFile()) {
      const info = await stat(absPath);
      const data = await readFile(absPath);
      results.push({
        relPath,
        size: info.size,
        sha256: createHash('sha256').update(data).digest('hex'),
      });
    }
  }
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

test(
  'release-canary.mjs --synthetic --duration 3 --json completes cleanly with valid health card and zero leaked processes',
  { timeout: 120_000 },
  async () => {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [canaryScript, '--synthetic', '--scale', 'light', '--duration', '3', '--json'],
      { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 },
    );

    const report = JSON.parse(stdout) as CanaryHealthReport;
    assert.equal(report.verdict, 'PASS', `Unexpected canary failure: ${stderr}\n${stdout}`);
    assert.equal(report.mode, 'synthetic');
    assert.equal(report.durationSec, 3);
    assert.notEqual(report.port, 4477);
    assert.ok(report.port > 0);
    assert.ok(report.startupMs >= 0);
    assert.ok(report.shutdownMs >= 0);
    assert.ok(report.api.sessionCount >= 200);
    assert.equal(report.api.worldSnapshotStatus, 200);
    assert.equal(report.api.worldSnapshotError, null);
    assert.ok(report.api.mattersWorkspaceBytes > 0);
    assert.equal(report.violations.length, 0);
  },
);

test(
  'release-canary.mjs --source-state writes 0 bytes to the source state directory and never leaks credentials',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const sourceDir = await mkdtemp(join(tmpdir(), 'pier-rc-canary-src-'));
    t.after(() => rm(sourceDir, { recursive: true, force: true }));

    await mkdir(sourceDir, { recursive: true, mode: 0o700 });
    const store = new MattersStore(sourceDir);
    store.createMatter({
      title: 'Readonly Source Canary Matter',
      summary: 'Verify shadow canary never mutates source state.',
    });
    store.close();

    // Place a decoy credential file that must NEVER be copied or leaked into output.
    const decoySecret = 'SUPER_SECRET_CANARY_DECOY_TOKEN_987654321';
    await writeFile(join(sourceDir, 'providers.sqlite'), decoySecret, 'utf8');

    const beforeFingerprint = await fingerprintDirectory(sourceDir);

    const { stdout } = await execFileAsync(
      process.execPath,
      [canaryScript, '--source-state', sourceDir, '--duration', '2', '--json'],
      { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 },
    );

    const afterFingerprint = await fingerprintDirectory(sourceDir);
    assert.deepEqual(
      afterFingerprint,
      beforeFingerprint,
      'Source state directory must have 0 bytes written, modified, or created',
    );
    assert.equal(
      stdout.includes(decoySecret),
      false,
      'Shadow canary report must never leak source credentials',
    );

    const report = JSON.parse(stdout) as CanaryHealthReport;
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.mode, 'source-state');
    assert.ok(report.api.mattersWorkspaceBytes > 0);
  },
);

test(
  'release-canary.mjs cleans up child daemon and temp workDir cleanly on SIGTERM',
  { timeout: 60_000 },
  async () => {
    const port = await findFreePort();
    const beforeDirs = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith('pier-shadow-canary-')),
    );

    const child = spawn(
      process.execPath,
      [
        canaryScript,
        '--synthetic',
        '--scale',
        'light',
        '--duration',
        '30',
        '--port',
        String(port),
        '--json',
      ],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    try {
      // Wait until the shadow daemon is actively serving on the allocated port.
      await waitForCondition(
        async () => {
          if (child.exitCode !== null) {
            throw new Error(`Canary exited unexpectedly early with code ${child.exitCode}`);
          }
          try {
            const res = await fetch(`http://127.0.0.1:${port}/readyz`);
            return res.ok;
          } catch {
            return false;
          }
        },
        `shadow canary daemon ready on port ${port}`,
        30_000,
      );

      // Send SIGTERM and verify prompt exit, port closed (no orphan daemon), and temp dir removed.
      child.kill('SIGTERM');
      const [code] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
      assert.equal(code, 143);

      await delay(200);
      let stillReachable = false;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/readyz`);
        stillReachable = res.ok;
      } catch {
        stillReachable = false;
      }
      assert.equal(stillReachable, false, 'Shadow daemon must be terminated on SIGTERM');

      const afterDirs = (await readdir(tmpdir())).filter((name) =>
        name.startsWith('pier-shadow-canary-'),
      );
      const leakedDirs = afterDirs.filter((name) => !beforeDirs.has(name));
      assert.deepEqual(
        leakedDirs,
        [],
        'Shadow canary must remove its mkdtemp directory on SIGTERM',
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  },
);
