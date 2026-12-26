import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { build } from 'esbuild';
import { generateDtsBundle } from 'dts-bundle-generator';
import { buildHtmlRuntime } from '@ai-pier/react/build-html-runtime';

if (!isMainThread) {
  const { entry, preferredConfigPath } = workerData;
  const [bundle] = generateDtsBundle([entry], { preferredConfigPath });
  parentPort?.postMessage(bundle);
  process.exit(0);
}

function generateDtsInWorker(entry, preferredConfigPath) {
  return new Promise((resolvePromise, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      execArgv: [],
      workerData: { entry, preferredConfigPath },
    });
    let settled = false;
    worker.once('message', (bundle) => {
      settled = true;
      resolvePromise(bundle);
    });
    worker.once('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`vue dts worker exited with code ${code}`));
      }
    });
  });
}

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
await mkdir(dist, { recursive: true });
const staging = await mkdtemp(join(dist, 'build-'));
const target = join(dist, 'package');

/**
 * When dts-bundle-generator inlines `@types/react`, it lifts ambient fallback
 * stubs from `@types/react/global.d.ts` (e.g. `interface Blob {}`, `interface
 * HTMLElement {}`) into module scope, shadowing TypeScript's real DOM globals.
 * Strip only empty stubs whose names already exist in `typescript/lib/lib.dom.d.ts`.
 */
async function stripShadowedDomStubs(dts) {
  const rootRequire = createRequire(join(root, '../../package.json'));
  const domLib = await readFile(rootRequire.resolve('typescript/lib/lib.dom.d.ts'), 'utf8');
  const domInterfaces = new Set(
    Array.from(domLib.matchAll(/^interface ([A-Za-z0-9_]+)\b/gm), (m) => m[1]),
  );
  return dts.replace(
    /^interface ([A-Za-z0-9_]+)(?: extends [A-Za-z0-9_]+)? \{\r?\n\}\r?\n/gm,
    (match, name) => (domInterfaces.has(name) ? '' : match),
  );
}

async function includeNotices(inputs) {
  const roots = new Set();
  const require = createRequire(new URL('../react/package.json', import.meta.url));
  for (const item of [
    ...inputs,
    require.resolve('quickjs-emscripten-core'),
    require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'),
  ]) {
    const path = await realpath(resolve(root, item));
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
        staging,
        'licenses',
        'dependencies',
        manifest.name.replace('/', '+') + '-' + manifest.version,
      );
      await mkdir(out, { recursive: true });
      for (const file of notices) await copyFile(join(dir, file.name), join(out, file.name));
    }
  }
}

