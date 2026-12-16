import { writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { metafile: webMetafile } = await build({
  metafile: true,
  entryPoints: ['src/web/entry.tsx', 'src/web/style.css'],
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
  entryPoints: { index: 'src/ui/index.ts', usage: 'src/ui/usage.css' },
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

const { metafile: vueMetafile } = await build({
  metafile: true,
  entryPoints: { index: 'src/vue/index.ts' },
  outdir: 'dist/vue',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external: ['vue'],
  minify: true,
  legalComments: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
});

await writeFile(
  'dist/web-inputs.json',
  JSON.stringify([
    ...new Set([
      ...Object.keys(webMetafile.inputs),
      ...Object.keys(uiMetafile.inputs),
      ...Object.keys(vueMetafile.inputs),
    ]),
  ]),
);
