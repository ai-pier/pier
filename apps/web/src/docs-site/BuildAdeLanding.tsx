import { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import {
  BUILD_PATH_TABS,
  SUBSTRATE_PILLARS,
  buildAiPrompt,
  type BuildPathId,
  type EmbedFramework,
} from './build-ade-data.ts';
import { BuildAdeMorphDemo } from './BuildAdeMorphDemo.tsx';
import type { DocNavItem, DocSlug, DocsOverlayManifest } from './catalog.ts';
import { CopySnippetBox } from './CopySnippetBox.tsx';
import { DocActionLink } from './DocActionLink.tsx';
import { copyTextSafely } from './docs-browser-utils.ts';

type LlmsCopyState = 'idle' | 'copied' | 'error';

export function BuildAdeLanding({
  locale,
  isEn,
  base,
  overlay,
  visibleDocBySlug,
  imagesBasePending = false,
  onNavigateDoc,
}: {
  locale: UiLocale;
  isEn: boolean;
  base: string;
  overlay: DocsOverlayManifest | null;
  visibleDocBySlug?: ReadonlyMap<DocSlug, DocNavItem>;
  imagesBasePending?: boolean;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const [llmsCopyState, setLlmsCopyState] = useState<LlmsCopyState>('idle');
  const [activePath, setActivePath] = useState<BuildPathId>('workspace-view');
  const [embedFramework, setEmbedFramework] = useState<EmbedFramework>('react');
  const pathTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const siteOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const llmsUrl = `${siteOrigin}${base}llms.txt`;
  const aiPrompt = buildAiPrompt(locale, siteOrigin, base);

  const selectedPath = BUILD_PATH_TABS.find((tab) => tab.id === activePath) ?? BUILD_PATH_TABS[0];
  const selectedCode = selectedPath.frameworkCode
    ? selectedPath.frameworkCode[embedFramework]
    : (selectedPath.code?.[locale] ?? '');

  const handleCopyLlms = async () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    const result = await copyTextSafely(llmsUrl);
    setLlmsCopyState(result.ok ? 'copied' : 'error');
    copyTimerRef.current = window.setTimeout(() => {
      setLlmsCopyState('idle');
      copyTimerRef.current = null;
    }, 2000);
  };

  const handlePathTabKeyDown = (event: React.KeyboardEvent, index: number) => {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') nextIdx = (index + 1) % BUILD_PATH_TABS.length;
    else if (event.key === 'ArrowLeft')
      nextIdx = (index - 1 + BUILD_PATH_TABS.length) % BUILD_PATH_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = BUILD_PATH_TABS.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    setActivePath(BUILD_PATH_TABS[nextIdx].id);
    pathTabRefs.current[nextIdx]?.focus();
  };

  const llmsBtnLabel =
    llmsCopyState === 'copied'
      ? isEn
        ? 'Copied /llms.txt'
        : '已复制 /llms.txt'
      : llmsCopyState === 'error'
        ? isEn
          ? 'Copy blocked — select URL'
          : '复制受限，请手动复制'
        : isEn
          ? 'Copy /llms.txt for AI Lead'
          : '复制 /llms.txt 给 AI 主控';

  return (
    <div className="ade-build-root" data-testid="build-ade-landing">
      {/* Module 1: Hero */}
      <section className="ade-hero" data-testid="build-ade-hero">
        <h1>
          {isEn
            ? 'The default UI is just Skin #1 — keep our open substrate, build the ADE you actually want'
            : '默认工作台只是 1 号样板间——把底层脏活交给我们，把你的 ADE 捏成任何样子'}
        </h1>
        <p className="ade-hero-lead">
          {isEn
            ? 'Just like customizing VS Code in the IDE era. AI Pier handles cross-device native session takeover, zero-intrusion memory, and real-time events underneath — shape the same live state into a Kanban board, ops dashboard, 2.5D game, or embed it straight into your existing React/Vue app.'
            : '像当年用插件把 VS Code 改成顺手的样子一样。AI Pier 已在底层统一接管多机原生 Codex / Claude Code / Agy 等会话并沉淀按需共享记忆；0 行后端、5 个前端文件，或几行 React / Vue 组件，就能把同一套实时状态变成看板、大屏、游戏，或嵌进你现有的研发平台。'}
        </p>
        <div className="ade-hero-cta-row" data-testid="build-ade-cta-row">
          <DocActionLink
            slug="plugins"
            locale={locale}
            visibleDocBySlug={visibleDocBySlug}
            onNavigateDoc={onNavigateDoc}
            className="btn btn-primary hero-btn-lg"
            testId="build-cta-plugins"
            externalChildren={
              <>
                <Icon name="plugins" size={14} />
                <span>
                  {isEn ? 'Build Your First ADE Plugin in 5 Min ↗' : '5 分钟造第一个 ADE 插件 ↗'}
                </span>
              </>
            }
          >
            <Icon name="plugins" size={14} />
            <span>{isEn ? 'Build Your First ADE Plugin in 5 Min' : '5 分钟造第一个 ADE 插件'}</span>
          </DocActionLink>
          <DocActionLink
            slug="integration"
            locale={locale}
            visibleDocBySlug={visibleDocBySlug}
            onNavigateDoc={onNavigateDoc}
            className="btn hero-btn-lg"
            testId="build-cta-embed"
            externalChildren={
              <>
                <Icon name="code" size={14} />
                <span>{isEn ? 'Embed in React / Vue Apps ↗' : '嵌进现有 React / Vue 平台 ↗'}</span>
              </>
            }
          >
            <Icon name="code" size={14} />
            <span>{isEn ? 'Embed in React / Vue Apps' : '嵌进现有 React / Vue 平台'}</span>
          </DocActionLink>
          <button
            type="button"
            className={
              'btn hero-btn-lg ade-llms-btn' + (llmsCopyState === 'error' ? ' is-copy-error' : '')
            }
            data-testid="build-cta-llms"
            data-llms-url={llmsUrl}
            data-copy-state={llmsCopyState}
            onClick={() => void handleCopyLlms()}
          >
            <Icon
              name={
                llmsCopyState === 'copied' ? 'check' : llmsCopyState === 'error' ? 'alert' : 'copy'
              }
              size={13}
            />
            <span>{llmsBtnLabel}</span>
          </button>
        </div>
      </section>

      {/* Module 2: Same 5 live sessions x 3 ADE morphologies */}
      <BuildAdeMorphDemo
        locale={locale}
        isEn={isEn}
        base={base}
        overlay={overlay}
        imagesBasePending={imagesBasePending}
      />

      {/* Module 3: 6 Substrate Pillars */}
      <section className="landing-section" data-testid="build-ade-pillars">
        <div className="section-head">
          <h2>
            {isEn
              ? '6 Hard Substrate Jobs Already Handled for Free'
              : '底座免费替你兜底的 6 件脏活'}
          </h2>
          <p>
            {isEn
              ? 'Focus 100% on your workflow layout and visual delight — native protocol quirks, event fan-out, state persistence, and responsive overlays are already solved.'
              : '把精力 100% 留给顺手的交互与视觉表达；多运行时适配、实时事件流、跨端已读、存档锁和聊天审批浮层全部现成。'}
          </p>
        </div>
        <div className="ade-pillars-grid">
          {SUBSTRATE_PILLARS.map((pillar) => (
            <article
              key={pillar.id}
              className="ade-pillar-card"
              data-testid={`ade-pillar-${pillar.id}`}
            >
              <div className="ade-pillar-head">
                <span className="trust-card-icon" aria-hidden="true">
                  <Icon name={pillar.icon} size={15} />
                </span>
                <h3>{pillar.title[locale]}</h3>
              </div>
              <p>{pillar.body[locale]}</p>
            </article>
          ))}
        </div>
      </section>

      {/* Module 4: 3 Build Paths + Real Code Snippets */}
      <section className="landing-section" data-testid="build-ade-paths">
        <div className="section-head">
          <h2>
            {isEn
              ? '3 Paths from Lightweight Plugin to Full Platform Embed'
              : '3 档由轻到重的打造路径 + 真实代码片段'}
          </h2>
          <p>
            {isEn
              ? 'Pick the exact layer you need: a 5-file pure-frontend view, a full-stack PierPlugin v1 extension, or direct React 19 / Vue 3 embedding.'
              : '按需选择切入层：5 文件纯前端换壳、标准 PierPlugin v1 能力扩展，或直接用 React 19 / Vue 3 原语嵌进现有研发平台。'}
          </p>
        </div>

        <div className="quickstart-card">
          <div
            className="quickstart-tabs"
            role="tablist"
            aria-label={isEn ? 'ADE build paths' : 'ADE 打造路径'}
          >
            {BUILD_PATH_TABS.map((tab, idx) => {
              const active = tab.id === selectedPath.id;
              return (
                <button
                  key={tab.id}
                  ref={(el) => {
                    pathTabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`ade-path-tab-${tab.id}`}
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-testid={`ade-path-tab-${tab.id}`}
                  className={'qs-tab' + (active ? ' is-active' : '')}
                  onClick={() => setActivePath(tab.id)}
                  onKeyDown={(e) => handlePathTabKeyDown(e, idx)}
                >
                  {tab.label[locale]}
                </button>
              );
            })}
          </div>
          <div className="quickstart-body">
            <div className="quickstart-note-row ade-path-note-row">
              <div className="ade-path-meta">
                <span className="journey-tag">{selectedPath.badge[locale]}</span>
                <p>{selectedPath.summary[locale]}</p>
              </div>
              <div className="quickstart-note-actions ade-path-actions">
                {selectedPath.frameworkCode && (
                  <div
                    className="ade-fw-switch"
                    role="group"
                    aria-label={isEn ? 'Framework' : '选择框架'}
                  >
                    <button
                      type="button"
                      data-testid="ade-fw-react"
                      aria-pressed={embedFramework === 'react'}
                      onClick={() => setEmbedFramework('react')}
                    >
                      React 19
                    </button>
                    <button
                      type="button"
                      data-testid="ade-fw-vue"
                      aria-pressed={embedFramework === 'vue'}
                      onClick={() => setEmbedFramework('vue')}
                    >
                      Vue 3
                    </button>
                  </div>
                )}
                <DocActionLink
                  slug={selectedPath.docSlug}
                  locale={locale}
                  visibleDocBySlug={visibleDocBySlug}
                  onNavigateDoc={onNavigateDoc}
                  className="quiet-link-btn ade-path-doc-btn"
                  testId={`ade-path-doc-${selectedPath.id}`}
                  externalChildren={selectedPath.docLabel[locale].replace(/→\s*$/, '↗')}
                >
                  {selectedPath.docLabel[locale]}
                </DocActionLink>
              </div>
            </div>
            <CopySnippetBox
              code={selectedCode}
              locale={locale}
              kind="command"
              testId="ade-path-copy-btn"
            />
          </div>
        </div>
      </section>

      {/* Module 5: One-Sentence Prompt Card for AI Lead */}
      <section className="landing-section" data-testid="build-ade-prompt-section">
        <div className="section-head">
          <h2>
            {isEn
              ? 'Let Your AI Lead Build Your First Custom ADE in One Prompt'
              : '一句话让 AI 主控帮你造第一个专属 ADE'}
          </h2>
          <p>
            {isEn
              ? 'Paste this prompt straight into your AI Pier coordinator — it reads the live template from this docs site, scaffolds the plugin, builds, and installs it locally.'
              : '直接把下面这句话发给你的 AI Pier 主控，它会自动读取本站模板文档、完成脚手架构建、安装到本地并重启工作台。'}
          </p>
        </div>

        <div className="ade-prompt-card">
          <CopySnippetBox
            code={aiPrompt}
            locale={locale}
            kind="prompt"
            testId="ade-prompt-copy-btn"
          />
          <p className="ade-prompt-tip">
            <Icon name="info" size={14} />
            <span>
              {isEn
                ? 'After restarting and refreshing, switch into your new ADE from the left rail or the bottom-left "More" menu.'
                : '重启刷新后，在左侧栏或左下角「更多」菜单即可一键切进你的新 ADE 视图。'}
            </span>
          </p>
        </div>
      </section>
    </div>
  );
}
