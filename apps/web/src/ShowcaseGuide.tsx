import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { appBase, isStandaloneShowcase } from './environment.ts';
import { useLocale, type UiLocale } from './i18n.tsx';
import type { WorkspaceView } from './orchestration.ts';

interface ShowcaseCardSpec {
  id: WorkspaceView;
  index: string;
  name: string;
  principle: string;
  problem: string;
  guideSteps: string[];
}

const showcaseSpecsByLocale: Record<UiLocale, ShowcaseCardSpec[]> = {
  zh: [
    {
      id: 'console',
      index: '01',
      name: '跨设备上下文直供与多会话工作台',
      principle: '「在 Mac 的 Codex 里 @ 开发机的 Agy，零复制粘贴传递上下文」',
      problem:
        '同一工作台统一接入 Mac、Linux 开发机上的 Codex、Claude Code、Agy App 等原生会话。输入 @ 即可跨设备提及任意会话传递结论与上下文，点击芯片即可原位侧滑穿透预览，同时内置注意力分流、HTML 交互看板与断线补读。',
      guideSteps: [
        '点击消息里的 @排查支付回调超时与堆栈定位 芯片，右侧直接穿透查看 Linux 开发机 Agy App 原位会话',
        '在下方输入框敲 @（或点 @ 按钮），体验跨设备选择 Mac / 开发机会话传递上下文',
        '展开「已工作 13s」工作步骤与「HTML 交互看板」，或点左侧「+ 新建」向 Mac 远程发起会话',
      ],
    },
    {
      id: 'mesh',
      index: '02',
      name: '全会话网状协作（Mesh）',
      principle: '「打破设备与模型孤岛，跨机互查、传图与交叉 Review」',
      problem:
        '分散在笔记本与服务器、不同模型运行时上的会话不再彼此隔绝：任意会话都能通过 MCP 互相发现、即时读取最近上下文、携带本机截图跨设备投递，或发起跨模型交叉评审。',
      guideSteps: [
        '点击右上角「一键演练：跨设备交叉 Review」观察跨设备连线与消息流转',
        '点击画布中任意会话节点，在右侧浮层查看实时 session_read 上下文摘要',
        '在浮层里选另一台设备上的会话直接发起互查或接力修复指令',
      ],
    },
  ],
  en: [
    {
      id: 'console',
      index: '01',
      name: 'Cross-Device @Context & Multi-Session Console',
      principle: '“@mention a Linux devbox Agy session inside Mac Codex — zero copy-paste”',
      problem:
        'Unify native Codex, Claude Code, and Agy App sessions across your Mac and Linux devboxes. Type @ to pass live context across machines, click any mention chip for an inline slide-over preview, and use focused attention triage, QuickJS HTML dashboards, and SSE resync.',
      guideSteps: [
        'Click the @Investigate Payment Callback Timeout chip to slide open the live Linux Devbox Agy App session',
        'Type @ (or click the @ button) in the composer to pick and reference sessions across devices',
        'Expand work steps and the interactive HTML dashboard, or click + New to launch a remote session on Mac',
      ],
    },
    {
      id: 'mesh',
      index: '02',
      name: 'All-to-All Mesh Collaboration',
      principle: '“Break machine & runtime silos with cross-device read, images, and peer review”',
      problem:
        'Sessions across laptops, build boxes, and different model runtimes discover each other via MCP, pull compact session_read context on demand, forward local screenshots across machines, and run cross-model reviews.',
      guideSteps: [
        'Click “Simulate Cross-Device Review” in the top right to watch live peer edges and dispatch flow',
        'Click any session node on the canvas to pull its live session_read summary on the right',
        'Select a peer session on another machine to query context or send a follow-up handoff',
      ],
    },
  ],
};

