import { pick, type BriefingOnboardingHint } from './types.ts';

export interface OverviewSettingsPanelProps {
  isEn: boolean;
  overviewEnabled: boolean;
  onboardingHint?: BriefingOnboardingHint | null;
  busy: boolean;
  error: string | null;
  onActivate(): void;
  onHide(): void;
  onOpenOverview(): void;
}

export function OverviewSettingsPanel({
  isEn,
  overviewEnabled,
  busy,
  error,
  onActivate,
  onHide,
  onOpenOverview,
}: OverviewSettingsPanelProps) {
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
                  '当前已在主导航显示「总览」。打开后会自动汇总各会话待处理事项，并可随时安排 AI 总控统一统筹。',
                  'Overview is visible in primary navigation. Pending items are gathered automatically, and you can assign an AI coordinator anytime.',
                )
              : pick(
                  isEn,
                  '默认隐藏以保持界面轻量，不会主动弹出开启提示；如需使用可随时在此一键开启。',
                  'Hidden by default to keep navigation quiet with no proactive prompts. Enable anytime here with zero restart.',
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
      </div>

      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
