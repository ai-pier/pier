import { useCallback, useEffect, useMemo, useState } from 'react';
import { BrandMark } from '../AgentLogo.tsx';
import { appBase } from '../environment.ts';
import { Icon } from '../Icon.tsx';
import { useLocale, type UiLocale } from '../i18n.tsx';
import { useTheme } from '../orchestration.ts';
import {
  docBySlug,
  docCatalog,
  journeyCards,
  mdFilenameToSlug,
  mergeDocCatalog,
  mergeDocGroups,
  mergeQuickStartTabs,
  packageMatrix,
  quickStartTabs,
  sanitizeDocsOverlay,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
} from './catalog.ts';
import { extractToc, MarkdownView } from './MarkdownView.tsx';

type DocsBundle = Record<DocSlug, Record<UiLocale, string>>;

interface RouteState {
  page: 'home' | 'docs';
  slug: DocSlug;
  anchor?: string;
}

function hasDocsOverlayMeta(): boolean {
  return (
    typeof document !== 'undefined' &&
    document.querySelector<HTMLMetaElement>('meta[name="pier-docs-overlay"]')?.content === '1'
  );
}

function parseHashRoute(
  knownDocs: ReadonlyMap<DocSlug, DocNavItem> = docBySlug,
  allowPendingSlug = false,
): RouteState {
  const raw = location.hash.replace(/^#/, '');
  if (!raw || raw === 'home' || raw === '/') {
    return { page: 'home', slug: 'quick-start' };
  }
  const match = /^docs\/([a-z0-9-]+)(?:#(.+))?$/i.exec(raw);
  if (match) {
    const candidate = match[1].toLowerCase() as DocSlug;
    if (knownDocs.has(candidate) || allowPendingSlug) {
      return { page: 'docs', slug: candidate, anchor: match[2] };
    }
  }
  return { page: 'home', slug: 'quick-start' };
}

function CopySnippetBox({
  code,
  locale,
  kind = 'command',
}: {
  code: string;
  locale: UiLocale;
  kind?: 'command' | 'prompt';
}) {
  const [copied, setCopied] = useState(false);
  const copyLabel =
    kind === 'prompt'
      ? locale === 'en'
        ? 'Copy prompt'
        : '复制指令'
      : locale === 'en'
        ? 'Copy'
        : '复制';
  return (
    <div className={'hero-code-box' + (kind === 'prompt' ? ' is-prompt' : '')}>
      <button
        type="button"
        className="docs-copy-btn hero-copy-btn"
        data-testid="qs-copy-btn"
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          });
        }}
      >
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        <span>{copied ? (locale === 'en' ? 'Copied' : '已复制') : copyLabel}</span>
      </button>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function DocsApp() {
  const { locale, isEn, setLocale } = useLocale();
  const { theme, toggle: toggleTheme } = useTheme();
  const overlayEnabled = useMemo(() => hasDocsOverlayMeta(), []);
  const [overlay, setOverlay] = useState<DocsOverlayManifest | null>(null);
  const [overlayStatus, setOverlayStatus] = useState<'none' | 'loading' | 'ready' | 'error'>(
    overlayEnabled ? 'loading' : 'none',
  );
  const [route, setRoute] = useState<RouteState>(() => parseHashRoute(docBySlug, overlayEnabled));
  const [selectedQuickTab, setSelectedQuickTab] = useState<string | null>(null);
  const [bundle, setBundle] = useState<DocsBundle | null>(null);
  const [bundleError, setBundleError] = useState('');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const base = appBase();
  const demoHref = (view?: 'console' | 'mesh') => {
    const params = new URLSearchParams({ lang: locale });
    if (view) params.set('view', view);
    return `${base}demo/?${params.toString()}`;
  };
  const imgSrc = (name: string) => `${base}images/${name}${isEn ? '.en.png' : '.png'}`;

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
  const builtinQuickStartTabIds = useMemo(() => new Set(quickStartTabs.map((tab) => tab.id)), []);
  const hasHiddenBuiltinQuickTab = Boolean(
    overlay?.hiddenQuickStartTabIds?.some((id) => builtinQuickStartTabIds.has(id)),
  );
  const allMergedQuickTabsNumbered =
    mergedQuickStartTabs.length > 0 &&
    mergedQuickStartTabs.every((tab) => /^\d+\.\s+/.test(tab.label[locale]));
  const formatQuickTabLabel = (tab: (typeof mergedQuickStartTabs)[number], index: number) => {
    const raw = tab.label[locale];
    if (!hasHiddenBuiltinQuickTab) return raw;
    if (allMergedQuickTabsNumbered) {
      return raw.replace(/^\d+\.\s+/, `${index + 1}. `);
    }
    return builtinQuickStartTabIds.has(tab.id) ? raw.replace(/^\d+\.\s+/, '') : raw;
  };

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
    if (route.page === 'docs' && !mergedDocBySlug.has(route.slug)) {
      setRoute(parseHashRoute(mergedDocBySlug, false));
    }
  }, [overlayStatus, route.page, route.slug, mergedDocBySlug]);

  useEffect(() => {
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
    setRoute({ page: 'home', slug: 'quick-start' });
  }, [base, locale]);

  const navigateDoc = useCallback(
    (slug: DocSlug, anchor?: string) => {
      setMobileNavOpen(false);
      const nextHash = `#docs/${slug}${anchor ? `#${anchor}` : ''}`;
      history.pushState(null, '', `${base}?lang=${locale}${nextHash}`);
      setRoute({ page: 'docs', slug, anchor });
    },
    [base, locale],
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
    } else {
      window.scrollTo({ top: 0 });
    }
  }, [route, currentMarkdown]);

  const quickTab =
    (selectedQuickTab ? mergedQuickStartTabs.find((t) => t.id === selectedQuickTab) : undefined) ??
    mergedQuickStartTabs[0];
  const quickTabNote = quickTab.note?.[locale]?.trim() ?? '';
  const quickTabDocSlug = quickTab.docSlug;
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
        <main className="landing-main">
          {/* Hero */}
          <section className="landing-hero">
            <div className="hero-eyebrow">
              <span>v0.11</span>
              <span>·</span>
              <span>{isEn ? '8 Official Cross-Device Plugins' : '8 大官方跨设备插件'}</span>
              <span>·</span>
              <span>npx -y @ai-pier/setup</span>
              <span>·</span>
              <span>HTTP / SSE / MCP / WSS</span>
              <span>·</span>
              <span>MIT Open Source</span>
            </div>
            <h1>
              {isEn ? 'Open Multi-Device Agent Substrate' : '开放的多设备 Agent 指挥作战与会话底座'}
            </h1>
            <p className="hero-lead">
              {isEn
                ? 'Unify native Codex, Claude Code & Agy sessions across your Mac and Linux devboxes — plus 8 official cross-device plugins (Matters, Terminal, Preview, Files, Git, Screen, Cron & Usage). Start in 1 command, embed React 19 / Vue 3 primitives, or build your own Agent platform.'
                : '把分散在 Mac 与多台 Linux 开发机上的 Codex、Claude Code、Agy 原生会话统一接入，并配备 8 大官方跨设备插件（事项、终端、预览、文件、Git、远程桌面、定时任务、Token 统计）。1 行开箱即用，也可按需嵌入 React/Vue 组件或完全自建平台。'}
            </p>
            <div className="hero-cta-row">
              <a
                href={demoHref()}
                className="btn btn-primary hero-btn-lg"
                data-testid="hero-demo-cta"
              >
                <Icon name="sparkles" size={14} />
                <span>{isEn ? 'Launch Interactive Demo →' : '打开在线交互 Demo →'}</span>
              </a>
              <button
                type="button"
                className="btn hero-btn-lg"
                onClick={() => navigateDoc('quick-start')}
              >
                <span>{isEn ? 'Read Quick Start' : '阅读快速开始文档'}</span>
              </button>
              <a
                href="https://github.com/ai-pier/pier"
                target="_blank"
                rel="noopener noreferrer"
                className="btn hero-btn-lg"
              >
                <span>{isEn ? 'Star on GitHub' : 'GitHub 仓库'}</span>
              </a>
            </div>
          </section>

          {/* Interactive 4-Scenario Quick Start Terminal */}
          <section className="landing-section" id="quick-start-tabs">
            <div className="section-head">
              <h2>
                {isEn
                  ? 'Start in 1 Minute — Paste to Agent or Run 1 Line'
                  : '1 分钟上手 — 发给 Agent 或 1 行开箱'}
              </h2>
              <p>
                {isEn
                  ? 'Auto-adapts to local Macs, Linux boxes, and SSH remote devboxes with zero nvm juggling or memorized port-forward flags — plus zero-server Tailscale and team platform embedding.'
                  : '本机与 SSH 开发机自动适配，免手切 Node 24 与死记端口转发命令；同时覆盖多机与手机直连及团队平台嵌入。'}
              </p>
            </div>

            <div className="quickstart-card">
              <div className="quickstart-tabs" role="tablist">
                {mergedQuickStartTabs.map((tab, index) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    data-testid={`qs-tab-${tab.id}`}
                    aria-selected={tab.id === quickTab.id}
                    className={'qs-tab' + (tab.id === quickTab.id ? ' is-active' : '')}
                    onClick={() => setSelectedQuickTab(tab.id)}
                  >
                    {formatQuickTabLabel(tab, index)}
                  </button>
                ))}
              </div>
              <div className="quickstart-body">
                {(quickTabNote || quickTabDocSlug) && (
                  <div className="quickstart-note-row">
                    <p>{quickTabNote}</p>
                    {quickTabDocSlug && (
                      <button
                        type="button"
                        className="quiet-link-btn"
                        onClick={() => navigateDoc(quickTabDocSlug)}
                      >
                        {isEn ? 'Full guide →' : '查看完整文档 →'}
                      </button>
                    )}
                  </div>
                )}
                <CopySnippetBox code={quickTab.code[locale]} locale={locale} kind={quickTab.kind} />
              </div>
            </div>
          </section>

          {/* 6 Core User Journeys */}
          <section className="landing-section">
            <div className="section-head">
              <h2>
                {isEn
                  ? 'Six Complete Guides — From 1-Minute Setup & 8 Plugins to Platform Scale'
                  : '六大核心场景指南 — 从 1 分钟开箱、8 大插件到团队平台化'}
              </h2>
              <p>
                {isEn
                  ? 'Everything you need to start out of the box, unlock the v0.11 cross-device plugin workbench, federate machines, expose via Tailscale, customize with extensions, or centralize for your org.'
                  : '清晰回答如何 1 行开箱、用好 v0.11 8 大跨设备插件工作台、多机联邦汇总、Tailscale 零服务器直连、自主定制开发与企业平台化托管。'}
              </p>
            </div>

            <div className="journey-grid">
              {journeyCards.map((card) => (
                <button
                  key={card.slug}
                  type="button"
                  className="journey-card"
                  data-testid={`journey-${card.slug}`}
                  onClick={() => navigateDoc(card.slug)}
                >
                  <div className="journey-card-top">
                    <span className="journey-num">{card.num}</span>
                    <span className="journey-tag">{card.tag[locale]}</span>
                  </div>
                  <h3>{card.title[locale]}</h3>
                  <p>{card.desc[locale]}</p>
                  <ul>
                    {card.bullets[locale].map((bullet) => (
                      <li key={bullet}>{bullet}</li>
                    ))}
                  </ul>
                  <span className="journey-link">
                    {isEn ? 'Read full guide →' : '阅读完整指南 →'}
                  </span>
                </button>
              ))}
            </div>
          </section>

          {/* Visual Showcase Gallery -> Independent Demo Links */}
          <section className="landing-section">
            <div className="section-head">
              <h2>
                {isEn
                  ? 'Interactive Showcase — Try Before Installing'
                  : '在线交互样板间 — 免安装直接体验'}
              </h2>
              <p>
                {isEn
                  ? 'The standalone interactive demo runs entirely in your browser with simulated multi-device sessions and zero private API calls. Click any preview to jump straight in.'
                  : '独立样板间纯浏览器内存运行，零配置、不请求任何私有接口。点击下方任意场景即可打开独立可交互 Demo 体验。'}
              </p>
            </div>

            <div className="gallery-stack">
              <div className="gallery-feature">
                <div className="gallery-copy">
                  <span className="journey-tag">
                    {isEn ? '01 · Cross-Device @Context' : '01 · 跨设备上下文直供'}
                  </span>
                  <h3>
                    {isEn
                      ? '@Mention a Linux Devbox Agy Session Inside Mac Codex'
                      : '在 Mac 的 Codex 里直接 @ 开发机的 Agy 传递上下文'}
                  </h3>
                  <p>
                    {isEn
                      ? 'Type @ in any thread to pull context from sibling sessions across machines. Click rendered chips to open a live slide-over preview drawer — zero manual copy-paste.'
                      : '无需复制 sessionId 或手动拷贝日志：输入 @ 即可跨设备提及任意会话，发出后渲染为可点击内联芯片，点击即在右侧滑出穿透预览抽屉。'}
                  </p>
                  <div className="gallery-actions">
                    <a href={demoHref('console')} className="btn btn-primary">
                      {isEn ? 'Try @Mention in Demo →' : '在 Demo 中体验 @ 提及 →'}
                    </a>
                    <button type="button" className="btn" onClick={() => navigateDoc('workspace')}>
                      {isEn ? 'Workspace Docs' : '查看工作台文档'}
                    </button>
                  </div>
                </div>
                <a href={demoHref('console')} className="gallery-shot">
                  <img
                    src={imgSrc('showcase-context-handoff')}
                    alt={
                      isEn
                        ? 'Cross-device @session context handoff showcase'
                        : '跨设备 @session 上下文直供示例'
                    }
                    loading="lazy"
                  />
                </a>
              </div>

              <div className="gallery-feature is-reversed">
                <div className="gallery-copy">
                  <span className="journey-tag">
                    {isEn ? '02 · All-to-All Mesh' : '02 · 全会话网状协作'}
                  </span>
                  <h3>
                    {isEn
                      ? 'Peer Discovery, Context Pull & Cross-Model Reviews'
                      : '打破设备与模型孤岛，跨机互查、传图与交叉 Review'}
                  </h3>
                  <p>
                    {isEn
                      ? 'Sessions on laptops, build boxes, and different model runtimes discover peers via MCP, pull compact session_read digests, forward local screenshots, and trigger cross-model reviews.'
                      : '分散在不同设备与运行时的会话通过标准 MCP 工具互相发现、拉取 session_read 摘要、携带本机截图跨机投递，发起跨模型交叉评审。'}
                  </p>
                  <div className="gallery-actions">
                    <a href={demoHref('mesh')} className="btn btn-primary">
                      {isEn ? 'Open Mesh Demo →' : '在 Demo 中打开协作网 →'}
                    </a>
                    <button type="button" className="btn" onClick={() => navigateDoc('api')}>
                      {isEn ? 'MCP & API Reference' : '查看 MCP 与 API 参考'}
                    </button>
                  </div>
                </div>
                <a href={demoHref('mesh')} className="gallery-shot">
                  <img
                    src={imgSrc('showcase-mesh')}
                    alt={isEn ? 'All-to-All Mesh Collaboration Canvas' : '全会话网状协作画布'}
                    loading="lazy"
                  />
                </a>
              </div>

              <div className="gallery-feature">
                <div className="gallery-copy">
                  <span className="journey-tag">
                    {isEn ? '03 · High-Concurrency Console' : '03 · 千级会话工作台与原生渲染'}
                  </span>
                  <h3>
                    {isEn
                      ? 'Triage, Proxy Gateways, QuickJS Dashboards & Isolated Sharing'
                      : '注意力分流、模型通道无损 Fork、HTML 看板与单会话分享'}
                  </h3>
                  <p>
                    {isEn
                      ? 'Built for 1,000+ sessions on desktop & mobile: noise-free Needs Attention queue, live upstream proxy model switching via Fork, QuickJS HTML previews, and password-protected single-session sharing.'
                      : '面向千级多设备日常调度：清爽待介入分流、原生与代理网关无损 Fork 切换、QuickJS 沙箱 HTML 看板，以及默认拒绝白名单隔离的单会话密码分享。'}
                  </p>
                  <div className="gallery-actions">
                    <a href={demoHref('console')} className="btn btn-primary">
                      {isEn ? 'Open Full Console Demo →' : '打开完整工作台 Demo →'}
                    </a>
                    <button type="button" className="btn" onClick={() => navigateDoc('extensions')}>
                      {isEn ? 'Extensions & Gateways' : '网关与扩展文档'}
                    </button>
                  </div>
                </div>
                <a href={demoHref('console')} className="gallery-shot">
                  <img
                    src={imgSrc('showcase-console')}
                    alt={
                      isEn
                        ? '1,000+ Session Console & Native Rendering'
                        : '千级会话工作台与原生渲染'
                    }
                    loading="lazy"
                  />
                </a>
              </div>
            </div>
          </section>

          {/* Package Matrix */}
          <section className="landing-section">
            <div className="section-head">
              <h2>
                {isEn
                  ? 'Composable Packages — Adopt Only What You Need'
                  : '模块化包矩阵 — 按需组合，绝不绑架前端'}
              </h2>
            </div>
            <div className="docs-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{isEn ? 'Package' : 'npm 包'}</th>
                    <th>{isEn ? 'Role & Capabilities' : '职责与能力'}</th>
                    <th>{isEn ? 'Guide' : '对应文档'}</th>
                  </tr>
                </thead>
                <tbody>
                  {packageMatrix.map((row) => (
                    <tr key={row.pkg}>
                      <td>
                        <code>{row.pkg}</code>
                      </td>
                      <td>{row.role[locale]}</td>
                      <td>
                        <button
                          type="button"
                          className="quiet-link-btn"
                          onClick={() => navigateDoc(row.slug)}
                        >
                          {isEn ? 'Read →' : '查看 →'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Full Docs Directory */}
          <section className="landing-section">
            <div className="section-head">
              <h2>{isEn ? 'Documentation Index' : '完整文档目录'}</h2>
            </div>
            <div className="docs-index-grid">
              {mergedCatalog.map((item) => (
                <button
                  key={item.slug}
                  type="button"
                  className="docs-index-card"
                  onClick={() => navigateDoc(item.slug)}
                >
                  <strong>{item.title[locale]}</strong>
                  {item.summary[locale] && <span>{item.summary[locale]}</span>}
                </button>
              ))}
            </div>
          </section>

          <footer className="site-footer">
            <span>
              <strong>AI Pier</strong> ·{' '}
              {isEn ? 'Released under the MIT License.' : '基于 MIT 协议开源。'}
            </span>
            <div className="site-footer-links">
              <a href={demoHref()}>{isEn ? 'Live Demo' : '在线 Demo'}</a>
              <a href="https://github.com/ai-pier/pier" target="_blank" rel="noopener noreferrer">
                ai-pier/pier
              </a>
              <a
                href="https://github.com/ai-pier/runtime-extensions"
                target="_blank"
                rel="noopener noreferrer"
              >
                ai-pier/runtime-extensions
              </a>
            </div>
          </footer>
        </main>
      ) : (
        <div className="docs-layout">
          <aside className={'docs-sidebar' + (mobileNavOpen ? ' is-open' : '')}>
            <div className="docs-sidebar-cta">
              <a href={demoHref()} className="btn btn-primary" style={{ width: '100%' }}>
                <Icon name="sparkles" size={13} />
                <span>{isEn ? 'Launch Interactive Demo ↗' : '打开在线交互 Demo ↗'}</span>
              </a>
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

            {bundleError ? (
              <p role="alert" className="problem">
                {isEn
                  ? `Failed to load documentation: ${bundleError}`
                  : `文档加载失败：${bundleError}`}
              </p>
            ) : !bundle || !currentDoc ? (
              <p className="docs-loading">{isEn ? 'Loading documentation…' : '正在加载文档…'}</p>
            ) : (
              <MarkdownView
                markdown={currentMarkdown}
                locale={locale}
                theme={theme}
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
