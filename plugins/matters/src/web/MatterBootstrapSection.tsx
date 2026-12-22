import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';

export interface MatterBootstrapSectionProps {
  isEn: boolean;
  launchCoordinator: boolean;
  launchPrompt: string;
  launchAgent: string;
  launchCwd: string;
  agentOptions: ReadonlyArray<{ id: string; label: string }>;
  recentCwds: readonly string[];
  canQuickSubmit: boolean;
  onToggleLaunch(next: boolean): void;
  onPromptChange(next: string): void;
  onFillTemplate(): void;
  onAgentChange(next: string): void;
  onCwdChange(next: string): void;
  onQuickSubmit(): void;
}

export function MatterBootstrapSection({
  isEn,
  launchCoordinator,
  launchPrompt,
  launchAgent,
  launchCwd,
  agentOptions,
  recentCwds,
  canQuickSubmit,
  onToggleLaunch,
  onPromptChange,
  onFillTemplate,
  onAgentChange,
  onCwdChange,
  onQuickSubmit,
}: MatterBootstrapSectionProps) {
  const hasCustomPrompt = Boolean(launchPrompt.trim());

  return (
    <div
      className={'matter-bootstrap-card' + (launchCoordinator ? ' is-armed' : '')}
      data-testid="matter-bootstrap-section"
    >
      <div className="matter-bootstrap-head">
        <label className="matter-bootstrap-toggle">
          <input
            type="checkbox"
            className="matter-bootstrap-switch"
            data-testid="matter-bootstrap-launch-toggle"
            checked={launchCoordinator}
            onChange={(e) => onToggleLaunch(e.target.checked)}
          />
          <span className="matter-bootstrap-toggle-label">
            {isEn ? 'Launch lead session' : '同时启动主控'}
          </span>
        </label>
        <button
          type="button"
          className="matter-bootstrap-template-btn"
          data-testid="matter-bootstrap-fill-template"
          onClick={onFillTemplate}
        >
          {isEn ? 'Use template' : '填入模板'}
        </button>
      </div>

      {launchCoordinator && (
        <div className="matter-bootstrap-body">
          <textarea
            id="matter-bootstrap-prompt"
            aria-label={isEn ? 'Coordinator opening instruction' : '主控首条指令'}
            data-testid="matter-bootstrap-prompt"
            rows={launchPrompt.includes('\n') ? 5 : 2}
            maxLength={64_000}
            placeholder={
              isEn
                ? 'Opening instruction, or leave blank to auto-discover'
                : '输入首条指令，或留空自动摸底'
            }
            value={launchPrompt}
            onChange={(e) => onPromptChange(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                canQuickSubmit
              ) {
                e.preventDefault();
                onQuickSubmit();
              }
            }}
          />

          {!hasCustomPrompt && (
            <p
              className="matter-bootstrap-hint matter-bootstrap-coldstart-hint"
              data-testid="matter-bootstrap-coldstart-hint"
            >
              {isEn
                ? 'Leave blank to auto-discover workspace clues and confirm your preferences.'
                : '留空将自动摸底目录并向你确认偏好'}
            </p>
          )}

          <div className="matter-bootstrap-env" data-testid="matter-bootstrap-env">
            <div className="matter-bootstrap-env-grid">
              <label className="matter-create-field">
                <span className="matter-create-label">{isEn ? 'Runtime' : '运行时'}</span>
                <PierSelect
                  ariaLabel={isEn ? 'Coordinator runtime' : '主控运行时'}
                  title={isEn ? 'Coordinator runtime' : '选择主控运行时'}
                  testId="matter-bootstrap-agent"
                  locale={isEn ? 'en' : 'zh'}
                  value={launchAgent}
                  placeholder={isEn ? 'Default runtime' : '默认运行时'}
                  options={
                    agentOptions.length === 0
                      ? [{ value: '', label: isEn ? 'Default runtime' : '默认运行时' }]
                      : agentOptions.map((rt) => ({ value: rt.id, label: rt.label }))
                  }
                  onChange={onAgentChange}
                />
              </label>
              <label className="matter-create-field">
                <span className="matter-create-label">
                  {isEn ? 'Working directory' : '工作目录'}
                </span>
                <input
                  type="text"
                  required
                  aria-label={isEn ? 'Coordinator working directory' : '主控工作目录'}
                  data-testid="matter-bootstrap-cwd"
                  placeholder={isEn ? '/path/to/repo' : '输入或选择工作目录'}
                  value={launchCwd}
                  onChange={(e) => onCwdChange(e.target.value)}
                />
                {recentCwds.length > 0 && (
                  <div
                    className="matter-bootstrap-recent-cwds"
                    role="group"
                    aria-label={isEn ? 'Recent directories' : '最近目录'}
                  >
                    {recentCwds.slice(0, 3).map((dir) => (
                      <button
                        key={dir}
                        type="button"
                        className="matter-bootstrap-cwd-chip"
                        title={dir}
                        onClick={() => onCwdChange(dir)}
                      >
                        {dir}
                      </button>
                    ))}
                  </div>
                )}
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
