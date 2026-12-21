import { Icon } from '../../Icon.tsx';
import type { UiLocale } from '../../i18n.tsx';
import type { DocSlug } from '../catalog.ts';
import { archLayers } from '../arch-data-layers.ts';
import { engineeringInvariants, intrusionModes } from '../arch-data-deep.ts';
import type {
  IntrusionModeId,
  IntrusionModeSpec,
  IntrusionStageDetail,
  IntrusionStageId,
  InvariantItem,
  LayerId,
} from '../arch-types.ts';

export function IntrusionCanvas({
  locale,
  modeId,
  stageId,
  onChangeMode,
  onSelectStage,
}: {
  locale: UiLocale;
  modeId: IntrusionModeId;
  stageId: IntrusionStageId;
  onChangeMode: (next: IntrusionModeId) => void;
  onSelectStage: (stage: IntrusionStageId) => void;
}) {
  const isEn = locale === 'en';
  const mode = intrusionModes.find((m) => m.id === modeId) ?? intrusionModes[0]!;
  const activeStage = mode.stages.find((s) => s.id === stageId) ?? mode.stages[0]!;

  return (
    <div className="arch-canvas-card" data-testid="arch-view-intrusion">
      <div className="arch-canvas-head">
        <span className="arch-kicker">
          <Icon name="sparkles" size={13} />
          <span>{isEn ? 'Compare Session Modes Live' : '实时切换对比两种会话模式'}</span>
        </span>
        <span className={`arch-badge tone-${mode.tone}`}>{mode.badge[locale]}</span>
      </div>

      <div
        className="arch-mode-toggle"
        role="group"
        aria-label={isEn ? 'Session intrusion mode comparison' : '会话侵入度模式切换'}
      >
        {intrusionModes.map((item) => {
          const active = item.id === mode.id;
          return (
            <button
              key={item.id}
              type="button"
              className={'arch-mode-btn' + (active ? ' is-active' : '')}
              data-testid={`arch-mode-${item.id}`}
              aria-pressed={active}
              onClick={() => onChangeMode(item.id)}
            >
              <strong>{item.label[locale]}</strong>
              <span>{item.badge[locale]}</span>
            </button>
          );
        })}
      </div>

      <div className="arch-metric-grid" data-testid="arch-intrusion-metrics">
        {mode.metrics.map((metric) => (
          <div key={metric.label.en} className={`arch-metric-card tone-${metric.tone}`}>
            <span className="arch-metric-label">{metric.label[locale]}</span>
            <strong className="arch-metric-val">{metric.value[locale]}</strong>
          </div>
        ))}
      </div>

      <div className="arch-stage-grid">
        {mode.stages.map((stage) => {
          const isSelected = stage.id === activeStage.id;
          return (
            <button
              key={stage.id}
              type="button"
              className={
                'arch-stage-card' + (isSelected ? ' is-selected' : '') + ` tone-${stage.tone}`
              }
              data-testid={`arch-intrusion-stage-${stage.id}`}
              aria-pressed={isSelected}
              onClick={() => onSelectStage(stage.id)}
            >
              <div className="arch-stage-top">
                <span className="arch-node-icon">
                  <Icon name={stage.icon} size={14} />
                </span>
                <span className={`arch-badge tone-${stage.tone}`}>{stage.badge[locale]}</span>
              </div>
              <strong>{stage.title[locale]}</strong>
              <p>{stage.summary[locale]}</p>
            </button>
          );
        })}
      </div>

      <div className="arch-wire-box" data-testid="arch-intrusion-wire">
        <div className="arch-wire-head">
          <span>{activeStage.wireSampleLabel[locale]}</span>
          <code>{mode.id === 'standalone' ? '0 B system prompt' : 'pull-first · isolated'}</code>
        </div>
        <pre>
          <code>{activeStage.wireSample[locale]}</code>
        </pre>
      </div>
    </div>
  );
}

