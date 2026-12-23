import { pick, type BriefingOnboardingHint } from './types.ts';

export interface OverviewSettingsPanelProps {
  isEn: boolean;
  overviewEnabled: boolean;
  onboardingHint: BriefingOnboardingHint | null;
  busy: boolean;
  error: string | null;
  onActivate(): void;
  onHide(): void;
  onOpenOverview(): void;
  onResetHint(): void;
}

export function OverviewSettingsPanel({
  isEn,
  overviewEnabled,
  onboardingHint,
  busy,
  error,
  onActivate,
  onHide,
  onOpenOverview,
  onResetHint,
}: OverviewSettingsPanelProps) {
  const hintDismissed = Boolean(onboardingHint?.dismissed);

  return (
    <section
      className="pier-briefing-settings-panel"
      data-testid="briefing-settings-panel"
      aria-label={pick(isEn, '总览入口设置', 'Overview navigation settings')}
    >
      <div className="pier-briefing-settings-head">
        <div>
          <h3>{pick(isEn, '主导航「总览」入口', 'Primary Navigation Overview Entry')}</h3>
          <p className="pier-briefing-settings-desc">
            {overviewEnabled
              ? pick(
                  isEn,
                  '当前已在主导航显示「总览」。点击进入后默认为 0 Token 确定性待办视图，可按需自助新建 AI 总控。',
                  'Overview is visible in primary navigation. It runs as a 0-token deterministic queue by default; add AI coordinators anytime.',
                )
              : pick(
                  isEn,
                  '当前默认隐藏以保持界面轻量。随时可零重启一键开启主导航入口，或在多会话待拍板积压超时后收到侧栏轻提示。',
                  'Hidden by default to keep navigation light. Enable anytime with zero restart, or wait for the sidebar reminder when pending decisions accumulate.',
                )}
          </p>
        </div>
        <span
          className={`pier-briefing-settings-pill${overviewEnabled ? ' is-on' : ''}`}
          data-testid="briefing-settings-status-pill"
        >
          {overviewEnabled ? pick(isEn, '已开启', 'Visible') : pick(isEn, '已隐藏', 'Hidden')}
        </span>
      </div>

      <div className="pier-briefing-settings-actions">
        {overviewEnabled ? (
          <>
            <button
              type="button"
              className="pier-briefing-btn is-primary"
              data-testid="briefing-settings-open-btn"
              disabled={busy}
              onClick={onOpenOverview}
            >
              {pick(isEn, '打开总览', 'Open Overview')}
            </button>
            <button
              type="button"
              className="pier-briefing-btn"
              data-testid="briefing-settings-hide-btn"
              disabled={busy}
              onClick={onHide}
            >
              {busy
                ? pick(isEn, '处理中…', 'Updating…')
                : pick(isEn, '隐藏主导航入口', 'Hide from Navigation')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="pier-briefing-btn is-primary"
            data-testid="briefing-settings-enable-btn"
            disabled={busy}
            onClick={onActivate}
          >
            {busy
              ? pick(isEn, '开启中…', 'Enabling…')
              : pick(isEn, '开启主导航「总览」入口并打开', 'Enable & Open Overview')}
          </button>
        )}

        {hintDismissed && (
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            data-testid="briefing-settings-reset-hint-btn"
            disabled={busy}
            onClick={onResetHint}
          >
            {pick(isEn, '恢复积压提醒', 'Restore Backlog Reminder')}
          </button>
        )}
      </div>

      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
