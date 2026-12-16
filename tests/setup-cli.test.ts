import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binPath = fileURLToPath(new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url));
const installerPath = fileURLToPath(new URL('../packages/setup/install.sh', import.meta.url));
const manifestPath = fileURLToPath(new URL('../packages/setup/package.json', import.meta.url));
const releaseWorkflowPath = fileURLToPath(
  new URL('../.github/workflows/release.yml', import.meta.url),
);

test('@ai-pier/setup argument parsing, help output, and platform checks', async () => {
  const mod = (await import(
    new URL('../packages/setup/bin/pier-setup.mjs', import.meta.url).href
  )) as {
    parseSetupArgs: (argv: string[]) => Record<string, unknown>;
    buildInstallArgs: (parsed: Record<string, unknown>) => string[];
    checkPlatform: (platform: string) => { supported: boolean; message: string };
    formatHelp: (version?: string) => string;
  };

  const parsed = mod.parseSetupArgs([
    '--hub',
    'https://hub.example.com',
    '--pair=ABCD-1234',
    '--registry',
    'https://registry.example.org',
    '--name',
    'devbox-01',
    '--no-open',
  ]);
  assert.equal(parsed.hub, 'https://hub.example.com');
  assert.equal(parsed.pair, 'ABCD-1234');
  assert.equal(parsed.registry, 'https://registry.example.org');
  assert.equal(parsed.name, 'devbox-01');
  assert.deepEqual(parsed.passthrough, ['--no-open']);
  assert.deepEqual(mod.buildInstallArgs(parsed), [
    '--hub',
    'https://hub.example.com',
    '--pair',
    'ABCD-1234',
    '--name',
    'devbox-01',
    '--registry',
    'https://registry.example.org',
    '--no-open',
  ]);

  assert.throws(() => mod.parseSetupArgs(['--pair', 'ABCD-1234']), /--pair requires --hub/);
  assert.throws(() => mod.parseSetupArgs(['--token', 'tok-123']), /--token requires --hub/);
  assert.throws(() => mod.parseSetupArgs(['--hub']), /Missing value for --hub/);
  assert.throws(
    () => mod.parseSetupArgs(['--registry', '--no-open']),
    /Missing value for --registry/,
  );

  assert.equal(mod.checkPlatform('darwin').supported, true);
  assert.equal(mod.checkPlatform('linux').supported, true);
  const win = mod.checkPlatform('win32');
  assert.equal(win.supported, false);
  assert.match(win.message, /WSL2/);
  assert.match(win.message, /@ai-pier\/cli/);

  assert.match(mod.formatHelp('0.9.4'), /--hub <origin>/);
  assert.match(mod.formatHelp('0.9.4'), /--pair <code>/);
  assert.match(mod.formatHelp('0.9.4'), /--registry <url>/);
});

test('@ai-pier/setup CLI --help, --version, invalid flags, and install.sh syntax', () => {
  const help = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /npx @ai-pier\/setup/);
  assert.match(help.stdout, /--hub <origin>/);
  assert.match(help.stdout, /--pair <code>/);
  assert.match(help.stdout, /--registry <url>/);

  const ver = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(ver.status, 0, ver.stderr);
  assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+/);

  const bad = spawnSync(process.execPath, [binPath, '--pair', 'ONLY-CODE'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--pair requires --hub/);

  const bashCheck = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' });
  assert.equal(bashCheck.status, 0, bashCheck.stderr);

  const shHelp = spawnSync('bash', [installerPath, '--help'], { encoding: 'utf8' });
  assert.equal(shHelp.status, 0, shHelp.stderr);
  assert.match(shHelp.stdout, /--hub <origin>/);
  assert.match(shHelp.stdout, /--pair <code>/);

  const shBad = spawnSync('bash', [installerPath, '--pair', 'ONLY-CODE'], { encoding: 'utf8' });
  assert.notEqual(shBad.status, 0);
  assert.match(shBad.stderr, /--pair.*--hub/);
});

test('@ai-pier/setup manifest provenance metadata and release publish order', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.name, '@ai-pier/setup');
  assert.equal(manifest.license, 'MIT');
  assert.deepEqual(manifest.bin, { 'pier-setup': './bin/pier-setup.mjs' });
  assert.deepEqual(manifest.repository, {
    type: 'git',
    url: 'https://github.com/ai-pier/pier.git',
    directory: 'packages/setup',
  });
  assert.equal(manifest.homepage, 'https://github.com/ai-pier/pier#readme');
  assert.deepEqual(manifest.bugs, { url: 'https://github.com/ai-pier/pier/issues' });
  assert.deepEqual(manifest.engines, { node: '>=18' });
  assert.ok(manifest.files.includes('bin/pier-setup.mjs'));
  assert.ok(manifest.files.includes('install.sh'));

  const workflow = await readFile(releaseWorkflowPath, 'utf8');
  const pkgLine = workflow.match(/PACKAGES=\(([^)]+)\)/);
  assert.ok(pkgLine, 'expected PACKAGES array in release.yml');
  const order = pkgLine[1].trim().split(/\s+/);
  assert.ok(order.includes('setup'), 'expected setup in release PACKAGES');
  assert.ok(
    order.indexOf('cli') >= 0 && order.indexOf('setup') > order.indexOf('cli'),
    'expected @ai-pier/setup to be published after @ai-pier/cli',
  );
});
