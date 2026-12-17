import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

interface RuntimeAssetMeta {
  readonly contentType: string;
  readonly csp?: string;
}

const RUNTIME_ASSETS: ReadonlyMap<string, RuntimeAssetMeta> = new Map([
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
    },
  ],
  [
    'frame.js',
    {
      contentType: 'text/javascript; charset=utf-8',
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

export const VIRTUAL_PIER_RUNTIME_ID = 'virtual:ai-pier/runtime';
export const VIRTUAL_PIER_STYLES_ID = 'virtual:ai-pier/styles.css';

const RESOLVED_VIRTUAL_RUNTIME_ID = '\0' + VIRTUAL_PIER_RUNTIME_ID;
const RESOLVED_VIRTUAL_STYLES_ID = '\0' + VIRTUAL_PIER_STYLES_ID;
const CSS_CUSTOM_PROP_RE = /^--[A-Za-z0-9-]+$/;
const CSS_UNSAFE_VALUE_RE = /[{};\r\n]/;

export type PierHtmlRuntimeStylesOption = 'react' | 'vue' | false;

export interface PierHtmlRuntimeProxyOptions {
  /**
   * Upstream AI Pier Hub/Daemon origin (optionally including a path prefix,
   * e.g. `'http://127.0.0.1:4477'` or `'https://hub.example.com/pier-hub'`).
   */
  target: string;
  /**
   * Local Vite route prefix to proxy (default: `'/api'`).
   * - `'/api'`: proxies `/api/*` directly to `<target>/api/*`.
   * - Custom subpath prefix (e.g. `'/pier-hub'`): strips the prefix before forwarding
   *   and sets `X-Forwarded-Prefix` so `createPierHub({ trustForwardedPrefix: true })` matches production.
   */
  prefix?: string;
  /**
   * Whether to strip `prefix` before forwarding to `target`.
   * Defaults to `false` when `prefix === '/api'` and `true` for subpath prefixes such as `'/pier-hub'`.
   */
  stripPrefix?: boolean;
  /** Rewrite Host header to upstream origin (default: `true`). */
  changeOrigin?: boolean;
  /** Enable WebSocket proxying for `/api/device-link` and `/api/device-stream` (default: `true`). */
  ws?: boolean;
  /** Verify TLS certificates when proxying to HTTPS upstreams (default: `true`). */
  secure?: boolean;
  /** Optional extra headers forwarded to the upstream Hub (e.g. local dev Bearer token). */
  headers?: Readonly<Record<string, string>>;
  /** Also apply the proxy rule to `vite preview` via `preview.proxy` (default: `false`). */
  preview?: boolean;
  /** Optional custom path rewriter overriding default prefix handling. */
  rewrite?: (path: string) => string;
}

export interface PierHtmlRuntimeOptions {
  /**
   * Relative output directory inside Vite's `build.outDir` and dev server mount path
   * (default: `'pier-html'`). Pass `'assets/pier-html'` to serve from `/assets/pier-html/`.
   */
  outDir?: string;
  /**
   * URL base prefix override for dev/preview servers and runtime asset URL resolution
   * (defaults to Vite's resolved `base`, falling back to `'/'` for relative bases).
   */
  base?: string;
  /**
   * Optional Pier Hub/Daemon dev proxy configuration. Pass an upstream URL string
   * (e.g. `'http://127.0.0.1:4477'`) or structured proxy options with subpath prefix support.
   */
  proxy?: string | PierHtmlRuntimeProxyOptions;
  /**
   * Target framework stylesheet imported by `virtual:ai-pier/styles.css`
   * (`'react'` default, `'vue'`, or `false` to emit only custom token overrides).
   */
  styles?: PierHtmlRuntimeStylesOption;
  /** Scoped `--pier-*` CSS custom property overrides emitted into `virtual:ai-pier/styles.css`. */
  themeTokens?: Readonly<Record<string, string>>;
  /** Scoped dark-theme `--pier-*` CSS custom property overrides emitted into `virtual:ai-pier/styles.css`. */
  darkThemeTokens?: Readonly<Record<string, string>>;
  /** Optional directory containing prebuilt `worker.js`, `quickjs.wasm`, `frame.js`, and `frame.html`. */
  assetsDir?: string;
}

export interface PierViteProxyRule {
  target: string;
  changeOrigin: boolean;
  ws: boolean;
  secure?: boolean;
  headers?: Record<string, string>;
  rewrite?: (path: string) => string;
}

export interface PierViteUserConfig {
  base?: string;
  define?: Record<string, string>;
  optimizeDeps?: {
    exclude?: string[];
  };
  server?: {
    proxy?: Record<string, PierViteProxyRule>;
  };
  preview?: {
    proxy?: Record<string, PierViteProxyRule>;
  };
}

export interface PierViteMiddlewareServer {
  middlewares: {
    use(
      fn: (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) => void,
    ): void;
  };
}

export interface PierVitePluginContext {
  emitFile(asset: { type: 'asset'; fileName: string; source: Uint8Array | string }): string;
}

/** Structural Vite/Rollup plugin interface avoiding cross-version Vite type clashes. */
export interface PierVitePlugin {
  name: string;
  config?(config: { base?: string }): PierViteUserConfig;
  configResolved?(config: { base?: string }): void;
  resolveId?(id: string): string | undefined;
  load?(id: string): string | undefined;
  configureServer?(server: PierViteMiddlewareServer): void;
  configurePreviewServer?(server: PierViteMiddlewareServer): void;
  generateBundle?(this: PierVitePluginContext): Promise<void>;
}

export function normalizeHtmlRuntimeOutDir(raw = 'pier-html'): string {
  const cleaned = String(raw)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    throw new RangeError('pierHtmlRuntime: options.outDir must not be empty');
  }
  const segments = cleaned.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new RangeError(`pierHtmlRuntime: invalid options.outDir "${raw}"`);
  }
  return segments.join('/');
}

