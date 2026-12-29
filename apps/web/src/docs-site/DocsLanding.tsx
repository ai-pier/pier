import { useMemo, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { ArchViewId } from './arch-types.ts';
import type { LandingPerspective } from './build-ade-data.ts';
import { BuildAdeLanding } from './BuildAdeLanding.tsx';
import {
  journeyCards,
  mergeJourneyCards,
  mergeShowcaseFeatures,
  packageMatrix,
  quickStartTabs,
  resolveDocImageUrl,
  showcaseFeatures,
  type DocNavItem,
  type DocSlug,
  type DocsOverlayManifest,
  type QuickStartTab,
} from './catalog.ts';
import { CopySnippetBox } from './CopySnippetBox.tsx';
import { DocActionLink } from './DocActionLink.tsx';
import { resolveDocActionTarget } from './docs-route-utils.ts';
import { HeroPerspectiveSwitcher } from './HeroPerspectiveSwitcher.tsx';
import { LiveWorkbench } from './LiveWorkbench.tsx';
import { TRUST_CARDS } from './live-workbench-data.ts';
import { ZeroIntrusionSection } from './ZeroIntrusionSection.tsx';

export function DocsLanding({
  locale,
  isEn,
  base,
  perspective = 'use',
  onSelectPerspective,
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
  perspective?: LandingPerspective;
  onSelectPerspective?: (next: LandingPerspective) => void;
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
  const visibleDocBySlug = useMemo(
    () => new Map<DocSlug, DocNavItem>(mergedCatalog.map((item) => [item.slug, item])),
    [mergedCatalog],
  );
  const visibleJourneyCards = useMemo(() => mergeJourneyCards(journeyCards, overlay), [overlay]);
  const visibleShowcaseFeatures = useMemo(
    () => mergeShowcaseFeatures(showcaseFeatures, overlay),
    [overlay],
  );

  const jumpToQuickStart = () => {
    document.getElementById('quick-start-tabs')?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <main className="landing-main" data-perspective={perspective}>
      <div className="landing-top-stage">
        <HeroPerspectiveSwitcher
          perspective={perspective}
          locale={locale}
          isEn={isEn}
          onSelect={onSelectPerspective ?? (() => {})}
        />

        {perspective === 'build' ? (
          <BuildAdeLanding
            locale={locale}
            isEn={isEn}
            base={base}
            overlay={overlay}
            visibleDocBySlug={visibleDocBySlug}
            imagesBasePending={imagesBasePending}
            onNavigateDoc={onNavigateDoc}
          />
        ) : (
          /* Compact First-Screen Hero + Live AI Pier Workbench + 1-Line Verified Metrics */
          <div className="landing-above-fold">
            <section className="landing-hero" data-testid="landing-hero">
              <div className="hero-eyebrow" data-testid="hero-eyebrow">
                <span>{isEn ? 'Multi-Device Agent Workbench' : '多设备 Agent 工作台'}</span>
                <span>·</span>
                <span>{isEn ? '10 Official Plugins' : '10 大官方插件'}</span>
                <span>·</span>
                <span>Pier World 2.5D</span>
                <span>·</span>
                <span>{isEn ? 'MIT Open Source' : 'MIT 开源'}</span>
              </div>
              <h1>
                {isEn ? (
                  'Parallel Agents, Open Plugins, Optional 2.5D World'
                ) : (
                  <>
                    <span className="hero-phrase">多 Agent 并行工作台：</span>
                    <span className="hero-phrase">插件扩展与 2.5D 游戏化</span>
                  </>
                )}
              </h1>
              <p className="hero-lead">
                {isEn ? (
                  'Unify Codex, Claude Code & Agy across machines — save mental energy with async parallel Matters and checkpoint-only approvals, extend via frontend plugins, or toggle 2.5D Pier World.'
                ) : (
                  <>
                    <span className="hero-phrase">
                      统一多机 Codex / Claude /
                      Agy，少切窗不死盯：异步并行省精力、只在卡点拍板、手机随时推进；
                    </span>
                    <span className="hero-phrase">
                      零入侵纯前端插件扩展，一句话秒开 Pier World 2.5D。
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
        )}
      </div>

      {perspective === 'use' && (
        <>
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
                  <article
                    key={card.id}
                    className="trust-card"
                    data-testid={`trust-card-${card.id}`}
                  >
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
                {overlay?.landingOverrides?.quickStartSubtitle?.[locale] ??
                  (isEn
                    ? 'Auto-adapts to local Macs, Linux boxes, and SSH remote devboxes with zero nvm juggling or memorized port-forward flags — plus zero-server Tailscale and team platform embedding.'
                    : '本机与 SSH 开发机自动适配，免手切 Node 24 与死记端口转发命令；同时覆盖多机与手机直连及团队平台嵌入。')}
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
                          <DocActionLink
                            slug={quickTabDocSlug}
                            locale={locale}
                            visibleDocBySlug={visibleDocBySlug}
                            onNavigateDoc={onNavigateDoc}
                            className="quiet-link-btn"
                            externalChildren={isEn ? 'Full guide ↗' : '查看完整文档 ↗'}
                          >
                            {isEn ? 'Full guide →' : '查看完整文档 →'}
                          </DocActionLink>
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
                  ? 'Six Core Guides — From 1-Minute Setup, Matters & Plugins to 2.5D World & Platform Scale'
                  : '六大核心场景指南 — 从 1 分钟开箱、并行与插件到 2.5D 游戏化与平台化'}
              </h2>
              <p>
                {overlay?.landingOverrides?.journeySubtitle?.[locale] ??
                  (isEn
                    ? 'Jump straight to what you need: 1-line setup, parallel Matters, 10 official plugins & 2-step custom plugins, optional 2.5D Pier World, multi-device & Tailscale access, and team platform hosting.'
                    : '按需直达每一环：1 行开箱、多 Agent 并行事项、10 大官方插件与 2 步造纯前端插件、可选 Pier World 2.5D 工作台、多机与 Tailscale 直连，以及团队平台化托管。')}
              </p>
            </div>

            <div className="journey-grid">
              {visibleJourneyCards.map((card) => {
                const cardId = card.id ?? card.slug;
                const cardTarget = resolveDocActionTarget(card.slug, locale, visibleDocBySlug);
                const inner = (
                  <>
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
                      {cardTarget.kind === 'external'
                        ? isEn
                          ? 'Read full guide ↗'
                          : '阅读完整指南 ↗'
                        : isEn
                          ? 'Read full guide →'
                          : '阅读完整指南 →'}
                    </span>
                  </>
                );
                if (cardTarget.kind === 'external') {
                  return (
                    <a
                      key={cardId}
                      href={cardTarget.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="journey-card"
                      data-testid={`journey-${cardId}`}
                    >
                      {inner}
                    </a>
                  );
                }
                if (cardTarget.kind === 'none') {
                  return (
                    <div key={cardId} className="journey-card" data-testid={`journey-${cardId}`}>
                      {inner}
                    </div>
                  );
                }
                return (
                  <button
                    key={cardId}
                    type="button"
                    className="journey-card"
                    data-testid={`journey-${cardId}`}
                    onClick={() => onNavigateDoc(cardTarget.slug)}
                  >
                    {inner}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Core Conversion Showcase Gallery (4 real captures) */}
          <section className="landing-section">
            <div className="section-head">
              <h2>
                {isEn
                  ? 'Real Product Showcase — Parallel Matters, Plugins, 2.5D World & Multi-Device'
                  : '核心能力实景 — 并行、插件、游戏化与多机直连'}
              </h2>
              <p>
                {isEn
                  ? 'Four real workbench captures below. Click any showcase to jump straight into the standalone in-browser Demo (zero setup, no private APIs) or the matching deep-dive guide.'
                  : '以下 4 组均为真实工作台实拍截图。点击任意场景即可打开独立可交互 Demo（纯浏览器内存运行，零配置）或进入对应深度指南。'}
              </p>
            </div>

            <div className="gallery-stack">
              {visibleShowcaseFeatures.map((feature) => {
                const { shotTarget, secondaryCta } = feature;
                const shotDocTarget =
                  shotTarget.kind === 'doc'
                    ? resolveDocActionTarget(shotTarget.slug, locale, visibleDocBySlug)
                    : null;
                const shotHref =
                  shotTarget.kind === 'demo'
                    ? demoHref(shotTarget.view)
                    : shotDocTarget?.kind === 'external'
                      ? shotDocTarget.href
                      : shotDocTarget?.kind === 'doc'
                        ? `${base}?lang=${locale}#docs/${shotDocTarget.slug}`
                        : undefined;
                const shotExternal = shotDocTarget?.kind === 'external';
                const onShotClick =
                  shotDocTarget?.kind === 'doc'
                    ? (e: React.MouseEvent) => {
                        e.preventDefault();
                        onNavigateDoc(shotDocTarget.slug);
                      }
                    : undefined;
                return (
                  <div
                    key={feature.id}
                    className={'gallery-feature' + (feature.reversed ? ' is-reversed' : '')}
                    data-testid={`showcase-${feature.id}`}
                  >
                    <div className="gallery-copy">
                      <span className="journey-tag">{feature.tag[locale]}</span>
                      <h3>{feature.title[locale]}</h3>
                      <p>{feature.desc[locale]}</p>
                      <div className="gallery-actions">
                        <DocActionLink
                          slug={feature.primaryCta.slug}
                          locale={locale}
                          visibleDocBySlug={visibleDocBySlug}
                          onNavigateDoc={onNavigateDoc}
                          className="btn btn-primary"
                          externalChildren={feature.primaryCta.label[locale].replace(/→\s*$/, '↗')}
                        >
                          {feature.primaryCta.label[locale]}
                        </DocActionLink>
                        {secondaryCta.kind === 'demo' ? (
                          <a href={demoHref(secondaryCta.view)} className="btn">
                            {secondaryCta.label[locale]}
                          </a>
                        ) : (
                          <DocActionLink
                            slug={secondaryCta.slug}
                            locale={locale}
                            visibleDocBySlug={visibleDocBySlug}
                            onNavigateDoc={onNavigateDoc}
                            className="btn"
                            externalChildren={`${secondaryCta.label[locale]} ↗`}
                          >
                            {secondaryCta.label[locale]}
                          </DocActionLink>
                        )}
                      </div>
                    </div>
                    {shotHref ? (
                      <a
                        href={shotHref}
                        target={shotExternal ? '_blank' : undefined}
                        rel={shotExternal ? 'noopener noreferrer' : undefined}
                        className="gallery-shot"
                        onClick={onShotClick}
                      >
                        {renderShot(feature.imageName, feature.imageAlt[locale])}
                      </a>
                    ) : (
                      <div className="gallery-shot">
                        {renderShot(feature.imageName, feature.imageAlt[locale])}
                      </div>
                    )}
                  </div>
                );
              })}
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
                    <tr key={row.pkg} data-testid={`pkg-row-${row.pkg}`}>
                      <td>
                        <code>{row.pkg}</code>
                      </td>
                      <td>{row.role[locale]}</td>
                      <td>
                        <DocActionLink
                          slug={row.slug}
                          locale={locale}
                          visibleDocBySlug={visibleDocBySlug}
                          onNavigateDoc={onNavigateDoc}
                          className="quiet-link-btn"
                          externalChildren={isEn ? 'Read ↗' : '查看 ↗'}
                        >
                          {isEn ? 'Read →' : '查看 →'}
                        </DocActionLink>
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
        </>
      )}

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
