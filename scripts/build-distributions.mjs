import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { generateDtsBundle } from 'dts-bundle-generator';
import { runNpm } from '../apps/daemon/src/npm-command.ts';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
import { buildHtmlRuntime } from '../packages/react/build-html-runtime.mjs';
import { buildCorePackage } from './build-core.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Bundled public plugin contracts include Core's Zod-inferred routing types.
const coreManifest = JSON.parse(await readFile(join(root, 'packages/core/package.json'), 'utf8'));
const zod = coreManifest.dependencies.zod;
const localOnly = process.argv.includes('--local');
const isTruthyEnv = (value) =>
  Boolean(value && value !== '0' && value.trim().toLowerCase() !== 'false');
if (localOnly && (isTruthyEnv(process.env.CI) || isTruthyEnv(process.env.GITHUB_ACTIONS))) {
  throw new Error(
    '--local distribution packing is forbidden in CI/release environments; run full pack:distribution instead.',
  );
}
const output = join(root, localOnly ? 'dist/local-packages' : 'dist/packages');
await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, 'build-'));
const version = process.env.PIER_PACKAGE_VERSION || '0.1.0';
// Callers that already ran the full `pnpm build` gate (which includes the same
// `tsc -p tsconfig.json`) may skip the duplicate typecheck via the explicit
// flag or env switch. Bare invocation / `pnpm pack:distribution` stays strict.
const skipTypecheck =
  process.argv.includes('--skip-typecheck') || process.env.PIER_PACK_SKIP_TYPECHECK === '1';
const sdk = join(staging, 'sdk');
const cli = join(staging, 'cli');
const core = join(staging, 'core');
const hubPkg = join(staging, 'hub');
const reactPkg = join(staging, 'react');
const setupPkg = join(staging, 'setup');
const node = process.execPath;
const repoMeta = (directory) => ({
  repository: { type: 'git', url: 'https://github.com/ai-pier/pier.git', directory },
  homepage: 'https://github.com/ai-pier/pier#readme',
  bugs: { url: 'https://github.com/ai-pier/pier/issues' },
});
const exportEntry = (importPath, typesPath) =>
  localOnly ? { import: importPath } : { types: typesPath, import: importPath };

