import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  derivePluginIdFromDir,
  initPluginScaffold,
  resolvePierDepRange,
  shellQuote,
  validatePluginId,
} from '../apps/daemon/src/plugin-init.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));

function runPluginInitCli(args: string[], cwd: string, stateDir: string) {
  return spawnSync(process.execPath, [cliPath, 'plugin', 'init', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      PIER_STATE_DIR: stateDir,
      PIER_PORT: '59477',
    },
  });
}

test('plugin-init helpers derive/validate kebab-case IDs, shellQuote paths, and map dev versions to latest', () => {
  assert.equal(derivePluginIdFromDir('/tmp/my-studio-board'), 'my-studio-board');
  assert.equal(derivePluginIdFromDir('/tmp/pier-plugin-ops-deck'), 'ops-deck');
  assert.equal(derivePluginIdFromDir('/tmp/My_Custom Board 2'), 'my-custom-board-2');
  assert.throws(() => derivePluginIdFromDir('/tmp/___'), /Cannot derive a valid kebab-case/);

  assert.equal(validatePluginId('ops-deck-2'), 'ops-deck-2');
  for (const bad of ['', '../evil', 'MyBoard', 'bad_id', '-lead', 'trail-', 'a--b']) {
    assert.throws(() => validatePluginId(bad), /Invalid plugin ID/, `expected failure for ${bad}`);
  }

  // Dev placeholder versions must resolve to "latest", real releases to "^x.y.z"
  assert.equal(resolvePierDepRange('0.1.0'), 'latest');
  assert.equal(resolvePierDepRange('0.0.0'), 'latest');
  assert.equal(resolvePierDepRange('0.0.0-dev'), 'latest');
  assert.equal(resolvePierDepRange('not-a-semver'), 'latest');
  assert.equal(resolvePierDepRange(''), 'latest');
  assert.equal(resolvePierDepRange(undefined), 'latest');
  assert.equal(resolvePierDepRange('0.16.46'), '^0.16.46');
  assert.equal(resolvePierDepRange('0.17.3'), '^0.17.3');
  assert.equal(resolvePierDepRange('1.2.0'), '^1.2.0');

  assert.equal(shellQuote('./my-board'), './my-board');
  assert.equal(shellQuote('./my custom board'), "'./my custom board'");
  assert.equal(shellQuote("./bob's board"), "'./bob'\\''s board'");
});

