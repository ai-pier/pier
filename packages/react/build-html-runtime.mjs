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
  await writeFile(
    join(out, 'frame.html'),
    `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>html,body{background:transparent}body{display:flow-root;margin:0;padding:10px;font:14px/1.5 system-ui;color:#17241f}button,input,select,textarea{font:inherit}</style></head><body><script src="frame.js"></script></body></html>`,
  );
}