export function ShowcaseGuide({
  view,
  onSelectView,
  onOpenProtocol,
}: {
  view: WorkspaceView;
  onSelectView(view: WorkspaceView): void;
  onOpenProtocol(): void;
}) {
  const { locale, isEn, setLocale } = useLocale();
  const [compact, setCompact] = useState(false);
  const specs = showcaseSpecsByLocale[locale];
  const current = specs.find((s) => s.id === view) ?? specs[0];

  return (
    <section
      className="showcase-strip"
      aria-label={isEn ? 'Interactive showcase guide' : '能力样板间导览'}
    >
      <div className="showcase-strip-top">
        <div className="showcase-strip-intro">
          <span className="showcase-kicker">
            {isEn ? 'AI Pier Showcase' : 'AI Pier 能力样板间'}
          </span>
          <span className="showcase-tagline">
            {isEn
              ? 'Open multi-device substrate (@context, HTTP/SSE, MCP, SDK) — use out of the box, embed, or build your own UI.'
              : '底座能力全开放（多设备 / 跨机 @ 上下文 / MCP / SDK），以下 2 个样板间展示典型用法——可直接开箱使用、拆解复用，或完全丢弃自带 UI 自建 Agent 平台。'}
          </span>
        </div>
        <div className="showcase-strip-actions">
          <div
            className="lang-switch"
            role="group"
            aria-label={isEn ? 'Language' : '切换语言'}
            data-testid="locale-switch"
          >
            <button
              type="button"
              data-testid="locale-zh"
              aria-pressed={locale === 'zh'}
              onClick={() => setLocale('zh')}
            >
              中文
            </button>
            <button
              type="button"
              data-testid="locale-en"
              aria-pressed={locale === 'en'}
              onClick={() => setLocale('en')}
            >
              EN
            </button>
          </div>
          <button type="button" className="quiet-link-btn" onClick={onOpenProtocol}>
            <Icon name="code" size={13} />
            <span>{isEn ? 'Open Substrate' : '查看底层原语'}</span>
          </button>
          <button type="button" className="quiet-link-btn" onClick={() => setCompact((v) => !v)}>
            <Icon name={compact ? 'chevronDown' : 'chevronRight'} size={13} />
            <span>
              {compact
                ? isEn
                  ? 'Show Guide'
                  : '展开理念说明'
                : isEn
                  ? 'Collapse Guide'
                  : '收起说明'}
            </span>
          </button>
          {isStandaloneShowcase() ? (
            <>
              <a
                className="btn"
                href={`${appBase()}?lang=${locale}`}
                style={{ height: 26, fontSize: 12 }}
              >
                {isEn ? '← Docs' : '← 返回文档站'}
              </a>
              <a
                className="btn"
                href="https://github.com/ai-pier/pier"
                target="_blank"
                rel="noopener noreferrer"
                style={{ height: 26, fontSize: 12 }}
              >
                GitHub
              </a>
            </>
          ) : (
            <a className="btn" href="/" style={{ height: 26, fontSize: 12 }}>
              {isEn ? 'Live Workspace' : '进入真实会话'}
            </a>
          )}
        </div>
      </div>

      {!compact ? (
        <>
          <div
            className="showcase-cards"
            role="navigation"
            aria-label={isEn ? 'Switch showcase paradigm' : '切换样板间设计范式'}
          >
            {specs.map((spec) => {
              const active = spec.id === view;
              return (
                <button
                  type="button"
                  key={spec.id}
                  data-testid={'showcase-card-' + spec.id}
                  aria-current={active ? 'page' : undefined}
                  className={'showcase-card' + (active ? ' is-active' : '')}
                  onClick={() => onSelectView(spec.id)}
                >
                  <div className="showcase-card-head">
                    <span className="showcase-card-num">{spec.index}</span>
                    <strong>{spec.name}</strong>
                    {active && (
                      <span className="showcase-active-tag">{isEn ? 'Active' : '当前'}</span>
                    )}
                  </div>
                  <div className="showcase-card-principle">{spec.principle}</div>
                  <p className="showcase-card-desc">{spec.problem}</p>
                </button>
              );
            })}
          </div>

          <div
            className="showcase-walkthrough"
            aria-label={isEn ? 'Walkthrough steps' : '本页体验指引'}
          >
            <span className="walkthrough-label">
              {isEn ? 'Try on this page:' : '怎么体验本页：'}
            </span>
            <ol>
              {current.guideSteps.map((step, idx) => (
                <li key={idx}>
                  <span>{idx + 1}.</span> {step}
                </li>
              ))}
            </ol>
          </div>
        </>
      ) : (
        <div className="showcase-compact-bar">
          {specs.map((spec) => (
            <button
              type="button"
              key={spec.id}
              className={'triage-tab' + (spec.id === view ? ' is-active-compact' : '')}
              aria-pressed={spec.id === view}
              onClick={() => onSelectView(spec.id)}
            >
              {spec.index} · {spec.name}
            </button>
          ))}
          <span className="showcase-compact-note">
            {isEn ? 'Idea: ' : '设计理念：'}
            {current.principle}
          </span>
        </div>
      )}
    </section>
  );
}
