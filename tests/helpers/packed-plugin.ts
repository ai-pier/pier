import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import test, { beforeEach, type TestContext } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const preparationTimeout = 300_000;

async function buildDistributions(signal: AbortSignal) {
  signal.throwIfAborted();
  const group = process.platform !== 'win32';
  const child = spawn(process.execPath, [resolve('scripts/build-distributions.mjs')], {
    detached: group,
    stdio: 'inherit',
  });
  // The packer waits synchronously for other builders. Cancel the whole group
  // we created so those processes cannot outlive a cancelled preparation.
  const abort = addAbortListener(signal, () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (group) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  });
  try {
    await once(child, 'close');
    const { exitCode: code, signalCode: exitSignal } = child;
    console.log(`[pack] build-distributions.mjs exit=${code} signal=${exitSignal}`);
    signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`build-distributions.mjs failed (exit=${code}, signal=${exitSignal})`);
    }
  } finally {
    abort[Symbol.dispose]();
  }
}

async function checkArchive(
  archive: string,
  expected: string,
  version: string,
  signal: AbortSignal,
) {
  const file = lstatSync(archive);
  assert.ok(file.isFile() && file.size > 0, `Expected a non-empty tarball at ${archive}`);
  const { stdout } = await run('tar', ['-xOzf', archive, 'package/package.json'], { signal });
  const manifest: unknown = JSON.parse(stdout);
  assert.ok(
    manifest && typeof manifest === 'object' && 'name' in manifest && 'version' in manifest,
  );
  assert.equal(manifest.name, expected, `Unexpected plugin in ${archive}`);
  assert.equal(manifest.version, version, `Unexpected version in ${archive}`);
}

export function testPackedPlugin(
  plugin: 'preview' | 'terminal',
  name: string,
  options: { timeout: number },
  install: (t: TestContext, archive: string) => Promise<void>,
) {
  const version = process.env.PIER_PACKAGE_VERSION ?? '0.1.0';
  const archive = resolve(`dist/packages/ai-pier-plugin-${plugin}-${version}.tgz`);
  const label = `[pack] ${plugin}@${version}`;

  // Node applies its name and skip filters before beforeEach, and starts the
  // test body's timeout after the hook. Keep selection in the native runner.
  beforeEach(
    async (t) => {
      if (t.name !== name) return;
      const start = performance.now();
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(preparationTimeout)]);
      const present = lstatSync(archive, { throwIfNoEntry: false });
      console.log(
        `${label} prepare=${present ? 'reuse' : 'build'} timeout_ms=${preparationTimeout}`,
      );
      try {
        if (!present) await buildDistributions(signal);
        await checkArchive(archive, `@ai-pier/plugin-${plugin}`, version, signal);
        console.log(`${label} verified ${archive}`);
      } finally {
        console.log(`${label} preparation_ms=${Math.round(performance.now() - start)}`);
      }
    },
    // Allow the cancelled child to report its exit after the hard deadline.
    { timeout: preparationTimeout + 5_000 },
  );

  return test(name, options, async (t) => {
    const start = performance.now();
    console.log(`${label} install timeout_ms=${options.timeout}`);
    try {
      await install(t, archive);
    } finally {
      t.diagnostic(`${label} install_ms=${Math.round(performance.now() - start)}`);
    }
  });
}
