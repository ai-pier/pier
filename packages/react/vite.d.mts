import type { IncomingMessage, ServerResponse } from 'node:http';

export interface PierHtmlRuntimePluginOptions {
  /**
   * Relative output directory inside Vite's `build.outDir` and dev server mount path
   * (default: `'pier-html'`). Pass `'assets/pier-html'` to serve from `/assets/pier-html/`,
   * matching the default `htmlRuntimeAssets` path when omitted on components.
   */
  outDir?: string;
  /**
   * URL base prefix override for dev and preview servers (defaults to Vite's resolved `base`,
   * falling back to `'/'` for relative bases).
   */
  base?: string;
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

/** Structural Vite/Rollup plugin interface so consumers avoid cross-version Vite type clashes. */
export interface PierVitePlugin {
  name: string;
  configResolved?(config: { base?: string }): void;
  configureServer?(server: PierViteMiddlewareServer): void;
  configurePreviewServer?(server: PierViteMiddlewareServer): void;
  generateBundle?(this: PierVitePluginContext): Promise<void>;
}

/**
 * Vite plugin that serves QuickJS HTML runtime assets during dev/preview with strict CSP headers
 * and emits them into the production bundle during build.
 */
export declare function pierHtmlRuntimePlugin(
  options?: PierHtmlRuntimePluginOptions,
): PierVitePlugin;

export default pierHtmlRuntimePlugin;
