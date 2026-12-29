import { useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@ai-pier/core';
import type {
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierWebPluginHost,
} from '@ai-pier/core/plugin';
import {
  PierAssistBar,
  type PierAssistPreset,
} from '../../../../packages/react/src/primitives/PierAssistBar.tsx';
import { pick } from './types.ts';

export interface BriefingAssistBarProps {
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  title: string;
  statusSummary?: string;
  stateSummary: string;
  presets: readonly PierAssistPreset[];
  placeholder?: string;
  submitLabel?: string;
  variant?: 'card' | 'compact';
  sessions?: readonly Session[];
  boundSessionId?: string;
  capabilityTags?: readonly string[];
  showTargetPicker?: boolean;
  manualLabel?: string;
  manualExpanded?: boolean;
  onManualAction?: () => void;
  manualAction?: ReactNode;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onAfterRouted?(): void;
  testId?: string;
}

function sessionLabel(session: Session): string {
  return session.customTitle?.trim() || session.title?.trim() || session.id;
}

export function BriefingAssistBar({
  locale,
  theme,
  title,
  statusSummary,
  stateSummary,
  presets,
  placeholder,
  submitLabel,
  variant = 'card',
  sessions,
  boundSessionId,
  capabilityTags,
  showTargetPicker = true,
  manualLabel,
  manualExpanded,
  onManualAction,
  manualAction,
  onAssist,
  onAfterRouted,
  testId = 'briefing-assist-bar',
}: BriefingAssistBarProps) {
  const isEn = locale === 'en';
  const [targetSessionId, setTargetSessionId] = useState<string>('');
  const [pickerOpen, setPickerOpen] = useState(false);

  const localCandidates = useMemo(() => {
    if (!sessions || sessions.length === 0) return [];
    return sessions
      .filter((s) => !s.archived && s.visibility !== 'hidden' && !s.device)
      .slice(0, 10);
  }, [sessions]);

  const effectiveTargetId =
    targetSessionId && localCandidates.some((s) => s.id === targetSessionId) ? targetSessionId : '';

  const selectedSession = effectiveTargetId
    ? localCandidates.find((s) => s.id === effectiveTargetId)
    : undefined;

  const boundLocalSession = boundSessionId
    ? localCandidates.find((s) => s.id === boundSessionId)
    : undefined;

  const wrappedOnAssist = onAssist
    ? async (
        request: PierCoordinatorAssistRequest,
      ): Promise<void | PierCoordinatorAssistResult> => {
        const result = await onAssist(request);
        if (result?.outcome === 'routed' || result?.outcome === 'opened-new-session') {
          onAfterRouted?.();
        }
        return result;
      }
    : undefined;

  if (!wrappedOnAssist) {
    return (
      <section
        className="pier-briefing-assist-fallback"
        data-testid={`${testId}-fallback`}
        aria-label={title}
      >
        <div className="pier-briefing-assist-fallback-copy">
          <strong>{title}</strong>
          <span>
            {pick(
              isEn,
              '当前宿主暂不支持一键交给会话代配；你可以展开下方手动配置，或在任意会话中直接运行 pier briefing CLI。',
              'This host does not support agent-assisted handoff yet. Use the manual controls below or run pier briefing CLI in any chat session.',
            )}
          </span>
        </div>
        {manualLabel && onManualAction && (
          <button
            type="button"
            className="pier-briefing-btn is-sm"
            aria-expanded={manualExpanded}
            onClick={onManualAction}
          >
            {manualLabel}
          </button>
        )}
      </section>
    );
  }

  return (
    <div className="pier-briefing-assist-wrap" data-testid={`${testId}-wrap`}>
      <PierAssistBar
        testId={testId}
        capability="briefing.inbox"
        pluginId="briefing"
        targetScope="hub-local"
        skillHint="pier-briefing"
        targetSessionId={effectiveTargetId || undefined}
        locale={locale}
        theme={theme === 'dark' ? 'dark' : undefined}
        variant={variant}
        title={title}
        statusSummary={statusSummary}
        stateSummary={stateSummary}
        presets={presets}
        placeholder={
          placeholder ??
          pick(
            isEn,
            '直接告诉 Agent 你想怎么配，如：把 /workspace/app 的消息交给主控分拣…',
            'Tell any agent how to configure this, e.g. route /workspace/app messages to a session…',
          )
        }
        submitLabel={submitLabel ?? pick(isEn, '交给 Agent 配', 'Ask Agent')}
        inputDelivery="send-if-ready"
        manualLabel={manualLabel}
        manualExpanded={manualExpanded}
        onManualAction={onManualAction}
        manualAction={manualAction}
        onAssist={wrappedOnAssist}
      />

      {((capabilityTags && capabilityTags.length > 0) || showTargetPicker) && (
        <div className="pier-briefing-assist-meta">
          {capabilityTags && capabilityTags.length > 0 && (
            <div
              className="pier-briefing-cap-row"
              data-testid={`${testId}-capabilities`}
              aria-label={pick(isEn, '支持配置维度', 'Configurable dimensions')}
            >
              <span className="pier-briefing-cap-label">
                {pick(isEn, '支持配置：', 'Supports:')}
              </span>
              {capabilityTags.map((tag) => (
                <span key={tag} className="pier-briefing-cap-chip">
                  {tag}
                </span>
              ))}
            </div>
          )}

          {showTargetPicker && (
            <div className="pier-briefing-target-bar">
              <button
                type="button"
                className="pier-briefing-target-toggle"
                data-testid={`${testId}-target-toggle`}
                aria-expanded={pickerOpen}
                onClick={() => setPickerOpen((v) => !v)}
              >
                <span>
                  {selectedSession
                    ? pick(
                        isEn,
                        `代配会话：${sessionLabel(selectedSession)}`,
                        `Assist via: ${sessionLabel(selectedSession)}`,
                      )
                    : pick(
                        isEn,
                        '代配会话：自动选（任意主控 / 普通会话）',
                        'Assist via: Auto (any coordinator or session)',
                      )}
                </span>
                <span aria-hidden="true">{pickerOpen ? '▴' : '▾'}</span>
              </button>

              {pickerOpen && (
                <div
                  className="pier-briefing-target-picker"
                  data-testid={`${testId}-target-picker`}
                >
                  <button
                    type="button"
                    className={`pier-inbox-pick-chip${!effectiveTargetId ? ' is-selected' : ''}`}
                    data-testid={`${testId}-target-auto`}
                    onClick={() => {
                      setTargetSessionId('');
                      setPickerOpen(false);
                    }}
                  >
                    {pick(
                      isEn,
                      '自动选择（任意主控 / 普通会话 / 新建）',
                      'Auto (any coordinator / normal / new)',
                    )}
                  </button>
                  {boundLocalSession && (
                    <button
                      type="button"
                      className={`pier-inbox-pick-chip${effectiveTargetId === boundLocalSession.id ? ' is-selected' : ''}`}
                      data-testid={`${testId}-target-bound`}
                      onClick={() => {
                        setTargetSessionId(boundLocalSession.id);
                        setPickerOpen(false);
                      }}
                    >
                      {pick(isEn, '当前分拣会话：', 'Bound triage: ')}
                      {sessionLabel(boundLocalSession)}
                    </button>
                  )}
                  {localCandidates
                    .filter((s) => s.id !== boundLocalSession?.id)
                    .map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className={`pier-inbox-pick-chip${effectiveTargetId === s.id ? ' is-selected' : ''}`}
                        data-testid={`${testId}-target-${s.id}`}
                        onClick={() => {
                          setTargetSessionId(s.id);
                          setPickerOpen(false);
                        }}
                      >
                        {sessionLabel(s)}
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