test('pier plugin init scaffolds 5-file WorkspaceView plugin with --json, custom --id/--title, and quoted nextSteps', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-plugin-init-'));
  const stateDir = join(workDir, 'state');
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // 1) --json with custom --id, --title, and directory containing spaces
  const jsonRun = runPluginInitCli(
    [
      './my ops board',
      '--template',
      'workspace-view',
      '--id',
      'ops-radar',
      '--title',
      'Ops Radar',
      '--json',
    ],
    workDir,
    stateDir,
  );
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const receipt = JSON.parse(jsonRun.stdout) as {
    dir: string;
    pluginId: string;
    packageName: string;
    title: string;
    template: string;
    files: string[];
    nextSteps: string[];
  };
  assert.equal(receipt.dir, resolve(workDir, 'my ops board'));
  assert.equal(receipt.pluginId, 'ops-radar');
  assert.equal(receipt.packageName, 'pier-plugin-ops-radar');
  assert.equal(receipt.title, 'Ops Radar');
  assert.equal(receipt.template, 'workspace-view');
  assert.deepEqual(receipt.files, [
    'package.json',
    'tsconfig.json',
    'index.js',
    'src/web.tsx',
    'src/style.css',
    '.gitignore',
  ]);
  assert.equal(receipt.nextSteps.length, 3);
  assert.equal(receipt.nextSteps[0], "cd './my ops board' && npm install && npm run build");
  assert.equal(receipt.nextSteps[1], 'pier plugin add ./ && pier restart --yes');

  // Verify executing step 1's cd command lands directly in receipt.dir where ./index.js lives
  const cdPart = receipt.nextSteps[0]!.split(' && ')[0]!;
  const cdCheck = spawnSync('sh', ['-c', `${cdPart} && test -f ./index.js && pwd`], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(cdCheck.status, 0, cdCheck.stderr);
  assert.equal(cdCheck.stdout.trim(), receipt.dir);

  // Verify generated files & contracts (dev checkout 0.1.0 must emit "latest", never "^0.1.0")
  const pkgJson = JSON.parse(await readFile(join(receipt.dir, 'package.json'), 'utf8')) as {
    name: string;
    type: string;
    exports: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    scripts: Record<string, string>;
  };
  assert.equal(pkgJson.name, 'pier-plugin-ops-radar');
  assert.equal(pkgJson.type, 'module');
  assert.equal(pkgJson.exports, './index.js');
  assert.equal(pkgJson.dependencies['@ai-pier/core'], 'latest');
  assert.equal(pkgJson.dependencies['@ai-pier/react'], 'latest');
  assert.equal(pkgJson.dependencies['@ai-pier/sdk'], 'latest');
  assert.ok(pkgJson.dependencies.react);
  assert.ok(pkgJson.dependencies['react-dom']);
  assert.ok(pkgJson.devDependencies.esbuild);
  assert.ok(pkgJson.devDependencies.typescript);
  assert.ok(pkgJson.devDependencies['@types/react']);
  assert.match(pkgJson.scripts.build, /--minify/);
  assert.match(pkgJson.scripts.build, /--define:process\.env\.NODE_ENV='"production"'/);

  const webTsx = await readFile(join(receipt.dir, 'src/web.tsx'), 'utf8');
  assert.ok(webTsx.includes('const PLUGIN_ID = "ops-radar"'));
  assert.ok(webTsx.includes('const VIEW_TITLE = "Ops Radar"'));
  assert.ok(webTsx.includes('host.registerWorkspaceView('));
  assert.ok(webTsx.includes('ctx.createSdkClient'));
  assert.ok(webTsx.includes('<PierLeadQuickDock'));
  assert.ok(webTsx.includes('<PierSessionOverlay'));
  assert.ok(webTsx.includes('readPluginState'));
  assert.ok(webTsx.includes('writePluginState'));
  assert.ok(webTsx.includes('expectedRevision'));
  assert.ok(webTsx.includes('pier-custom-view-empty'));

  const styleCss = await readFile(join(receipt.dir, 'src/style.css'), 'utf8');
  assert.ok(styleCss.includes("@import '@ai-pier/react/primitives.css';"));
  assert.ok(styleCss.includes('--pier-hud-'));
  assert.ok(styleCss.includes('flex-shrink: 0;'));
  assert.ok(styleCss.includes('overflow-x: hidden;'));

  const gitignore = await readFile(join(receipt.dir, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('node_modules/'));
  assert.ok(gitignore.includes('dist/'));

  const manifestMod = (await import(pathToFileURL(join(receipt.dir, 'index.js')).href)) as {
    default: {
      protocolVersion: number;
      id: string;
      name: string;
      web: { entryFile: string; cssFile: string };
    };
  };
  assert.equal(manifestMod.default.protocolVersion, 1);
  assert.equal(manifestMod.default.id, 'ops-radar');
  assert.equal(manifestMod.default.name, 'Ops Radar');
  assert.equal(manifestMod.default.web.entryFile, join(receipt.dir, 'dist/web.js'));
  assert.equal(manifestMod.default.web.cssFile, join(receipt.dir, 'dist/style.css'));

  // 2) Plain mode (default template, derived ID & title)
  const plainRun = runPluginInitCli(['./studio-deck'], workDir, stateDir);
  assert.equal(plainRun.status, 0, plainRun.stderr);
  assert.ok(plainRun.stdout.includes('studio-deck'));
  assert.ok(plainRun.stdout.includes('Studio Deck'));
  assert.ok(plainRun.stdout.includes('cd ./studio-deck && npm install && npm run build'));
  assert.ok(plainRun.stdout.includes('pier plugin add ./ && pier restart --yes'));
  assert.ok(plainRun.stdout.includes('⌘K'));
});

test('pier plugin init guards non-empty dirs, rejects symlinks and EISDIR atomically with zero partial writes', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-plugin-init-guards-'));
  const stateDir = join(workDir, 'state');
  await mkdir(stateDir, { recursive: true });
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const nonEmptyDir = join(workDir, 'existing-board');
  await mkdir(nonEmptyDir, { recursive: true });
  await writeFile(join(nonEmptyDir, 'README.md'), '# existing\n', 'utf8');

  // Refuses non-empty directory without --force
  const blocked = runPluginInitCli(['./existing-board'], workDir, stateDir);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /not empty/i);

  // Succeeds with --force on normal non-empty directory
  const forced = runPluginInitCli(['./existing-board', '--force', '--json'], workDir, stateDir);
  assert.equal(forced.status, 0, forced.stderr);
  await access(join(nonEmptyDir, 'src/web.tsx'));

  // Rejects unknown template
  const badTemplate = runPluginInitCli(
    ['./bad-tpl', '--template', 'nonexistent-tpl'],
    workDir,
    stateDir,
  );
  assert.notEqual(badTemplate.status, 0);
  assert.match(badTemplate.stderr, /Unknown plugin template/i);

  // Rejects invalid --id (path traversal / uppercase)
  const badId = runPluginInitCli(['./bad-id', '--id', '../escape'], workDir, stateDir);
  assert.notEqual(badId.status, 0);
  assert.match(badId.stderr, /Invalid plugin ID/i);

  // Rejects symlinked `src` subdirectory even with --force (0 writes outside target)
  const outsideSrcDir = join(workDir, 'outside-src');
  await mkdir(outsideSrcDir, { recursive: true });
  const symlinkSrcTarget = join(workDir, 'symlink-src-board');
  await mkdir(symlinkSrcTarget, { recursive: true });
  await symlink(outsideSrcDir, join(symlinkSrcTarget, 'src'));
  const symlinkSrcRun = runPluginInitCli(['./symlink-src-board', '--force'], workDir, stateDir);
  assert.notEqual(symlinkSrcRun.status, 0);
  assert.match(symlinkSrcRun.stderr, /symlink/i);
  await assert.rejects(access(join(outsideSrcDir, 'web.tsx')), { code: 'ENOENT' });
  await assert.rejects(access(join(symlinkSrcTarget, 'package.json')), { code: 'ENOENT' });

  // Rejects symlinked `index.js` even with --force (0 writes to external sentinel or sibling files)
  const externalSentinel = join(workDir, 'outside-secret.txt');
  await writeFile(externalSentinel, 'DO-NOT-TOUCH', 'utf8');
  const symlinkFileTarget = join(workDir, 'symlink-file-board');
  await mkdir(symlinkFileTarget, { recursive: true });
  await symlink(externalSentinel, join(symlinkFileTarget, 'index.js'));
  const symlinkFileRun = runPluginInitCli(['./symlink-file-board', '--force'], workDir, stateDir);
  assert.notEqual(symlinkFileRun.status, 0);
  assert.match(symlinkFileRun.stderr, /symlink/i);
  assert.equal(await readFile(externalSentinel, 'utf8'), 'DO-NOT-TOUCH');
  await assert.rejects(access(join(symlinkFileTarget, 'package.json')), { code: 'ENOENT' });

  // Rejects EISDIR conflict (`index.js` is a directory) atomically: existing `package.json` untouched & `src/` not created
  const eisdirTarget = join(workDir, 'eisdir-board');
  await mkdir(join(eisdirTarget, 'index.js'), { recursive: true });
  await writeFile(join(eisdirTarget, 'package.json'), '{"sentinel":true}\n', 'utf8');
  const eisdirRun = runPluginInitCli(['./eisdir-board', '--force'], workDir, stateDir);
  assert.notEqual(eisdirRun.status, 0);
  assert.match(eisdirRun.stderr, /non-file target/i);
  assert.equal(await readFile(join(eisdirTarget, 'package.json'), 'utf8'), '{"sentinel":true}\n');
  await assert.rejects(access(join(eisdirTarget, 'src')), { code: 'ENOENT' });
});

