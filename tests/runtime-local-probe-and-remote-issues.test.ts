import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRuntimeLocalProber } from '../apps/daemon/src/runtime-local-probe.ts';
import { createRuntimeManagement } from '../apps/daemon/src/runtime-management.ts';

async function createFakeBin(dir: string, name: string, script: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, script, 'utf8');
  await chmod(file, 0o755);
  return file;
}

test('createRuntimeLocalProber detects ready, missing, incompatible CLIs, agy-app fs probe, and TTL cache', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-probe-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const binDir = join(root, 'bin');
  const agyHome = join(root, 'agy-home');
  await mkdir(binDir, { recursive: true });
  await mkdir(agyHome, { recursive: true });

  await createFakeBin(binDir, 'codex', '#!/bin/sh\necho "codex-cli 0.42.1"\n');
  await createFakeBin(binDir, 'claude', '#!/bin/sh\necho "broken" >&2\nexit 1\n');

  let clock = 1_000;
  const prober = createRuntimeLocalProber({
    env: { PATH: binDir, PIER_AGY_APP_HOME: agyHome },
    homedir: root,
    platform: 'linux',
    ttlMs: 30_000,
    now: () => clock,
  });

  const codex = await prober.probe('codex');
  assert.equal(codex?.status, 'ready');
  assert.equal(codex?.detectedVersion, '0.42.1');

  const claude = await prober.probe('claude');
  assert.equal(claude?.status, 'incompatible');

  const gemini = await prober.probe('gemini');
  assert.equal(gemini?.status, 'missing');

  const agyApp = await prober.probe('agy-app');
  assert.equal(agyApp?.status, 'ready');

  // Verify caching within TTL: removing agyHome still returns cached 'ready' until invalidated or TTL expires.
  await rm(agyHome, { recursive: true, force: true });
  assert.equal((await prober.probe('agy-app'))?.status, 'ready');

  prober.invalidate();
  assert.equal((await prober.probe('agy-app'))?.status, 'missing');

  // Recreate agyHome and advance past TTL -> detects ready again.
  await mkdir(agyHome, { recursive: true });
  clock += 31_000;
  assert.equal((await prober.probe('agy-app'))?.status, 'ready');
});

test('createRuntimeManagement attaches localEnvironment to uninstalled builtins and surfaces remoteIssues separately', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pier-rt-mgmt-local-'));
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PIER_RUNTIME_CONFIG;

  const manage = await createRuntimeManagement({
    state,
    env,
    active: () => [],
    liveIssues: () => [
      {
        agent: 'codex',
        code: 'remote_broken',
        message: 'Remote codex error should not attach to local row',
        deviceId: '11111111-1111-4111-8111-111111111111',
      },
    ],
    remoteIssues: () => [
      {
        deviceId: '11111111-1111-4111-8111-111111111111',
        deviceName: 'JGVF74XWF6',
        agent: 'traex',
        code: 'traex_home_unconfirmed',
        error: 'Traex home directory not confirmed',
        severity: 'error',
      },
    ],
    probeLocalEnvironment: async (id) => {
      if (id === 'codex') {
        return {
          status: 'ready',
          detectedVersion: '1.2.3',
          summary: 'Local CLI ready (1.2.3)',
          summaryZh: '本机已就绪 (1.2.3)',
        };
      }
      if (id === 'claude') {
        return {
          status: 'incompatible',
          summary: 'Local CLI probe failed',
          summaryZh: '本机 CLI 探测异常',
        };
      }
      return {
        status: 'missing',
        summary: 'Local CLI not detected',
        summaryZh: '未检测到本机 CLI',
      };
    },
  });

  const inventory = await manage();
  const codex = inventory.entries.find((e) => e.id === 'codex');
  const claude = inventory.entries.find((e) => e.id === 'claude');
  const gemini = inventory.entries.find((e) => e.id === 'gemini');

  assert.equal(codex?.localEnvironment?.status, 'ready');
  assert.equal(codex?.localEnvironment?.detectedVersion, '1.2.3');
  assert.equal(codex?.issue, undefined, 'remote issue must not pollute local runtime row');
  assert.equal(claude?.localEnvironment?.status, 'incompatible');
  assert.equal(gemini?.localEnvironment?.status, 'missing');

  assert.equal(inventory.remoteIssues?.length, 1);
  assert.equal(inventory.remoteIssues?.[0]?.deviceName, 'JGVF74XWF6');
  assert.equal(inventory.remoteIssues?.[0]?.agent, 'traex');
});
