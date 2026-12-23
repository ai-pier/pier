import type { Agent } from '@ai-pier/core';
import { AgentLogo } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import type { RuntimeChoice } from './execution-preset-selection.ts';

export function ExecutionPanelRuntime({
  activeTab,
  mode,
  deviceLabel,
  agent,
  runtimeChoices,
  onSelectRuntime,
  close,
}: {
  activeTab: boolean;
  mode: 'session' | 'create';
  deviceLabel?: string;
  agent: Agent;
  runtimeChoices: readonly RuntimeChoice[];
  onSelectRuntime?(runtimeId: Agent): void;
  close(): void;
}) {
  return (
    <section className={'exec-col' + (activeTab ? ' is-tab-active' : '')} aria-label="Agent 运行时">
      <div className="exec-col-title">
        <span>Runtime</span>
        {mode === 'session' && (
          <small title={deviceLabel ? `在 ${deviceLabel} 新建` : '切换将新建会话'}>
            {deviceLabel ?? '切换新建'}
          </small>
        )}
      </div>
      <div className="exec-col-scroll" role="radiogroup" aria-label="Agent">
        {runtimeChoices.map((rt) => {
          const active = rt.id === agent;
          return (
            <button
              key={rt.id}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`exec-runtime-${rt.id}`}
              className={'exec-item' + (active ? ' is-active' : '')}
              onClick={() => {
                if (mode === 'session') {
                  close();
                  if (!active) onSelectRuntime?.(rt.id);
                } else {
                  onSelectRuntime?.(rt.id);
                }
              }}
            >
              <span className="exec-item-lead">
                <AgentLogo agent={rt.id} label={rt.label} size="sm" decorative />
                <span className="exec-item-copy">
                  <span className="exec-item-row">
                    <strong>{rt.label}</strong>
                  </span>
                  <small>{rt.supportedWireApis?.length ? '原生 · 代理' : '原生模式'}</small>
                </span>
              </span>
              {active && <Icon name="check" size={14} />}
            </button>
          );
        })}
      </div>
    </section>
  );
}
