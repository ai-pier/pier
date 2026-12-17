import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { metafile } = await build({
  metafile: true,
  entryPoints: { entry: 'src/web/entry.tsx', style: 'src/web/bundle.css' },
  outdir: 'dist/web',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  minify: true,
  legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const { metafile: uiMetafile } = await build({
  metafile: true,
  entryPoints: { index: 'src/ui/index.ts', 'matter-panel': 'src/ui/matter-panel.css' },
  outdir: 'dist/ui',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});

await writeFile(
  'dist/web-inputs.json',
  JSON.stringify([
    ...new Set([...Object.keys(metafile.inputs), ...Object.keys(uiMetafile.inputs)]),
  ]),
);
