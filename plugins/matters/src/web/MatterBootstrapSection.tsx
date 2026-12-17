export interface MatterBootstrapSectionProps {
  isEn: boolean;
  launchCoordinator: boolean;
  launchPrompt: string;
  launchAgent: string;
  launchCwd: string;
  agentOptions: ReadonlyArray<{ id: string; label: string }>;
  recentCwds: readonly string[];
  hasCurrentSession: boolean;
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
  hasCurrentSession,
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
            data-testid="matter-bootstrap-launch-toggle"
            checked={launchCoordinator}
            onChange={(e) => onToggleLaunch(e.target.checked)}
          />
          <span>
            {isEn
              ? 'Launch coordinator (auto-discover & ask preferences if prompt is blank)'
              : '启动主控（留空首条指令也自动摸底并问偏好）'}
          </span>
        </label>
        <div className="matter-bootstrap-head-actions">
          <button
            type="button"
            className="matter-bootstrap-template-btn"
            data-testid="matter-bootstrap-fill-template"
            onClick={onFillTemplate}
          >
            {isEn ? '✨ Fill cold-start template' : '✨ 填入冷启动模板'}
          </button>
          {launchCoordinator && (
            <span className="matter-bootstrap-badge">
              {isEn ? 'Lead · Collaborate' : '主控 · 协作'}
            </span>
          )}
        </div>
      </div>

      <textarea
        id="matter-bootstrap-prompt"
        aria-label={isEn ? 'Coordinator opening instruction' : '主控首条指令'}
        data-testid="matter-bootstrap-prompt"
        rows={launchPrompt.includes('\n') ? 6 : 2}
        maxLength={64_000}
        placeholder={
          isEn
            ? 'Optional: describe a specific goal, or leave blank — with Launch Coordinator checked, it will inspect workspace clues read-only first and confirm your working preferences'
            : '可写具体目标，也可直接留空——勾选上方「启动主控」后会自动先只读摸底目录与已有线索，再向你汇报并确认工作偏好'
        }
        value={launchPrompt}
        onChange={(e) => onPromptChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && canQuickSubmit) {
            e.preventDefault();
            onQuickSubmit();
          }
        }}
      />

      {launchCoordinator && !hasCustomPrompt && (
        <p
          className="matter-bootstrap-hint matter-bootstrap-coldstart-hint"
          data-testid="matter-bootstrap-coldstart-hint"
        >
          {isEn
            ? 'Leave blank for automatic cold-start: read-only workspace & clue discovery first, then confirm your working preferences.'
            : '留空将由主控自动冷启动：先只读摸底目录与线索，再向你确认工作偏好'}
        </p>
      )}

      {launchCoordinator && (
        <div className="matter-bootstrap-env" data-testid="matter-bootstrap-env">
          <div className="matter-bootstrap-env-grid">
            <label className="matter-field">
              <span>{isEn ? 'Runtime (Agent)' : '运行时（Agent）'}</span>
              <select
                aria-label={isEn ? 'Coordinator runtime' : '主控运行时'}
                data-testid="matter-bootstrap-agent"
                value={launchAgent}
                onChange={(e) => onAgentChange(e.target.value)}
              >
                {agentOptions.length === 0 ? (
                  <option value="">{isEn ? 'Default runtime' : '默认运行时'}</option>
                ) : (
                  agentOptions.map((rt) => (
                    <option key={rt.id} value={rt.id}>
                      {rt.label}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="matter-field">
              <span>{isEn ? 'Working Directory' : '工作目录'}</span>
              <input
                type="text"
                required
                aria-label={isEn ? 'Coordinator working directory' : '主控工作目录'}
                data-testid="matter-bootstrap-cwd"
                list="matter-bootstrap-cwds"
                placeholder={isEn ? '/path/to/repo' : '输入或选择工作目录路径'}
                value={launchCwd}
                onChange={(e) => onCwdChange(e.target.value)}
              />
              {recentCwds.length > 0 && (
                <datalist id="matter-bootstrap-cwds">
                  {recentCwds.map((dir) => (
                    <option key={dir} value={dir} />
                  ))}
                </datalist>
              )}
            </label>
          </div>
          <p className="matter-bootstrap-hint">
            {hasCurrentSession
              ? isEn
                ? 'Inherits current session runtime & directory by default; collaboration context enabled.'
                : '默认继承当前会话的运行时与工作目录，自动绑定为主控并开启协作模式。'
              : isEn
                ? 'Launches a fresh coordinator session with collaboration mode enabled.'
                : '创建后立即启动全新主控会话并开启协作模式。'}
          </p>
        </div>
      )}
    </div>
  );
}
