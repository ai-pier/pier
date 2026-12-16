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
  legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
});

// Ensure all browser dependencies (including @xterm/xterm & @xterm/addon-fit) are self-contained with zero CDN/external imports.
for (const out of Object.values(metafile.outputs)) {
  for (const dep of out.imports) {
    if (dep.external) {
      throw new Error(`Unbundled terminal web dependency: ${dep.path}`);
    }
  }
}

await writeFile('dist/web-inputs.json', JSON.stringify(Object.keys(metafile.inputs)));
