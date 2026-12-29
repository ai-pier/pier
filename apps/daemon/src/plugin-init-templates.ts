export interface WorkspaceViewTemplateParams {
  pluginId: string;
  title: string;
  pierRange: string;
}

function renderPackageJson(pluginId: string, pierRange: string): string {
  const pkg = {
    name: `pier-plugin-${pluginId}`,
    version: '0.1.0',
    type: 'module',
    exports: './index.js',
    dependencies: {
      '@ai-pier/core': pierRange,
      '@ai-pier/react': pierRange,
      '@ai-pier/sdk': pierRange,
      react: '^19.0.0',
      'react-dom': '^19.0.0',
    },
    devDependencies: {
      '@types/react': '^19.0.0',
      '@types/react-dom': '^19.0.0',
      esbuild: '^0.27.0',
      typescript: '^5.8.0',
    },
    scripts: {
      typecheck: 'tsc --noEmit',
      build:
        'esbuild src/web.tsx --bundle --format=esm --platform=browser --jsx=automatic --minify --define:process.env.NODE_ENV=\'"production"\' --outfile=dist/web.js && esbuild src/style.css --bundle --minify --outfile=dist/style.css',
    },
  };
  return JSON.stringify(pkg, null, 2) + '\n';
}

function renderTsconfigJson(): string {
  const tsconfig = {
    compilerOptions: {
      target: 'ES2023',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      jsx: 'react-jsx',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: ['src/**/*.ts', 'src/**/*.tsx'],
  };
  return JSON.stringify(tsconfig, null, 2) + '\n';
}

function renderIndexJs(pluginId: string, title: string): string {
  return [
    '// PierPlugin v1 ESM entry (web.entryFile and web.cssFile must be absolute paths)',
    "import { fileURLToPath } from 'node:url';",
    '',
    'export default {',
    '  protocolVersion: 1,',
    `  id: ${JSON.stringify(pluginId)},`,
    `  name: ${JSON.stringify(title)},`,
    "  version: '0.1.0',",
    '  web: {',
    "    entryFile: fileURLToPath(new URL('./dist/web.js', import.meta.url)),",
    "    cssFile: fileURLToPath(new URL('./dist/style.css', import.meta.url)),",
    '  },',
    '};',
    '',
  ].join('\n');
}

function renderStyleCss(): string {
  return `/* Import shared HUD primitive styles first so standalone bundles are self-contained */
@import '@ai-pier/react/primitives.css';

.pier-custom-view-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 100%;
  min-width: 0;
  padding: 16px;
  box-sizing: border-box;
  overflow-x: hidden;
  color: var(--pier-hud-text);
  background: var(--pier-hud-surface);
  --pier-hud-radius-md: 14px;
}

/* Prevent flex shrink on 390px narrow mobile viewports */
.pier-custom-view-dock {
  flex-shrink: 0;
  min-width: 0;
}

.pier-custom-view-header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.pier-custom-view-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--pier-hud-text);
}

.pier-custom-view-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
  gap: 10px;
  min-width: 0;
}

.pier-custom-view-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--pier-hud-border);
  border-radius: var(--pier-hud-radius-md);
  background: var(--pier-hud-surface-elevated);
  color: var(--pier-hud-text);
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.pier-custom-view-card:hover {
  background: var(--pier-hud-hover-fill);
  border-color: var(--pier-hud-border-strong);
}

.pier-custom-view-card-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pier-custom-view-card-meta {
  font-size: 12px;
  color: var(--pier-hud-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pier-custom-view-empty {
  padding: 20px 16px;
  border: 1px dashed var(--pier-hud-border);
  border-radius: var(--pier-hud-radius-md);
  background: var(--pier-hud-subtle-fill);
  color: var(--pier-hud-muted);
  font-size: 13px;
}

@media (max-width: 640px) {
  .pier-custom-view-root {
    padding: 12px;
  }
}
`;
}

function renderWebTsx(pluginId: string, title: string): string {
  return `import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PierWebPluginHost, PierWorkspaceViewContext } from '@ai-pier/core/plugin';
import {
  classifyWorkPhase,
  isPluginStateConflictError,
  readPluginStateConflict,
  type SessionDailyActivityResponse,
} from '@ai-pier/sdk';
import {
  PierLeadQuickDock,
  PierQuotaPanel,
  PierSessionOverlay,
  usePierLeadRoster,
  usePierQuotaOverview,
} from '@ai-pier/react';

type ViewPrefs = {
  dockCollapsed?: boolean;
};

const PLUGIN_ID = ${JSON.stringify(pluginId)};
const VIEW_TITLE = ${JSON.stringify(title)};

function CustomWorkspaceView({ ctx }: { ctx: PierWorkspaceViewContext }) {
  const [client] = useState(() => {
    if (!ctx.createSdkClient) {
      throw new Error('Pier host context does not provide createSdkClient().');
    }
    return ctx.createSdkClient();
  });
  const [activeId, setActiveId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const revisionRef = useRef<number>(0);
  const [daily, setDaily] = useState<SessionDailyActivityResponse | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // Load persisted per-principal plugin state and revision for OCC writes.
  useEffect(() => {
    let alive = true;
    void client
      .readPluginState<ViewPrefs>(PLUGIN_ID)
      .then((res) => {
        if (!alive) return;
        revisionRef.current = res.revision ?? 0;
        if (res.state?.dockCollapsed !== undefined) {
          setCollapsed(Boolean(res.state.dockCollapsed));
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [client]);

  // Optimistic concurrency write: retry once with merged state on 409 conflict.
  const savePrefs = useCallback(
    async (patch: Partial<ViewPrefs>) => {
      const next: ViewPrefs = { dockCollapsed: collapsed, ...patch };
      try {
        const saved = await client.writePluginState<ViewPrefs>(PLUGIN_ID, next, {
          expectedRevision: revisionRef.current,
        });
        revisionRef.current = saved.revision ?? revisionRef.current + 1;
      } catch (error) {
        if (!isPluginStateConflictError(error)) return;
        const conflict = readPluginStateConflict<ViewPrefs>(error);
        if (!conflict) return;
        const merged: ViewPrefs = { ...(conflict.currentState ?? {}), ...patch };
        const retried = await client.writePluginState<ViewPrefs>(PLUGIN_ID, merged, {
          expectedRevision: conflict.currentRevision,
        });
        revisionRef.current = retried.revision ?? conflict.currentRevision + 1;
      }
    },
    [client, collapsed],
  );

  const handleCollapsedChange = (next: boolean) => {
    setCollapsed(next);
    void savePrefs({ dockCollapsed: next });
  };

  useEffect(() => {
    if (!visible) return;
    const ac = new AbortController();
    void client
      .readSessionDailyActivity({
        days: 14,
        tzOffsetMinutes: -new Date().getTimezoneOffset(),
        signal: ac.signal,
      })
      .then((res) => setDaily(res))
      .catch(() => undefined);
    return () => ac.abort();
  }, [client, visible]);

  const quota = usePierQuotaOverview({ client, locale: ctx.locale, enabled: visible });
  const roster = usePierLeadRoster({
    client,
    onEvent: ctx.onEvent,
    quota: quota.controller,
    enabled: visible,
  });

  const openSession = useCallback(
    (id: string) => {
      setActiveId(id);
      void roster.markRead(id);
    },
    [roster],
  );

  const isEn = ctx.locale === 'en';

  return (
    <div data-pier-hud="" data-pier-theme={ctx.theme} className="pier-custom-view-root">
      <div className="pier-custom-view-header">
        <h2 className="pier-custom-view-title">{VIEW_TITLE}</h2>
        {daily ? (
          <div className="pier-hud-capability-hint">
            {isEn
              ? \`\${daily.totalCompletedTurns} turns across \${daily.activeDays} active days (\${daily.days}d)\`
              : \`近 \${daily.days} 天累计完成 \${daily.totalCompletedTurns} 轮（活跃 \${daily.activeDays} 天）\`}
          </div>
        ) : null}
      </div>

      <div className="pier-custom-view-dock">
        <PierLeadQuickDock
          entries={roster.entries}
          counts={roster.counts}
          topologyHasProvider={roster.topologyHasProvider}
          topologyEmptyReason={roster.topologyEmptyReason}
          selectedSessionId={activeId ?? undefined}
          collapsible
          collapsed={collapsed}
          onCollapsedChange={handleCollapsedChange}
          onSelectSession={openSession}
          onMarkRead={(id) => roster.markRead(id)}
          onMarkAllRead={(ids) => roster.markAllRead(ids)}
          locale={ctx.locale}
          theme={ctx.theme}
        />
      </div>

      {roster.entries.length === 0 ? (
        <div className="pier-custom-view-empty">
          {isEn
            ? 'No active sessions yet. Start or select a session from the sidebar to see live status cards here.'
            : '当前暂无会话。在侧栏新建或打开一个会话后，这里会自动展示实时状态卡片。'}
        </div>
      ) : (
        <div className="pier-custom-view-cards">
          {roster.entries.map((entry) => {
            const phase = classifyWorkPhase(
              entry.session.activity.activeTool,
              entry.session.activity.focus?.text,
            );
            return (
              <button
                key={entry.id}
                type="button"
                className="pier-custom-view-card"
                onClick={() => openSession(entry.id)}
              >
                <span className="pier-custom-view-card-title">
                  {entry.session.customTitle || entry.session.title}
                </span>
                <span className="pier-custom-view-card-meta">
                  {entry.status} · {phase}
                  {entry.topology?.groupTitle ? \` · \${entry.topology.groupTitle}\` : ''}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <PierQuotaPanel
        snapshot={quota}
        sessions={roster.entries}
        onSelectSession={openSession}
        onRefresh={() => quota.refresh()}
        locale={ctx.locale}
        theme={ctx.theme}
        renderEmpty={(reason) => (
          <div className="pier-hud-capability-hint">
            {reason === 'no_provider'
              ? isEn
                ? 'Basic mode: enable a quota extension to show live remaining shares and reset timers.'
                : '基础模式：启用额度扩展后可展示各通道剩余额度与重置倒计时。'
              : isEn
                ? 'No quota snapshots available yet.'
                : '当前暂无可展示的额度快照。'}
          </div>
        )}
      />

      {/* Keep PierSessionOverlay mounted at a stable top level to preserve drafts and Escape stack. */}
      <PierSessionOverlay
        open={activeId !== null}
        sessionId={activeId ?? ''}
        client={client}
        pushOverlayLayer={ctx.pushOverlayLayer}
        theme={ctx.theme}
        locale={ctx.locale}
        onClose={() => setActiveId(null)}
      />
    </div>
  );
}

export function register(host: PierWebPluginHost) {
  return host.registerWorkspaceView({
    id: PLUGIN_ID,
    title: { zh: VIEW_TITLE, en: VIEW_TITLE },
    placement: 'primary',
    mount(container, ctx) {
      const root = createRoot(container);
      root.render(<CustomWorkspaceView ctx={ctx} />);
      return {
        update(nextCtx) {
          root.render(<CustomWorkspaceView ctx={nextCtx} />);
        },
        dispose() {
          root.unmount();
        },
      };
    },
  });
}
`;
}

function renderGitignore(): string {
  return ['node_modules/', 'dist/', '*.tsbuildinfo', ''].join('\n');
}

export function buildWorkspaceViewFiles(
  params: WorkspaceViewTemplateParams,
): ReadonlyArray<readonly [string, string]> {
  return [
    ['package.json', renderPackageJson(params.pluginId, params.pierRange)],
    ['tsconfig.json', renderTsconfigJson()],
    ['index.js', renderIndexJs(params.pluginId, params.title)],
    ['src/web.tsx', renderWebTsx(params.pluginId, params.title)],
    ['src/style.css', renderStyleCss()],
    ['.gitignore', renderGitignore()],
  ];
}
