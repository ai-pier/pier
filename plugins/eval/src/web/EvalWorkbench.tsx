import { useCallback, useEffect, useMemo, useState } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { EvalClient, type EvalPresetsResponse, type EvalRequester } from '../client.ts';
import type {
  AppliedProfileRecord,
  EvalRunRecord,
  EvalUnitRecord,
  StartEvalRunInput,
} from '../model.ts';
import type { DiscoveredProvider } from '../provider-discovery.ts';
import type { EvalRunReport } from '../report.ts';
import { ApplyProfileView } from './ApplyProfileView.tsx';
import { LauncherView } from './LauncherView.tsx';
import { MonitorView } from './MonitorView.tsx';
import { ReportView } from './ReportView.tsx';

type WorkbenchTab = 'launcher' | 'monitor' | 'report' | 'apply';

export interface EvalWorkbenchProps {
  client: EvalRequester;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  workspaceRevision?: number;
}

export function EvalWorkbench({
  client,
  locale,
  theme,
  workspaceRevision = 0,
}: EvalWorkbenchProps) {
  const api = useMemo(() => new EvalClient(client), [client]);
  const [tab, setTab] = useState<WorkbenchTab>('launcher');
  const [presetsData, setPresetsData] = useState<EvalPresetsResponse | null>(null);
  const [providers, setProviders] = useState<DiscoveredProvider[]>([]);
  const [runs, setRuns] = useState<EvalRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [activeRun, setActiveRun] = useState<EvalRunRecord | null>(null);
  const [activeUnits, setActiveUnits] = useState<EvalUnitRecord[]>([]);
  const [report, setReport] = useState<EvalRunReport | null>(null);
  const [appliedHistory, setAppliedHistory] = useState<AppliedProfileRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isZh = locale === 'zh';

  const loadBootstrap = useCallback(async () => {
    try {
      setError(null);
      const [presetsRes, providersRes, runsRes, appliedRes] = await Promise.all([
        api.getPresets(),
        api.listProviders(),
        api.listRuns(),
        api.listAppliedProfiles(),
      ]);
      setPresetsData(presetsRes);
      setProviders(providersRes.providers);
      setRuns(runsRes.runs);
      setAppliedHistory(appliedRes.history);
      setSelectedRunId((prev) => prev || runsRes.runs[0]?.id || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);

  const loadRunDetail = useCallback(
    async (runId: string) => {
      if (!runId) return;
      try {
        setError(null);
        const [detail, reportRes] = await Promise.all([
          api.getRunDetail(runId),
          api.getReport(runId),
        ]);
        setActiveRun(detail.run);
        setActiveUnits(detail.units);
        setReport(reportRes.report);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [api],
  );

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (selectedRunId) {
      void loadRunDetail(selectedRunId);
    }
  }, [selectedRunId, loadRunDetail]);

  // Event-driven live refresh triggered by daemon workspaceChange notifications (zero setInterval).
  useEffect(() => {
    if (workspaceRevision === 0 || !selectedRunId) return;
    if (activeRun && activeRun.status !== 'running' && activeRun.status !== 'queued') return;
    void loadRunDetail(selectedRunId);
  }, [workspaceRevision, selectedRunId, activeRun?.status, loadRunDetail]);

  const handleStartRun = async (input: StartEvalRunInput) => {
    setBusy(true);
    try {
      setError(null);
      const { run } = await api.startRun(input);
      setSelectedRunId(run.id);
      setTab('monitor');
      await loadBootstrap();
      await loadRunDetail(run.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    setBusy(true);
    try {
      setError(null);
      await api.cancelRun(runId);
      await loadRunDetail(runId);
      await loadBootstrap();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyProfile = async (input: {
    runId: string;
    tier: 'cost_efficient' | 'high_performance';
    confirm: boolean;
    preserveExisting: boolean;
  }) => {
    setBusy(true);
    try {
      setError(null);
      const { applied } = await api.applyProfile(input.runId, {
        tier: input.tier,
        confirm: input.confirm,
        preserveExisting: input.preserveExisting,
      });
      if (applied.applyMode !== 'unchanged') {
        const { history } = await api.listAppliedProfiles();
        setAppliedHistory(history);
      }
      return applied;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tabs: Array<{ id: WorkbenchTab; label: string }> = [
    { id: 'launcher', label: isZh ? '1. 配置与启动' : '1. Launcher' },
    { id: 'monitor', label: isZh ? '2. 实时监控' : '2. Monitor' },
    { id: 'report', label: isZh ? '3. 双档看板' : '3. Report' },
    { id: 'apply', label: isZh ? '4. 应用配置' : '4. Apply Profiles' },
  ];

  return (
    <div className="peval-root" data-theme={theme}>
      <header className="peval-header">
        <div className="peval-title-group">
          <h2>{isZh ? '模型评测工作台' : 'Model Evaluation Workbench'}</h2>
          <p>
            {isZh
              ? '15 场景主控状态机 (N1–N5 / S1–S7 / C1–C3) · W1–W4 隔离代码沙箱'
              : '15 Coordinator Scenarios (N1–N5 / S1–S7 / C1–C3) · W1–W4 Isolated Code Sandboxes'}
          </p>
        </div>
        <div className="peval-run-picker">
          <PierSelect
            ariaLabel={isZh ? '选择评测批次' : 'Select Evaluation Run'}
            value={selectedRunId}
            variant="compact"
            theme={theme}
            locale={locale}
            options={[
              { value: '', label: isZh ? '— 选择历史批次 —' : '— Select Run —' },
              ...runs.map((r) => ({
                value: r.id,
                label: `${r.name} [${r.status}] (${r.passedUnits}/${r.totalUnits})`,
              })),
            ]}
            onChange={(nextValue) => setSelectedRunId(nextValue)}
          />
          <button
            type="button"
            className="peval-btn peval-btn-ghost"
            onClick={() => {
              void loadBootstrap();
              if (selectedRunId) void loadRunDetail(selectedRunId);
            }}
          >
            {isZh ? '刷新' : 'Refresh'}
          </button>
        </div>
      </header>

      <nav className="peval-tabs" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`peval-tab ${tab === item.id ? 'is-active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {error ? <div className="peval-alert peval-alert-error">{error}</div> : null}

      <main className="peval-body">
        {tab === 'launcher' ? (
          <LauncherView
            locale={locale}
            theme={theme}
            presetsData={presetsData}
            providers={providers}
            busy={busy}
            onStart={handleStartRun}
          />
        ) : null}
        {tab === 'monitor' ? (
          <MonitorView
            locale={locale}
            run={activeRun}
            units={activeUnits}
            busy={busy}
            onRefresh={() => (selectedRunId ? loadRunDetail(selectedRunId) : Promise.resolve())}
            onCancel={handleCancelRun}
          />
        ) : null}
        {tab === 'report' ? <ReportView locale={locale} report={report} /> : null}
        {tab === 'apply' ? (
          <ApplyProfileView
            key={selectedRunId}
            locale={locale}
            report={report?.runId === selectedRunId ? report : null}
            history={appliedHistory}
            busy={busy}
            onApply={handleApplyProfile}
          />
        ) : null}
      </main>
    </div>
  );
}
