import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

// tsc rewrites runtime imports, but leaves relative .ts specifiers in emitted
// declarations. Use its module scanner to avoid editing examples or literal types.
export async function rewriteCoreDeclarations(types) {
  for (const entry of await readdir(types, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.d.ts')) continue;
    const file = join(entry.parentPath, entry.name);
    const source = await readFile(file, 'utf8');
    let output = '';
    let offset = 0;
    for (const ref of ts.preProcessFile(source, true).importedFiles) {
      if (!ts.isExternalModuleNameRelative(ref.fileName) || !ref.fileName.endsWith('.ts')) continue;
      const start = ref.pos + 1;
      const end = ref.end + 1;
      if (source.slice(start, end) !== ref.fileName) {
        throw new Error(`Unexpected module specifier in ${file} at ${ref.pos}`);
      }
      output += source.slice(offset, start) + ref.fileName.slice(0, -3) + '.js';
      offset = end;
    }
    if (offset) await writeFile(file, output + source.slice(offset));
  }
}

/** Build exactly the manifest's public contracts, shared by standalone and distribution builds. */
export async function buildCorePackage(root, output, version) {
  root = resolve(root);
  output = resolve(output);
  const destination = relative(root, output);
  if (!destination || destination.startsWith('..') || isAbsolute(destination))
    throw new Error('Core build output must be inside the current repository.');
  const manifest = JSON.parse(await readFile(join(root, 'packages/core/package.json'), 'utf8'));
  const entries = Object.fromEntries(
    Object.entries(manifest.exports).map(([name, file]) => [
      name === '.' ? 'index' : name.slice(2),
      join(root, 'packages/core', file),
    ]),
  );
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await build({
    absWorkingDir: root,
    entryPoints: entries,
    outdir: join(output, 'dist'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
  });
  const types = join(output, 'types');
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--declaration',
      '--emitDeclarationOnly',
      '--rewriteRelativeImportExtensions',
      '--target',
      'ES2023',
      '--module',
      'NodeNext',
      '--strict',
      '--skipLibCheck',
      '--types',
      'node',
      '--rootDir',
      join(root, 'packages/core/src'),
      '--outDir',
      types,
      ...Object.values(entries),
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Core declarations exited with status ${result.status}`);
  await rewriteCoreDeclarations(types);
  await writeFile(
    join(output, 'package.json'),
    JSON.stringify(
      {
        name: manifest.name,
        version,
        license: manifest.license,
        repository: {
          type: 'git',
          url: 'https://github.com/ai-pier/pier.git',
          directory: 'packages/core',
        },
        homepage: 'https://github.com/ai-pier/pier#readme',
        bugs: { url: 'https://github.com/ai-pier/pier/issues' },
        description: manifest.description,
        type: 'module',
        exports: Object.fromEntries(
          Object.keys(entries).map((entry) => [
            entry === 'index' ? '.' : './' + entry,
            { types: './types/' + entry + '.d.ts', import: './dist/' + entry + '.js' },
          ]),
        ),
        engines: { node: '>=24.12' },
        dependencies: { zod: manifest.dependencies.zod },
      },
      null,
      2,
    ) + '\n',
  );
  return output;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const manifest = JSON.parse(await readFile(join(root, 'packages/core/package.json'), 'utf8'));
  const output = await buildCorePackage(root, join(root, 'dist/core'), manifest.version);
  console.log('Built core contract:', output);
}