export function IntrusionInspector({
  locale,
  mode,
  stage,
  onToggleMode,
  onNavigateDoc,
}: {
  locale: UiLocale;
  mode: IntrusionModeSpec;
  stage: IntrusionStageDetail;
  onToggleMode: () => void;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const isEn = locale === 'en';
  const otherModeLabel =
    mode.id === 'standalone'
      ? isEn
        ? 'Compare with Matters Collaboration →'
        : '切换对比：事项协作模式 →'
      : isEn
        ? 'Compare with Standalone (Default) →'
        : '切换对比：普通独立会话（默认）→';

  return (
    <div className="arch-inspector-body" data-testid="arch-inspector-intrusion">
      <div className="arch-inspector-head">
        <div className="arch-inspector-badges">
          <span className={`arch-badge tone-${mode.tone}`}>{mode.label[locale]}</span>
          <span className={`arch-badge tone-${stage.tone}`}>{stage.badge[locale]}</span>
        </div>
        <h3>{stage.title[locale]}</h3>
        <p>{stage.summary[locale]}</p>
      </div>

      <section className="arch-detail-block">
        <h4>
          {isEn ? 'Why Native Model Quality Stays Intact' : '为什么不伤模型效果且随时可切回原生'}
        </h4>
        <ul className="arch-bullet-list">
          {stage.bullets[locale].map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Codebase Primitives' : '底层真实原语'}</h4>
        <div className="arch-code-pills">
          {stage.primitives.map((entry) => (
            <code key={entry}>{entry}</code>
          ))}
        </div>
      </section>

      <section className="arch-redline-box is-calm">
        <div className="arch-redline-head">
          <Icon name="check" size={13} />
          <strong>{isEn ? 'Mode Summary' : '当前模式核心结论'}</strong>
        </div>
        <p>{mode.summary[locale]}</p>
      </section>

      <div className="arch-inspector-footer arch-footer-stack">
        <button type="button" className="btn arch-doc-link-btn" onClick={onToggleMode}>
          <span>{otherModeLabel}</span>
        </button>
        <button
          type="button"
          className="quiet-link-btn"
          onClick={() => onNavigateDoc(mode.docSlug)}
        >
          <span>{mode.docLabel[locale]}</span>
        </button>
      </div>
    </div>
  );
}

export function InvariantsCanvas({
  locale,
  selectedId,
  onSelectInvariant,
}: {
  locale: UiLocale;
  selectedId: string;
  onSelectInvariant: (id: string) => void;
}) {
  const isEn = locale === 'en';
  const active =
    engineeringInvariants.find((item) => item.id === selectedId) ?? engineeringInvariants[0]!;
  const activeLayers = new Set<LayerId>(active.layers);

  return (
    <div className="arch-canvas-card" data-testid="arch-view-invariants">
      <div className="arch-canvas-head">
        <span className="arch-kicker">
          <Icon name="shield" size={13} />
          <span>{isEn ? 'Affected Architecture Layers' : '联动高亮：守卫该不变量的架构层'}</span>
        </span>
        <span className="arch-meta-pill">
          {isEn
            ? `${active.layers.length} / ${archLayers.length} layers active`
            : `命中 ${active.layers.length} / ${archLayers.length} 层`}
        </span>
      </div>

      <div className="arch-mini-layers" data-testid="arch-invariants-layer-map">
        {archLayers.map((layer) => {
          const lit = activeLayers.has(layer.id);
          return (
            <div
              key={layer.id}
              className={'arch-mini-layer' + (lit ? ' is-lit' : ' is-dim')}
              data-testid={`arch-inv-layer-${layer.id}`}
              data-active={lit ? 'true' : 'false'}
            >
              <span className="arch-tier-badge">{layer.tier}</span>
              <strong>{layer.title[locale]}</strong>
            </div>
          );
        })}
      </div>

      <div className="arch-inv-list">
        {engineeringInvariants.map((item) => {
          const isSelected = item.id === active.id;
          return (
            <button
              key={item.id}
              type="button"
              className={
                'arch-inv-card' + (isSelected ? ' is-selected' : '') + ` tone-${item.tone}`
              }
              data-testid={`arch-invariant-${item.id}`}
              aria-pressed={isSelected}
              onClick={() => onSelectInvariant(item.id)}
            >
              <div className="arch-inv-top">
                <div className="arch-inv-left">
                  <span className="arch-step-badge">{item.num}</span>
                  <span className={`arch-badge tone-${item.tone}`}>{item.badge[locale]}</span>
                </div>
                <div className="arch-inv-layer-tags">
                  {item.layers.map((layerId) => {
                    const match = archLayers.find((l) => l.id === layerId);
                    return (
                      <span key={layerId} className="arch-layer-mini-tag">
                        {match?.tier ?? layerId}
                      </span>
                    );
                  })}
                </div>
              </div>
              <strong>{item.title[locale]}</strong>
              <p>{item.summary[locale]}</p>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function InvariantInspector({
  locale,
  invariant,
  onJumpToLayer,
  onNavigateDoc,
}: {
  locale: UiLocale;
  invariant: InvariantItem;
  onJumpToLayer: (layerId: LayerId) => void;
  onNavigateDoc: (slug: DocSlug) => void;
}) {
  const isEn = locale === 'en';
  return (
    <div className="arch-inspector-body" data-testid="arch-inspector-invariants">
      <div className="arch-inspector-head">
        <div className="arch-inspector-badges">
          <span className={`arch-badge tone-${invariant.tone}`}>
            {isEn ? `Invariant ${invariant.num}` : `不变量 ${invariant.num}`}
          </span>
          <span className="arch-meta-pill">{invariant.badge[locale]}</span>
        </div>
        <h3>{invariant.title[locale]}</h3>
        <p>{invariant.summary[locale]}</p>
      </div>

      <section className="arch-detail-block">
        <h4>
          {isEn ? 'Enforced Across Layers (Click to Inspect)' : '负责落地的架构层（点击跳转）'}
        </h4>
        <div className="arch-jump-chips">
          {invariant.layers.map((layerId) => {
            const match = archLayers.find((l) => l.id === layerId);
            if (!match) return null;
            return (
              <button
                key={layerId}
                type="button"
                className="arch-jump-chip"
                onClick={() => onJumpToLayer(layerId)}
              >
                <span className="arch-tier-badge">{match.tier}</span>
                <span>{match.title[locale]}</span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Enforcement Mechanism' : '落地与校验机制'}</h4>
        <ul className="arch-bullet-list">
          {invariant.mechanism[locale].map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>

      <section className="arch-detail-block">
        <h4>{isEn ? 'Real Code & Test Anchors' : '真实代码与门禁测试锚点'}</h4>
        <div className="arch-code-pills">
          {invariant.codeAnchors.map((anchor) => (
            <code key={anchor}>{anchor}</code>
          ))}
        </div>
      </section>

      <section className="arch-redline-box">
        <div className="arch-redline-head">
          <Icon name="shield" size={13} />
          <strong>{isEn ? 'What This Invariant Prevents' : '防范的风险'}</strong>
        </div>
        <p>{invariant.prevents[locale]}</p>
      </section>

      <div className="arch-inspector-footer">
        <button
          type="button"
          className="btn arch-doc-link-btn"
          onClick={() => onNavigateDoc(invariant.docSlug)}
        >
          <span>{invariant.docLabel[locale]}</span>
        </button>
      </div>
    </div>
  );
}
