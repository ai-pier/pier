import { useCallback, useEffect, useMemo, useState } from 'react';
import { BrandMark } from '../AgentLogo.tsx';
import { appBase } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { useLocale, type UiLocale } from '../i18n.tsx';
import { useTheme } from '../orchestration.ts';
import { ArchitectureInteractive, isArchViewId } from './ArchitectureInteractive.tsx';
import type { ArchViewId } from './arch-types.ts';
import {
  docBySlug,
  docCatalog,
  mdFilenameToSlug,
  mergeDocCatalog,
  mergeDocGroups,
  mergeQuickStartTabs,
  resolveDocSlugAlias,
  sanitizeDocsOverlay,
  sanitizeImagesBaseUrl,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
} from './catalog.ts';
import { DocsLanding } from './DocsLanding.tsx';
import { extractToc, MarkdownView } from './MarkdownView.tsx';
import { DocsArchCallout } from './ZeroIntrusionSection.tsx';

type DocsBundle = Record<DocSlug, Record<UiLocale, string>>;

interface RouteState {
  page: 'home' | 'docs' | 'architecture';
  slug: DocSlug;
  archTab: ArchViewId;
  anchor?: string;
}

function hasDocsOverlayMeta(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.querySelector<HTMLMetaElement>('meta[name="pier-docs-overlay"]')?.content === '1'
  );
}

function readImagesBaseMeta(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  return sanitizeImagesBaseUrl(
    document.querySelector<HTMLMetaElement>('meta[name="pier-images-base"]')?.content,
  );
}

