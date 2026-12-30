import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PierError } from '@ai-pier/core';
import {
  formatPreviewContextSnippet,
  previewLimits,
  previewViewportPresets,
  type CreatePreviewSessionInput,
  type PreviewConsoleEntry,
  type PreviewFrameResponse,
  type PreviewInteractInput,
  type PreviewPickedElement,
  type PreviewRenderMode,
  type PreviewSandboxPayload,
  type PreviewSessionSummary,
  type PreviewSnapshotResponse,
  type PreviewViewportMode,
} from './model.ts';
import {
  isAllowedBrowserRequest,
  resolvePreviewTargetInput,
  validatePreviewUrl,
  type PreviewSecurityPolicy,
} from './security.ts';

interface PlaywrightMouse {
  click(
    x: number,
    y: number,
    options?: { button?: 'left' | 'right' | 'middle'; clickCount?: number },
  ): Promise<void>;
  move(x: number, y: number): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

interface PlaywrightKeyboard {
  insertText(text: string): Promise<void>;
  press(key: string): Promise<void>;
}

interface PlaywrightPage {
  goto(url: string, options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  goBack(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  goForward(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  reload(options?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(options?: {
    type?: 'png' | 'jpeg';
    quality?: number;
    fullPage?: boolean;
  }): Promise<Buffer>;
  evaluate<T, Arg = undefined>(fn: (arg: Arg) => T, arg?: Arg): Promise<T>;
  on(event: string, listener: (...args: unknown[]) => void): void;
  close(): Promise<void>;
  mouse: PlaywrightMouse;
  keyboard: PlaywrightKeyboard;
}

interface PlaywrightRouteResponse {
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
}

interface PlaywrightRoute {
  request(): { url(): string; isNavigationRequest(): boolean; method(): string };
  fetch(options?: { maxRedirects?: number }): Promise<PlaywrightRouteResponse>;
  fulfill(options: {
    status?: number;
    headers?: Record<string, string>;
    body?: Buffer | string;
    response?: PlaywrightRouteResponse;
  }): Promise<void>;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

interface PlaywrightContext {
  route(pattern: string, handler: (route: PlaywrightRoute) => Promise<void> | void): Promise<void>;
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  isConnected(): boolean;
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
  process?(): { pid?: number; kill?(signal?: string): void } | null;
}

interface PlaywrightChromiumLauncher {
  launch(options?: Record<string, unknown>): Promise<PlaywrightBrowser>;
  executablePath?(): string;
}

const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

const SAFE_KEY_PATTERN =
  /^(?:(?:Control|Meta|Alt|Shift)\+){0,3}(?:Enter|Tab|Backspace|Delete|Escape|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F[1-9]|F1[0-2]|[\x20-\x7e])$/;

export interface PreviewEngineOptions {
  /** Override Playwright Chromium executable path (defaults to env or Playwright bundled binary). */
  executablePath?: string;
  /** Disable headless browser launching (forces sandbox fallback mode; useful for testing). */
  disableHeadless?: boolean;
  /** Maximum simultaneous preview sessions. */
  maxSessions?: number;
  /** Optional hook invoked whenever the engine evicts an older session due to maxSessions cap. */
  onSessionEvicted?: (sessionId: string) => void;
  /** Optional logger callback. */
  log?: (
    level: 'debug' | 'info' | 'warn' | 'error',
    msg: string,
    fields?: Record<string, unknown>,
  ) => void;
}

interface ManagedSession {
  id: string;
  ownerId?: string;
  mode: PreviewRenderMode;
  url: string;
  title: string;
  viewport: PreviewViewportMode;
  width: number;
  height: number;
  canGoBack: boolean;
  canGoForward: boolean;
  consoleErrors: PreviewConsoleEntry[];
  consoleErrorCount: number;
  blockedRequests: number;
  revision: number;
  fallbackReason?: string;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: number;
  // Headless state
  context?: PlaywrightContext;
  page?: PlaywrightPage;
  lastBlockedNavigationUrl?: string;
  // Sandbox state
  sandbox?: PreviewSandboxPayload;
  history: string[];
  historyIndex: number;
  // Serialize Playwright page actions per session to prevent concurrent screenshot/nav races
  queue: Promise<unknown>;
}

function extractChromium(mod: unknown): PlaywrightChromiumLauncher | null {
  if (!mod || typeof mod !== 'object') return null;
  const record = mod as {
    chromium?: PlaywrightChromiumLauncher;
    default?: { chromium?: PlaywrightChromiumLauncher };
  };
  const candidate = record.chromium ?? record.default?.chromium;
  return candidate && typeof candidate.launch === 'function' ? candidate : null;
}

async function resolvePlaywrightChromium(explicitExecutable?: string): Promise<{
  launcher: PlaywrightChromiumLauncher | null;
  executablePath?: string;
  reason?: string;
}> {
  const pkgCandidates = ['playwright', 'playwright-core'];
  let chromium: PlaywrightChromiumLauncher | null = null;
  for (const pkgName of pkgCandidates) {
    try {
      // Dynamic variable keeps bundlers from attempting to inline playwright.
      chromium = extractChromium(await import(pkgName));
      if (chromium) break;
    } catch {
      /* try createRequire fallback below */
    }
    // Resolve from cwd or parent workspace node_modules when installed in an isolated plugin dir.
    for (const anchor of [join(process.cwd(), 'package.json'), import.meta.url]) {
      try {
        const req = createRequire(anchor);
        chromium = extractChromium(req(pkgName));
        if (chromium) break;
      } catch {
        try {
          const req = createRequire(anchor);
          const resolved = req.resolve(pkgName);
          chromium = extractChromium(await import(pathToFileURL(resolved).href));
          if (chromium) break;
        } catch {
          /* continue */
        }
      }
    }
    if (chromium) break;
  }
  if (!chromium) {
    return {
      launcher: null,
      reason: 'Playwright runtime is not installed in this environment.',
    };
  }
  const envExecutable =
    explicitExecutable ||
    process.env.PIER_PREVIEW_CHROMIUM_EXECUTABLE ||
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (envExecutable) {
    if (!existsSync(envExecutable)) {
      return {
        launcher: null,
        reason: `Configured Chromium executable does not exist: ${envExecutable}`,
      };
    }
    return { launcher: chromium, executablePath: envExecutable };
  }
  try {
    const defaultBin = chromium.executablePath?.();
    if (defaultBin) {
      if (existsSync(defaultBin)) {
        return { launcher: chromium };
      }
      // Playwright 1.50+ headless launches use sibling `chromium_headless_shell-<rev>` even when
      // the full headed `chromium-<rev>` binary is not installed.
      const revMatch = /[/\\]chromium-(\d+)[/\\]/.exec(defaultBin);
      if (revMatch) {
        const cacheRoot = defaultBin.slice(0, revMatch.index);
        if (existsSync(join(cacheRoot, `chromium_headless_shell-${revMatch[1]}`))) {
          return { launcher: chromium };
        }
      }
    }
  } catch {
    /* fall through to system browser probe */
  }
  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) {
      return { launcher: chromium, executablePath: candidate };
    }
  }
  return {
    launcher: null,
    reason: 'Chromium browser binary not found (run `npx playwright install chromium`).',
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function extractHtmlTitle(html: string, fallbackUrl: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return fallbackUrl;
  const cleaned = match[1].replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 200) || fallbackUrl;
}

function stripBaseAndMetaRefresh(html: string): string {
  return html
    .replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

async function fetchSandboxDocument(
  initialUrl: string,
  policy: PreviewSecurityPolicy,
  reason?: string,
): Promise<{ finalUrl: string; title: string; sandbox: PreviewSandboxPayload }> {
  let currentUrl = validatePreviewUrl(initialUrl, policy).url;
  let response: Response | undefined;
  for (let hop = 0; hop <= previewLimits.maxRedirects; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), previewLimits.sandboxTimeoutMs);
    timer.unref();
    try {
      response = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
        signal: controller.signal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PierError(
        'preview_unreachable',
        `无法连接到本地服务 ${currentUrl}（${msg}）。请确认开发服务正在运行。`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) break;
      const nextRaw = new URL(location, currentUrl).toString();
      // Every redirect hop MUST pass strict loopback + non-self-port validation!
      currentUrl = validatePreviewUrl(nextRaw, policy).url;
      continue;
    }
    break;
  }
  if (!response) {
    throw new PierError('preview_unreachable', '无法获取预览响应。', 502);
  }
  const contentType = response.headers.get('content-type') || 'text/plain; charset=utf-8';
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > previewLimits.maxSandboxBytes) {
          const remain = previewLimits.maxSandboxBytes - total;
          if (remain > 0) chunks.push(value.subarray(0, remain));
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  const rawText = Buffer.concat(chunks).toString('utf8');
  const lowerType = contentType.toLowerCase();
  const isHtml = lowerType.includes('text/html') || lowerType.includes('application/xhtml+xml');
  const cspMeta =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:;">';
  const html = isHtml
    ? `${cspMeta}${stripBaseAndMetaRefresh(rawText)}`
    : `<!doctype html><html><head><meta charset="utf-8">${cspMeta}<style>body{margin:0;padding:16px;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word;color:#111827;background:#ffffff;}</style></head><body>${escapeHtml(rawText)}</body></html>`;
  const title = isHtml ? extractHtmlTitle(rawText, currentUrl) : currentUrl;
  return {
    finalUrl: currentUrl,
    title,
    sandbox: {
      html,
      status: response.status,
      contentType,
      truncated,
      ...(reason ? { reason } : {}),
    },
  };
}

export class PreviewEngine {
  private readonly options: PreviewEngineOptions;
  private readonly sessions = new Map<string, ManagedSession>();
  private browser: PlaywrightBrowser | null = null;
  private browserPid: number | null = null;
  private launching: Promise<PlaywrightBrowser> | null = null;
  private createQueue: Promise<void> = Promise.resolve();
  private availabilityCache: { available: boolean; reason?: string; checkedAt: number } | null =
    null;
  private closed = false;
  private readonly gcTimer: ReturnType<typeof setInterval>;

  constructor(options: PreviewEngineOptions = {}) {
    this.options = options;
    this.gcTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, 60_000);
    this.gcTimer.unref();
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  get hasActiveBrowser(): boolean {
    return Boolean(this.browser?.isConnected());
  }

  get currentBrowserPid(): number | null {
    return this.browser?.isConnected() ? this.browserPid : null;
  }

  async checkHeadlessAvailability(): Promise<{ available: boolean; reason?: string }> {
    if (this.options.disableHeadless) {
      return { available: false, reason: 'Headless mode disabled by plugin options.' };
    }
    const now = Date.now();
    if (this.availabilityCache && now - this.availabilityCache.checkedAt < 30_000) {
      return {
        available: this.availabilityCache.available,
        reason: this.availabilityCache.reason,
      };
    }
    const resolved = await resolvePlaywrightChromium(this.options.executablePath);
    const result = {
      available: resolved.launcher !== null,
      reason: resolved.reason,
      checkedAt: now,
    };
    this.availabilityCache = result;
    return { available: result.available, reason: result.reason };
  }

  private async ensureBrowser(): Promise<PlaywrightBrowser> {
    if (this.closed) {
      throw new PierError('preview_closed', '预览引擎已关闭。', 503);
    }
    if (this.browser?.isConnected()) return this.browser;
    if (this.launching) return this.launching;
    this.launching = (async () => {
      const resolved = await resolvePlaywrightChromium(this.options.executablePath);
      if (!resolved.launcher) {
        throw new PierError(
          'preview_headless_unavailable',
          resolved.reason ?? 'Headless Chromium unavailable.',
          503,
        );
      }
      const browser = await resolved.launcher.launch({
        headless: true,
        ...(resolved.executablePath ? { executablePath: resolved.executablePath } : {}),
        args: [
          '--disable-dev-shm-usage',
          '--disable-background-networking',
          '--disable-default-apps',
          '--disable-sync',
          '--metrics-recording-only',
          '--no-first-run',
        ],
      });
      this.browser = browser;
      this.browserPid = browser.process?.()?.pid ?? null;
      return browser;
    })();
    try {
      return await this.launching;
    } finally {
      this.launching = null;
    }
  }

  private async closeBrowserIfIdle(): Promise<void> {
    const hasHeadless = [...this.sessions.values()].some((s) => s.mode === 'headless');
    if (hasHeadless) return;
    await this.closeBrowserNow();
  }

  private async closeBrowserNow(): Promise<void> {
    const browser = this.browser;
    const pid = this.browserPid;
    this.browser = null;
    this.browserPid = null;
    if (!browser) return;
    try {
      await Promise.race([
        browser.close(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 4000);
          timer.unref();
        }),
      ]);
    } catch {
      /* ignore close errors */
    }
    if (pid) {
      try {
        process.kill(pid, 0);
        // Still alive after graceful close timeout — force terminate to guarantee 0 leaks.
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }

  private async reapIdleSessions(): Promise<void> {
    const cutoff = Date.now() - previewLimits.sessionIdleTtlMs;
    const expired = [...this.sessions.values()].filter((s) => s.lastActiveAt < cutoff);
    for (const session of expired) {
      await this.closeSession(session.id).catch(() => {});
    }
  }

  private pushConsole(session: ManagedSession, entry: PreviewConsoleEntry) {
    session.consoleErrors.push(entry);
    if (session.consoleErrors.length > previewLimits.maxConsoleEntries) {
      session.consoleErrors.splice(
        0,
        session.consoleErrors.length - previewLimits.maxConsoleEntries,
      );
    }
    if (entry.level === 'error' || entry.level === 'blocked') {
      session.consoleErrorCount += 1;
    }
    if (entry.level === 'blocked') {
      session.blockedRequests += 1;
    }
  }

  private toSummary(session: ManagedSession): PreviewSessionSummary {
    return {
      id: session.id,
      mode: session.mode,
      url: session.url,
      title: session.title,
      viewport: session.viewport,
      width: session.width,
      height: session.height,
      canGoBack: session.canGoBack,
      canGoForward: session.canGoForward,
      consoleErrorCount: session.consoleErrorCount,
      consoleErrors: [...session.consoleErrors],
      blockedRequests: session.blockedRequests,
      revision: session.revision,
      ...(session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  }

  private enqueue<T>(session: ManagedSession, fn: () => Promise<T>): Promise<T> {
    const run = session.queue.then(fn, fn);
    session.queue = run.catch(() => {});
    return run;
  }

  private async refreshHeadlessMetadata(session: ManagedSession): Promise<void> {
    if (!session.page) return;
    try {
      const currentUrl = session.page.url();
      if (currentUrl && currentUrl !== 'about:blank') session.url = currentUrl;
      const title = await session.page.title();
      session.title = title?.trim() || session.url;
      // Track back/forward capability from history stack in headless mode
      session.canGoBack = session.historyIndex > 0;
      session.canGoForward = session.historyIndex < session.history.length - 1;
    } catch {
      /* page might be mid-navigation */
    }
  }

  listSessions(): Array<{ summary: PreviewSessionSummary; ownerId?: string }> {
    return [...this.sessions.values()].map((session) => ({
      summary: this.toSummary(session),
      ownerId: session.ownerId,
    }));
  }

  getSessionMeta(id: string): { summary: PreviewSessionSummary; ownerId?: string } | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    return { summary: this.toSummary(session), ownerId: session.ownerId };
  }

  private async withCreateLock<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.createQueue;
    let release!: () => void;
    this.createQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async commitSession(
    session: ManagedSession,
  ): Promise<{ summary: PreviewSessionSummary; evictedSessionIds: string[] }> {
    if (this.closed) {
      if (session.context) {
        await session.context.close().catch((err) => {
          this.options.log?.('debug', 'Failed to close preview context after engine shutdown', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      throw new PierError('preview_closed', '预览引擎已关闭。', 503);
    }
    const maxSessions = this.options.maxSessions ?? previewLimits.maxSessions;
    const evictedSessionIds: string[] = [];
    while (this.sessions.size >= maxSessions) {
      // Evict oldest inactive session ONLY after the new session is ready,
      // so failed creations never prematurely evict healthy sessions.
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
      if (!oldest) break;
      await this.closeSession(oldest.id);
      evictedSessionIds.push(oldest.id);
      this.options.onSessionEvicted?.(oldest.id);
    }
    this.sessions.set(session.id, session);
    return { summary: this.toSummary(session), evictedSessionIds };
  }

  async createSession(
    input: CreatePreviewSessionInput,
    policy: PreviewSecurityPolicy,
    ownerId?: string,
  ): Promise<PreviewSessionSummary> {
    const { summary } = await this.createSessionWithEvictions(input, policy, ownerId);
    return summary;
  }

  async createSessionWithEvictions(
    input: CreatePreviewSessionInput,
    policy: PreviewSecurityPolicy,
    ownerId?: string,
  ): Promise<{ summary: PreviewSessionSummary; evictedSessionIds: string[] }> {
    return this.withCreateLock(() => this.createSessionLocked(input, policy, ownerId));
  }

  private async createSessionLocked(
    input: CreatePreviewSessionInput,
    policy: PreviewSecurityPolicy,
    ownerId?: string,
  ): Promise<{ summary: PreviewSessionSummary; evictedSessionIds: string[] }> {
    if (this.closed) {
      throw new PierError('preview_closed', '预览引擎已关闭。', 503);
    }

    const target = resolvePreviewTargetInput(input, policy);
    const viewport: PreviewViewportMode = input.viewport === 'mobile' ? 'mobile' : 'desktop';
    const preset = previewViewportPresets[viewport];
    const requestedMode = input.mode ?? 'auto';

    let useHeadless = requestedMode !== 'sandbox';
    let fallbackReason: string | undefined;
    if (useHeadless) {
      const avail = await this.checkHeadlessAvailability();
      if (!avail.available) {
        if (requestedMode === 'headless') {
          throw new PierError(
            'preview_headless_unavailable',
            avail.reason ?? '当前环境未安装 Chromium 无头浏览器，无法启动 Headless 模式。',
            503,
          );
        }
        useHeadless = false;
        fallbackReason = avail.reason;
      }
    }

    const id = randomUUID();
    const now = new Date().toISOString();

    if (!useHeadless) {
      const fetched = await fetchSandboxDocument(target.url, policy, fallbackReason);
      const session: ManagedSession = {
        id,
        ownerId,
        mode: 'sandbox',
        url: fetched.finalUrl,
        title: fetched.title,
        viewport,
        width: preset.width,
        height: preset.height,
        canGoBack: false,
        canGoForward: false,
        consoleErrors: [],
        consoleErrorCount: 0,
        blockedRequests: 0,
        revision: 1,
        fallbackReason,
        createdAt: now,
        updatedAt: now,
        lastActiveAt: Date.now(),
        sandbox: fetched.sandbox,
        history: [fetched.finalUrl],
        historyIndex: 0,
        queue: Promise.resolve(),
      };
      return this.commitSession(session);
    }

    let browser: PlaywrightBrowser;
    try {
      browser = await this.ensureBrowser();
    } catch (error) {
      if (requestedMode === 'headless') throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const fetched = await fetchSandboxDocument(target.url, policy, reason);
      const session: ManagedSession = {
        id,
        ownerId,
        mode: 'sandbox',
        url: fetched.finalUrl,
        title: fetched.title,
        viewport,
        width: preset.width,
        height: preset.height,
        canGoBack: false,
        canGoForward: false,
        consoleErrors: [],
        consoleErrorCount: 0,
        blockedRequests: 0,
        revision: 1,
        fallbackReason: reason,
        createdAt: now,
        updatedAt: now,
        lastActiveAt: Date.now(),
        sandbox: fetched.sandbox,
        history: [fetched.finalUrl],
        historyIndex: 0,
        queue: Promise.resolve(),
      };
      return this.commitSession(session);
    }

    const context = await browser.newContext({
      viewport: { width: preset.width, height: preset.height },
      isMobile: preset.isMobile,
      hasTouch: preset.hasTouch,
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
    });

    const session: ManagedSession = {
      id,
      ownerId,
      mode: 'headless',
      url: target.url,
      title: target.url,
      viewport,
      width: preset.width,
      height: preset.height,
      canGoBack: false,
      canGoForward: false,
      consoleErrors: [],
      consoleErrorCount: 0,
      blockedRequests: 0,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: Date.now(),
      context,
      history: [target.url],
      historyIndex: 0,
      queue: Promise.resolve(),
    };

    try {
      await context.route('**/*', async (route) => {
        const req = route.request();
        const reqUrl = req.url();
        const isNav = req.isNavigationRequest();
        if (!isAllowedBrowserRequest(reqUrl, isNav, policy)) {
          if (isNav) session.lastBlockedNavigationUrl = reqUrl;
          this.pushConsole(session, {
            level: 'blocked',
            text: `Blocked non-loopback or forbidden request: ${reqUrl}`,
            at: new Date().toISOString(),
          });
          await route.abort('blockedbyclient');
          return;
        }
        // Inspect HTTP(S) responses with maxRedirects: 0 so server-side 30x redirects cannot
        // escape the loopback allowlist inside Chromium's network stack.
        if (/^https?:/i.test(reqUrl)) {
          try {
            const response = await route.fetch({ maxRedirects: 0 });
            const status = response.status();
            const headers = response.headers();
            if (status >= 300 && status < 400 && headers.location) {
              let resolvedNext = headers.location;
              try {
                resolvedNext = new URL(headers.location, reqUrl).toString();
              } catch {
                /* let validator reject malformed redirect */
              }
              if (!isAllowedBrowserRequest(resolvedNext, isNav, policy)) {
                if (isNav) session.lastBlockedNavigationUrl = resolvedNext;
                this.pushConsole(session, {
                  level: 'blocked',
                  text: `Blocked redirect to forbidden target: ${resolvedNext}`,
                  at: new Date().toISOString(),
                });
                await route.abort('blockedbyclient');
                return;
              }
            }
            const body = await response.body();
            await route.fulfill({ status, headers, body });
            return;
          } catch {
            await route.abort('failed');
            return;
          }
        }
        await route.continue();
      });

      const page = await context.newPage();
      session.page = page;
      page.on('console', (msg: unknown) => {
        const c = msg as { type?: () => string; text?: () => string };
        const level = c.type?.();
        if (level === 'error' || level === 'warning') {
          this.pushConsole(session, {
            level,
            text: (c.text?.() ?? '').slice(0, 500),
            at: new Date().toISOString(),
          });
        }
      });
      page.on('pageerror', (err: unknown) => {
        const text = err instanceof Error ? err.message : String(err);
        this.pushConsole(session, {
          level: 'error',
          text: text.slice(0, 500),
          at: new Date().toISOString(),
        });
      });

      session.lastBlockedNavigationUrl = undefined;
      try {
        await page.goto(target.url, {
          waitUntil: 'domcontentloaded',
          timeout: previewLimits.navigationTimeoutMs,
        });
      } catch (error) {
        if (session.lastBlockedNavigationUrl) {
          throw new PierError(
            'preview_target_forbidden',
            `目标地址触发了禁止的重定向：${session.lastBlockedNavigationUrl}`,
            403,
          );
        }
        const msg = error instanceof Error ? error.message : String(error);
        throw new PierError(
          'preview_unreachable',
          `无法打开本地页面 ${target.url}（${msg}）。请确认开发服务正在运行。`,
          502,
        );
      }

      await this.refreshHeadlessMetadata(session);
      session.history = [session.url];
      session.historyIndex = 0;
      return await this.commitSession(session);
    } catch (error) {
      await context.close().catch((closeErr) => {
        this.options.log?.('debug', 'Failed to close preview context during creation rollback', {
          sessionId: id,
          error: closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      });
      await this.closeBrowserIfIdle();
      throw error;
    }
  }

  private requireSession(id: string): ManagedSession {
    const session = this.sessions.get(id);
    if (!session) {
      throw new PierError('preview_session_not_found', `未找到预览会话：${id}`, 404);
    }
    return session;
  }

  async captureFrame(
    id: string,
    options: { imageType?: 'jpeg' | 'png' } = {},
  ): Promise<{ frame: PreviewFrameResponse; buffer?: Buffer }> {
    const session = this.requireSession(id);
    return this.enqueue(session, async () => {
      session.lastActiveAt = Date.now();
      session.updatedAt = new Date().toISOString();

      if (session.mode === 'sandbox' || !session.page) {
        return {
          frame: {
            sessionId: session.id,
            mode: 'sandbox',
            url: session.url,
            title: session.title,
            viewport: session.viewport,
            width: session.width,
            height: session.height,
            canGoBack: session.historyIndex > 0,
            canGoForward: session.historyIndex < session.history.length - 1,
            consoleErrorCount: session.consoleErrorCount,
            consoleErrors: [...session.consoleErrors],
            blockedRequests: session.blockedRequests,
            revision: session.revision,
            capturedAt: session.updatedAt,
            ...(session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}),
            sandbox: session.sandbox,
          },
        };
      }

      await this.refreshHeadlessMetadata(session);
      const imageType = options.imageType === 'png' ? 'png' : 'jpeg';
      const buffer = await session.page.screenshot({
        type: imageType,
        ...(imageType === 'jpeg' ? { quality: 82 } : {}),
      });
      const mimeType = imageType === 'png' ? 'image/png' : 'image/jpeg';
      return {
        buffer,
        frame: {
          sessionId: session.id,
          mode: 'headless',
          url: session.url,
          title: session.title,
          viewport: session.viewport,
          width: session.width,
          height: session.height,
          canGoBack: session.canGoBack,
          canGoForward: session.canGoForward,
          consoleErrorCount: session.consoleErrorCount,
          consoleErrors: [...session.consoleErrors],
          blockedRequests: session.blockedRequests,
          revision: session.revision,
          capturedAt: session.updatedAt,
          mimeType,
          imageDataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
        },
      };
    });
  }

  async interact(
    id: string,
    input: PreviewInteractInput,
    policy: PreviewSecurityPolicy,
  ): Promise<PreviewFrameResponse> {
    const session = this.requireSession(id);
    await this.enqueue(session, async () => {
      session.lastActiveAt = Date.now();
      session.revision += 1;
      session.updatedAt = new Date().toISOString();

      if (input.type === 'clear-console') {
        session.consoleErrors = [];
        session.consoleErrorCount = 0;
        session.blockedRequests = 0;
        return;
      }

      if (input.type === 'viewport') {
        const preset = previewViewportPresets[input.viewport];
        if (!preset) {
          throw new PierError('invalid_request', '不支持的视口模式。', 400);
        }
        session.viewport = input.viewport;
        session.width = preset.width;
        session.height = preset.height;
        if (session.mode === 'headless' && session.page) {
          await session.page.setViewportSize({ width: preset.width, height: preset.height });
        }
        return;
      }

      if (session.mode === 'sandbox' || !session.page) {
        if (input.type === 'navigate') {
          const target = resolvePreviewTargetInput(input, policy);
          const fetched = await fetchSandboxDocument(target.url, policy, session.fallbackReason);
          session.url = fetched.finalUrl;
          session.title = fetched.title;
          session.sandbox = fetched.sandbox;
          session.history = session.history.slice(0, session.historyIndex + 1);
          session.history.push(fetched.finalUrl);
          session.historyIndex = session.history.length - 1;
        } else if (input.type === 'reload') {
          const fetched = await fetchSandboxDocument(session.url, policy, session.fallbackReason);
          session.url = fetched.finalUrl;
          session.title = fetched.title;
          session.sandbox = fetched.sandbox;
        } else if (input.type === 'back' && session.historyIndex > 0) {
          session.historyIndex -= 1;
          const prevUrl = session.history[session.historyIndex];
          const fetched = await fetchSandboxDocument(prevUrl, policy, session.fallbackReason);
          session.url = fetched.finalUrl;
          session.title = fetched.title;
          session.sandbox = fetched.sandbox;
        } else if (input.type === 'forward' && session.historyIndex < session.history.length - 1) {
          session.historyIndex += 1;
          const nextUrl = session.history[session.historyIndex];
          const fetched = await fetchSandboxDocument(nextUrl, policy, session.fallbackReason);
          session.url = fetched.finalUrl;
          session.title = fetched.title;
          session.sandbox = fetched.sandbox;
        }
        session.canGoBack = session.historyIndex > 0;
        session.canGoForward = session.historyIndex < session.history.length - 1;
        return;
      }

      const page = session.page;
      switch (input.type) {
        case 'click': {
          if (
            !Number.isFinite(input.x) ||
            !Number.isFinite(input.y) ||
            input.x < 0 ||
            input.x > 1 ||
            input.y < 0 ||
            input.y > 1
          ) {
            throw new PierError('invalid_request', '点击坐标必须为 [0, 1] 归一化坐标。', 400);
          }
          const px = Math.round(input.x * session.width);
          const py = Math.round(input.y * session.height);
          const beforeUrl = page.url();
          await page.mouse.click(px, py, {
            button: input.button ?? 'left',
            clickCount: input.clickCount === 2 ? 2 : 1,
          });
          await new Promise((r) => setTimeout(r, 60));
          const afterUrl = page.url();
          if (afterUrl && afterUrl !== beforeUrl && afterUrl !== 'about:blank') {
            session.history = session.history.slice(0, session.historyIndex + 1);
            session.history.push(afterUrl);
            session.historyIndex = session.history.length - 1;
          }
          break;
        }
        case 'move': {
          if (
            !Number.isFinite(input.x) ||
            !Number.isFinite(input.y) ||
            input.x < 0 ||
            input.x > 1 ||
            input.y < 0 ||
            input.y > 1
          ) {
            throw new PierError('invalid_request', '指针坐标必须为 [0, 1] 归一化坐标。', 400);
          }
          await page.mouse.move(
            Math.round(input.x * session.width),
            Math.round(input.y * session.height),
          );
          break;
        }
        case 'wheel': {
          if (
            input.x !== undefined &&
            input.y !== undefined &&
            input.x >= 0 &&
            input.x <= 1 &&
            input.y >= 0 &&
            input.y <= 1
          ) {
            await page.mouse.move(
              Math.round(input.x * session.width),
              Math.round(input.y * session.height),
            );
          }
          const dx = Math.max(-2400, Math.min(2400, Number(input.deltaX) || 0));
          const dy = Math.max(-2400, Math.min(2400, Number(input.deltaY) || 0));
          await page.mouse.wheel(dx, dy);
          await new Promise((r) => setTimeout(r, 40));
          break;
        }
        case 'type': {
          if (typeof input.text !== 'string' || input.text.length > previewLimits.maxTypeChars) {
            throw new PierError('invalid_request', '输入文本长度超出限制。', 400);
          }
          await page.keyboard.insertText(input.text);
          await new Promise((r) => setTimeout(r, 40));
          break;
        }
        case 'key': {
          if (typeof input.key !== 'string' || !SAFE_KEY_PATTERN.test(input.key)) {
            throw new PierError('invalid_request', `不支持的按键事件：${String(input.key)}`, 400);
          }
          await page.keyboard.press(input.key);
          await new Promise((r) => setTimeout(r, 50));
          break;
        }
        case 'navigate': {
          const target = resolvePreviewTargetInput(input, policy);
          session.lastBlockedNavigationUrl = undefined;
          try {
            await page.goto(target.url, {
              waitUntil: 'domcontentloaded',
              timeout: previewLimits.navigationTimeoutMs,
            });
          } catch (error) {
            if (session.lastBlockedNavigationUrl) {
              throw new PierError(
                'preview_target_forbidden',
                `目标地址触发了禁止的重定向：${session.lastBlockedNavigationUrl}`,
                403,
              );
            }
            const msg = error instanceof Error ? error.message : String(error);
            throw new PierError('preview_unreachable', `无法导航至 ${target.url}（${msg}）。`, 502);
          }
          const nextUrl = page.url();
          session.history = session.history.slice(0, session.historyIndex + 1);
          session.history.push(nextUrl || target.url);
          session.historyIndex = session.history.length - 1;
          break;
        }
        case 'back': {
          if (session.historyIndex > 0) {
            await page.goBack({
              waitUntil: 'domcontentloaded',
              timeout: previewLimits.navigationTimeoutMs,
            });
            session.historyIndex -= 1;
          }
          break;
        }
        case 'forward': {
          if (session.historyIndex < session.history.length - 1) {
            await page.goForward({
              waitUntil: 'domcontentloaded',
              timeout: previewLimits.navigationTimeoutMs,
            });
            session.historyIndex += 1;
          }
          break;
        }
        case 'reload': {
          await page.reload({
            waitUntil: 'domcontentloaded',
            timeout: previewLimits.navigationTimeoutMs,
          });
          break;
        }
      }
      await this.refreshHeadlessMetadata(session);
    });

    const { frame } = await this.captureFrame(id);
    return frame;
  }

  async captureSnapshot(
    id: string,
    options: { fullPage?: boolean } = {},
  ): Promise<PreviewSnapshotResponse> {
    const session = this.requireSession(id);
    return this.enqueue(session, async () => {
      session.lastActiveAt = Date.now();
      const capturedAt = new Date().toISOString();
      session.updatedAt = capturedAt;

      if (session.mode === 'sandbox' || !session.page) {
        return {
          sessionId: session.id,
          mode: 'sandbox',
          url: session.url,
          title: session.title,
          viewport: session.viewport,
          width: session.width,
          height: session.height,
          mimeType: null,
          base64: null,
          dataUrl: null,
          consoleErrorCount: session.consoleErrorCount,
          consoleErrors: [...session.consoleErrors],
          capturedAt,
          contextSnippet: formatPreviewContextSnippet({
            title: session.title,
            url: session.url,
            width: session.width,
            height: session.height,
            viewport: session.viewport,
            consoleErrorCount: session.consoleErrorCount,
          }),
          ...(session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}),
        };
      }

      await this.refreshHeadlessMetadata(session);
      const buffer = await session.page.screenshot({
        type: 'png',
        fullPage: options.fullPage === true,
      });
      const base64 = buffer.toString('base64');
      return {
        sessionId: session.id,
        mode: 'headless',
        url: session.url,
        title: session.title,
        viewport: session.viewport,
        width: session.width,
        height: session.height,
        mimeType: 'image/png',
        base64,
        dataUrl: `data:image/png;base64,${base64}`,
        consoleErrorCount: session.consoleErrorCount,
        consoleErrors: [...session.consoleErrors],
        capturedAt,
        contextSnippet: formatPreviewContextSnippet({
          title: session.title,
          url: session.url,
          width: session.width,
          height: session.height,
          viewport: session.viewport,
          consoleErrorCount: session.consoleErrorCount,
        }),
      };
    });
  }

  async inspectElement(
    id: string,
    coords: { x: number; y: number },
  ): Promise<PreviewPickedElement> {
    const session = this.requireSession(id);
    if (
      !Number.isFinite(coords.x) ||
      !Number.isFinite(coords.y) ||
      coords.x < 0 ||
      coords.x > 1 ||
      coords.y < 0 ||
      coords.y > 1
    ) {
      throw new PierError('invalid_request', '元素坐标必须为 [0, 1] 归一化坐标。', 400);
    }
    return this.enqueue(session, async () => {
      session.lastActiveAt = Date.now();
      session.updatedAt = new Date().toISOString();
      if (session.mode === 'sandbox' || !session.page) {
        return {
          found: false,
          viewportWidth: session.width,
          viewportHeight: session.height,
          url: session.url,
          title: session.title,
          unsupportedReason: 'sandbox',
        };
      }
      await this.refreshHeadlessMetadata(session);
      const px = Math.max(0, Math.min(session.width - 1, Math.round(coords.x * session.width)));
      const py = Math.max(0, Math.min(session.height - 1, Math.round(coords.y * session.height)));

      const hit = await session.page.evaluate(
        ({ x, y, vw, vh }: { x: number; y: number; vw: number; vh: number }) => {
          const doc = globalThis.document;
          if (!doc) return null;
          let el = doc.elementFromPoint(x, y) as Element | null;
          let depth = 0;
          while (el && el.shadowRoot && depth < 6) {
            const inner = el.shadowRoot.elementFromPoint(x, y) as Element | null;
            if (!inner || inner === el) break;
            el = inner;
            depth++;
          }
          if (!el) return null;

          const cssEsc = (value: string): string => {
            if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
              return CSS.escape(value);
            }
            return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
          };

          const isUnique = (selector: string): boolean => {
            try {
              return doc.querySelectorAll(selector).length === 1;
            } catch {
              return false;
            }
          };

          const buildSelector = (target: Element): string => {
            const rawId = target.getAttribute('id')?.trim();
            if (rawId) {
              const idSel = '#' + cssEsc(rawId);
              if (isUnique(idSel)) return idSel;
            }
            const rawTestId = target.getAttribute('data-testid')?.trim();
            if (rawTestId) {
              const escaped = rawTestId.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
              const tidSel = `[data-testid="${escaped}"]`;
              if (isUnique(tidSel)) return tidSel;
            }
            const parts: string[] = [];
            let cur: Element | null = target;
            for (let level = 0; cur && level < 5; level++) {
              const tag = cur.tagName.toLowerCase();
              if (tag === 'html') break;
              const curId = cur.getAttribute('id')?.trim();
              if (curId) {
                const idPart = '#' + cssEsc(curId);
                parts.unshift(idPart);
                if (isUnique(parts.join(' > '))) return parts.join(' > ');
                break;
              }
              const classes = Array.from(cur.classList ?? [])
                .map((c) => c.trim())
                .filter((c) => c.length > 0 && c.length <= 40 && !/^\d/.test(c))
                .slice(0, 2);
              let part = tag + (classes.length ? '.' + classes.map(cssEsc).join('.') : '');
              const parentEl: Element | null = cur.parentElement;
              if (parentEl) {
                const siblings = Array.from(parentEl.children).filter(
                  (sib: Element) => sib.tagName === cur!.tagName,
                );
                if (siblings.length > 1) {
                  const idx = siblings.indexOf(cur) + 1;
                  if (idx > 0) part += `:nth-of-type(${idx})`;
                }
              }
              parts.unshift(part);
              const joined = parts.join(' > ');
              if (isUnique(joined)) return joined;
              if (tag === 'body') break;
              cur = parentEl;
            }
            return parts.join(' > ') || target.tagName.toLowerCase();
          };

          const rect = el.getBoundingClientRect();
          const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
          const left = clamp(rect.left, 0, vw);
          const top = clamp(rect.top, 0, vh);
          const right = clamp(rect.right, left, vw);
          const bottom = clamp(rect.bottom, top, vh);
          const w = Math.max(0, right - left);
          const h = Math.max(0, bottom - top);

          const htmlEl = el as HTMLElement & {
            value?: string;
            placeholder?: string;
            alt?: string;
          };
          const rawText =
            (typeof htmlEl.innerText === 'string' && htmlEl.innerText.trim()) ||
            (typeof el.textContent === 'string' && el.textContent.trim()) ||
            el.getAttribute('aria-label') ||
            htmlEl.placeholder ||
            htmlEl.alt ||
            (typeof htmlEl.value === 'string' ? htmlEl.value : '') ||
            '';
          const text = rawText.replace(/\s+/g, ' ').trim().slice(0, 160);
          const classes = Array.from(el.classList ?? [])
            .map((c) => c.trim())
            .filter(Boolean)
            .slice(0, 6);

          return {
            tag: el.tagName.toLowerCase(),
            id: el.getAttribute('id')?.trim() || undefined,
            classes,
            selector: buildSelector(el),
            text: text || undefined,
            role: el.getAttribute('role')?.trim() || undefined,
            ariaLabel: el.getAttribute('aria-label')?.trim() || undefined,
            href: el.getAttribute('href')?.trim() || undefined,
            name: el.getAttribute('name')?.trim() || undefined,
            testId: el.getAttribute('data-testid')?.trim() || undefined,
            rect: {
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              nx: vw > 0 ? left / vw : 0,
              ny: vh > 0 ? top / vh : 0,
              nw: vw > 0 ? w / vw : 0,
              nh: vh > 0 ? h / vh : 0,
            },
          };
        },
        { x: px, y: py, vw: session.width, vh: session.height },
      );

      if (!hit) {
        return {
          found: false,
          viewportWidth: session.width,
          viewportHeight: session.height,
          url: session.url,
          title: session.title,
        };
      }
      return {
        found: true,
        ...hit,
        viewportWidth: session.width,
        viewportHeight: session.height,
        url: session.url,
        title: session.title,
      };
    });
  }

  async closeSession(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    try {
      await session.page?.close().catch(() => {});
      await session.context?.close().catch(() => {});
    } finally {
      await this.closeBrowserIfIdle();
    }
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.gcTimer);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      await session.page?.close().catch(() => {});
      await session.context?.close().catch(() => {});
    }
    await this.closeBrowserNow();
  }
}
