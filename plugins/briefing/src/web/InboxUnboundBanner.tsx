import { useState } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import { pick, type QuickCreateTarget } from './types.ts';

export interface InboxUnboundBannerProps {
  isEn: boolean;
  runtimes: readonly RuntimeSource[];
  sessions: readonly Session[];
  createTarget: QuickCreateTarget;
  onQuickCreate(input: { agent: string; cwd?: string; deviceId?: string }): Promise<void>;
  onBindSession(sessionId: string): Promise<void>;
  onOpenCustomModal(): void;
}

export function InboxUnboundBanner({
  isEn,
  runtimes,
  sessions,
  createTarget,
  onQuickCreate,
  onBindSession,
  onOpenCustomModal,
}: InboxUnboundBannerProps) {
  const [busy, setBusy] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preferredRuntime = runtimes.find((r) => r.canCreate) ?? runtimes[0];
  const candidateSessions = sessions.filter((s) => !s.archived).slice(0, 12);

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
      setShowPicker(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pier-inbox-unbound-banner" data-testid="briefing-unbound-banner">
      <div className="pier-inbox-unbound-row">
        <div className="pier-inbox-unbound-copy">
          <strong>
            {pick(
              isEn,
              '尚未绑定默认分拣会话 — 绑定任意会话（或一键新建）开始自动分拣',
              'No default triage session bound — bind any session or create one for AI triage',
            )}
          </strong>
          <span>
            {pick(
              isEn,
              '未绑定期间，命中规则的会话新回复仍会实时展示在下方，可直接阅读与回复；也可在规则中为单条规则直接指定目标会话。',
              'Matched replies still appear below in real time and can be replied to directly, or routed per-rule to any target session.',
            )}
          </span>
        </div>
        <div className="pier-inbox-unbound-actions">
          <button
            type="button"
            className="pier-briefing-btn is-sm is-primary"
            data-testid="briefing-quick-setup-btn"
            disabled={busy}
            onClick={() => void handleQuickCreate()}
          >
            {busy
              ? pick(isEn, '创建中…', 'Creating…')
              : pick(isEn, '一键新建分拣会话', 'Quick Create Session')}
          </button>
          {candidateSessions.length > 0 && (
            <button
              type="button"
              className="pier-briefing-btn is-sm"
              data-testid="briefing-bind-existing-toggle"
              disabled={busy}
              onClick={() => setShowPicker((v) => !v)}
            >
              {pick(isEn, '绑定已有会话', 'Bind Existing')}
            </button>
          )}
        </div>
      </div>

      {showPicker && (
        <div className="pier-inbox-bind-list" data-testid="briefing-bind-session-list">
          {candidateSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className="pier-briefing-btn is-sm is-subtle"
              disabled={busy}
              onClick={() => void handleBind(s.id)}
            >
              {s.title || s.id}
            </button>
          ))}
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