function parseHashRoute(
  knownDocs: ReadonlyMap<DocSlug, DocNavItem> = docBySlug,
  allowPendingSlug = false,
): RouteState {
  const raw = location.hash.replace(/^#/, '');
  if (!raw || raw === 'home' || raw === '/') {
    return { page: 'home', slug: 'quick-start', archTab: 'layers' };
  }
  const archMatch = /^architecture(?:\/([a-z0-9-]+))?$/i.exec(raw);
  if (archMatch) {
    const candidate = archMatch[1]?.toLowerCase();
    return {
      page: 'architecture',
      slug: 'architecture',
      archTab: isArchViewId(candidate) ? candidate : 'layers',
    };
  }
  const match = /^docs\/([a-z0-9-]+)(?:#(.+))?$/i.exec(raw);
  if (match) {
    const rawSlug = match[1].toLowerCase() as DocSlug;
    const resolvedSlug = allowPendingSlug ? rawSlug : resolveDocSlugAlias(rawSlug, knownDocs);
    if (knownDocs.has(resolvedSlug) || allowPendingSlug) {
      return { page: 'docs', slug: resolvedSlug, archTab: 'layers', anchor: match[2] };
    }
  }
  return { page: 'home', slug: 'quick-start', archTab: 'layers' };
}

export function DocsApp({ initialOverlay }: { initialOverlay?: DocsOverlayManifest | null } = {}) {
  const { locale, isEn, setLocale } = useLocale();
  const { theme, toggle: toggleTheme } = useTheme();
  const overlayEnabled = useMemo(() => hasDocsOverlayMeta(), []);
  const metaImagesBaseUrl = useMemo(() => readImagesBaseMeta(), []);
  const [overlay, setOverlay] = useState<DocsOverlayManifest | null>(() =>
    initialOverlay ? sanitizeDocsOverlay(initialOverlay) : null,
  );
  const [overlayStatus, setOverlayStatus] = useState<'none' | 'loading' | 'ready' | 'error'>(
    overlayEnabled ? 'loading' : 'none',
  );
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
    fetch(`${base}docs-overlay.json`)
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
        setOverlayStatus('ready');
      })
      .catch(() => {
        if (alive) setOverlayStatus('error');
      });
    return () => {
      alive = false;
    };
  }, [overlayEnabled, base]);

  const mergedGroups = useMemo(() => mergeDocGroups(overlay), [overlay]);
  const mergedCatalog = useMemo(() => mergeDocCatalog(overlay), [overlay]);
  const mergedDocBySlug = useMemo(
    () => new Map<DocSlug, DocNavItem>(mergedCatalog.map((item) => [item.slug, item])),
    [mergedCatalog],
  );
  const mergedQuickStartTabs = useMemo(() => mergeQuickStartTabs(overlay), [overlay]);

  useEffect(() => {
    const syncRoute = () => setRoute(parseHashRoute(mergedDocBySlug, overlayStatus === 'loading'));
    window.addEventListener('hashchange', syncRoute);
    window.addEventListener('popstate', syncRoute);
    return () => {
      window.removeEventListener('hashchange', syncRoute);
      window.removeEventListener('popstate', syncRoute);
    };
  }, [mergedDocBySlug, overlayStatus]);

  useEffect(() => {
    if (overlayStatus === 'loading') return;
    if (route.page === 'docs') {
      const resolved = resolveDocSlugAlias(route.slug, mergedDocBySlug);
      if (resolved !== route.slug && mergedDocBySlug.has(resolved)) {
        setRoute((prev) => ({ ...prev, slug: resolved }));
      } else if (!mergedDocBySlug.has(route.slug)) {
        setRoute(parseHashRoute(mergedDocBySlug, false));
      }
    }
  }, [overlayStatus, route.page, route.slug, mergedDocBySlug]);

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
    fetch(`${base}docs-bundle.json`)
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
  }, [route.page, bundle, base]);

  const navigateHome = useCallback(() => {
    setMobileNavOpen(false);
    history.pushState(null, '', `${base}?lang=${locale}`);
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
      const nextHash = `#docs/${slug}${anchor ? `#${anchor}` : ''}`;
      history.pushState(null, '', `${base}?lang=${locale}${nextHash}`);
      setRoute({ page: 'docs', slug: resolvedSlug, archTab: 'layers', anchor });
    },
    [base, locale, mergedDocBySlug],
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

  const currentMarkdown = currentDoc ? (bundle?.[currentDoc.slug]?.[locale] ?? '') : '';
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

  const overlayBadge = overlay?.siteBadge?.[locale];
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
      <header className="site-header">
        <div className="site-header-inner">
          <div className="site-header-left">
            {route.page === 'docs' && (
              <button
                type="button"
                className="icon-button mobile-docs-toggle"
                aria-label={isEn ? 'Toggle documentation sidebar' : '切换文档目录'}
                onClick={() => setMobileNavOpen((v) => !v)}
              >
                <Icon name="list" size={16} />
              </button>
            )}
            <a
              href={`${base}?lang=${locale}`}
              className="site-brand"
              onClick={(e) => {
                e.preventDefault();
                navigateHome();
              }}
            >
              <BrandMark size={24} />
              <strong>AI Pier</strong>
              <span className="site-badge">MIT</span>
              {overlayBadge && (
                <span
                  className="site-badge-overlay"
                  data-testid="site-overlay-badge"
                  title={overlayBadge}
                >
                  {overlayBadge}
                </span>
              )}
            </a>

            <nav className="site-nav" aria-label={isEn ? 'Primary navigation' : '主导航'}>
              <a
                href={`${base}?lang=${locale}`}
                className={route.page === 'home' ? 'is-active' : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  navigateHome();
                }}
              >
                {isEn ? 'Overview' : '概览'}
              </a>
              <a
                href={`${base}?lang=${locale}#docs/quick-start`}
                className={
                  route.page === 'docs' && route.slug === 'quick-start' ? 'is-active' : undefined
                }
                onClick={(e) => {
                  e.preventDefault();
                  navigateDoc('quick-start');
                }}
              >
                {isEn ? 'Quick Start' : '快速开始'}
              </a>
              <a
                href={`${base}?lang=${locale}#architecture`}
                data-testid="nav-architecture"
                className={route.page === 'architecture' ? 'is-active' : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  navigateArchitecture(route.page === 'architecture' ? route.archTab : 'layers');
                }}
              >
                {isEn ? 'Architecture' : '架构总览'}
              </a>
              <a
                href={`${base}?lang=${locale}#docs/multi-device`}
                className={
                  route.page === 'docs' && route.slug !== 'quick-start' ? 'is-active' : undefined
                }
                onClick={(e) => {
                  e.preventDefault();
                  navigateDoc(route.page === 'docs' ? route.slug : 'multi-device');
                }}
              >
                {isEn ? 'Docs' : '文档中心'}
              </a>
              <a href={demoHref()} className="site-nav-demo" data-testid="nav-live-demo">
                <Icon name="sparkles" size={13} />
                <span>{isEn ? 'Live Demo' : '在线 Demo'}</span>
              </a>
              {overlay?.headerLinks?.map((link, idx) => (
                <a
                  key={`${idx}-${link.url[locale]}`}
                  href={link.url[locale]}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="site-nav-ext"
                  data-testid={`nav-overlay-link-${idx}`}
                >
                  {link.label[locale]}
                </a>
              ))}
            </nav>
          </div>

          <div className="site-header-right">
            <div
              className="lang-switch"
              role="group"
              aria-label={isEn ? 'Language' : '切换语言'}
              data-testid="site-locale-switch"
            >
              <button
                type="button"
                data-testid="site-locale-zh"
                aria-pressed={locale === 'zh'}
                onClick={() => setLocale('zh')}
              >
                中文
              </button>
              <button
                type="button"
                data-testid="site-locale-en"
                aria-pressed={locale === 'en'}
                onClick={() => setLocale('en')}
              >
                EN
              </button>
            </div>

            <button
              type="button"
              className="icon-button"
              data-testid="site-theme-toggle"
              aria-label={theme === 'dark' ? 'Light mode' : 'Dark mode'}
              onClick={toggleTheme}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
            </button>

            <a
              className="btn site-gh-btn"
              href="https://github.com/ai-pier/pier"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
          </div>
        </div>
      </header>

      {route.page === 'home' ? (
        <DocsLanding
          locale={locale}
          isEn={isEn}
          base={base}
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

            {bundleError ? (
              <p role="alert" className="problem">
                {isEn
                  ? `Failed to load documentation: ${bundleError}`
                  : `文档加载失败：${bundleError}`}
              </p>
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
