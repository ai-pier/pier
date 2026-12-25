import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { includeNotices, readPluginWebInputs, repoMeta } from './build-distributions-helpers.mjs';

const pluginUiExternals = new Set(['react', 'react-dom', 'react/jsx-runtime']);

export async function buildMattersPlugin({ root, pluginPkg, version, exportEntry }) {
  const pluginRoot = join(root, 'plugins/matters');
  const pluginManifest = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'));
  const [{ metafile: pluginMetafile }, { metafile: pluginUiMetafile }] = await Promise.all([
    build({
      metafile: true,
      absWorkingDir: root,
      entryPoints: [join(pluginRoot, 'src/index.ts')],
      outfile: join(pluginPkg, 'dist/index.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
      bundle: true,
      banner: {
        js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url);',
      },
    }),
    build({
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
    }),
  ]);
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
}

export async function buildUsagePlugin({ root, usagePkg, version, exportEntry }) {
  const usageRoot = join(root, 'plugins/usage');
  const usageManifest = JSON.parse(await readFile(join(usageRoot, 'package.json'), 'utf8'));
  const [
    { metafile: usageMetafile },
    { metafile: usageUiMetafile },
    { metafile: usageVueMetafile },
  ] = await Promise.all([
    build({
      metafile: true,
      absWorkingDir: root,
      entryPoints: [join(usageRoot, 'src/index.ts')],
      outfile: join(usagePkg, 'dist/index.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
      bundle: true,
      banner: {
        js: 'import {createRequire as createBundleRequire} from "node:module"; const require=createBundleRequire(import.meta.url);',
      },
    }),
    build({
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
    }),
    build({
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
    }),
  ]);
  for (const out of Object.values(usageUiMetafile.outputs)) {
    for (const dep of out.imports)
      if (dep.external && !pluginUiExternals.has(dep.path))
        throw new Error('Unbundled usage UI runtime dependency: ' + dep.path);
  }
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
}