try {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const coreManifest = JSON.parse(await readFile(join(root, '../core/package.json'), 'utf8'));
  const [{ metafile }, { metafile: composablesMetafile }] = await Promise.all([
    build({
      absWorkingDir: root,
      entryPoints: { index: 'src/index.ts', styles: 'styles.css', primitives: 'primitives.css' },
      outdir: staging,
      bundle: true,
      format: 'esm',
      splitting: true,
      chunkNames: 'chunks/[name]-[hash]',
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      external: ['vue'],
      minify: true,
      legalComments: 'linked',
      metafile: true,
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
    build({
      absWorkingDir: root,
      entryPoints: ['src/hud-composables.ts'],
      outfile: join(staging, 'hud-composables.js'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      external: ['vue'],
      minify: true,
      legalComments: 'linked',
      metafile: true,
      define: { 'process.env.NODE_ENV': '"production"' },
    }),
    build({
      absWorkingDir: root,
      entryPoints: [join(root, '../sdk/src/vite.ts')],
      outfile: join(staging, 'vite.mjs'),
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      external: ['node:*'],
    }),
  ]);
  // Keep framework identity in the host. Every other runtime comes from this tarball.
  for (const out of Object.values(metafile.outputs)) {
    for (const dep of out.imports)
      if (dep.external && dep.path !== 'vue')
        throw new Error('Unbundled runtime dependency: ' + dep.path);
  }
  for (const inputPath of Object.keys(composablesMetafile.inputs)) {
    if (
      /(?:^|[\\/])(?:react|react-dom|veaury)(?:[\\/]|$)|packages[\\/]react[\\/]/i.test(inputPath)
    ) {
      throw new Error('Zero-React violation in hud-composables bundle: ' + inputPath);
    }
  }
  for (const out of Object.values(composablesMetafile.outputs)) {
    for (const dep of out.imports)
      if (dep.external && dep.path !== 'vue')
        throw new Error('Unbundled runtime dependency in hud-composables: ' + dep.path);
  }
  // Run the three isolated Vue declaration graphs in parallel worker threads so
  // `index.ts` (which inlines csstype/@types/react) does not bloat the other two.
  const [declaration, composablesDeclaration, viteDeclaration] = await Promise.all([
    generateDtsInWorker(
      {
        filePath: join(root, 'src/index.ts'),
        libraries: {
          inlinedLibraries: [
            '@ai-pier/core',
            '@ai-pier/sdk',
            '@ai-pier/react',
            '@types/react',
            'csstype',
          ],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
      join(root, 'tsconfig.package.json'),
    ),
    generateDtsInWorker(
      {
        filePath: join(root, 'src/hud-composables.ts'),
        libraries: {
          inlinedLibraries: ['@ai-pier/core', '@ai-pier/sdk'],
          allowedTypesLibraries: [],
        },
        output: { exportReferencedTypes: false },
      },
      join(root, 'tsconfig.package.json'),
    ),
    generateDtsInWorker(
      {
        filePath: join(root, '../sdk/src/vite.ts'),
        libraries: {
          inlinedLibraries: [],
          importedLibraries: ['node:http'],
          allowedTypesLibraries: [],
        },
      },
      join(root, '../sdk/tsconfig.package.json'),
    ),
  ]);
  const cleanedDeclaration = await stripShadowedDomStubs(declaration);
  await Promise.all([
    writeFile(join(staging, 'hud-composables.d.ts'), composablesDeclaration),
    writeFile(join(staging, 'index.d.ts'), cleanedDeclaration),
    writeFile(join(staging, 'vite.d.mts'), viteDeclaration),
    buildHtmlRuntime(staging),
    copyFile(join(root, 'copy-html-runtime.mjs'), join(staging, 'build-html-runtime.mjs')),
    writeFile(
      join(staging, 'build-html-runtime.d.mts'),
      'export declare function buildHtmlRuntime(publicRoot: string): Promise<void>;\n',
    ),
  ]);
  await cp(join(root, '../react/licenses'), join(staging, 'licenses'), { recursive: true });
  await includeNotices([
    ...Object.keys(metafile.inputs),
    ...Object.keys(composablesMetafile.inputs),
  ]);
  await copyFile(join(root, 'README.md'), join(staging, 'README.md'));
  await writeFile(
    join(staging, 'package.json'),
    JSON.stringify(
      {
        name: process.env.PIER_VUE_PACKAGE_NAME || manifest.name,
        version: process.env.PIER_PACKAGE_VERSION || manifest.version,
        license: 'MIT',
        repository: {
          type: 'git',
          url: 'https://github.com/ai-pier/pier.git',
          directory: 'packages/vue',
        },
        homepage: 'https://github.com/ai-pier/pier#readme',
        bugs: { url: 'https://github.com/ai-pier/pier/issues' },
        description: manifest.description,
        type: 'module',
        main: './index.js',
        module: './index.js',
        types: './index.d.ts',
        exports: {
          '.': { types: './index.d.ts', import: './index.js' },
          './composables': {
            types: './hud-composables.d.ts',
            import: './hud-composables.js',
          },
          './hud-composables': {
            types: './hud-composables.d.ts',
            import: './hud-composables.js',
          },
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
        dependencies: { zod: coreManifest.dependencies.zod },
        peerDependencies: manifest.peerDependencies,
      },
      null,
      2,
    ) + '\n',
  );
  // The previous completed distribution remains usable until all new outputs exist.
  await rm(target, { recursive: true, force: true });
  await rename(staging, target);
  console.log(target);
} finally {
  await rm(staging, { recursive: true, force: true });
}
