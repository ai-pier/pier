import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { runNpm } from '../apps/daemon/src/npm-command.ts';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
import { buildHtmlRuntime } from '../packages/react/build-html-runtime.mjs';
import { buildCorePackage } from './build-core.mjs';
import {
  OFFICIAL_SIMPLE_PLUGINS,
  buildOfficialPlugin,
  emitAllDistributionDts,
  includeNotices,
  repoMeta,
  runAsync,
  runBounded,
  runSync,
} from './build-distributions-helpers.mjs';
import { buildMattersPlugin, buildUsagePlugin } from './build-distributions-plugins.mjs';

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
const pluginPkg = join(staging, 'plugin-matters');
const usagePkg = join(staging, 'plugin-usage');
const node = process.execPath;
const BUILD_CONCURRENCY = 6;
const PACK_CONCURRENCY = 6;
const exportEntry = (importPath, typesPath) =>
  localOnly ? { import: importPath } : { types: typesPath, import: importPath };

// The pack entry point is itself a release gate: run the same typecheck as
// `pnpm typecheck` unless the caller has already passed `pnpm build`.
if (!skipTypecheck) {
  runSync(
    node,
    [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')],
    root,
  );
}

const runtimeDependencies = {};
for (const name of ['packages/sdk', 'apps/daemon']) {
  const manifest = JSON.parse(await readFile(join(root, name, 'package.json'), 'utf8'));
  for (const [dependency, range] of Object.entries(manifest.dependencies ?? {}))
    if (!range.startsWith('workspace:')) runtimeDependencies[dependency] = range;
}

async function buildSdkPackage() {
  const sdkEntries = ['index', 'plugins', 'lifecycle', 'local'];
  await Promise.all([
    build({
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
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['packages/sdk/src/vite.ts'],
      outfile: join(sdk, 'vite.js'),
      external: ['node:*'],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
    }),
  ]);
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
              { types: `./${name}.d.ts`, import: `./${name}.js` },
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

async function buildCliPackage() {
  await Promise.all([
    (async () => {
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
      if (process.platform !== 'win32') await chmod(cliEntryOut, 0o755);
    })(),
    runAsync(
      node,
      ['build.mjs', join(cli, 'apps/web/dist'), '--no-sourcemaps'],
      join(root, 'apps/web'),
    ),
  ]);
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
}

async function buildHubPackage() {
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
        exports: { '.': { types: './index.d.ts', import: './index.js' } },
        engines: { node: '>=24.12' },
        dependencies: hubDependencies,
      },
      null,
      2,
    ) + '\n',
  );
}

async function buildReactPackage() {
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
  await buildHtmlRuntime(reactPkg);
  await copyFile(
    join(root, 'packages/vue/copy-html-runtime.mjs'),
    join(reactPkg, 'build-html-runtime.mjs'),
  );
  await writeFile(
    join(reactPkg, 'build-html-runtime.d.mts'),
    'export declare function buildHtmlRuntime(publicRoot: string): Promise<void>;\n',
  );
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
          './vite': { types: './vite.d.mts', import: './vite.mjs' },
          './assets/pier-html/*': './assets/pier-html/*',
        },
        dependencies: { zod },
        peerDependencies: reactManifest.peerDependencies,
      },
      null,
      2,
    ) + '\n',
  );
}

