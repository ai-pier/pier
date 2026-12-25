import { useMemo, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { ArchViewId } from './arch-types.ts';
import {
  journeyCards,
  packageMatrix,
  quickStartTabs,
  resolveDocImageUrl,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
  type QuickStartTab,
} from './catalog.ts';
import { LiveWorkbench } from './LiveWorkbench.tsx';
import { TRUST_CARDS } from './live-workbench-data.ts';
import { ZeroIntrusionSection } from './ZeroIntrusionSection.tsx';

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

export function DocsLanding({
  locale,
  isEn,
  base,
  overlay,
  imagesBasePending = false,
  mergedCatalog,
  mergedQuickStartTabs,
  demoHref,
  onNavigateDoc,
  onNavigateArchitecture,
}: {
  locale: UiLocale;
  isEn: boolean;
  base: string;
  overlay: DocsOverlayManifest | null;
  imagesBasePending?: boolean;
  mergedCatalog: readonly DocNavItem[];
  mergedQuickStartTabs: readonly QuickStartTab[];
  demoHref: (view?: 'console' | 'mesh') => string;
  onNavigateDoc: (slug: DocSlug) => void;
  onNavigateArchitecture?: (tab?: ArchViewId) => void;
}) {
  const [selectedQuickTab, setSelectedQuickTab] = useState<string | null>(null);
  const imgSrc = (name: string) =>
    resolveDocImageUrl(`${name}${isEn ? '.en.png' : '.png'}`, base, overlay);
  const renderShot = (name: string, alt: string) =>
    imagesBasePending ? (
      <span
        className="gallery-shot-placeholder"
        aria-hidden="true"
        style={{ display: 'block', aspectRatio: '16 / 10', width: '100%' }}
      />
    ) : (
      <img src={imgSrc(name)} alt={alt} loading="lazy" />
    );

  const builtinQuickStartTabIds = useMemo(() => new Set(quickStartTabs.map((tab) => tab.id)), []);
  const hasHiddenBuiltinQuickTab = Boolean(
    overlay?.hiddenQuickStartTabIds?.some((id) => builtinQuickStartTabIds.has(id)),
  );
  const allMergedQuickTabsNumbered =
    mergedQuickStartTabs.length > 0 &&
    mergedQuickStartTabs.every((tab) => /^\d+\.\s+/.test(tab.label[locale]));
  const formatQuickTabLabel = (tab: QuickStartTab, index: number) => {
    const raw = tab.label[locale];
    if (!hasHiddenBuiltinQuickTab) return raw;
    if (allMergedQuickTabsNumbered) {
      return raw.replace(/^\d+\.\s+/, `${index + 1}. `);
    }
    return builtinQuickStartTabIds.has(tab.id) ? raw.replace(/^\d+\.\s+/, '') : raw;
  };

  const quickTab =
    (selectedQuickTab ? mergedQuickStartTabs.find((t) => t.id === selectedQuickTab) : undefined) ??
    mergedQuickStartTabs[0];
  const quickTabNote = quickTab.note?.[locale]?.trim() ?? '';
  const quickTabDocSlug = quickTab.docSlug;
  const quickTabExternalLink = quickTab.externalLink;

  const jumpToQuickStart = () => {
    document.getElementById('quick-start-tabs')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <main className="landing-main">
      {/* Compact First-Screen Hero + Live AI Pier Workbench + 1-Line Verified Metrics */}
      <div className="landing-above-fold">
        <section className="landing-hero" data-testid="landing-hero">
          <div className="hero-eyebrow" data-testid="hero-eyebrow">
            <span>{isEn ? 'Multi-Device Workbench' : '多设备 Agent 工作台'}</span>
            <span>·</span>
            <span>{isEn ? '10 Official Plugins' : '10 大官方插件'}</span>
            <span>·</span>
            <span>MIT Open Source</span>
          </div>
          <h1>
            {isEn ? (
              'One Multi-Device Workbench for Your Native Agents'
            ) : (
              <>
                <span className="hero-phrase">多台电脑原生 Agent 的</span>
                <span className="hero-phrase">统一事项工作台</span>
              </>
            )}
          </h1>
          <p className="hero-lead">
            {isEn ? (
              'Unify Codex, Claude Code, and Agy across machines — fewer window switches, faster long chats, and mobile continuity from day one; grow into Matters and switch back anytime.'
            ) : (
              <>
                <span className="hero-phrase">统一多机 Codex / Claude / Agy：单聊少切窗口、</span>
                <span className="hero-phrase">
                  长对话轻快、手机随时续聊，聊大了原地升级事项，随时切回原生。
                </span>
              </>
            )}
          </p>
          <div className="hero-cta-row" data-testid="hero-cta-row">
            <button
              type="button"
              className="btn btn-primary hero-btn-lg"
              data-testid="hero-install-cta"
              onClick={jumpToQuickStart}
            >
              <span>{isEn ? '1-Minute Local Install ↓' : '1 分钟立即安装 ↓'}</span>
            </button>
            <a href={demoHref()} className="btn hero-btn-lg" data-testid="hero-demo-cta">
              <Icon name="sparkles" size={14} />
              <span>{isEn ? 'Open Fullscreen /demo/ →' : '全屏打开 /demo/ →'}</span>
            </a>
          </div>
        </section>

        <LiveWorkbench
          locale={locale}
          isEn={isEn}
          overlay={overlay}
          onJumpQuickStart={jumpToQuickStart}
        />
      </div>

      {/* 3 Minimalist Trust Cards: Low Intrusion & Seamless Native Switching */}
      <section className="landing-section trust-section" data-testid="trust-cards-section">
        <div className="trust-section-head">
          <h2>
            {isEn ? 'Low Intrusion · Seamless Switch Back to Native' : '低入侵 · 原生无感互切'}
          </h2>
          <p>
            {isEn
              ? 'Adopt AI Pier with zero lock-in — your native directories, prompt caches, and default Node stay untouched.'
              : '打消装新工具前的最后一厘米顾虑：不改原生目录、不劫持提示词、不绑架环境。'}
          </p>
        </div>
        <div className="trust-cards-grid">
          {TRUST_CARDS.map((card) => {
            const overlayNote = overlay?.trustCardNotes?.[card.id]?.[locale];
            return (
              <article key={card.id} className="trust-card" data-testid={`trust-card-${card.id}`}>
                <div className="trust-card-head">
                  <span className="trust-card-icon" aria-hidden="true">
                    <Icon name={card.icon} size={15} />
                  </span>
                  <h3>{card.title[locale]}</h3>
                </div>
                <p>{card.body[locale]}</p>
                {overlayNote && (
                  <p className="trust-card-overlay-note" data-testid={`trust-note-${card.id}`}>
                    {overlayNote}
                  </p>
                )}
              </article>
            );
          })}
        </div>

        <ZeroIntrusionSection
          locale={locale}
          isEn={isEn}
          onNavigateDoc={onNavigateDoc}
          onNavigateArchitecture={onNavigateArchitecture}
        />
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
            {(quickTabNote || quickTabDocSlug || quickTabExternalLink) && (
              <div className="quickstart-note-row">
                <p>{quickTabNote}</p>
                {(quickTabExternalLink || quickTabDocSlug) && (
                  <div className="quickstart-note-actions">
                    {quickTabExternalLink && (
                      <a
                        href={quickTabExternalLink.url[locale]}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="quiet-link-btn"
                        data-testid="qs-external-link"
                      >
                        {quickTabExternalLink.label[locale]}
                      </a>
                    )}
                    {quickTabDocSlug && (
                      <button
                        type="button"
                        className="quiet-link-btn"
                        onClick={() => onNavigateDoc(quickTabDocSlug)}
                      >
                        {isEn ? 'Full guide →' : '查看完整文档 →'}
                      </button>
                    )}
                  </div>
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
              ? 'Six Complete Guides — From 1-Minute Setup & 10 Plugins to Platform Scale'
              : '六大核心场景指南 — 从 1 分钟开箱、10 大插件到团队平台化'}
          </h2>
          <p>
            {isEn
              ? 'Everything you need to start out of the box, use the 10 official cross-device plugins, pair machines over LAN HTTPS or Tailscale, customize with extensions, or centralize for your org.'
              : '清晰回答如何 1 行开箱、用好 10 大跨设备插件工作台、局域网 HTTPS 或 Tailscale 多机互联与手机直连、自主定制开发及企业平台化托管。'}
          </p>
        </div>

        <div className="journey-grid">
          {journeyCards.map((card) => (
            <button
              key={card.slug}
              type="button"
              className="journey-card"
              data-testid={`journey-${card.slug}`}
              onClick={() => onNavigateDoc(card.slug)}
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
              <span className="journey-link">{isEn ? 'Read full guide →' : '阅读完整指南 →'}</span>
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
                <button type="button" className="btn" onClick={() => onNavigateDoc('workspace')}>
                  {isEn ? 'Workspace Docs' : '查看工作台文档'}
                </button>
              </div>
            </div>
            <a href={demoHref('console')} className="gallery-shot">
              {renderShot(
                'showcase-context-handoff',
                isEn
                  ? 'Cross-device @session context handoff showcase'
                  : '跨设备 @session 上下文直供示例',
              )}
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
                <button type="button" className="btn" onClick={() => onNavigateDoc('api')}>
                  {isEn ? 'MCP & API Reference' : '查看 MCP 与 API 参考'}
                </button>
              </div>
            </div>
            <a href={demoHref('mesh')} className="gallery-shot">
              {renderShot(
                'showcase-mesh',
                isEn ? 'All-to-All Mesh Collaboration Canvas' : '全会话网状协作画布',
              )}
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
                <button type="button" className="btn" onClick={() => onNavigateDoc('extensions')}>
                  {isEn ? 'Extensions & Gateways' : '网关与扩展文档'}
                </button>
              </div>
            </div>
            <a href={demoHref('console')} className="gallery-shot">
              {renderShot(
                'showcase-console',
                isEn ? '1,000+ Session Console & Native Rendering' : '千级会话工作台与原生渲染',
              )}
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
                      onClick={() => onNavigateDoc(row.slug)}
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
              onClick={() => onNavigateDoc(item.slug)}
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
  );
}
