import { useCallback, useEffect, useMemo, useState } from 'react';
import { appBase } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { useLocale, type UiLocale } from '../i18n.tsx';
import { useTheme } from '../orchestration.ts';
import { ArchitectureInteractive } from './ArchitectureInteractive.tsx';
import type { ArchViewId } from './arch-types.ts';
import type { LandingPerspective } from './build-ade-data.ts';
import {
  docBySlug,
  docCatalog,
  mdFilenameToSlug,
  mergeDocCatalog,
  mergeDocGroups,
  mergeQuickStartTabs,
  resolveDocSlugAlias,
  sanitizeDocsOverlay,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
} from './catalog.ts';
import { DocsHeader } from './DocsHeader.tsx';
import {
  formatDocMismatchMessage,
  formatOverlaySyncError,
  hasDocsOverlayMeta,
  isHiddenDocHash,
  parseHashRoute,
  readDocsVersionMeta,
  readImagesBaseMeta,
  replaceUrlForHiddenDoc,
  withDocsVersionQuery,
  type RouteState,
} from './docs-route-utils.ts';
import { DocsLanding } from './DocsLanding.tsx';
import { readPerspectiveFromUrl } from './HeroPerspectiveSwitcher.tsx';
import { extractToc, MarkdownView } from './MarkdownView.tsx';
import { DocsArchCallout } from './ZeroIntrusionSection.tsx';

type DocsBundle = Record<DocSlug, Record<UiLocale, string>>;