async function buildSetupPackage() {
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
  // Launch Vue's child-process build early so its isolated TS Program runs in
  // parallel with the main process's esbuild tasks and single generateDtsBundle.
  // Capture rejections eagerly so an early Vue failure never triggers an
  // unhandledRejection that bypasses the staging cleanup `finally` block.
  const vueRoot = join(root, 'packages/vue');
  const vueBuildOutcome = localOnly
    ? Promise.resolve(undefined)
    : runAsync(node, ['build-package.mjs'], vueRoot, {
        ...process.env,
        PIER_PACKAGE_VERSION: version,
      }).then(
        () => undefined,
        (error) => error,
      );
  const vuePkg = join(vueRoot, 'dist/package');

  // Pre-populate deterministic staging directories and create DTS output dirs
  // up front so `emitAllDistributionDts` runs in parallel with `buildTasks`
  // and `vueBuildOutcome` rather than waiting for esbuild/web builds to finish.
  const simplePluginDirs = Object.fromEntries(
    OFFICIAL_SIMPLE_PLUGINS.map((plugin) => [plugin.id, join(staging, plugin.stagingName)]),
  );
  if (!localOnly) {
    await Promise.all([
      mkdir(sdk, { recursive: true }),
      mkdir(hubPkg, { recursive: true }),
      mkdir(reactPkg, { recursive: true }),
      mkdir(join(pluginPkg, 'dist/ui'), { recursive: true }),
      mkdir(join(usagePkg, 'dist/ui'), { recursive: true }),
      mkdir(join(usagePkg, 'dist/vue'), { recursive: true }),
      ...Object.values(simplePluginDirs).map((dir) =>
        mkdir(join(dir, 'dist'), { recursive: true }),
      ),
    ]);
  }
  const dtsOutcome = localOnly
    ? Promise.resolve(undefined)
    : emitAllDistributionDts(root, {
        sdk,
        hubPkg,
        pluginPkg,
        usagePkg,
        reactPkg,
        simplePluginDirs,
      }).then(
        () => undefined,
        (error) => error,
      );

  const buildTasks = [
    buildCliPackage,
    () => buildMattersPlugin({ root, pluginPkg, version, exportEntry }),
    () => buildUsagePlugin({ root, usagePkg, version, exportEntry }),
    ...OFFICIAL_SIMPLE_PLUGINS.map((plugin) => async () => {
      simplePluginDirs[plugin.id] = await buildOfficialPlugin({
        root,
        staging,
        version,
        zod,
        exportEntry,
        ...plugin,
      });
    }),
    ...(localOnly
      ? []
      : [
          buildSdkPackage,
          () => buildCorePackage(root, core, version),
          buildHubPackage,
          buildReactPackage,
          buildSetupPackage,
        ]),
  ];
  await runBounded(buildTasks, BUILD_CONCURRENCY, (task) => task());

  if (!localOnly) {
    const [dtsError, vueError] = await Promise.all([dtsOutcome, vueBuildOutcome]);
    if (dtsError) throw dtsError;
    if (vueError) throw vueError;
    await Promise.all([
      copyFile(join(sdk, 'vite.js'), join(reactPkg, 'vite.mjs')),
      copyFile(join(sdk, 'vite.d.ts'), join(reactPkg, 'vite.d.mts')),
    ]);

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
  }

  if (localOnly) {
    // Clear stale local tarballs before writing fresh ones so prior versions or
    // misplaced full-distribution tarballs can never linger in dist/local-packages/.
    for (const entry of await readdir(output)) {
      if (entry.endsWith('.tgz')) await rm(join(output, entry), { force: true });
    }
  }
  const embeddedOfficialPlugins = {
    matters: pluginPkg,
    usage: usagePkg,
    ...simplePluginDirs,
  };
  const catalogPluginIds = Object.keys(bundledPluginDisplay).sort();
  const packedPluginIds = Object.keys(embeddedOfficialPlugins).sort();
  if (JSON.stringify(catalogPluginIds) !== JSON.stringify(packedPluginIds)) {
    throw new Error(
      `build-distributions official plugins mismatch: catalog=[${catalogPluginIds.join(',')}] packed=[${packedPluginIds.join(',')}]`,
    );
  }
  const officialPluginDirs = [
    pluginPkg,
    simplePluginDirs.terminal,
    simplePluginDirs.preview,
    usagePkg,
    simplePluginDirs.files,
    simplePluginDirs.git,
    simplePluginDirs.screen,
    simplePluginDirs.cron,
    simplePluginDirs.notify,
    simplePluginDirs.sync,
    simplePluginDirs.succession,
    simplePluginDirs.world,
  ];
  const packageDirs = localOnly
    ? [...officialPluginDirs, cli]
    : [...officialPluginDirs, core, sdk, hubPkg, reactPkg, vuePkg, cli, setupPkg];

  // Ensure every staged package has LICENSE before embedding official plugins into cli.
  await Promise.all(
    packageDirs.map((packageDir) => copyFile(join(root, 'LICENSE'), join(packageDir, 'LICENSE'))),
  );
  // Keep the web installer's allowlisted plugins on the exact CLI build, including offline.
  await Promise.all(
    Object.entries(embeddedOfficialPlugins).map(([id, dir]) =>
      cp(dir, join(cli, 'plugins', id), { recursive: true }),
    ),
  );

  const packedOutputs = await runBounded(packageDirs, PACK_CONCURRENCY, async (packageDir) => {
    const packed = await runNpm(['pack', '--quiet', '--pack-destination', output], {
      cwd: packageDir,
    });
    return packed.stdout;
  });
  for (const stdout of packedOutputs) process.stdout.write(stdout);
} finally {
  await rm(staging, { recursive: true, force: true });
}
