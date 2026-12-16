import { createRoot } from 'react-dom/client';
import type {
  PierSidePaneContext,
  PierSidePaneVisibilityContext,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import type { GitStatusResult } from '../model.ts';
import { GitPane } from './GitPane.tsx';

const REPO_TRUE_TTL_MS = 60_000;
const REPO_FALSE_TTL_MS = 30_000;
const REPO_ERROR_TTL_MS = 10_000;
const REPO_STALE_GRACE_MS = 120_000;
const MAX_REPO_CACHE_ENTRIES = 200;
const PROBE_DEBOUNCE_MS = 25;

interface RepoProbeCacheEntry {
  isGitRepo: boolean;
  staleAt: number;
  expiresAt: number;
}

function detectInitialLocale(): 'zh' | 'en' {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement.lang || '';
    if (/^en\b/i.test(lang)) return 'en';
    if (/^zh\b/i.test(lang)) return 'zh';
  }
  return 'zh';
}

function repoProbeKey(deviceId?: string, cwd?: string): string {
  const normalizedCwd = cwd?.trim();
  if (!normalizedCwd) return '';
  return `${deviceId?.trim() || 'local'}\0${normalizedCwd}`;
}

export function register(host: PierWebPluginHost) {
  const initialLocale = detectInitialLocale();
  const isEn = initialLocale === 'en';
  const repoCache = new Map<string, RepoProbeCacheEntry>();
  const inFlight = new Map<string, Promise<boolean>>();
  const activeControllers = new Set<AbortController>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let pluginDisposed = false;

  const notifyTabs = () => {
    if (pluginDisposed) return;
    if (typeof host.invalidateSidePaneTabs === 'function') {
      host.invalidateSidePaneTabs();
    } else {
      host.invalidate();
    }
  };

  const writeCache = (key: string, isGitRepo: boolean, ttlMs: number) => {
    if (!key) return;
    const now = Date.now();
    if (repoCache.has(key)) {
      repoCache.delete(key);
    } else if (repoCache.size >= MAX_REPO_CACHE_ENTRIES) {
      const oldestKey = repoCache.keys().next().value;
      if (oldestKey !== undefined) repoCache.delete(oldestKey);
    }
    repoCache.set(key, {
      isGitRepo,
      staleAt: now + ttlMs,
      expiresAt: now + ttlMs + (isGitRepo ? REPO_STALE_GRACE_MS : 0),
    });
  };

  const readVisibleFromCache = (deviceId?: string, cwd?: string): boolean => {
    const key = repoProbeKey(deviceId, cwd);
    if (!key) return false;
    const cached = repoCache.get(key);
    if (!cached) return false;
    if (Date.now() > cached.expiresAt) {
      repoCache.delete(key);
      return false;
    }
    return cached.isGitRepo;
  };

  const isSessionOffline = (sessionId?: string): boolean => {
    if (!sessionId) return false;
    const session = host.getState().sessions.find((item) => item.id === sessionId);
    return session?.device?.online === false;
  };

  const probeGitRepo = (
    ctx: Pick<PierSidePaneVisibilityContext, 'sessionId' | 'deviceId' | 'cwd'>,
    onChange: () => void,
  ): (() => void) | void => {
    const sessionId = ctx.sessionId?.trim();
    const key = repoProbeKey(ctx.deviceId, ctx.cwd);
    if (!sessionId || !key || isSessionOffline(sessionId)) return;

    const cached = repoCache.get(key);
    if (cached && Date.now() < cached.staleAt) {
      return;
    }

    let cancelled = false;
    const runProbe = () => {
      if (cancelled || pluginDisposed || isSessionOffline(sessionId)) return;
      if (inFlight.has(key)) return;
      const controller = new AbortController();
      activeControllers.add(controller);
      const qs = new URLSearchParams({ sessionId });
      const req = host
        .request<GitStatusResult>(`/api/plugins/git/status?${qs.toString()}`, {
          signal: controller.signal,
        })
        .then((result) => {
          const isRepo = Boolean(result?.isGitRepo);
          const prev = repoCache.get(key)?.isGitRepo;
          writeCache(key, isRepo, isRepo ? REPO_TRUE_TTL_MS : REPO_FALSE_TTL_MS);
          if (!pluginDisposed && prev !== isRepo) {
            onChange();
          }
          return isRepo;
        })
        .catch(() => {
          if (!controller.signal.aborted && !pluginDisposed) {
            const prev = repoCache.get(key)?.isGitRepo;
            writeCache(key, false, REPO_ERROR_TTL_MS);
            if (prev === true) {
              onChange();
            }
          }
          return false;
        })
        .finally(() => {
          activeControllers.delete(controller);
          if (inFlight.get(key) === req) {
            inFlight.delete(key);
          }
        });
      inFlight.set(key, req);
    };

    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      runProbe();
    }, PROBE_DEBOUNCE_MS);
    pendingTimers.add(timer);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      pendingTimers.delete(timer);
    };
  };

  const recordPaneStatus = (
    deviceId: string | undefined,
    cwd: string | undefined,
    isRepo: boolean,
  ) => {
    const key = repoProbeKey(deviceId, cwd);
    if (!key) return;
    const prev = repoCache.get(key)?.isGitRepo;
    writeCache(key, isRepo, isRepo ? REPO_TRUE_TTL_MS : REPO_FALSE_TTL_MS);
    if (!pluginDisposed && prev !== isRepo) {
      notifyTabs();
    }
  };

  const offCommand = host.registerCommand({
    id: 'open-git-review',
    title: isEn ? 'Open Git Diff Review' : '打开 Git Diff 评审面板',
    subtitle: isEn
      ? 'Inspect branch status, unified diffs, line comments, and local commits'
      : '查看分支状态、Unified Diff、行级评审批注与本地提交',
    shortcut: 'Alt+Shift+G',
    group: 'Git',
    when: () => {
      const state = host.getState();
      if (!state.selectedSessionId) return false;
      const session = state.sessions.find((item) => item.id === state.selectedSessionId);
      return readVisibleFromCache(session?.device?.id, session?.cwd);
    },
    run: () => {
      host.openSidePaneTab('git');
    },
  });

  const offTab = host.registerSidePaneTab({
    id: 'git',
    title: 'Git',
    icon: 'code',
    order: 25,
    keepMounted: true,
    isVisible(ctx) {
      if (!ctx.sessionId || !ctx.cwd?.trim()) return false;
      return readVisibleFromCache(ctx.deviceId, ctx.cwd);
    },
    watchVisibility(ctx, notify) {
      return probeGitRepo(ctx, notify);
    },
    mount(container, initialCtx) {
      const root = createRoot(container, {
        onUncaughtError: () => console.error('Pier git plugin render failed'),
      });
      const render = (nextCtx: PierSidePaneContext) => {
        root.render(
          <GitPane
            ctx={nextCtx}
            onRepoStatus={(info) => recordPaneStatus(info.deviceId, info.cwd, info.isGitRepo)}
          />,
        );
      };
      render(initialCtx);
      return {
        update(nextCtx) {
          render(nextCtx);
        },
        dispose() {
          queueMicrotask(() => root.unmount());
        },
      };
    },
  });

  return () => {
    pluginDisposed = true;
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const controller of activeControllers) controller.abort();
    activeControllers.clear();
    inFlight.clear();
    repoCache.clear();
    offTab();
    offCommand();
  };
}