export function DocsApp({ initialOverlay }: { initialOverlay?: DocsOverlayManifest | null } = {}) {
  const { locale, isEn, setLocale } = useLocale();
  const { theme, toggle: toggleTheme } = useTheme();
  const overlayEnabled = useMemo(() => hasDocsOverlayMeta(), []);
  const metaImagesBaseUrl = useMemo(() => readImagesBaseMeta(), []);
  const docsVersion = useMemo(() => readDocsVersionMeta(), []);
  const [overlay, setOverlay] = useState<DocsOverlayManifest | null>(() =>
    initialOverlay ? sanitizeDocsOverlay(initialOverlay) : null,
  );
  const [overlayStatus, setOverlayStatus] = useState<'none' | 'loading' | 'ready' | 'error'>(
    overlayEnabled ? 'loading' : 'none',
  );
  const [overlayError, setOverlayError] = useState('');
  const effectiveOverlay = useMemo<DocsOverlayManifest | null>(() => {
    if (overlay) {
      return overlay.imagesBaseUrl || !metaImagesBaseUrl
        ? overlay
        : { ...overlay, imagesBaseUrl: metaImagesBaseUrl };
    }
    return metaImagesBaseUrl ? { imagesBaseUrl: metaImagesBaseUrl } : null;
  }, [overlay, metaImagesBaseUrl]);
  const imagesBasePending = overlayStatus === 'loading' && !metaImagesBaseUrl;
  const [route, setRoute] = useState<RouteState>(() => parseHashRoute(docBySlug, overlayEnabled));
  const [perspective, setPerspective] = useState<LandingPerspective>(() =>
    readPerspectiveFromUrl(),
  );
  const [bundle, setBundle] = useState<DocsBundle | null>(null);
  const [bundleError, setBundleError] = useState('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const base = appBase();
  const demoHref = (view?: 'console' | 'mesh') => {
    const params = new URLSearchParams({ lang: locale });
    if (view) params.set('view', view);
    return `${base}demo/?${params.toString()}`;
  };

  useEffect(() => {
    if (!overlayEnabled) return;
    let alive = true;
    fetch(withDocsVersionQuery(`${base}docs-overlay.json`, docsVersion))
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<unknown>;
      })
      .then((data) => {
        if (!alive) return;
        const parsed = sanitizeDocsOverlay(data);
        if (parsed?.extraDocs) {
          for (const doc of parsed.extraDocs) {
            const zhFile = `${doc.slug}.md`;
            const enFile = `${doc.slug}.en.md`;
            if (!Object.hasOwn(mdFilenameToSlug, zhFile)) mdFilenameToSlug[zhFile] = doc.slug;
            if (!Object.hasOwn(mdFilenameToSlug, enFile)) mdFilenameToSlug[enFile] = doc.slug;
          }
        }
        setOverlay(parsed);
        setOverlayError('');
        setOverlayStatus('ready');
      })
      .catch((err) => {
        if (!alive) return;
        setOverlayError(err instanceof Error ? err.message : String(err));
        setOverlayStatus('error');
      });
    return () => {
      alive = false;
    };
  }, [overlayEnabled, base, docsVersion]);

  const mergedGroups = useMemo(() => mergeDocGroups(overlay), [overlay]);
  const mergedCatalog = useMemo(() => mergeDocCatalog(overlay), [overlay]);
  const mergedDocBySlug = useMemo(
    () => new Map<DocSlug, DocNavItem>(mergedCatalog.map((item) => [item.slug, item])),
    [mergedCatalog],
  );
  const mergedQuickStartTabs = useMemo(() => mergeQuickStartTabs(overlay), [overlay]);
  const firstVisibleSlug = mergedCatalog[0]?.slug ?? 'quick-start';
  const quickStartNavSlug = mergedDocBySlug.has('quick-start') ? 'quick-start' : firstVisibleSlug;
  const docsCenterNavSlug = mergedDocBySlug.has('multi-device') ? 'multi-device' : firstVisibleSlug;
  const overlaySyncError = overlayEnabled
    ? formatOverlaySyncError({
        isEn,
        overlayStatus,
        overlayError,
        metaDocsVersion: docsVersion,
        overlayDocsVersion: overlay?.docsVersion,
      })
    : '';

  useEffect(() => {
    const syncRoute = () => {
      const nextRoute = parseHashRoute(
        mergedDocBySlug,
        overlayStatus === 'loading' || Boolean(overlaySyncError),
        overlay?.hiddenDocSlugs,
      );
      setRoute(nextRoute);
      if (
        overlayStatus !== 'loading' &&
        !overlaySyncError &&
        nextRoute.page === 'docs' &&
        isHiddenDocHash(location.hash, overlay?.hiddenDocSlugs)
      ) {
        replaceUrlForHiddenDoc(base, locale, nextRoute.slug);
      }
      setPerspective(readPerspectiveFromUrl());
    };
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    return () => {
      window.removeEventListener('hashchange', syncRoute);
      window.removeEventListener('popstate', syncRoute);
    };
  }, [mergedDocBySlug, overlayStatus, overlaySyncError, overlay?.hiddenDocSlugs, base, locale]);

  useEffect(() => {
    if (overlayStatus === 'loading' || overlaySyncError) return;
    if (route.page === 'docs') {
      const resolved = resolveDocSlugAlias(route.slug, mergedDocBySlug);
      if (resolved !== route.slug && mergedDocBySlug.has(resolved)) {
        setRoute((prev) => ({ ...prev, slug: resolved }));
      } else if (!mergedDocBySlug.has(route.slug)) {
        const nextRoute = parseHashRoute(mergedDocBySlug, false, overlay?.hiddenDocSlugs);
        setRoute(nextRoute);
        if (nextRoute.page === 'docs') {
          replaceUrlForHiddenDoc(base, locale, nextRoute.slug);
        }
      }
    }
  }, [
    overlayStatus,
    overlaySyncError,
    route.page,
    route.slug,
    mergedDocBySlug,
    overlay?.hiddenDocSlugs,
    base,
    locale,
  ]);

  useEffect(() => {
    if (route.page === 'architecture') {
      document.title = isEn ? 'Interactive Architecture — AI Pier' : '交互式架构总览 — AI Pier';
      return;
    }
    document.title =
      route.page === 'docs'
        ? `${mergedDocBySlug.get(route.slug)?.title[locale] ?? 'Docs'} — AI Pier`
        : isEn
          ? 'AI Pier — Open Multi-Device Agent Substrate & Docs'
          : 'AI Pier — 开放的多设备 Agent 能力底座与文档站';
  }, [route, locale, isEn, mergedDocBySlug]);

  useEffect(() => {
    if (route.page !== 'docs' || bundle) return;
    let alive = true;
    fetch(withDocsVersionQuery(`${base}docs-bundle.json`, docsVersion))
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<DocsBundle>;
      })
      .then((data) => {
        if (alive) setBundle(data);
      })
      .catch((err) => {
        if (alive) setBundleError(String(err));
      });
    return () => {
      alive = false;
    };
  }, [route.page, bundle, base, docsVersion]);

  const navigateHome = useCallback(() => {
    setMobileNavOpen(false);
    history.pushState(null, '', `${base}?lang=${locale}`);
    setPerspective('use');
    setRoute({ page: 'home', slug: 'quick-start', archTab: 'layers' });
  }, [base, locale]);

  const navigateArchitecture = useCallback(
    (tab: ArchViewId = 'layers') => {
      setMobileNavOpen(false);
      const nextHash = tab === 'layers' ? '#architecture' : `#architecture/${tab}`;
      history.pushState(null, '', `${base}?lang=${locale}${nextHash}`);
      setRoute({ page: 'architecture', slug: 'architecture', archTab: tab });
    },
    [base, locale],
  );

  const navigateDoc = useCallback(
    (slug: DocSlug, anchor?: string) => {
      setMobileNavOpen(false);
      const resolvedSlug = resolveDocSlugAlias(slug, mergedDocBySlug);
      const missingVisible = overlayStatus !== 'loading' && !mergedDocBySlug.has(resolvedSlug);
      const targetSlug = missingVisible ? firstVisibleSlug : resolvedSlug;
      const hashSlug = missingVisible ? targetSlug : slug;
      const nextAnchor = missingVisible ? undefined : anchor;
      const nextHash = `#docs/${hashSlug}${nextAnchor ? `#${nextAnchor}` : ''}`;
      history.pushState(null, '', `${base}?lang=${locale}${nextHash}`);
      setRoute({ page: 'docs', slug: targetSlug, archTab: 'layers', anchor: nextAnchor });
    },
    [base, locale, mergedDocBySlug, overlayStatus, firstVisibleSlug],
  );

  const isPendingOverlayDoc =
    route.page === 'docs' && overlayStatus === 'loading' && !mergedDocBySlug.has(route.slug);
  const currentDoc = isPendingOverlayDoc
    ? undefined
    : (mergedDocBySlug.get(route.slug) ?? mergedCatalog[0] ?? docCatalog[0]);
  const currentDocIndex = currentDoc
    ? mergedCatalog.findIndex((item) => item.slug === currentDoc.slug)
    : -1;
  const prevDoc = currentDocIndex > 0 ? mergedCatalog[currentDocIndex - 1] : undefined;
  const nextDoc =
    currentDocIndex >= 0 && currentDocIndex < mergedCatalog.length - 1
      ? mergedCatalog[currentDocIndex + 1]
      : undefined;

  const hasBundleDoc = Boolean(bundle && currentDoc && Object.hasOwn(bundle, currentDoc.slug));
  const currentMarkdown =
    hasBundleDoc && currentDoc ? (bundle?.[currentDoc.slug]?.[locale] ?? '') : '';
  const hasEmptyContent = Boolean(bundle && currentDoc && hasBundleDoc && !currentMarkdown.trim());
  const docMismatchError = overlaySyncError
    ? overlaySyncError
    : bundle && currentDoc && (!hasBundleDoc || hasEmptyContent)
      ? formatDocMismatchMessage({
          slug: currentDoc.slug,
          isEn,
          overlayFailed: overlayStatus === 'error',
          overlayError,
          emptyContent: hasEmptyContent,
        })
      : '';
  const currentDocSourceDir = useMemo(() => {
    const githubPath = currentDoc?.githubPath?.[locale];
    if (!githubPath) return '';
    const lastSlash = githubPath.lastIndexOf('/');
    return lastSlash >= 0 ? githubPath.slice(0, lastSlash + 1) : '';
  }, [currentDoc, locale]);
  const toc = useMemo(
    () => (currentMarkdown ? extractToc(currentMarkdown) : []),
    [currentMarkdown],
  );

  useEffect(() => {
    if (route.page === 'docs' && route.anchor) {
      if (!currentMarkdown) return;
      const id = decodeURIComponent(route.anchor);
      requestAnimationFrame(() => {
        document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } else if (route.page !== 'architecture') {
      window.scrollTo({ top: 0 });
    }
  }, [route, currentMarkdown]);

  const sourceHref = currentDoc?.sourceUrl?.[locale]
    ? currentDoc.sourceUrl[locale]
    : currentDoc?.githubPath?.[locale]
      ? `https://github.com/ai-pier/pier/blob/main/${currentDoc.githubPath[locale]}`
      : undefined;
  const sourceLabel = currentDoc?.githubPath
    ? isEn
      ? 'View source on GitHub ↗'
      : '在 GitHub 查看原文 ↗'
    : isEn
      ? 'View source ↗'
      : '查看原文 ↗';

  return (
    <div className="site-shell">
      <DocsHeader
        base={base}
        locale={locale}
        isEn={isEn}
        theme={theme}
        route={route}
        overlay={overlay}
        quickStartNavSlug={quickStartNavSlug}
        docsCenterNavSlug={docsCenterNavSlug}
        demoHref={demoHref}
        onToggleMobileNav={() => setMobileNavOpen((v) => !v)}
        onNavigateHome={navigateHome}
        onNavigateDoc={navigateDoc}
        onNavigateArchitecture={navigateArchitecture}
        onSetLocale={setLocale}
        onToggleTheme={toggleTheme}
      />

      {route.page === 'home' ? (
        <DocsLanding
          locale={locale}
          isEn={isEn}
          base={base}
          perspective={perspective}
          onSelectPerspective={setPerspective}
          overlay={effectiveOverlay}
          imagesBasePending={imagesBasePending}
          mergedCatalog={mergedCatalog}
          mergedQuickStartTabs={mergedQuickStartTabs}
          demoHref={demoHref}
          onNavigateDoc={navigateDoc}
          onNavigateArchitecture={navigateArchitecture}
        />
      ) : route.page === 'architecture' ? (
        <ArchitectureInteractive
          locale={locale}
          activeView={route.archTab}
          overlay={effectiveOverlay}
          visibleDocBySlug={mergedDocBySlug}
          onSelectView={(tab) => navigateArchitecture(tab)}
          onNavigateHome={navigateHome}
          onNavigateDoc={navigateDoc}
        />
      ) : (
        <div className="docs-layout">
          <aside className={'docs-sidebar' + (mobileNavOpen ? ' is-open' : '')}>
            <div className="docs-sidebar-cta">
              <a href={demoHref()} className="btn btn-primary" style={{ width: '100%' }}>
                <Icon name="sparkles" size={13} />
                <span>{isEn ? 'Launch Interactive Demo ↗' : '打开在线交互 Demo ↗'}</span>
              </a>
              <button
                type="button"
                className="btn"
                style={{ width: '100%', marginTop: 8 }}
                data-testid="sidebar-arch-btn"
                onClick={() => navigateArchitecture('layers')}
              >
                <Icon name="layers" size={13} />
                <span>{isEn ? 'Interactive Architecture' : '交互式架构总览'}</span>
              </button>
            </div>
            {mergedGroups.map((group) => {
              const items = mergedCatalog.filter((item) => item.group === group.id);
              if (!items.length) return null;
              return (
                <div className="docs-nav-group" key={group.id}>
                  <div className="docs-nav-group-label">{group.label[locale]}</div>
                  {items.map((item) => (
                    <button
                      key={item.slug}
                      type="button"
                      className={
                        'docs-nav-item' + (item.slug === currentDoc?.slug ? ' is-active' : '')
                      }
                      aria-current={item.slug === currentDoc?.slug ? 'page' : undefined}
                      onClick={() => navigateDoc(item.slug)}
                    >
                      {item.title[locale]}
                    </button>
                  ))}
                </div>
              );
            })}
          </aside>

          <main className="docs-content">
            <div className="docs-content-bar">
              <button type="button" className="quiet-link-btn" onClick={navigateHome}>
                {isEn ? '← Back to Overview' : '← 返回首页概览'}
              </button>
              {sourceHref && (
                <a
                  className="quiet-link-btn"
                  href={sourceHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="docs-source-link"
                >
                  {sourceLabel}
                </a>
              )}
            </div>

            <DocsArchCallout
              slug={currentDoc?.slug}
              isEn={isEn}
              onOpenArchitecture={navigateArchitecture}
            />

            {bundleError || docMismatchError ? (
              <div role="alert" className="problem" data-testid="docs-asset-error">
                <p>
                  {bundleError
                    ? isEn
                      ? `Failed to load documentation: ${bundleError}`
                      : `文档加载失败：${bundleError}`
                    : docMismatchError}
                </p>
                <button
                  type="button"
                  className="btn"
                  data-testid="docs-reload-btn"
                  onClick={() => window.location.reload()}
                >
                  {isEn ? 'Reload page' : '刷新页面'}
                </button>
              </div>
            ) : !bundle || !currentDoc || imagesBasePending ? (
              <p className="docs-loading">{isEn ? 'Loading documentation…' : '正在加载文档…'}</p>
            ) : (
              <MarkdownView
                markdown={currentMarkdown}
                locale={locale}
                theme={theme}
                base={base}
                sourceDir={currentDocSourceDir}
                overlay={effectiveOverlay}
                visibleDocBySlug={mergedDocBySlug}
                onNavigateDoc={navigateDoc}
              />
            )}

            <nav className="docs-pager" aria-label={isEn ? 'Page navigation' : '文档翻页'}>
              {prevDoc ? (
                <button
                  type="button"
                  className="docs-pager-btn"
                  onClick={() => navigateDoc(prevDoc.slug)}
                >
                  <small>{isEn ? '← Previous' : '← 上一篇'}</small>
                  <strong>{prevDoc.title[locale]}</strong>
                </button>
              ) : (
                <span />
              )}
              {nextDoc && (
                <button
                  type="button"
                  className="docs-pager-btn is-next"
                  onClick={() => navigateDoc(nextDoc.slug)}
                >
                  <small>{isEn ? 'Next →' : '下一篇 →'}</small>
                  <strong>{nextDoc.title[locale]}</strong>
                </button>
              )}
            </nav>
          </main>

          <aside className="docs-toc" aria-label={isEn ? 'On this page' : '本页目录'}>
            {toc.length > 0 && (
              <>
                <div className="docs-toc-title">{isEn ? 'On this page' : '本页目录'}</div>
                <ul>
                  {toc.map((heading) => (
                    <li key={heading.id} className={heading.level === 3 ? 'is-sub' : undefined}>
                      <a
                        href={`#docs/${currentDoc?.slug ?? route.slug}#${heading.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          document
                            .getElementById(heading.id)
                            ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }}
                      >
                        {heading.text}
                      </a>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
