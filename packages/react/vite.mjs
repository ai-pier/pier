import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUNTIME_ASSETS = new Map([
  [
    'worker.js',
    {
      contentType: 'text/javascript; charset=utf-8',
      csp: "default-src 'none'; script-src 'wasm-unsafe-eval'",
    },
  ],
  [
    'quickjs.wasm',
    {
      contentType: 'application/wasm',
      csp: undefined,
    },
  ],
  [
    'frame.js',
    {
      contentType: 'text/javascript; charset=utf-8',
      csp: undefined,
    },
  ],
  [
    'frame.html',
    {
      contentType: 'text/html; charset=utf-8',
      csp: "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    },
  ],
]);

function normalizeOutDir(raw = 'pier-html') {
  const cleaned = String(raw)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    throw new RangeError('pierHtmlRuntimePlugin: options.outDir must not be empty');
  }
  const segments = cleaned.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new RangeError(`pierHtmlRuntimePlugin: invalid options.outDir "${raw}"`);
  }
  return segments.join('/');
}

function normalizeBase(raw = '/') {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === '.' || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return '/';
  }
  let pathname = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      pathname = '/';
    }
  }
  const normalized = pathname.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const withLeading = normalized.startsWith('/') ? normalized : '/' + normalized;
  return withLeading.endsWith('/') ? withLeading : withLeading + '/';
}

async function readPackagedAssets(baseUrl) {
  const entries = new Map();
  for (const name of RUNTIME_ASSETS.keys()) {
    entries.set(name, await readFile(new URL(`./assets/pier-html/${name}`, baseUrl)));
  }
  return entries;
}

async function buildWorkspaceAssets(baseUrl) {
  const { buildHtmlRuntime } = await import(new URL('./build-html-runtime.mjs', baseUrl).href);
  const staging = await mkdtemp(join(tmpdir(), 'pier-html-runtime-'));
  try {
    await buildHtmlRuntime(staging);
    const out = join(staging, 'assets', 'pier-html');
    const entries = new Map();
    for (const name of RUNTIME_ASSETS.keys()) {
      entries.set(name, await readFile(join(out, name)));
    }
    return entries;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Vite plugin that serves and emits AI Pier's sandboxed QuickJS HTML runtime assets
 * (`worker.js`, `quickjs.wasm`, `frame.js`, `frame.html`) with strict CSP headers.
 */
export function pierHtmlRuntimePlugin(options = {}) {
  const outDir = normalizeOutDir(options.outDir);
  const explicitBase = options.base;
  let resolvedBase = normalizeBase(explicitBase ?? '/');
  let cachedAssets;

  const loadAssets = () => {
    if (!cachedAssets) {
      cachedAssets = readPackagedAssets(import.meta.url).catch((error) => {
        if (error && error.code === 'ENOENT') {
          return buildWorkspaceAssets(import.meta.url);
        }
        throw error;
      });
      cachedAssets.catch(() => {
        cachedAssets = undefined;
      });
    }
    return cachedAssets;
  };

  const attachMiddleware = (server) => {
    server.middlewares.use((req, res, next) => {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        next();
        return;
      }
      const pathname = (req.url || '').split('?', 1)[0];
      const prefix = `${resolvedBase}${outDir}/`;
      if (!pathname.startsWith(prefix)) {
        next();
        return;
      }
      const fileName = pathname.slice(prefix.length);
      const meta = RUNTIME_ASSETS.get(fileName);
      if (!meta) {
        next();
        return;
      }
      loadAssets()
        .then((files) => {
          const content = files.get(fileName);
          if (!content) {
            next();
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', meta.contentType);
          res.setHeader('Content-Length', String(content.byteLength));
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Referrer-Policy', 'no-referrer');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          if (meta.csp) {
            res.setHeader('Content-Security-Policy', meta.csp);
          }
          res.end(method === 'HEAD' ? undefined : content);
        })
        .catch((error) => next(error));
    });
  };

  return {
    name: 'pier-html-runtime',
    configResolved(config) {
      resolvedBase = normalizeBase(explicitBase ?? config?.base ?? '/');
    },
    configureServer(server) {
      attachMiddleware(server);
    },
    configurePreviewServer(server) {
      attachMiddleware(server);
    },
    async generateBundle() {
      const files = await loadAssets();
      for (const [name, source] of files) {
        this.emitFile({
          type: 'asset',
          fileName: `${outDir}/${name}`,
          source,
        });
      }
    },
  };
}

export default pierHtmlRuntimePlugin;
