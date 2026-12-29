import { useEffect, useMemo, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BootSkeleton } from './BootSkeleton.tsx';
import { demoScenarioOptions, type DemoScenarioId } from './demo-scenarios.ts';
import type { DocsOverlayManifest } from './docs-site/docs-overlay-sanitize.ts';
import { appBase } from './environment.ts';
import { createExampleSource } from './examples-source.ts';
import { useLocale } from './i18n.tsx';
import { useTheme } from './orchestration.ts';
import { useVisualViewport } from './useVisualViewport.ts';
import { Workspace } from './Workspace.tsx';

function hasDemoExtensionsMeta(): boolean {
  if (typeof document === 'undefined') return false;
  return (
    document.querySelector<HTMLMetaElement>('meta[name="pier-demo-extensions"]')?.content === '1'
  );
}

export function DemoWorkspaceEntry() {
  useVisualViewport();
  const { locale } = useLocale();
  const { theme, toggle: toggleTheme } = useTheme();
  const [overlayReady, setOverlayReady] = useState(() => !hasDemoExtensionsMeta());
  const [demoOverlay, setDemoOverlay] = useState<DocsOverlayManifest | null>(null);

  useEffect(() => {
    if (!hasDemoExtensionsMeta()) return;
    let cancelled = false;
    void (async () => {
      try {
        const [{ sanitizeDocsOverlay }, res] = await Promise.all([
          import('./docs-site/docs-overlay-sanitize.ts'),
          fetch(`${appBase()}docs-overlay.json`),
        ]);
        if (cancelled) return;
        if (res.ok) {
          setDemoOverlay(sanitizeDocsOverlay(await res.json()));
        } else {
          console.warn(`[ai-pier] Optional demo overlay fetch failed (${res.status})`);
        }
      } catch (error) {
        if (!cancelled) console.warn('[ai-pier] Failed to load optional demo overlay:', error);
      } finally {
        if (!cancelled) setOverlayReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const [scenario] = useState<DemoScenarioId>(() => {
    const params = new URLSearchParams(location.search);
    const id = params.get('scenario') ?? params.get('view');
    return demoScenarioOptions.find((item) => item.id === id)?.id ?? 'context';
  });

  const demo = useMemo(
    () => (overlayReady ? createExampleSource(scenario, locale, demoOverlay) : null),
    [overlayReady, scenario, locale, demoOverlay],
  );
  const queries = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1500 } } }),
    [demo],
  );

  useEffect(() => demo?.close, [demo]);

  if (!demo) return <BootSkeleton />;

  return (
    <QueryClientProvider key={`${scenario}:${locale}`} client={queries}>
      <Workspace
        api={demo.client}
        onGranted={() => {}}
        theme={theme}
        onToggleTheme={toggleTheme}
        demo={demo}
      />
    </QueryClientProvider>
  );
}
