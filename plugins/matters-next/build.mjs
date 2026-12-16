import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { metafile } = await build({
  metafile: true,
  entryPoints: ['src/web/entry.tsx', 'src/web/style.css'],
  outdir: 'dist/web',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
});
await writeFile('dist/web-inputs.json', JSON.stringify(Object.keys(metafile.inputs)));
