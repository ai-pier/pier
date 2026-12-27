import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/** Publish the audited worker, its VM and the trusted display shell together. */
export async function buildHtmlRuntime(dist) {
  const out = join(dist, 'assets', 'pier-html');
  const source = new URL('./src/flow/rich-content/html-runtime/', import.meta.url);
  await mkdir(out, { recursive: true });
  await build({
    entryPoints: [fileURLToPath(new URL('html-runtime.worker.ts', source))],
    outfile: join(out, 'worker.js'),
    platform: 'browser',
    format: 'iife',
    bundle: true,
    minify: true,
    plugins: [
      {
        name: 'card-guest-source',
        setup(build) {
          build.onResolve({ filter: /^\.\/guest\.js\?raw$/ }, () => ({
            path: 'guest',
            namespace: 'card-source',
          }));
          build.onLoad({ filter: /^guest$/, namespace: 'card-source' }, async () => ({
            loader: 'text',
            contents: await readFile(new URL('guest.js', source), 'utf8'),
          }));
        },
      },
    ],
  });
  const require = createRequire(import.meta.url);
  await copyFile(
    require.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'),
    join(out, 'quickjs.wasm'),
  );
  await copyFile(new URL('frame.js', source), join(out, 'frame.js'));
  const frameCss = [
    ':root{--background:#fff;--foreground:#14171e;--card:#f7f8fa;--card-foreground:#14171e;--popover:#fff;--popover-foreground:#14171e;--primary:#14171e;--primary-foreground:#fff;--secondary:#f1f3f6;--secondary-foreground:#14171e;--muted:#f1f3f6;--muted-foreground:#5c6370;--accent:#eef2ff;--accent-foreground:#1e3a8a;--destructive:#dc2626;--border:#e2e6ec;--input:#d1d6df;--ring:#2563eb;--blue:#2563eb;--orange:#ea580c;--green:#16a34a;--red:#dc2626;--purple:#7c3aed;--yellow:#ca8a04;--viz-series-1:#2563eb;--viz-series-2:#ea580c;--viz-series-3:#16a34a;--viz-series-4:#7c3aed;--viz-series-5:#0891b2;--viz-series-6:#ca8a04;--font-size-base:14px}',
    ':root[data-theme="dark"]{--background:#14171e;--foreground:#eef1f6;--card:#1c202a;--card-foreground:#eef1f6;--popover:#1c202a;--popover-foreground:#eef1f6;--primary:#eef1f6;--primary-foreground:#14171e;--secondary:#242936;--secondary-foreground:#eef1f6;--muted:#242936;--muted-foreground:#9ca3b2;--accent:#222c44;--accent-foreground:#93c5fd;--destructive:#f87171;--border:#2c3342;--input:#363e50;--ring:#60a5fa;--blue:#60a5fa;--orange:#fb923c;--green:#4ade80;--red:#f87171;--purple:#a78bfa;--yellow:#facc15;--viz-series-1:#60a5fa;--viz-series-2:#fb923c;--viz-series-3:#4ade80;--viz-series-4:#a78bfa;--viz-series-5:#22d3ee;--viz-series-6:#facc15}',
    '@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--background:#14171e;--foreground:#eef1f6;--card:#1c202a;--card-foreground:#eef1f6;--popover:#1c202a;--popover-foreground:#eef1f6;--primary:#eef1f6;--primary-foreground:#14171e;--secondary:#242936;--secondary-foreground:#eef1f6;--muted:#242936;--muted-foreground:#9ca3b2;--accent:#222c44;--accent-foreground:#93c5fd;--destructive:#f87171;--border:#2c3342;--input:#363e50;--ring:#60a5fa;--blue:#60a5fa;--orange:#fb923c;--green:#4ade80;--red:#f87171;--purple:#a78bfa;--yellow:#facc15;--viz-series-1:#60a5fa;--viz-series-2:#fb923c;--viz-series-3:#4ade80;--viz-series-4:#a78bfa;--viz-series-5:#22d3ee;--viz-series-6:#facc15}}',
    'html,body{background:transparent;color:var(--foreground)}',
    'body{display:flow-root;margin:0;padding:10px;box-sizing:border-box;font:400 var(--font-size-base)/1.5 system-ui,-apple-system,sans-serif;color:var(--foreground)}',
    'h1,h2,h3,p{margin:0}h1,h2,h3{font-weight:500;line-height:1.3}h1{font-size:calc(var(--font-size-base)*1.25)}h2{font-size:calc(var(--font-size-base)*1.12)}h3{font-size:var(--font-size-base)}',
    'hr{border:0;border-top:1px solid var(--border);margin:0}button,input,select,textarea{font:inherit;color:inherit}svg{max-width:100%}',
    '.text-small{font-size:calc(var(--font-size-base)*.857);line-height:1.4}.text-muted{color:var(--muted-foreground)}.tabular-nums{font-variant-numeric:tabular-nums}',
    '.card{background:var(--card);color:var(--card-foreground);border:1px solid var(--border);border-radius:10px;padding:10px 12px}',
    '.viz-controls,.viz-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
    '.viz-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}',
    '.viz-stat{display:grid;gap:2px}.viz-stat-value{font-size:calc(var(--font-size-base)*1.35);font-weight:500}',
    '.viz-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;background:var(--accent);color:var(--accent-foreground);font-size:12px;font-weight:500}',
    '.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:4px 11px;border-radius:7px;border:1px solid var(--border);background:var(--secondary);color:var(--secondary-foreground);font-weight:500;cursor:pointer;transition:background .12s,border-color .12s,color .12s}',
    '.btn:hover{border-color:var(--input)}.btn:focus-visible{outline:2px solid var(--ring);outline-offset:1px}',
    '.btn-primary,.btn[aria-pressed="true"],.btn[aria-selected="true"],.btn.is-selected{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}',
    '.progress{height:8px;border-radius:999px;background:var(--muted);overflow:hidden}.progress-bar{height:100%;background:var(--viz-series-1);border-radius:999px}',
    '.table-responsive{overflow-x:auto}@media(pointer:coarse){.btn{min-height:40px;padding:6px 13px}}',
  ].join('');
  await writeFile(
    join(out, 'frame.html'),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>${frameCss}</style></head><body><script src="frame.js"></script></body></html>`,
  );
}
