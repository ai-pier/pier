import { useEffect, useMemo, useState } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import {
  PierSelect,
  type PierSelectOption,
} from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { pick, resolveQuickCreateTarget, type BriefingDeviceInfo } from './types.ts';

export interface OverviewQuickCoordinatorCardProps {
  isEn: boolean;
  theme: 'light' | 'dark';
  compact: boolean;
  runtimes: readonly RuntimeSource[];
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  principalRole?: 'admin' | 'user';
  onQuickCreateWithRuntime(input: {
    agent: string;
    cwd?: string;
    deviceId?: string;
  }): Promise<void>;
  onQuickBindSession(sessionId: string): Promise<void>;
  onOpenCustomModal(): void;
}

export function OverviewQuickCoordinatorCard({
  isEn,
  theme,
  compact,
  runtimes,
  sessions,
  devices,
  principalRole,
  onQuickCreateWithRuntime,
  onQuickBindSession,
  onOpenCustomModal,
}: OverviewQuickCoordinatorCardProps) {
  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);
  const bindableSessions = useMemo(() => sessions.filter((s) => !s.archived), [sessions]);
  const createTarget = useMemo(
    () => resolveQuickCreateTarget({ sessions, devices, principalRole, isEn }),
    [sessions, devices, principalRole, isEn],
  );
  const canQuickCreateRuntime = creatableRuntimes.length > 0 && createTarget.canCreate;

  const [selectedAgent, setSelectedAgent] = useState<string>(() => creatableRuntimes[0]?.id ?? '');
  const [selectedSessionId, setSelectedSessionId] = useState<string>(() => {
    const preferred =
      bindableSessions.find((s) => s.activity.state === 'idle') ?? bindableSessions[0];
    return preferred?.id ?? '';
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedAgent && creatableRuntimes[0]) {
      setSelectedAgent(creatableRuntimes[0].id);
    }
  }, [selectedAgent, creatableRuntimes]);

  useEffect(() => {
    if (!selectedSessionId && bindableSessions[0]) {
      const preferred =
        bindableSessions.find((s) => s.activity.state === 'idle') ?? bindableSessions[0];
      setSelectedSessionId(preferred.id);
    }
  }, [selectedSessionId, bindableSessions]);

  const sessionOptions = useMemo<PierSelectOption[]>(
    () =>
      bindableSessions.map((s) => ({
        value: s.id,
        label: s.title || s.id,
        description: s.agent,
      })),
    [bindableSessions],
  );

  const handleQuickAssign = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (canQuickCreateRuntime && selectedAgent) {
        await onQuickCreateWithRuntime({
          agent: selectedAgent,
          ...(createTarget.cwd && { cwd: createTarget.cwd }),
          ...(createTarget.deviceId && { deviceId: createTarget.deviceId }),
        });
      } else if (selectedSessionId) {
        await onQuickBindSession(selectedSessionId);
      } else {
        onOpenCustomModal();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className={`pier-briefing-setup-card${compact ? ' is-compact' : ''}`}
      data-testid="briefing-quick-coordinator-card"
      aria-label={pick(isEn, '安排总览总控', 'Assign Overview Coordinator')}
    >
      <div className="pier-briefing-setup-main">
        <div className="pier-briefing-setup-icon" aria-hidden="true">
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 3l1.9 5.2L19 10l-5.1 1.8L12 17l-1.9-5.2L5 10l5.1-1.8L12 3z" />
            <path d="M19 16l.9 2.1L22 19l-2.1.9L19 22l-.9-2.1L16 19l2.1-.9L19 16z" />
          </svg>
        </div>

        <div className="pier-briefing-setup-copy">
          <div className="pier-briefing-setup-title-row">
            <h2>{pick(isEn, '安排一位总览总控', 'Assign an Overview Coordinator')}</h2>
            <span className="pier-briefing-optional-tag">{pick(isEn, '可选', 'Optional')}</span>
          </div>
          <p>
            {pick(
              isEn,
              '安排后可在这里一句话汇总跨会话进展、批量向各主控下指令，或开启早晚定时简报。',
              'Summarize progress across sessions, dispatch batch instructions in one sentence, or schedule daily digests.',
            )}
          </p>

          {!compact && (
            <ul className="pier-briefing-setup-highlights">
              <li>
                {pick(isEn, '跨会话进展汇总与拍板建议', 'Cross-session progress & decision briefs')}
              </li>
              <li>
                {pick(
                  isEn,
                  '一句话批量给各事项主控发话',
                  'One-line batch commands to matter leads',
                )}
              </li>
              <li>
                {pick(
                  isEn,
                  '支持按业务线拆分多个分管总控',
                  'Supports multiple scoped coordinators',
                )}
              </li>
            </ul>
          )}
        </div>
      </div>

      <div className="pier-briefing-setup-controls">
        {canQuickCreateRuntime && creatableRuntimes.length === 1 ? (
          <span
            className="pier-briefing-runtime-single"
            data-testid={`briefing-quick-runtime-${creatableRuntimes[0]!.id}`}
          >
            {pick(isEn, '运行引擎：', 'Runtime: ')}
            <strong>{creatableRuntimes[0]!.label}</strong>
            {createTarget.deviceName && (
              <span>
                {' · '}
                {createTarget.deviceName}
              </span>
            )}
          </span>
        ) : canQuickCreateRuntime && creatableRuntimes.length > 1 ? (
          <div
            className="pier-briefing-runtime-pills"
            role="radiogroup"
            aria-label={pick(isEn, '选择总控运行时', 'Choose coordinator runtime')}
          >
            {creatableRuntimes.slice(0, 4).map((rt) => {
              const active = selectedAgent === rt.id;
              return (
                <button
                  key={rt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`pier-briefing-runtime-pill${active ? ' is-selected' : ''}`}
                  data-testid={`briefing-quick-runtime-${rt.id}`}
                  onClick={() => setSelectedAgent(rt.id)}
                >
                  {rt.label}
                </button>
              );
            })}
          </div>
        ) : bindableSessions.length > 0 ? (
          <div className="pier-briefing-quick-session-picker">
            <PierSelect
              value={selectedSessionId}
              options={sessionOptions}
              onChange={setSelectedSessionId}
              ariaLabel={pick(isEn, '选择会话作为总控', 'Select session as coordinator')}
              locale={isEn ? 'en' : 'zh'}
              theme={theme}
              testId="briefing-quick-session-select"
            />
          </div>
        ) : null}

        <div className="pier-briefing-setup-actions">
          <button
            type="button"
            className="pier-briefing-btn is-primary"
            data-testid="briefing-quick-setup-btn"
            disabled={busy}
            onClick={() => void handleQuickAssign()}
          >
            {busy
              ? pick(isEn, '安排中…', 'Setting up…')
              : canQuickCreateRuntime
                ? pick(isEn, '一键安排总控', 'Assign Coordinator')
                : bindableSessions.length > 0
                  ? pick(isEn, '设为总览总控', 'Use as Coordinator')
                  : pick(isEn, '安排总控', 'Set Up Coordinator')}
          </button>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            data-testid="briefing-new-coordinator-btn"
            disabled={busy}
            onClick={onOpenCustomModal}
          >
            {pick(isEn, '自定义设置…', 'Customize…')}
          </button>
        </div>
      </div>

      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
