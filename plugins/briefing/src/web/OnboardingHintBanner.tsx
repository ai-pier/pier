import { pick, type BriefingOnboardingHint } from './types.ts';

export interface OnboardingHintBannerProps {
  hint: BriefingOnboardingHint | null | undefined;
  isEn: boolean;
  busy?: boolean;
  compact?: boolean;
  onEnableGlobalCoordinator(): void;
  onDismiss(): void;
}

export function OnboardingHintBanner({
  hint,
  isEn,
  busy = false,
  compact = false,
  onEnableGlobalCoordinator,
  onDismiss,
}: OnboardingHintBannerProps) {
  if (!hint?.shouldShow) return null;

  const summaryZh =
    hint.reason === 'many_groups'
      ? `检测到你有 ${hint.activeGroupCount} 个活跃事项/分组${hint.waitingLeadCount > 0 ? `（含 ${hint.waitingLeadCount} 个待介入主控）` : ''}，可一键开启全局总控统一收集待拍板与过夜进展`
      : `检测到你同时有 ${hint.waitingLeadCount} 个待介入独立/主控会话，可一键开启全局总控统一收集待拍板与过夜进展`;

  const summaryEn =
    hint.reason === 'many_groups'
      ? `Detected ${hint.activeGroupCount} active groups${hint.waitingLeadCount > 0 ? ` (${hint.waitingLeadCount} waiting leads)` : ''}. Enable a Global Coordinator to summarize decisions & overnight progress.`
      : `Detected ${hint.waitingLeadCount} sessions waiting for your input. Enable a Global Coordinator to unify decisions & overnight progress.`;

  return (
    <aside
      className={`pier-briefing-hint-banner${compact ? ' is-compact' : ''}`}
      role="status"
      data-testid={compact ? 'briefing-home-onboarding-hint' : 'briefing-onboarding-hint'}
    >
      <div className="pier-briefing-hint-copy">
        <strong>
          {pick(isEn, '需要帮你统一收拢待拍板吗？', 'Unify decisions across parallel tracks?')}
        </strong>
        <p>{pick(isEn, summaryZh, summaryEn)}</p>
      </div>
      <div className="pier-briefing-hint-actions">
        <button
          type="button"
          className="pier-briefing-btn is-primary"
          data-testid={
            compact ? 'briefing-home-onboarding-enable-btn' : 'briefing-onboarding-enable-btn'
          }
          disabled={busy}
          onClick={onEnableGlobalCoordinator}
        >
          {busy
            ? pick(isEn, '开启中…', 'Enabling…')
            : pick(isEn, '一键开启全局总控', 'Enable Global Coordinator')}
        </button>
        <button
          type="button"
          className="pier-briefing-btn is-ghost"
          data-testid={
            compact ? 'briefing-home-onboarding-dismiss-btn' : 'briefing-onboarding-dismiss-btn'
          }
          disabled={busy}
          onClick={onDismiss}
        >
          {pick(isEn, '暂不需要', 'Not now')}
        </button>
      </div>
    </aside>
  );
}