test('generated WorkspaceView scaffold pins real release semver and bundles cleanly with esbuild minify + production NODE_ENV', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'ai-pier-plugin-init-esbuild-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const scaffold = await initPluginScaffold({
    dir: join(workDir, 'live-board'),
    cliVersion: '0.16.46',
  });

  const pkgJson = JSON.parse(await readFile(join(scaffold.dir, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkgJson.dependencies['@ai-pier/core'], '^0.16.46');
  assert.equal(pkgJson.dependencies['@ai-pier/react'], '^0.16.46');
  assert.equal(pkgJson.dependencies['@ai-pier/sdk'], '^0.16.46');

  const workspaceNodePaths = [
    join(repoRoot, 'apps/web/node_modules'),
    join(repoRoot, 'packages/react/node_modules'),
    join(repoRoot, 'node_modules'),
  ];

  await build({
    absWorkingDir: scaffold.dir,
    entryPoints: ['src/web.tsx'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    outfile: 'dist/web.js',
    nodePaths: workspaceNodePaths,
  });

  await build({
    absWorkingDir: scaffold.dir,
    entryPoints: ['src/style.css'],
    bundle: true,
    minify: true,
    outfile: 'dist/style.css',
    nodePaths: workspaceNodePaths,
  });

  const jsStat = await stat(join(scaffold.dir, 'dist/web.js'));
  const cssStat = await stat(join(scaffold.dir, 'dist/style.css'));
  assert.ok(jsStat.size > 10_000, 'dist/web.js should be a non-empty bundled module');
  assert.ok(
    jsStat.size < 9 * 1024 * 1024,
    `minified production dist/web.js should be smaller than unminified 11 MB dev bundle (got ${jsStat.size} bytes)`,
  );
  const jsOut = await readFile(join(scaffold.dir, 'dist/web.js'), 'utf8');
  assert.ok(
    !jsOut.includes('react-dom-client.development.js'),
    'dist/web.js should bundle production React, not development build',
  );
  assert.ok(cssStat.size > 1_000, 'dist/style.css should include bundled primitives.css');

  const cssOut = await readFile(join(scaffold.dir, 'dist/style.css'), 'utf8');
  assert.ok(cssOut.includes('flex-shrink:0') || cssOut.includes('flex-shrink: 0'));
  assert.ok(cssOut.includes('--pier-hud-'));
});
