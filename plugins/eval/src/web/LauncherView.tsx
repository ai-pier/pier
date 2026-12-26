import { useMemo, useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { EvalPresetsResponse } from '../client.ts';
import {
  pricingCatalogSchema,
  type EvalHarness,
  type EvalPresetId,
  type EvalRunMode,
  type EvalSubject,
  type StartEvalRunInput,
} from '../model.ts';
import type { DiscoveredProvider } from '../provider-discovery.ts';

export interface LauncherViewProps {
  locale: 'zh' | 'en';
  theme?: 'light' | 'dark';
  presetsData: EvalPresetsResponse | null;
  providers: readonly DiscoveredProvider[];
  busy: boolean;
  onStart(input: StartEvalRunInput): Promise<void>;
}

const samplePricingJson = JSON.stringify(
  {
    name: 'Custom Multiplier Catalog',
    currency: 'x',
    entries: [
      { modelPattern: 'flash', multiplier: 1.0 },
      { modelPattern: 'pro', multiplier: 7.5 },
    ],
  },
  null,
  2,
);

export function LauncherView({
  locale,
  theme = 'light',
  presetsData,
  providers,
  busy,
  onStart,
}: LauncherViewProps) {
  const isZh = locale === 'zh';
  const [preset, setPreset] = useState<EvalPresetId>('quick');
  const [mode, setMode] = useState<EvalRunMode>('dry-run');
  const [runName, setRunName] = useState('');
  const [customProvider, setCustomProvider] = useState('openai');
  const [customHarness, setCustomHarness] = useState<EvalHarness>('codex');
  const [customModel, setCustomModel] = useState('gpt-5');
  const [selectedSubjects, setSelectedSubjects] = useState<EvalSubject[]>([
    {
      id: 'codex-baseline',
      label: 'codex / baseline-model',
      providerId: 'local-default',
      harness: 'codex',
      model: 'baseline-model',
      effort: 'high',
      isBaseline: true,
    },
  ]);
  const [baselineId, setBaselineId] = useState('codex-baseline');
  const [pricingText, setPricingText] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const discoveredCandidates = useMemo(() => {
    const out: EvalSubject[] = [];
    for (const p of providers) {
      const models = p.models.length > 0 ? p.models : ['default'];
      for (const m of models) {
        out.push({
          id: `${p.id}-${p.defaultHarness}-${m}`.replace(/[^a-zA-Z0-9._-]/g, '-'),
          label: `${p.defaultHarness} / ${m} (${p.name})`,
          providerId: p.id,
          harness: p.defaultHarness,
          model: m,
          effort: 'high',
        });
      }
    }
    return out;
  }, [providers]);

  const toggleSubject = (subject: EvalSubject) => {
    setSelectedSubjects((prev) => {
      const exists = prev.some((s) => s.id === subject.id);
      if (exists) return prev.filter((s) => s.id !== subject.id);
      return [...prev, subject];
    });
  };

  const addManualSubject = () => {
    const model = customModel.trim();
    const providerId = customProvider.trim() || 'custom';
    if (!model) return;
    const id = `${providerId}-${customHarness}-${model}`.replace(/[^a-zA-Z0-9._-]/g, '-');
    if (selectedSubjects.some((s) => s.id === id)) return;
    setSelectedSubjects((prev) => [
      ...prev,
      {
        id,
        label: `${customHarness} / ${model}`,
        providerId,
        harness: customHarness,
        model,
        effort: 'high',
      },
    ]);
  };

  const handleSubmit = async () => {
    setValidationError(null);
    if (selectedSubjects.length === 0) {
      setValidationError(
        isZh ? '请至少选择一个待测模型。' : 'Select at least one candidate model.',
      );
      return;
    }
    let pricingCatalog: StartEvalRunInput['pricingCatalog'];
    if (pricingText.trim()) {
      try {
        pricingCatalog = pricingCatalogSchema.parse(JSON.parse(pricingText));
      } catch (err) {
        setValidationError(
          `${isZh ? '定价 JSON 格式错误' : 'Invalid pricing JSON'}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    }
    await onStart({
      name: runName.trim() || undefined,
      preset,
      mode,
      subjects: selectedSubjects.map((s) => ({ ...s, isBaseline: s.id === baselineId })),
      baselineSubjectId: baselineId || selectedSubjects[0]?.id,
      pricingCatalog,
    });
  };

  return (
    <div className="peval-grid-2">
      <section className="peval-card">
        <h3>{isZh ? '评测预设与模式' : 'Preset & Execution Mode'}</h3>
        <div className="peval-preset-list">
          {(presetsData?.presets ?? []).map((p) => (
            <button
              key={p.id}
              type="button"
              className={`peval-preset-card ${preset === p.id ? 'is-selected' : ''}`}
              onClick={() => setPreset(p.id)}
            >
              <div className="peval-preset-head">
                <strong>{p.label}</strong>
                <span>~{p.estimatedMinutes}m</span>
              </div>
              <p>{p.description}</p>
              <small>
                Coord: {p.coordinatorScenarios.length} · Worker: {p.workerTracks.length}
              </small>
            </button>
          ))}
        </div>

        <div className="peval-field">
          <label htmlFor="peval-run-name">
            {isZh ? '批次名称（可选）' : 'Run Name (optional)'}
          </label>
          <input
            id="peval-run-name"
            type="text"
            value={runName}
            placeholder={isZh ? '例如：双端对比回归' : 'e.g. Dual-harness regression'}
            onChange={(e) => setRunName(e.target.value)}
          />
        </div>

        <div className="peval-field">
          <label>{isZh ? '执行模式' : 'Execution Mode'}</label>
          <div className="peval-segmented">
            <button
              type="button"
              className={mode === 'dry-run' ? 'is-active' : ''}
              onClick={() => setMode('dry-run')}
            >
              {isZh ? 'Dry-Run 离线模拟（零费用）' : 'Dry-Run Offline (0 cost)'}
            </button>
            <button
              type="button"
              className={mode === 'live' ? 'is-active' : ''}
              onClick={() => setMode('live')}
            >
              {isZh ? 'Live 真实调用' : 'Live Provider Run'}
            </button>
          </div>
        </div>

        <div className="peval-field">
          <label htmlFor="peval-pricing">
            {isZh
              ? '自定义定价 / 倍率 JSON（可选）'
              : 'Custom Pricing / Multiplier JSON (optional)'}
          </label>
          <textarea
            id="peval-pricing"
            rows={5}
            value={pricingText}
            placeholder={samplePricingJson}
            onChange={(e) => setPricingText(e.target.value)}
          />
        </div>
      </section>

      <section className="peval-card">
        <h3>{isZh ? '待测模型与基线选择' : 'Candidate Models & Baseline'}</h3>
        <div className="peval-subhead">
          {isZh
            ? `已自动发现本机 Provider：${providers.length} 个`
            : `Auto-discovered local providers: ${providers.length}`}
        </div>
        {discoveredCandidates.length > 0 ? (
          <div className="peval-chip-list">
            {discoveredCandidates.map((c) => {
              const checked = selectedSubjects.some((s) => s.id === c.id);
              return (
                <button
                  key={c.id}
                  type="button"
                  className={`peval-chip ${checked ? 'is-checked' : ''}`}
                  onClick={() => toggleSubject(c)}
                >
                  {checked ? '✓ ' : '+ '}
                  {c.label}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="peval-manual-row">
          <input
            type="text"
            value={customProvider}
            onChange={(e) => setCustomProvider(e.target.value)}
            placeholder="providerId"
          />
          <PierSelect
            ariaLabel={isZh ? '选择 Harness' : 'Select Harness'}
            value={customHarness}
            variant="compact"
            theme={theme}
            locale={locale}
            options={[
              { value: 'codex', label: 'codex' },
              { value: 'claude', label: 'claude' },
              { value: 'generic', label: 'generic' },
            ]}
            onChange={(nextValue) => setCustomHarness(nextValue as EvalHarness)}
          />
          <input
            type="text"
            value={customModel}
            onChange={(e) => setCustomModel(e.target.value)}
            placeholder="model-id"
          />
          <button type="button" className="peval-btn" onClick={addManualSubject}>
            {isZh ? '添加' : 'Add'}
          </button>
        </div>

        <ul className="peval-selected-list">
          {selectedSubjects.map((s) => (
            <li key={s.id}>
              <label>
                <input
                  type="radio"
                  name="baseline"
                  checked={baselineId === s.id}
                  onChange={() => setBaselineId(s.id)}
                />
                <span>{s.label}</span>
                {baselineId === s.id ? (
                  <em className="peval-badge">{isZh ? '基线' : 'Baseline'}</em>
                ) : null}
              </label>
              <button type="button" className="peval-btn-link" onClick={() => toggleSubject(s)}>
                {isZh ? '移除' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>

        {validationError ? (
          <div className="peval-alert peval-alert-error">{validationError}</div>
        ) : null}

        <button
          type="button"
          className="peval-btn peval-btn-primary peval-btn-full"
          disabled={busy}
          onClick={() => void handleSubmit()}
        >
          {busy
            ? isZh
              ? '启动中...'
              : 'Starting...'
            : isZh
              ? `启动评测 (${selectedSubjects.length} 个模型 · ${mode})`
              : `Start Evaluation (${selectedSubjects.length} models · ${mode})`}
        </button>
      </section>
    </div>
  );
}
