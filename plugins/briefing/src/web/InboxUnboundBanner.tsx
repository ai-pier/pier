import { useMemo, useState } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { pick, type QuickCreateTarget } from './types.ts';

export interface InboxUnboundBannerProps {
  locale: 'zh' | 'en';
  runtimes: readonly RuntimeSource[];
  sessions: readonly Session[];
  createTarget: QuickCreateTarget;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onQuickCreate(input: { agent: string; cwd?: string; deviceId?: string }): Promise<void>;
  onBindSession(sessionId: string): Promise<void>;
  onOpenCustomModal(): void;
}

function sessionLabel(s: Session): string {
  return s.customTitle?.trim() || s.title?.trim() || s.id;
}

/**
 * Single-line minimalist unbound notice bar — never consumes half the viewport.
 */
export function InboxUnboundBanner({
  locale,
  runtimes,
  sessions,
  createTarget,
  stateSummary,
  onAssist,
  onQuickCreate,
  onBindSession,
  onOpenCustomModal,
}: InboxUnboundBannerProps) {
  const isEn = locale === 'en';
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preferredRuntime = runtimes.find((r) => r.canCreate) ?? runtimes[0];
  const candidateSessions = useMemo(
    () => sessions.filter((s) => !s.archived && s.visibility !== 'hidden').slice(0, 10),
    [sessions],
  );

  const handleAssistSetup = async () => {
    if (!onAssist || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onAssist({
        capability: 'briefing.inbox',
        pluginId: 'briefing',
        skillHint: 'pier-briefing',
        targetScope: 'hub-local',
        stateSummary,
        intent: pick(
          isEn,
          '帮我配置好会话收件箱：先查看当前会话列表、现有规则与配置，再帮我绑定合适的分拣助手会话并按需调整接收规则。',
          'Help me configure Session Inbox: inspect current sessions, rules, and config, then bind a triage session and adjust routing rules if needed.',
        ),
        delivery: 'draft',
      });
      if (result?.outcome === 'cancelled' && result.reason === 'unavailable') {
        setError(
          pick(
            isEn,
            '当前宿主暂不支持对话代配，请点击右侧「绑定已有会话」。',
            'Agent handoff unavailable in this host. Bind an existing session instead.',
          ),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleQuickCreate = async () => {
    if (!preferredRuntime || !createTarget.canCreate) {
      onOpenCustomModal();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onQuickCreate({
        agent: preferredRuntime.id,
        ...(createTarget.cwd && { cwd: createTarget.cwd }),
        ...(createTarget.deviceId && { deviceId: createTarget.deviceId }),
      });
      setPickerOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBind = async (sessionId: string) => {
    setBusy(true);
    setError(null);
    try {
      await onBindSession(sessionId);
      setPickerOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pier-inbox-unbound-bar" data-testid="briefing-unbound-banner">
      <div className="pier-inbox-unbound-main">
        <span className="pier-inbox-unbound-text">
          <span className="pier-inbox-status-dot is-unbound" aria-hidden="true" />
          <span>{pick(isEn, '尚未绑定分拣助手', 'No triage assistant bound')}</span>
        </span>

        <div className="pier-inbox-unbound-actions">
          {onAssist && (
            <button
              type="button"
              className="pier-inbox-text-action is-accent"
              data-testid="briefing-unbound-assist-btn"
              disabled={busy}
              onClick={() => void handleAssistSetup()}
            >
              {pick(isEn, '让 Agent 帮我配', 'Configure with Agent')}
            </button>
          )}
          {candidateSessions.length > 0 ? (
            <button
              type="button"
              className="pier-inbox-text-action"
              data-testid="briefing-bind-existing-toggle"
              aria-expanded={pickerOpen}
              disabled={busy}
              onClick={() => setPickerOpen((v) => !v)}
            >
              {pick(isEn, '绑定已有会话', 'Bind Existing')}
            </button>
          ) : (
            <button
              type="button"
              className="pier-inbox-text-action"
              data-testid="briefing-quick-setup-btn"
              disabled={busy}
              onClick={() => void handleQuickCreate()}
            >
              {busy
                ? pick(isEn, '创建中…', 'Creating…')
                : pick(isEn, '新建分拣会话', 'New Triage Session')}
            </button>
          )}
        </div>
      </div>

      {pickerOpen && (
        <div className="pier-inbox-unbound-picker" data-testid="briefing-bind-session-list">
          {candidateSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className="pier-inbox-bind-item"
              data-testid={`briefing-unbound-bind-${s.id}`}
              disabled={busy}
              onClick={() => void handleBind(s.id)}
            >
              {sessionLabel(s)}
            </button>
          ))}
          <button
            type="button"
            className="pier-inbox-bind-item is-create"
            data-testid="briefing-quick-setup-btn"
            disabled={busy}
            onClick={() => void handleQuickCreate()}
          >
            +{' '}
            {busy ? pick(isEn, '创建中…', 'Creating…') : pick(isEn, '新建分拣会话', 'New Session')}
          </button>
        </div>
      )}

      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
