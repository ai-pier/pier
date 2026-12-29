import { useMemo, useState } from 'react';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { BriefingAssistBar } from './BriefingAssistBar.tsx';
import { getUnboundAssistPresets } from './briefing-assist-presets.ts';
import { pick, type QuickCreateTarget } from './types.ts';

export interface InboxUnboundBannerProps {
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  runtimes: readonly RuntimeSource[];
  sessions: readonly Session[];
  createTarget: QuickCreateTarget;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onQuickCreate(input: { agent: string; cwd?: string; deviceId?: string }): Promise<void>;
  onBindSession(sessionId: string): Promise<void>;
  onOpenCustomModal(): void;
}

export function InboxUnboundBanner({
  locale,
  theme,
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
  const [showPicker, setShowPicker] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const preferredRuntime = runtimes.find((r) => r.canCreate) ?? runtimes[0];
  const candidateSessions = sessions.filter((s) => !s.archived).slice(0, 12);
  const unboundPresets = useMemo(() => getUnboundAssistPresets(isEn), [isEn]);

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
      <BriefingAssistBar
        testId="briefing-unbound-assist-bar"
        locale={locale}
        theme={theme}
        variant="compact"
        title={pick(
          isEn,
          '尚未绑定默认分拣会话 — 直接让任意会话帮你一键配好',
          'No triage session bound — let any agent session configure your inbox',
        )}
        statusSummary={pick(
          isEn,
          '未绑定期间，命中规则的会话消息仍会实时展示在下方，可直接阅读与回复。',
          'Matched replies still appear below in real time and can be replied to directly.',
        )}
        stateSummary={stateSummary}
        presets={unboundPresets}
        sessions={sessions}
        placeholder={pick(
          isEn,
          '例：帮我选一个会话负责收件箱分拣，只收 /workspace/app 的消息…',
          'e.g. Pick a session to triage my inbox and only collect /workspace/app…',
        )}
        onAssist={onAssist}
      />

      <div className="pier-inbox-unbound-row">
        <span className="pier-inbox-unbound-quick-label">
          {pick(isEn, '或直接快速绑定：', 'Or bind directly:')}
        </span>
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
