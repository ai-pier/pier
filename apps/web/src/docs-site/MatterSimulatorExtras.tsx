import { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon.tsx';
import type { UiLocale } from '../i18n.tsx';
import type { DocsOverlayManifest, QuickStartTab } from './catalog.ts';
import {
  buildSetupRecommendation,
  VERIFIED_BENCHMARKS,
  type MachineChoice,
  type PainChoice,
  type RoleChoice,
  type SimulatorMetricDelta,
} from './matter-simulator-data.ts';

interface MatterSimulatorExtrasProps {
  locale: UiLocale;
  isEn: boolean;
  metrics: SimulatorMetricDelta;
  overlay: DocsOverlayManifest | null;
  quickStartTabs: readonly QuickStartTab[];
  demoHref: (view?: 'console' | 'mesh') => string;
  onJumpQuickStart: () => void;
}

export function MatterSimulatorExtras({
  locale,
  isEn,
  metrics,
  overlay,
  quickStartTabs,
  demoHref,
  onJumpQuickStart,
}: MatterSimulatorExtrasProps) {
  const [activeBenchmarkId, setActiveBenchmarkId] = useState<string>(VERIFIED_BENCHMARKS[0].id);
  const [role, setRole] = useState<RoleChoice>('all');
  const [machines, setMachines] = useState<MachineChoice>('multi');
  const [pain, setPain] = useState<PainChoice>('context');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const activeBenchmark =
    VERIFIED_BENCHMARKS.find((b) => b.id === activeBenchmarkId) ?? VERIFIED_BENCHMARKS[0];
  const recommendation = buildSetupRecommendation(
    role,
    machines,
    pain,
    quickStartTabs,
    overlay,
    locale,
  );

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(recommendation.command)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      })
      .catch(() => {
        setCopied(false);
      });
  };

  return (
    <div className="msim-extras">
      {/* Live comparison telemetry bar */}
      <div className="msim-metrics-bar" data-testid="msim-metrics-bar">
        <div className="msim-metric-cell">
          <span className="msim-metric-label">
            {isEn ? 'Manual Window Switches' : '人肉切窗口 / 贴背景'}
          </span>
          <div className="msim-metric-compare">
            <span className="is-old">
              {isEn ? `Manual: ${metrics.manualSwitches}` : `传统多开 ${metrics.manualSwitches} 次`}
            </span>
            <span className="msim-metric-arrow">→</span>
            <strong className="is-good" data-testid="msim-metric-switches">
              {isEn ? `AI Pier: ${metrics.pierSwitches}` : `AI Pier ${metrics.pierSwitches} 次`}
            </strong>
          </div>
        </div>

        <div className="msim-metric-cell">
          <span className="msim-metric-label">
            {isEn ? 'Coordinator Blocking' : '主对话阻塞等待'}
          </span>
          <div className="msim-metric-compare">
            <span className="is-old">{isEn ? 'Serial 4 turns' : '串行等 4 轮'}</span>
            <span className="msim-metric-arrow">→</span>
            <strong className="is-good">{isEn ? '0s Non-Blocking' : '0 秒阻塞'}</strong>
          </div>
        </div>

        <div className="msim-metric-cell">
          <span className="msim-metric-label">
            {isEn ? 'Human Decisions Needed' : '关键介入拍板'}
          </span>
          <div className="msim-metric-compare">
            <strong className="is-good" data-testid="msim-metric-decisions">
              {isEn
                ? `${metrics.humanDecisions} focused tap${metrics.humanDecisions === 1 ? '' : 's'}`
                : `仅 ${metrics.humanDecisions} 次关键拍板`}
            </strong>
          </div>
        </div>

        <div className="msim-metric-cell">
          <span className="msim-metric-label">
            {isEn ? 'Implicit xhigh Blocked' : '拦截隐式 xhigh 继承'}
          </span>
          <div className="msim-metric-compare">
            <strong className="is-good" data-testid="msim-metric-xhigh">
              {isEn
                ? `${metrics.blockedXhighInherits} guarded`
                : `拦截 ${metrics.blockedXhighInherits} 次`}
            </strong>
          </div>
        </div>
      </div>

      {/* Verified v0.16.x production benchmarks */}
      <div className="msim-benchmarks" data-testid="msim-benchmarks">
        <div className="msim-bench-head">
          <span className="msim-bench-kicker">
            {isEn ? 'v0.16.x Verified Production Benchmarks' : 'v0.16.x 已核验一手实测数据'}
          </span>
          <span className="msim-bench-evidence" data-testid="msim-bench-evidence">
            {activeBenchmark.evidence[locale]}
          </span>
        </div>
        <div
          className="msim-bench-grid"
          role="group"
          aria-label={isEn ? 'Verified benchmarks' : '实测基准'}
        >
          {VERIFIED_BENCHMARKS.map((item) => {
            const active = item.id === activeBenchmark.id;
            return (
              <button
                key={item.id}
                type="button"
                className={'msim-bench-pill' + (active ? ' is-active' : '')}
                aria-pressed={active}
                data-testid={`msim-bench-${item.id}`}
                onClick={() => setActiveBenchmarkId(item.id)}
              >
                <strong>{item.value}</strong>
                <span>{item.label[locale]}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Lightweight 3-question setup recommender */}
      <div className="msim-recommender" data-testid="msim-recommender">
        <div className="msim-rec-head">
          <div>
            <h3>
              {isEn
                ? 'Ready to Try? Generate Your 1-Line Setup'
                : '体验够了？3 步点选生成你的 1 行安装命令'}
            </h3>
            <p>{recommendation.summary[locale]}</p>
          </div>
          <div className="msim-rec-links">
            <a href={demoHref()} className="btn btn-primary msim-rec-demo-btn">
              <Icon name="sparkles" size={13} />
              <span>{isEn ? 'Open Fullscreen /demo/ →' : '进入全屏 /demo/ 深度玩 →'}</span>
            </a>
            <button type="button" className="quiet-link-btn" onClick={onJumpQuickStart}>
              {isEn ? 'All setup modes ↓' : '查看全部安装方式 ↓'}
            </button>
          </div>
        </div>

        <div className="msim-rec-questions">
          <div className="msim-rec-group">
            <span className="msim-rec-q-label">{isEn ? '1. Primary focus' : '1. 最常做的事'}</span>
            <div
              className="msim-rec-chips"
              role="group"
              aria-label={isEn ? 'Primary focus' : '最常做的事'}
            >
              {(
                [
                  ['dev', { zh: '多线写代码', en: 'Parallel Dev' }],
                  ['research', { zh: '调研与写文档', en: 'Research & Docs' }],
                  ['ops', { zh: '盯群与值班', en: 'Group Triage' }],
                  ['all', { zh: '全都要', en: 'All-in-One' }],
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={'msim-chip' + (role === val ? ' is-active' : '')}
                  aria-pressed={role === val}
                  data-testid={`msim-q-role-${val}`}
                  onClick={() => setRole(val)}
                >
                  {lbl[locale]}
                </button>
              ))}
            </div>
          </div>

          <div className="msim-rec-group">
            <span className="msim-rec-q-label">{isEn ? '2. Machines' : '2. 几台机器'}</span>
            <div
              className="msim-rec-chips"
              role="group"
              aria-label={isEn ? 'Machines' : '几台机器'}
            >
              {(
                [
                  ['single', { zh: '1 台本机', en: 'Single Machine' }],
                  ['multi', { zh: 'Mac + Linux 开发机', en: 'Mac + Linux Boxes' }],
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={'msim-chip' + (machines === val ? ' is-active' : '')}
                  aria-pressed={machines === val}
                  data-testid={`msim-q-machine-${val}`}
                  onClick={() => setMachines(val)}
                >
                  {lbl[locale]}
                </button>
              ))}
            </div>
          </div>

          <div className="msim-rec-group">
            <span className="msim-rec-q-label">{isEn ? '3. Biggest pain' : '3. 最想解决'}</span>
            <div
              className="msim-rec-chips"
              role="group"
              aria-label={isEn ? 'Biggest pain' : '最想解决'}
            >
              {(
                [
                  ['context', { zh: '反复贴背景', en: 'Copy-Paste Context' }],
                  ['quota', { zh: '周中额度见底', en: 'Quota Burn' }],
                  ['mobile', { zh: '离桌没法推进', en: 'Mobile Continuity' }],
                ] as const
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={'msim-chip' + (pain === val ? ' is-active' : '')}
                  aria-pressed={pain === val}
                  data-testid={`msim-q-pain-${val}`}
                  onClick={() => setPain(val)}
                >
                  {lbl[locale]}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="msim-rec-output">
          <div className="msim-rec-tags">
            {recommendation.modules[locale].map((mod) => (
              <span key={mod} className="msim-mod-tag">
                {mod}
              </span>
            ))}
          </div>
          <div className="msim-rec-cmd-row">
            <code data-testid="msim-rec-cmd">{recommendation.command}</code>
            <button
              type="button"
              className="docs-copy-btn"
              data-testid="msim-rec-copy"
              onClick={handleCopy}
            >
              <Icon name={copied ? 'check' : 'copy'} size={12} />
              <span>
                {copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy 1-Line' : '复制 1 行命令'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