async function readPluginWebInputs(targetRoot, dir) {
  const inputsPath = join(targetRoot, 'dist/web-inputs.json');
  const webDir = join(targetRoot, 'dist/web');
  if (!existsSync(inputsPath) || !existsSync(webDir)) {
    throw new Error(
      `Missing built web assets in ${dir}/dist/. Run \`pnpm --filter "./plugins/*" build\` first (or use \`pnpm pack:local\`).`,
    );
  }
  return JSON.parse(await readFile(inputsPath, 'utf8'));
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

// The pack entry point is itself a release gate: run the same typecheck as
// `pnpm typecheck` unless the caller has already passed `pnpm build`.
if (!skipTypecheck) {
  run(
    node,
    [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')],
    root,
  );
}

async function includeNotices(inputs, baseDir, targetDir) {
  const roots = new Set();
  for (const item of inputs) {
    const path = await realpath(resolve(baseDir, item));
    const offset = path.lastIndexOf(sep + 'node_modules' + sep);
    if (offset < 0) continue;
    const start = offset + (sep + 'node_modules' + sep).length;
    const parts = path.slice(start).split(sep);
    roots.add(join(path.slice(0, start), ...parts.slice(0, parts[0].startsWith('@') ? 2 : 1)));
  }
  for (const dir of roots) {
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const notices = (await readdir(dir, { withFileTypes: true })).filter(
      (f) => f.isFile() && /^(?:licen[cs]e|copying|notice)(?:$|[._-])/i.test(f.name),
    );
    if (notices.length) {
      const out = join(
        targetDir,
        'licenses',
        'dependencies',
        manifest.name.replace('/', '+') + '-' + manifest.version,
      );
      await mkdir(out, { recursive: true });
      for (const file of notices) await copyFile(join(dir, file.name), join(out, file.name));
    }
  }
}

if (!localOnly) {
  const sdkEntries = ['index', 'plugins', 'lifecycle', 'local'];
  await build({
    absWorkingDir: root,
    entryPoints: Object.fromEntries(
      sdkEntries.map((name) => [name, `packages/sdk/src/${name}.ts`]),
    ),
    outdir: sdk,
    external: ['eventsource', 'node:*'],
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
  });
  await build({
    absWorkingDir: root,
    entryPoints: ['packages/sdk/src/vite.ts'],
    outfile: join(sdk, 'vite.js'),
    external: ['node:*'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
  });
  const [indexTypes, sdkPluginTypes, lifecycleTypes, viteTypes] = generateDtsBundle(
    [
      {
        filePath: join(root, 'packages/sdk/src/index.ts'),
        libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
      },
      {
        filePath: join(root, 'packages/sdk/src/plugins.ts'),
        libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
        output: { exportReferencedTypes: false },
      },
      {
        filePath: join(root, 'packages/sdk/src/lifecycle.ts'),
        libraries: { inlinedLibraries: ['@ai-pier/core'], allowedTypesLibraries: [] },
      },
      {
        filePath: join(root, 'packages/sdk/src/vite.ts'),
        libraries: {
          inlinedLibraries: [],
          importedLibraries: ['node:http'],
          allowedTypesLibraries: [],
        },
      },
    ],
    { preferredConfigPath: join(root, 'packages/sdk/tsconfig.package.json') },
  );
  await writeFile(join(sdk, 'index.d.ts'), indexTypes);
  await writeFile(join(sdk, 'plugins.d.ts'), sdkPluginTypes);
  await writeFile(join(sdk, 'lifecycle.d.ts'), lifecycleTypes);
  await writeFile(join(sdk, 'vite.d.ts'), viteTypes);
  await writeFile(
    join(sdk, 'local.d.ts'),
    `import type { PierClient } from './index.js';
export declare function openLocalPier(env?: Record<string, string | undefined>): PierClient;
`,
  );
  await buildHtmlRuntime(sdk);
  const sdkReactRequire = createRequire(join(root, 'packages/react/package.json'));
  await includeNotices(
    [
      sdkReactRequire.resolve('quickjs-emscripten-core'),
      sdkReactRequire.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'),
    ],
    join(root, 'packages/react'),
    sdk,
  );
  await cp(join(root, 'packages/sdk/README.md'), join(sdk, 'README.md'));
  await writeFile(
    join(sdk, 'package.json'),
    JSON.stringify(
      {
        name: '@ai-pier/sdk',
        version,
        license: 'MIT',
        ...repoMeta('packages/sdk'),
        type: 'module',
        description:
          'Typed SDK and framework-agnostic lifecycle for AI Pier — discover, stream, orchestrate, and share multi-device native agent sessions',
        exports: {
          ...Object.fromEntries(
            [...sdkEntries, 'vite'].map((name) => [
              name === 'index' ? '.' : './' + name,
              {
                types: `./${name}.d.ts`,
                import: `./${name}.js`,
              },
            ]),
          ),
          './assets/pier-html/*': './assets/pier-html/*',
        },
        dependencies: { eventsource: '4.1.0', '@tanstack/query-core': '5.90.20', zod },
      },
      null,
      2,
    ) + '\n',
  );
}

const runtimeDependencies = {};
for (const name of ['packages/sdk', 'apps/daemon']) {
  const manifest = JSON.parse(await readFile(join(root, name, 'package.json'), 'utf8'));
  for (const [dependency, range] of Object.entries(manifest.dependencies ?? {}))
    if (!range.startsWith('workspace:')) runtimeDependencies[dependency] = range;
}
await build({
  absWorkingDir: root,
  entryPoints: { cli: 'apps/daemon/src/cli.ts' },
  outdir: join(cli, 'apps/daemon/src'),
  external: Object.keys(runtimeDependencies),
  bundle: true,
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  format: 'esm',
  platform: 'node',
  target: 'node24',
  banner: {
    js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);',
  },
});
const cliEntryOut = join(cli, 'apps/daemon/src/cli.js');
await writeFile(cliEntryOut, '#!/usr/bin/env node\n' + (await readFile(cliEntryOut, 'utf8')));
if (process.platform !== 'win32') {
  await chmod(cliEntryOut, 0o755);
}
run(node, ['build.mjs', join(cli, 'apps/web/dist'), '--no-sourcemaps'], join(root, 'apps/web'));
await cp(join(root, 'skills/ai-pier/SKILL.md'), join(cli, 'skills/ai-pier/SKILL.md'));
await cp(join(root, 'apps/daemon/README.md'), join(cli, 'README.md'));
await writeFile(
  join(cli, 'package.json'),
  JSON.stringify(
    {
      name: '@ai-pier/cli',
      version,
      license: 'MIT',
      ...repoMeta('apps/daemon'),
      type: 'module',
      description:
        'Open multi-device Agent command daemon, CLI, stdio MCP server, single-session sharing, and web showcase',
      bin: { pier: './apps/daemon/src/cli.js' },
      engines: { node: '>=24.12' },
      dependencies: runtimeDependencies,
    },
    null,
    2,
  ) + '\n',
);

if (!localOnly) {
  await buildCorePackage(root, core, version);

  const daemonManifest = JSON.parse(await readFile(join(root, 'apps/daemon/package.json'), 'utf8'));
  const hubDependencies = {
    ...runtimeDependencies,
    ...(daemonManifest.devDependencies?.['@types/ws'] && {
      '@types/ws': daemonManifest.devDependencies['@types/ws'],
    }),
  };
  await build({
    absWorkingDir: root,
    entryPoints: { index: 'packages/hub/src/index.ts' },
    outdir: hubPkg,
    external: Object.keys(runtimeDependencies),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    banner: {
      js: 'import { createRequire as createBundleRequire } from "node:module"; const require = createBundleRequire(import.meta.url);',
    },
  });
  const [hubTypes] = generateDtsBundle(
    [
      {
        filePath: join(root, 'packages/hub/src/index.ts'),
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['fastify', 'ws', 'zod', 'node:sqlite'],
          allowedTypesLibraries: [],
        },
      },
    ],
    { preferredConfigPath: join(root, 'packages/hub/tsconfig.package.json') },
  );
  await writeFile(join(hubPkg, 'index.d.ts'), hubTypes);
  await cp(join(root, 'packages/hub/README.md'), join(hubPkg, 'README.md'));
  await writeFile(
    join(hubPkg, 'package.json'),
    JSON.stringify(
      {
        name: '@ai-pier/hub',
        version,
        license: 'MIT',
        ...repoMeta('packages/hub'),
        type: 'module',
        description:
          'Embeddable multi-user AI Pier Hub server with pluggable auth policy, device enrollment, capability grants, and real-time event hooks',
        exports: {
          '.': {
            types: './index.d.ts',
            import: './index.js',
          },
        },
        engines: { node: '>=24.12' },
        dependencies: hubDependencies,
      },
      null,
      2,
    ) + '\n',
  );
}

const pluginRoot = join(root, 'plugins/matters');
const pluginPkg = join(staging, 'plugin-matters');
const pluginEntry = join(pluginRoot, 'src/index.ts');
const pluginUiEntry = join(pluginRoot, 'src/ui/index.ts');
const pluginUiExternals = new Set(['react', 'react-dom', 'react/jsx-runtime']);
const pluginManifest = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'));
const { metafile: pluginMetafile } = await build({
  metafile: true,
  absWorkingDir: root,
  entryPoints: [pluginEntry],
  outfile: join(pluginPkg, 'dist/index.js'),
  platform: 'node',
  format: 'esm',
  target: 'node24',
  bundle: true,
  banner: {
    js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url);',
  },
});
const { metafile: pluginUiMetafile } = await build({
  metafile: true,
  absWorkingDir: pluginRoot,
  entryPoints: { index: 'src/ui/index.ts', 'matter-panel': 'src/ui/matter-panel.css' },
  outdir: join(pluginPkg, 'dist/ui'),
  platform: 'browser',
  format: 'esm',
  target: 'es2020',
  jsx: 'automatic',
  bundle: true,
  external: [...pluginUiExternals],
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});
for (const out of Object.values(pluginUiMetafile.outputs)) {
  for (const dep of out.imports)
    if (dep.external && !pluginUiExternals.has(dep.path))
      throw new Error('Unbundled plugin UI runtime dependency: ' + dep.path);
}
const webInputs = await readPluginWebInputs(pluginRoot, 'plugins/matters');
await includeNotices(
  [
    ...Object.keys(pluginMetafile.inputs),
    ...Object.keys(pluginUiMetafile.inputs).map((file) => resolve(pluginRoot, file)),
    ...webInputs.map((file) => resolve(pluginRoot, file)),
  ],
  root,
  pluginPkg,
);
if (!localOnly) {
  const [pluginTypes, pluginUiTypes] = generateDtsBundle(
    [
      {
        filePath: pluginEntry,
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['node:sqlite', 'zod', 'node:events'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
      {
        filePath: pluginUiEntry,
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['react', 'zod'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
    ],
    { preferredConfigPath: join(pluginRoot, 'tsconfig.package.json') },
  );
  await writeFile(join(pluginPkg, 'dist/index.d.ts'), pluginTypes);
  await writeFile(join(pluginPkg, 'dist/ui/index.d.ts'), pluginUiTypes);
}
await cp(join(pluginRoot, 'dist/web'), join(pluginPkg, 'web'), { recursive: true });
await cp(join(pluginRoot, 'skills'), join(pluginPkg, 'skills'), { recursive: true });
await copyFile(join(pluginRoot, 'README.md'), join(pluginPkg, 'README.md'));
await writeFile(
  join(pluginPkg, 'package.json'),
  JSON.stringify(
    {
      name: pluginManifest.name,
      version,
      license: pluginManifest.license,
      ...repoMeta('plugins/matters'),
      description:
        'Official PierPlugin v1 capability plugin for AI Pier: recursive Matters, inherited shared memory, session roster index, and multi-coordinator delegation',
      type: 'module',
      pierWeb: '../web/',
      exports: {
        '.': exportEntry('./dist/index.js', './dist/index.d.ts'),
        './ui': exportEntry('./dist/ui/index.js', './dist/ui/index.d.ts'),
        './ui.css': './dist/ui/matter-panel.css',
      },
      peerDependencies: { react: '^19.0.0' },
      peerDependenciesMeta: { react: { optional: true } },
      dependencies: { zod: pluginManifest.dependencies.zod },
      engines: { node: '>=24.12' },
    },
    null,
    2,
  ) + '\n',
);

async function buildOfficialPlugin({
  dir,
  stagingName,
  description,
  importedLibraries = [],
  external = [],
  mainFields,
}) {
  const targetRoot = join(root, dir);
  const targetPkg = join(staging, stagingName);
  const targetEntry = join(targetRoot, 'src/index.ts');
  const targetManifest = JSON.parse(await readFile(join(targetRoot, 'package.json'), 'utf8'));
  const { metafile: targetMetafile } = await build({
    metafile: true,
    absWorkingDir: root,
    entryPoints: [targetEntry],
    outfile: join(targetPkg, 'dist/index.js'),
    platform: 'node',
    format: 'esm',
    target: 'node24',
    bundle: true,
    ...(external.length ? { external } : {}),
    ...(mainFields?.length ? { mainFields } : {}),
    banner: {
      js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url); const __dirname=import.meta.dirname; const __filename=import.meta.filename;',
    },
  });
  const targetWebInputs = await readPluginWebInputs(targetRoot, dir);
  await includeNotices(
    [
      ...Object.keys(targetMetafile.inputs),
      ...targetWebInputs.map((file) => resolve(targetRoot, file)),
    ],
    root,
    targetPkg,
  );
  if (!localOnly) {
    const [targetTypes] = generateDtsBundle(
      [
        {
          filePath: targetEntry,
          libraries: {
            inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
            importedLibraries: [...importedLibraries, 'zod'],
            allowedTypesLibraries: [],
          },
          output: { exportReferencedTypes: false },
        },
      ],
      { preferredConfigPath: join(targetRoot, 'tsconfig.package.json') },
    );
    await writeFile(join(targetPkg, 'dist/index.d.ts'), targetTypes);
  }
  await cp(join(targetRoot, 'dist/web'), join(targetPkg, 'web'), { recursive: true });
  let hasSkillAsset = false;
  if (existsSync(join(targetRoot, 'SKILL.md'))) {
    await copyFile(join(targetRoot, 'SKILL.md'), join(targetPkg, 'SKILL.md'));
    hasSkillAsset = true;
  }
  if (existsSync(join(targetRoot, 'skills'))) {
    await cp(join(targetRoot, 'skills'), join(targetPkg, 'skills'), { recursive: true });
    hasSkillAsset = true;
  }
  if (!hasSkillAsset) {
    throw new Error(`Missing SKILL.md or skills/ directory in ${dir}`);
  }
  await copyFile(join(targetRoot, 'README.md'), join(targetPkg, 'README.md'));
  await writeFile(
    join(targetPkg, 'package.json'),
    JSON.stringify(
      {
        name: targetManifest.name,
        version,
        license: targetManifest.license || 'MIT',
        ...repoMeta(dir),
        description: description ?? targetManifest.description,
        type: 'module',
        pierWeb: '../web/',
        exports: { '.': exportEntry('./dist/index.js', './dist/index.d.ts') },
        dependencies: { zod },
        ...(targetManifest.peerDependencies
          ? { peerDependencies: targetManifest.peerDependencies }
          : {}),
        ...(targetManifest.peerDependenciesMeta
          ? { peerDependenciesMeta: targetManifest.peerDependenciesMeta }
          : {}),
        engines: { node: '>=24.12' },
      },
      null,
      2,
    ) + '\n',
  );
  return targetPkg;
}

const terminalPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/terminal',
  stagingName: 'plugin-terminal',
  description:
    'Official PierPlugin v1 interactive remote terminal plugin for AI Pier: zero-native-compile PTY bridge, SSE stream, multi-tenant ACL, CLI, and workbench.sidePane tab',
});

const previewPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/preview',
  stagingName: 'plugin-preview',
  description:
    'Official PierPlugin v1 browser & local dev server preview plugin for AI Pier workbench.sidePane with headless Chromium remote viewport and isolated sandbox fallback',
  external: ['playwright', 'playwright-core'],
});

const filesPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/files',
  stagingName: 'plugin-files',
});

const gitPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/git',
  stagingName: 'plugin-git',
});

const screenPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/screen',
  stagingName: 'plugin-screen',
});

const cronPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/cron',
  stagingName: 'plugin-cron',
  importedLibraries: ['node:sqlite'],
});

const notifyPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/notify',
  stagingName: 'plugin-notify',
  importedLibraries: ['node:sqlite'],
});

const syncPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/sync',
  stagingName: 'plugin-sync',
  importedLibraries: ['node:sqlite'],
  mainFields: ['module', 'main'],
});

const successionPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/succession',
  stagingName: 'plugin-succession',
  importedLibraries: ['node:sqlite'],
});

const worldPluginPkg = await buildOfficialPlugin({
  dir: 'plugins/world',
  stagingName: 'plugin-world',
  importedLibraries: ['node:sqlite'],
});

const usageRoot = join(root, 'plugins/usage');
const usagePkg = join(staging, 'plugin-usage');
const usageEntry = join(usageRoot, 'src/index.ts');
const usageUiEntry = join(usageRoot, 'src/ui/index.ts');
const usageVueEntry = join(usageRoot, 'src/vue/index.ts');
const usageManifest = JSON.parse(await readFile(join(usageRoot, 'package.json'), 'utf8'));
const { metafile: usageMetafile } = await build({
  metafile: true,
  absWorkingDir: root,
  entryPoints: [usageEntry],
  outfile: join(usagePkg, 'dist/index.js'),
  platform: 'node',
  format: 'esm',
  target: 'node24',
  bundle: true,
  banner: {
    js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url);',
  },
});
const { metafile: usageUiMetafile } = await build({
  metafile: true,
  absWorkingDir: usageRoot,
  entryPoints: { index: 'src/ui/index.ts', usage: 'src/ui/usage.css' },
  outdir: join(usagePkg, 'dist/ui'),
  platform: 'browser',
  format: 'esm',
  target: 'es2020',
  jsx: 'automatic',
  bundle: true,
  external: [...pluginUiExternals],
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});
for (const out of Object.values(usageUiMetafile.outputs)) {
  for (const dep of out.imports)
    if (dep.external && !pluginUiExternals.has(dep.path))
      throw new Error('Unbundled usage UI runtime dependency: ' + dep.path);
}
const { metafile: usageVueMetafile } = await build({
  metafile: true,
  absWorkingDir: usageRoot,
  entryPoints: { index: 'src/vue/index.ts' },
  outdir: join(usagePkg, 'dist/vue'),
  platform: 'browser',
  format: 'esm',
  target: 'es2020',
  jsx: 'automatic',
  bundle: true,
  external: ['vue'],
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});
for (const out of Object.values(usageVueMetafile.outputs)) {
  for (const dep of out.imports)
    if (dep.external && dep.path !== 'vue')
      throw new Error('Unbundled usage Vue runtime dependency: ' + dep.path);
}
const usageWebInputs = await readPluginWebInputs(usageRoot, 'plugins/usage');
await includeNotices(
  [
    ...Object.keys(usageMetafile.inputs),
    ...Object.keys(usageUiMetafile.inputs).map((file) => resolve(usageRoot, file)),
    ...Object.keys(usageVueMetafile.inputs).map((file) => resolve(usageRoot, file)),
    ...usageWebInputs.map((file) => resolve(usageRoot, file)),
  ],
  root,
  usagePkg,
);
if (!localOnly) {
  const [usageTypes, usageUiTypes, usageVueTypes] = generateDtsBundle(
    [
      {
        filePath: usageEntry,
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['node:sqlite', 'zod'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
      {
        filePath: usageUiEntry,
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['react'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
      {
        filePath: usageVueEntry,
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk', '@types/react', 'csstype'],
          importedLibraries: ['vue'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
    ],
    { preferredConfigPath: join(usageRoot, 'tsconfig.package.json') },
  );
  await writeFile(join(usagePkg, 'dist/index.d.ts'), usageTypes);
  await writeFile(join(usagePkg, 'dist/ui/index.d.ts'), usageUiTypes);
  await writeFile(join(usagePkg, 'dist/vue/index.d.ts'), usageVueTypes);
}
await cp(join(usageRoot, 'dist/web'), join(usagePkg, 'web'), { recursive: true });
await copyFile(join(usageRoot, 'SKILL.md'), join(usagePkg, 'SKILL.md'));
await copyFile(join(usageRoot, 'README.md'), join(usagePkg, 'README.md'));
await writeFile(
  join(usagePkg, 'package.json'),
  JSON.stringify(
    {
      name: usageManifest.name,
      version,
      license: usageManifest.license || 'MIT',
      ...repoMeta('plugins/usage'),
      description: usageManifest.description,
      type: 'module',
      pierWeb: '../web/',
      exports: {
        '.': exportEntry('./dist/index.js', './dist/index.d.ts'),
        './ui': exportEntry('./dist/ui/index.js', './dist/ui/index.d.ts'),
        './vue': exportEntry('./dist/vue/index.js', './dist/vue/index.d.ts'),
        './ui.css': './dist/ui/usage.css',
      },
      peerDependencies: usageManifest.peerDependencies,
      peerDependenciesMeta: usageManifest.peerDependenciesMeta,
      dependencies: { zod: usageManifest.dependencies.zod },
      engines: { node: '>=24.12' },
    },
    null,
    2,
  ) + '\n',
);
let vuePkg;
if (!localOnly) {
  const reactRoot = join(root, 'packages/react');
  const reactManifest = JSON.parse(await readFile(join(reactRoot, 'package.json'), 'utf8'));
  const reactExternals = new Set(['react', 'react-dom', 'react/jsx-runtime']);
  const { metafile: reactMetafile } = await build({
    absWorkingDir: reactRoot,
    entryPoints: {
      index: 'src/index.ts',
      styles: 'src/flow.css',
      primitives: 'src/primitives.css',
    },
    outdir: reactPkg,
    bundle: true,
    format: 'esm',
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    platform: 'browser',
    target: 'es2020',
    jsx: 'automatic',
    external: [...reactExternals],
    minify: true,
    legalComments: 'linked',
    metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  for (const out of Object.values(reactMetafile.outputs)) {
    for (const dep of out.imports)
      if (dep.external && !reactExternals.has(dep.path))
        throw new Error('Unbundled React runtime dependency: ' + dep.path);
  }
  const [reactTypes] = generateDtsBundle(
    [
      {
        filePath: join(reactRoot, 'src/index.ts'),
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          importedLibraries: ['react', 'zod'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
    ],
    { preferredConfigPath: join(reactRoot, 'tsconfig.package.json') },
  );
  await writeFile(join(reactPkg, 'index.d.ts'), reactTypes);
  await buildHtmlRuntime(reactPkg);
  await copyFile(
    join(root, 'packages/vue/copy-html-runtime.mjs'),
    join(reactPkg, 'build-html-runtime.mjs'),
  );
  await writeFile(
    join(reactPkg, 'build-html-runtime.d.mts'),
    'export declare function buildHtmlRuntime(publicRoot: string): Promise<void>;\n',
  );
  await copyFile(join(sdk, 'vite.js'), join(reactPkg, 'vite.mjs'));
  await copyFile(join(sdk, 'vite.d.ts'), join(reactPkg, 'vite.d.mts'));
  await cp(join(reactRoot, 'licenses'), join(reactPkg, 'licenses'), { recursive: true });
  const reactRequire = createRequire(join(reactRoot, 'package.json'));
  await includeNotices(
    [
      ...Object.keys(reactMetafile.inputs),
      reactRequire.resolve('quickjs-emscripten-core'),
      reactRequire.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'),
    ],
    reactRoot,
    reactPkg,
  );
  await copyFile(join(reactRoot, 'README.md'), join(reactPkg, 'README.md'));
  await writeFile(
    join(reactPkg, 'package.json'),
    JSON.stringify(
      {
        name: reactManifest.name,
        version,
        license: 'MIT',
        ...repoMeta('packages/react'),
        description: reactManifest.description,
        type: 'module',
        main: './index.js',
        module: './index.js',
        types: './index.d.ts',
        exports: {
          '.': { types: './index.d.ts', import: './index.js' },
          './styles.css': './styles.css',
          './primitives.css': './primitives.css',
          './build-html-runtime': {
            types: './build-html-runtime.d.mts',
            import: './build-html-runtime.mjs',
          },
          './vite': {
            types: './vite.d.mts',
            import: './vite.mjs',
          },
          './assets/pier-html/*': './assets/pier-html/*',
        },
        dependencies: { zod },
        peerDependencies: reactManifest.peerDependencies,
      },
      null,
      2,
    ) + '\n',
  );

  const vueRoot = join(root, 'packages/vue');
  run(node, ['build-package.mjs'], vueRoot, { ...process.env, PIER_PACKAGE_VERSION: version });
  vuePkg = join(vueRoot, 'dist/package');

  // Fail before packing if either public entry loses the sidebar or its scoped styles.
  for (const [pkg, framework] of [
    [reactPkg, 'react'],
    [vuePkg, 'vue'],
  ]) {
    const declarations = await readFile(join(pkg, 'index.d.ts'), 'utf8');
    for (const name of [
      'PierSessionSidebar',
      'PierSessionSidebarProps',
      'PierSessionSidebarClient',
      ...(framework === 'vue' ? ['PierSessionSidebarSlots'] : []),
    ]) {
      if (!new RegExp('\\b' + name + '\\b').test(declarations)) {
        throw new Error('@ai-pier/' + framework + ' missing declaration for ' + name);
      }
    }
    for (const file of ['styles.css', 'primitives.css']) {
      const css = await readFile(join(pkg, file), 'utf8');
      if (!css.includes('.pier-session-sidebar')) {
        throw new Error('@ai-pier/' + framework + '/' + file + ' missing session sidebar');
      }
    }
  }

  const setupRoot = join(root, 'packages/setup');
  const setupManifest = JSON.parse(await readFile(join(setupRoot, 'package.json'), 'utf8'));
  await mkdir(join(setupPkg, 'bin'), { recursive: true });
  for (const file of setupManifest.files)
    await copyFile(join(setupRoot, file), join(setupPkg, file));
  if (process.platform !== 'win32') {
    await chmod(join(setupPkg, 'bin/pier-setup.mjs'), 0o755);
    await chmod(join(setupPkg, 'install.sh'), 0o755);
  }
  await writeFile(
    join(setupPkg, 'package.json'),
    JSON.stringify(
      {
        name: setupManifest.name,
        version,
        license: setupManifest.license || 'MIT',
        ...repoMeta('packages/setup'),
        type: 'module',
        description: setupManifest.description,
        bin: setupManifest.bin,
        engines: setupManifest.engines,
        files: [...setupManifest.files, 'LICENSE'],
      },
      null,
      2,
    ) + '\n',
  );
}

try {
  if (localOnly) {
    // Clear stale local tarballs before writing fresh ones so prior versions or
    // misplaced full-distribution tarballs can never linger in dist/local-packages/.
    for (const entry of await readdir(output)) {
      if (entry.endsWith('.tgz')) await rm(join(output, entry), { force: true });
    }
  }
  const embeddedOfficialPlugins = {
    matters: pluginPkg,
    terminal: terminalPluginPkg,
    preview: previewPluginPkg,
    usage: usagePkg,
    files: filesPluginPkg,
    git: gitPluginPkg,
    screen: screenPluginPkg,
    cron: cronPluginPkg,
    notify: notifyPluginPkg,
    sync: syncPluginPkg,
    succession: successionPluginPkg,
    world: worldPluginPkg,
  };
  const catalogPluginIds = Object.keys(bundledPluginDisplay).sort();
  const packedPluginIds = Object.keys(embeddedOfficialPlugins).sort();
  if (JSON.stringify(catalogPluginIds) !== JSON.stringify(packedPluginIds)) {
    throw new Error(
      `build-distributions official plugins mismatch: catalog=[${catalogPluginIds.join(',')}] packed=[${packedPluginIds.join(',')}]`,
    );
  }
  const officialPluginDirs = Object.values(embeddedOfficialPlugins);
  const packageDirs = localOnly
    ? [...officialPluginDirs, cli]
    : [...officialPluginDirs, core, sdk, hubPkg, reactPkg, vuePkg, cli, setupPkg];
  for (const packageDir of packageDirs) {
    await copyFile(join(root, 'LICENSE'), join(packageDir, 'LICENSE'));
    if (packageDir === cli) {
      // Keep the web installer's allowlisted plugins on the exact CLI build, including offline.
      for (const [id, dir] of Object.entries(embeddedOfficialPlugins)) {
        await cp(dir, join(cli, 'plugins', id), { recursive: true });
      }
    }
    const packed = await runNpm(['pack', '--quiet', '--pack-destination', output], {
      cwd: packageDir,
    });
    process.stdout.write(packed.stdout);
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
