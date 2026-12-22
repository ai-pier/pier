import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { appBase, isStandaloneShowcase } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  resolveActiveShowcaseStep,
  showcaseStepsByLocale,
  showcaseTaglineByLocale,
  type ShowcaseStepSpec,
} from './docs-site/showcase/showcase-scenarios.ts';

export function ShowcaseGuide({
  view,
  selectedSessionId,
  onSelectStep,
  onOpenProtocol,
}: {
  view: string;
  selectedSessionId?: string;
  onSelectStep(step: ShowcaseStepSpec): void;
  onOpenProtocol(): void;
}) {
  const { locale, isEn, setLocale } = useLocale();
  const [compact, setCompact] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches,
  );
  const specs = showcaseStepsByLocale[locale];
  const activeStepId = resolveActiveShowcaseStep(view, selectedSessionId);
  const current = specs.find((s) => s.id === activeStepId) ?? specs[0];

  return (
    <section
      className="showcase-strip"
      aria-label={isEn ? 'Interactive showcase guide' : '能力样板间导览'}
    >
      <div className="showcase-strip-top">
        <div className="showcase-strip-intro">
          <span className="showcase-kicker">
            {isEn ? 'AI Pier v0.16 Showcase' : 'AI Pier v0.16 能力样板间'}
          </span>
          <span className="showcase-tagline">{showcaseTaglineByLocale[locale]}</span>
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
              {compact ? (isEn ? 'Show Guide' : '展开导览') : isEn ? 'Collapse Guide' : '收起导览'}
            </span>
          </button>
          {isStandaloneShowcase() ? (
            <>
              <a
                className="btn btn-primary"
                href={`${appBase()}?lang=${locale}#quick-start-tabs`}
                style={{ height: 26, fontSize: 12 }}
              >
                {isEn ? 'Install in 1 Min →' : '1 分钟装到本机 →'}
              </a>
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
            className="showcase-cards is-three-col"
            role="navigation"
            aria-label={isEn ? 'Switch showcase highlight' : '切换样板间核心体验'}
          >
            {specs.map((spec) => {
              const active = spec.id === activeStepId;
              return (
                <button
                  type="button"
                  key={spec.id}
                  data-testid={'showcase-card-' + spec.id}
                  aria-current={active ? 'page' : undefined}
                  className={'showcase-card' + (active ? ' is-active' : '')}
                  onClick={() => onSelectStep(spec)}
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
              data-testid={'showcase-card-' + spec.id}
              className={'triage-tab' + (spec.id === activeStepId ? ' is-active-compact' : '')}
              aria-pressed={spec.id === activeStepId}
              onClick={() => onSelectStep(spec)}
            >
              {spec.index} · {spec.name}
            </button>
          ))}
          <span className="showcase-compact-note">{current.principle}</span>
        </div>
      )}
    </section>
  );
}
