import { pick, type BriefingOnboardingHint } from './types.ts';

export interface OnboardingHintBannerProps {
  hint: BriefingOnboardingHint | null | undefined;
  hidden?: boolean;
  isEn: boolean;
  busy?: boolean;
  onActivateOverview(): void;
  onDismiss(): void;
}

export function OnboardingHintBanner({
  hint,
  hidden = false,
  isEn,
  busy = false,
  onActivateOverview,
  onDismiss,
}: OnboardingHintBannerProps) {
  if (hidden || !hint?.shouldShow) return null;

  const count = hint.waitingSessionCount || hint.waitingCount;
  const summaryZh = `发现有 ${count} 个会话待拍板已积压，开启「总览」统一处理与统筹？`;
  const summaryEn = `${count} sessions have pending decisions waiting. Enable Overview to handle them together?`;

  return (
    <aside
      className="pier-briefing-sidebar-banner"
      role="status"
      data-testid="briefing-sidebar-onboarding-hint"
    >
      <p className="pier-briefing-sidebar-banner-copy">{pick(isEn, summaryZh, summaryEn)}</p>
      <div className="pier-briefing-sidebar-banner-actions">
        <button
          type="button"
          className="pier-briefing-btn is-primary"
          data-testid="briefing-sidebar-onboarding-enable-btn"
          disabled={busy}
          onClick={onActivateOverview}
        >
          {busy ? pick(isEn, '开启中…', 'Enabling…') : pick(isEn, '一键开启', 'Enable Overview')}
        </button>
        <button
          type="button"
          className="pier-briefing-btn is-ghost"
          data-testid="briefing-sidebar-onboarding-dismiss-btn"
          disabled={busy}
          onClick={onDismiss}
        >
          {pick(isEn, '暂不需要', 'Not now')}
        </button>
      </div>
    </aside>
  );
}
