import { BrandMark } from '../AgentLogo.tsx';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { ThemeMode } from '../orchestration.ts';
import type { ArchViewId } from './arch-types.ts';
import type { DocSlug, DocsOverlayManifest } from './catalog.ts';
import type { RouteState } from './docs-route-utils.ts';

export function DocsHeader({
  base,
  locale,
  isEn,
  theme,
  route,
  overlay,
  quickStartNavSlug,
  docsCenterNavSlug,
  demoHref,
  onToggleMobileNav,
  onNavigateHome,
  onNavigateDoc,
  onNavigateArchitecture,
  onSetLocale,
  onToggleTheme,
}: {
  base: string;
  locale: UiLocale;
  isEn: boolean;
  theme: ThemeMode;
  route: RouteState;
  overlay: DocsOverlayManifest | null;
  quickStartNavSlug: DocSlug;
  docsCenterNavSlug: DocSlug;
  demoHref: (view?: 'console' | 'mesh') => string;
  onToggleMobileNav: () => void;
  onNavigateHome: () => void;
  onNavigateDoc: (slug: DocSlug) => void;
  onNavigateArchitecture: (tab: ArchViewId) => void;
  onSetLocale: (locale: UiLocale) => void;
  onToggleTheme: () => void;
}) {
  const overlayBadge = overlay?.siteBadge?.[locale];
  return (
    <header className="site-header">
      <div className="site-header-inner">
        <div className="site-header-left">
          {route.page === 'docs' && (
            <button
              type="button"
              className="icon-button mobile-docs-toggle"
              aria-label={isEn ? 'Toggle documentation sidebar' : '切换文档目录'}
              onClick={onToggleMobileNav}
            >
              <Icon name="list" size={16} />
            </button>
          )}
          <a
            href={`${base}?lang=${locale}`}
            className="site-brand"
            data-testid="site-brand-home"
            onClick={(e) => {
              e.preventDefault();
              onNavigateHome();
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
              data-testid="nav-overview"
              className={route.page === 'home' ? 'is-active' : undefined}
              onClick={(e) => {
                e.preventDefault();
                onNavigateHome();
              }}
            >
              {isEn ? 'Overview' : '概览'}
            </a>
            <a
              href={`${base}?lang=${locale}#docs/${quickStartNavSlug}`}
              data-testid="nav-quick-start"
              className={
                route.page === 'docs' && route.slug === quickStartNavSlug ? 'is-active' : undefined
              }
              onClick={(e) => {
                e.preventDefault();
                onNavigateDoc(quickStartNavSlug);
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
                onNavigateArchitecture(route.page === 'architecture' ? route.archTab : 'layers');
              }}
            >
              {isEn ? 'Architecture' : '架构总览'}
            </a>
            <a
              href={`${base}?lang=${locale}#docs/${docsCenterNavSlug}`}
              data-testid="nav-docs-center"
              className={
                route.page === 'docs' && route.slug !== quickStartNavSlug ? 'is-active' : undefined
              }
              onClick={(e) => {
                e.preventDefault();
                onNavigateDoc(route.page === 'docs' ? route.slug : docsCenterNavSlug);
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
              onClick={() => onSetLocale('zh')}
            >
              中文
            </button>
            <button
              type="button"
              data-testid="site-locale-en"
              aria-pressed={locale === 'en'}
              onClick={() => onSetLocale('en')}
            >
              EN
            </button>
          </div>

          <button
            type="button"
            className="icon-button"
            data-testid="site-theme-toggle"
            aria-label={theme === 'dark' ? 'Light mode' : 'Dark mode'}
            onClick={onToggleTheme}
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
  );
}
