import { useState } from 'react';
import { Icon } from './Icon.tsx';
import { appBase, isStandaloneShowcase } from './environment.ts';
import { useLocale } from './i18n.tsx';
import {
  resolveActiveShowcaseStep,
  showcaseStepsByLocale,
  type ShowcaseStepSpec,
} from './docs-site/showcase/showcase-scenarios.ts';

export function ShowcaseGuide({
  view,
  selectedSessionId,
  activeStepOverride,
  onSelectStep,
  onOpenProtocol,
}: {
  view: string;
  selectedSessionId?: string;
  activeStepOverride?: ShowcaseStepSpec['id'];
  onSelectStep(step: ShowcaseStepSpec): void;
  onOpenProtocol(): void;
}) {
  const { locale, isEn, setLocale } = useLocale();
  const [compact, setCompact] = useState(true);
  const specs = showcaseStepsByLocale[locale];
  const activeStepId = activeStepOverride ?? resolveActiveShowcaseStep(view, selectedSessionId);
  const standalone = isStandaloneShowcase();

  return (
    <section
      className={'showcase-strip' + (compact ? ' is-compact' : ' is-expanded')}
      data-testid="showcase-strip"
      aria-label={isEn ? 'Interactive showcase guide' : '能力样板间导览'}
    >
      <div className="showcase-strip-bar">
        <div className="showcase-strip-left">
          <span className="showcase-kicker">{isEn ? 'AI Pier Demo' : 'AI Pier 样板间'}</span>

          <div
            className="showcase-pills-wrap"
            role="navigation"
            aria-label={isEn ? 'Switch showcase highlight' : '切换样板间核心体验'}
          >
            <div className="showcase-pills">
              {specs.map((spec) => {
                const active = spec.id === activeStepId;
                return (
                  <button
                    type="button"
                    key={spec.id}
                    data-testid={'showcase-card-' + spec.id}
                    aria-current={active ? 'page' : undefined}
                    className={'showcase-pill' + (active ? ' is-active' : '')}
                    onClick={() => onSelectStep(spec)}
                  >
                    <span className="showcase-pill-num">{spec.index}</span>
                    <span className="showcase-pill-label-desktop">{spec.compactName}</span>
                    <span className="showcase-pill-label-mobile">{spec.shortName}</span>
                  </button>
                );
              })}
            </div>
          </div>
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
              中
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

          <button
            type="button"
            className="quiet-link-btn showcase-guide-btn"
            data-testid="showcase-guide-toggle"
            aria-expanded={!compact}
            onClick={() => setCompact((v) => !v)}
          >
            <Icon name={compact ? 'chevronDown' : 'chevronRight'} size={13} />
            <span>{compact ? (isEn ? 'Guide' : '导览') : isEn ? 'Hide' : '收起'}</span>
          </button>

          {standalone ? (
            <>
              <a
                className="btn btn-primary showcase-action-btn showcase-install-top"
                href={`${appBase()}?lang=${locale}#quick-start-tabs`}
              >
                {isEn ? '1-Min Install' : '1 分钟安装'}
              </a>
              <a
                className="btn showcase-action-btn showcase-docs-link"
                href={`${appBase()}?lang=${locale}`}
              >
                {isEn ? '← Docs' : '← 文档'}
              </a>
            </>
          ) : (
            <a className="btn showcase-action-btn" href="/">
              {isEn ? 'Live Workspace' : '进入真实会话'}
            </a>
          )}
        </div>
      </div>

      {!compact && (
        <div className="showcase-drawer" data-testid="showcase-guide-drawer">
          <div className="showcase-cards is-four-col">
            {specs.map((spec) => {
              const active = spec.id === activeStepId;
              return (
                <button
                  type="button"
                  key={spec.id}
                  data-testid={'showcase-drawer-card-' + spec.id}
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
                  <p className="showcase-card-hint">{spec.actionHint}</p>
                </button>
              );
            })}
          </div>
          <div className="showcase-drawer-foot">
            {standalone && (
              <a
                className="btn btn-primary showcase-action-btn showcase-drawer-install-mobile"
                href={`${appBase()}?lang=${locale}#quick-start-tabs`}
              >
                {isEn ? '1-Min Install' : '1 分钟安装'}
              </a>
            )}
            <button type="button" className="quiet-link-btn" onClick={onOpenProtocol}>
              <Icon name="code" size={13} />
              <span>{isEn ? 'Open Substrate' : '查看底层原语'}</span>
            </button>
            {standalone && (
              <a
                className="quiet-link-btn"
                href="https://github.com/ai-pier/pier"
                target="_blank"
                rel="noopener noreferrer"
              >
                GitHub ↗
              </a>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
