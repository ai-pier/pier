import { useEffect, useState } from 'react';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import type { useWorkspacePermissionDefault } from './useWorkspacePermissionDefault.ts';

export const WORKSPACE_PERMISSION_PROMPT_DISMISSED_KEY =
  'pier.workspace.permission-prompt.dismissed.v1';

function readDismissed(): boolean {
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(WORKSPACE_PERMISSION_PROMPT_DISMISSED_KEY) === '1'
    );
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(WORKSPACE_PERMISSION_PROMPT_DISMISSED_KEY, '1');
    }
  } catch {
    // Ignore storage unavailability (private browsing / restricted iframe).
  }
}

export function WorkspacePermissionPromptBanner({
  workspacePermission,
  onOpenSettings,
}: {
  workspacePermission: ReturnType<typeof useWorkspacePermissionDefault>;
  onOpenSettings(): void;
}) {
  const { pick } = useLocale();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [justEnabled, setJustEnabled] = useState(false);
  const [enableError, setEnableError] = useState('');

  useEffect(() => {
    if (!justEnabled) return;
    const timer = window.setTimeout(() => setJustEnabled(false), 6000);
    return () => window.clearTimeout(timer);
  }, [justEnabled]);

  if (justEnabled) {
    return (
      <div
        className="permission-prompt-banner is-enabled"
        role="status"
        aria-live="polite"
        data-testid="workspace-permission-prompt"
        data-state="enabled"
      >
        <Icon name="check" size={14} />
        <span className="permission-prompt-text">
          {pick(
            '已开启工作区默认「完全访问」：后续新建与多 Agent 派发将畅通执行，不再频繁卡在待审批。可随时在设置中调整。',
            'Workspace default set to Full Access: new & dispatched sessions now run hands-free without routine approval stalls. Adjustable anytime in Settings.',
          )}
        </span>
        <div className="permission-prompt-actions">
          <button
            type="button"
            className="permission-prompt-btn"
            data-testid="permission-prompt-close-enabled-btn"
            onClick={() => setJustEnabled(false)}
          >
            {pick('关闭', 'Dismiss')}
          </button>
        </div>
      </div>
    );
  }

  if (!workspacePermission.loaded || workspacePermission.mode !== null || dismissed) {
    return null;
  }

  async function handleEnableFullAccess() {
    setEnableError('');
    try {
      await workspacePermission.select('full-access');
      setJustEnabled(true);
    } catch (err) {
      setEnableError(
        err instanceof Error
          ? err.message
          : pick(
              '开启失败，请稍后在设置中重试。',
              'Failed to update setting. Try again in Settings.',
            ),
      );
    }
  }

  function handleDismiss() {
    writeDismissed();
    setDismissed(true);
  }

  return (
    <div
      className="permission-prompt-banner"
      role="region"
      aria-label={pick('工作区完全访问引导', 'Workspace full-access recommendation')}
      data-testid="workspace-permission-prompt"
      data-state="prompt"
    >
      <Icon name="shield" size={14} />
      <div className="permission-prompt-body">
        <span className="permission-prompt-text">
          <strong className="permission-prompt-badge">{pick('强烈推荐', 'Recommended')}</strong>
          {pick(
            '开启默认「完全访问」才能发挥多 Agent 自动派发的最大收益；不开启则继续沿用各运行时原有默认（执行命令可能停在待审批）。',
            'Enable default Full Access for maximum value from hands-free multi-agent orchestration; otherwise sessions keep each runtime’s original default (commands may pause for approval).',
          )}
        </span>
        {enableError && (
          <span
            className="permission-prompt-error"
            role="alert"
            data-testid="permission-prompt-error"
          >
            {enableError}
          </span>
        )}
      </div>
      <div className="permission-prompt-actions">
        <button
          type="button"
          className="permission-prompt-btn is-primary"
          data-testid="permission-prompt-enable-btn"
          disabled={workspacePermission.saving}
          onClick={() => void handleEnableFullAccess()}
        >
          {workspacePermission.saving
            ? pick('正在开启…', 'Enabling…')
            : pick('一键开启完全访问', 'Enable Full Access')}
        </button>
        <button
          type="button"
          className="permission-prompt-btn"
          data-testid="permission-prompt-settings-btn"
          disabled={workspacePermission.saving}
          onClick={onOpenSettings}
        >
          {pick('更多档位', 'More options')}
        </button>
        <button
          type="button"
          className="permission-prompt-btn is-ghost"
          data-testid="permission-prompt-dismiss-btn"
          disabled={workspacePermission.saving}
          onClick={handleDismiss}
        >
          {pick('保持默认', 'Keep default')}
        </button>
      </div>
    </div>
  );
}