export function normalizeHtmlRuntimeBase(raw = '/'): string {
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

export function resolveHtmlRuntimeAssetsUrl(options?: { base?: string; outDir?: string }): string {
  const base = normalizeHtmlRuntimeBase(options?.base ?? '/');
  const outDir = normalizeHtmlRuntimeOutDir(options?.outDir ?? 'pier-html');
  return `${base}${outDir}/`;
}

function normalizeProxyPrefix(raw = '/api'): string {
  const trimmed = String(raw).trim();
  if (!trimmed || /\s|[?#\\]/.test(trimmed)) {
    throw new RangeError(`pierHtmlRuntime: invalid proxy.prefix "${raw}"`);
  }
  const collapsed = trimmed.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  const withLeading = collapsed.startsWith('/') ? collapsed : '/' + collapsed;
  if (withLeading === '/') {
    throw new RangeError('pierHtmlRuntime: proxy.prefix must not be root "/"');
  }
  const segments = withLeading.slice(1).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new RangeError(`pierHtmlRuntime: invalid proxy.prefix "${raw}"`);
  }
  return withLeading;
}

function parseProxyTarget(raw: string): { origin: string; basePath: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RangeError(`pierHtmlRuntime: invalid proxy.target URL "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RangeError(`pierHtmlRuntime: proxy.target must use http or https ("${raw}")`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new RangeError(
      `pierHtmlRuntime: proxy.target must not contain credentials, query, or hash ("${raw}")`,
    );
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return { origin: parsed.origin, basePath };
}

function normalizeProxyOptions(
  proxy: string | PierHtmlRuntimeProxyOptions,
): PierHtmlRuntimeProxyOptions {
  return typeof proxy === 'string' ? { target: proxy } : proxy;
}

function resolveProxyMeta(proxy: string | PierHtmlRuntimeProxyOptions): {
  prefix: string;
  stripPrefix: boolean;
  preview: boolean;
  rule: PierViteProxyRule;
} {
  const opts = normalizeProxyOptions(proxy);
  const { origin, basePath } = parseProxyTarget(opts.target);
  const prefix = normalizeProxyPrefix(opts.prefix ?? '/api');
  const stripPrefix = opts.stripPrefix ?? prefix !== '/api';

  const headers: Record<string, string> = {};
  if (stripPrefix) {
    headers['X-Forwarded-Prefix'] = prefix;
  }
  if (opts.headers) {
    for (const [key, value] of Object.entries(opts.headers)) {
      headers[key] = value;
    }
  }

  let rewrite = opts.rewrite;
  if (!rewrite && (stripPrefix || basePath)) {
    rewrite = (requestPath: string) => {
      let rest = requestPath;
      if (stripPrefix) {
        if (rest === prefix) {
          rest = '/';
        } else if (rest.startsWith(prefix + '/') || rest.startsWith(prefix + '?')) {
          rest = rest.slice(prefix.length);
          if (!rest.startsWith('/')) rest = '/' + rest;
        }
      }
      if (!basePath) return rest;
      return rest === '/' ? basePath + '/' : basePath + rest;
    };
  }

  const rule: PierViteProxyRule = {
    target: origin,
    changeOrigin: opts.changeOrigin ?? true,
    ws: opts.ws ?? true,
    ...(opts.secure !== undefined && { secure: opts.secure }),
    ...(Object.keys(headers).length > 0 && { headers }),
    ...(rewrite && { rewrite }),
  };

  return {
    prefix,
    stripPrefix,
    preview: opts.preview === true,
    rule,
  };
}

export function createPierProxyConfig(
  proxy: string | PierHtmlRuntimeProxyOptions,
): Record<string, PierViteProxyRule> {
  const { prefix, rule } = resolveProxyMeta(proxy);
  return { [prefix]: rule };
}

function formatCssTokens(
  selector: string,
  tokens: Readonly<Record<string, string>> | undefined,
): string {
  if (!tokens) return '';
  const entries = Object.entries(tokens);
  if (entries.length === 0) return '';
  const lines: string[] = [];
  for (const [name, value] of entries) {
    if (!CSS_CUSTOM_PROP_RE.test(name)) {
      throw new RangeError(`pierHtmlRuntime: invalid CSS custom property name "${name}"`);
    }
    const cleanValue = String(value).trim();
    if (!cleanValue || CSS_UNSAFE_VALUE_RE.test(cleanValue)) {
      throw new RangeError(`pierHtmlRuntime: invalid CSS value for "${name}"`);
    }
    lines.push(`  ${name}: ${cleanValue};`);
  }
  return `${selector} {\n${lines.join('\n')}\n}\n`;
}

function buildVirtualStylesCss(options: PierHtmlRuntimeOptions): string {
  const parts: string[] = [];
  const styleMode = options.styles ?? 'react';
  if (styleMode === 'react') {
    parts.push("@import '@ai-pier/react/styles.css';\n");
  } else if (styleMode === 'vue') {
    parts.push("@import '@ai-pier/vue/styles.css';\n");
  }
  const lightBlock = formatCssTokens(':where([data-pier-ui])', options.themeTokens);
  if (lightBlock) parts.push(lightBlock);
  const darkBlock = formatCssTokens(
    ":where([data-theme='dark'] [data-pier-ui], [data-pier-theme='dark'] [data-pier-ui], [data-theme='dark'][data-pier-ui], [data-pier-theme='dark'][data-pier-ui])",
    options.darkThemeTokens,
  );
  if (darkBlock) parts.push(darkBlock);
  return parts.join('\n');
}

function isMissingResourceError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    code === 'ENOENT' ||
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'MODULE_NOT_FOUND' ||
    code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  );
}

async function readAssetsFromDir(dir: string): Promise<Map<string, Uint8Array>> {
  const entries = new Map<string, Uint8Array>();
  for (const name of RUNTIME_ASSETS.keys()) {
    entries.set(name, await readFile(join(dir, name)));
  }
  return entries;
}

async function readSiblingPackagedAssets(baseUrl: string): Promise<Map<string, Uint8Array>> {
  const entries = new Map<string, Uint8Array>();
  for (const name of RUNTIME_ASSETS.keys()) {
    entries.set(name, await readFile(new URL(`./assets/pier-html/${name}`, baseUrl)));
  }
  return entries;
}

async function readPeerPackageAssets(
  baseUrl: string,
): Promise<Map<string, Uint8Array> | undefined> {
  const req = createRequire(baseUrl);
  for (const pkg of ['@ai-pier/react', '@ai-pier/vue'] as const) {
    try {
      const workerPath = req.resolve(`${pkg}/assets/pier-html/worker.js`);
      return await readAssetsFromDir(dirname(workerPath));
    } catch (error) {
      if (!isMissingResourceError(error)) throw error;
    }
  }
  return undefined;
}

async function buildWorkspaceAssets(baseUrl: string): Promise<Map<string, Uint8Array>> {
  const candidates = [
    new URL('./build-html-runtime.mjs', baseUrl),
    new URL('../../react/build-html-runtime.mjs', baseUrl),
  ];
  let builder: ((dist: string) => Promise<void>) | undefined;
  for (const candidate of candidates) {
    try {
      const mod = (await import(candidate.href)) as {
        buildHtmlRuntime?: (dist: string) => Promise<void>;
      };
      if (typeof mod.buildHtmlRuntime === 'function') {
        builder = mod.buildHtmlRuntime;
        break;
      }
    } catch (error) {
      if (!isMissingResourceError(error)) throw error;
    }
  }
  if (!builder) {
    throw new Error(
      'pierHtmlRuntime: unable to locate prebuilt ./assets/pier-html/* or workspace build-html-runtime.mjs; pass options.assetsDir or install @ai-pier/sdk/@ai-pier/react',
    );
  }
  const staging = await mkdtemp(join(tmpdir(), 'pier-html-runtime-'));
  try {
    await builder(staging);
    return await readAssetsFromDir(join(staging, 'assets', 'pier-html'));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function resolveRuntimeAssets(
  baseUrl: string,
  explicitDir?: string,
): Promise<Map<string, Uint8Array>> {
  if (explicitDir) {
    return readAssetsFromDir(explicitDir);
  }
  try {
    return await readSiblingPackagedAssets(baseUrl);
  } catch (error) {
    if (!isMissingResourceError(error)) throw error;
  }
  const peerAssets = await readPeerPackageAssets(baseUrl);
  if (peerAssets) return peerAssets;
  return buildWorkspaceAssets(baseUrl);
}

/**
 * Official AI Pier Vite plugin:
 * 1. Serves and emits QuickJS sandboxed HTML runtime assets (`worker.js`, `quickjs.wasm`,
 *    `frame.js`, `frame.html`) with strict CSP headers under `<base><outDir>/`.
 * 2. Adapts reverse-proxy subpath prefixes (`base` + `__PIER_HTML_RUNTIME_ASSETS__` + `virtual:ai-pier/runtime`).
 * 3. Configures dev/preview HTTP + SSE + WebSocket proxying to a Pier Hub/Daemon (`proxy`).
 * 4. Exposes `virtual:ai-pier/styles.css` for one-line React/Vue style and `--pier-*` token setup.
 */
export function pierHtmlRuntime(options: PierHtmlRuntimeOptions = {}): PierVitePlugin {
  const outDir = normalizeHtmlRuntimeOutDir(options.outDir);
  const explicitBase = options.base;
  const proxyMeta = options.proxy ? resolveProxyMeta(options.proxy) : undefined;
  const virtualStylesCss = buildVirtualStylesCss(options);
  let resolvedBase = normalizeHtmlRuntimeBase(explicitBase ?? '/');
  let cachedAssets: Promise<Map<string, Uint8Array>> | undefined;

  const loadAssets = (): Promise<Map<string, Uint8Array>> => {
    if (!cachedAssets) {
      const pending = resolveRuntimeAssets(import.meta.url, options.assetsDir);
      cachedAssets = pending;
      pending.catch(() => {
        if (cachedAssets === pending) cachedAssets = undefined;
      });
    }
    return cachedAssets;
  };

  const attachMiddleware = (server: PierViteMiddlewareServer) => {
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
        .catch((error: unknown) => next(error));
    });
  };

  return {
    name: 'pier-html-runtime',
    config(userConfig) {
      resolvedBase = normalizeHtmlRuntimeBase(explicitBase ?? userConfig?.base ?? '/');
      const assetsUrl = `${resolvedBase}${outDir}/`;
      const proxyRules = proxyMeta ? { [proxyMeta.prefix]: proxyMeta.rule } : undefined;
      return {
        define: {
          __PIER_HTML_RUNTIME_ASSETS__: JSON.stringify(assetsUrl),
        },
        optimizeDeps: {
          exclude: ['@jitl/quickjs-wasmfile-release-sync'],
        },
        ...(proxyRules && {
          server: { proxy: proxyRules },
          ...(proxyMeta?.preview && { preview: { proxy: proxyRules } }),
        }),
      };
    },
    configResolved(config) {
      resolvedBase = normalizeHtmlRuntimeBase(explicitBase ?? config?.base ?? '/');
    },
    resolveId(id) {
      if (id === VIRTUAL_PIER_RUNTIME_ID) return RESOLVED_VIRTUAL_RUNTIME_ID;
      if (id === VIRTUAL_PIER_STYLES_ID) return RESOLVED_VIRTUAL_STYLES_ID;
      return undefined;
    },
    load(id) {
      if (id === RESOLVED_VIRTUAL_RUNTIME_ID) {
        const htmlRuntimeAssets = `${resolvedBase}${outDir}/`;
        const hubBaseUrl = proxyMeta?.stripPrefix ? proxyMeta.prefix : '';
        const apiPrefix = proxyMeta?.prefix ?? '/api';
        return [
          `export const base = ${JSON.stringify(resolvedBase)};`,
          `export const outDir = ${JSON.stringify(outDir)};`,
          `export const htmlRuntimeAssets = ${JSON.stringify(htmlRuntimeAssets)};`,
          `export const hubBaseUrl = ${JSON.stringify(hubBaseUrl)};`,
          `export const apiPrefix = ${JSON.stringify(apiPrefix)};`,
          `export default { base, outDir, htmlRuntimeAssets, hubBaseUrl, apiPrefix };`,
        ].join('\n');
      }
      if (id === RESOLVED_VIRTUAL_STYLES_ID) {
        return virtualStylesCss;
      }
      return undefined;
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

/** Backward-compatible alias for `pierHtmlRuntime`. */
export const pierHtmlRuntimePlugin = pierHtmlRuntime;
export type PierHtmlRuntimePluginOptions = PierHtmlRuntimeOptions;

export default pierHtmlRuntime;
