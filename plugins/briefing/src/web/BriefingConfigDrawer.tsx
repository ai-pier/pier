import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import {
  getBatchingAssistPresets,
  getMemoryAssistPresets,
  getRulesAssistPresets,
} from './briefing-assist-presets.ts';
import { BriefingCommandBar } from './BriefingCommandBar.tsx';
import { ConfigBatchingSection } from './ConfigBatchingSection.tsx';
import { ConfigPrefsSection } from './ConfigPrefsSection.tsx';
import { ConfigRulesSection } from './ConfigRulesSection.tsx';
import {
  pick,
  type BriefingAuditRecord,
  type BriefingAvailableGroup,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorSummary,
  type BriefingDeviceInfo,
  type BriefingMemoryEntry,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
} from './types.ts';

export type ConfigDrawerTab = 'rules' | 'prefs' | 'batching';

export interface BriefingConfigDrawerProps {
  open: boolean;
  locale: 'zh' | 'en';
  rules: readonly InboxFilterRule[];
  memories: readonly BriefingMemoryEntry[];
  audits: readonly BriefingAuditRecord[];
  availableGroups: readonly BriefingAvailableGroup[];
  hasTopologyProvider?: boolean;
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenNewSession?: PierWebPluginHost['openNewSession'];
  onClose(): void;
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
  onUpdateRule(id: string, patch: InboxFilterRulePatch): Promise<void>;
  onDeleteRule(id: string): Promise<void>;
  onUpsertMemory(
    key: string,
    title: string,
    content: string,
    options?: { createOnly?: boolean },
  ): Promise<void>;
  onDeleteMemory(key: string): Promise<void>;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
  onSelectSession(sessionId: string): void;
}

/**
 * Unified right-side Configuration Drawer merging Rules, Preferences & Batching.
 * Zero box-in-box cards, zero pill soup, hairline dividers throughout.
 */
export function BriefingConfigDrawer({
  open,
  locale,
  rules,
  memories,
  audits,
  availableGroups,
  hasTopologyProvider,
  sessions,
  devices,
  activeCoordinator,
  stateSummary,
  onAssist,
  onOpenNewSession,
  onClose,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
  onUpsertMemory,
  onDeleteMemory,
  onUpdateCoordinator,
  onSelectSession,
}: BriefingConfigDrawerProps) {
  const isEn = locale === 'en';
  const [tab, setTab] = useState<ConfigDrawerTab>('rules');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const rulePresets = useMemo(() => getRulesAssistPresets(isEn).slice(0, 3), [isEn]);
  const prefPresets = useMemo(() => getMemoryAssistPresets(isEn).slice(0, 3), [isEn]);
  const batchPresets = useMemo(() => getBatchingAssistPresets(isEn).slice(0, 3), [isEn]);

  if (!open) return null;

  const commandCopy =
    tab === 'rules'
      ? {
          placeholder: pick(isEn, '告诉 Agent 你想怎么调规则…', 'Tell Agent how to adjust rules…'),
          helper: pick(
            isEn,
            '可按角色、项目目录、设备、关键词与目标会话路由',
            'Route by role, project dir, device, keywords, or target session',
          ),
          presets: rulePresets,
        }
      : tab === 'prefs'
        ? {
            placeholder: pick(isEn, '说说你的分拣偏好与习惯…', 'Describe your triage habits…'),
            helper: pick(
              isEn,
              '直接用大白话说明习惯，Agent 会自动整理入库',
              'Describe habits in plain language — Agent organizes and saves them',
            ),
            presets: prefPresets,
          }
        : {
            placeholder: pick(
              isEn,
              '告诉 Agent 想要的合批节奏…',
              'Tell Agent your batching cadence…',
            ),
            helper: pick(
              isEn,
              '可调整防抖窗口、最长等待、单批上限与自动代回权限',
              'Tune debounce window, max wait, batch cap, and auto-reply',
            ),
            presets: batchPresets,
          };

  return (
    <div
      className="pier-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={pick(isEn, '收件箱配置', 'Inbox Configuration')}
      data-testid="briefing-config-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="pier-drawer-panel">
        <header className="pier-drawer-head">
          <h2>{pick(isEn, '配置', 'Configure')}</h2>
          <button
            type="button"
            className="pier-drawer-close"
            data-testid="briefing-config-drawer-close"
            aria-label={pick(isEn, '关闭', 'Close')}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <nav className="pier-drawer-tabs" role="tablist">
          {(
            [
              ['rules', pick(isEn, '规则', 'Rules'), rules.length],
              ['prefs', pick(isEn, '偏好', 'Preferences'), memories.length],
              ['batching', pick(isEn, '合批', 'Batching'), null],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`pier-drawer-tab${tab === key ? ' is-active' : ''}`}
              data-testid={`briefing-config-tab-${key}`}
              onClick={() => setTab(key)}
            >
              <span>{label}</span>
              {count !== null && count > 0 && <span className="pier-tab-count">{count}</span>}
            </button>
          ))}
        </nav>

        <BriefingCommandBar
          testId="briefing-drawer-command-bar"
          locale={locale}
          surface="drawer"
          stateSummary={stateSummary}
          placeholder={commandCopy.placeholder}
          submitLabel={pick(isEn, '交给 Agent', 'Ask Agent')}
          helperText={commandCopy.helper}
          presets={commandCopy.presets}
          sessions={sessions}
          boundSessionId={activeCoordinator?.coordinatorSessionId}
          onAssist={onAssist}
          onOpenNewSession={onOpenNewSession}
          onAfterRouted={onClose}
        />

        <div className="pier-drawer-body">
          {tab === 'rules' && (
            <ConfigRulesSection
              isEn={isEn}
              rules={rules}
              availableGroups={availableGroups}
              hasTopologyProvider={hasTopologyProvider}
              sessions={sessions}
              devices={devices}
              stateSummary={stateSummary}
              onAssist={onAssist}
              onAfterRouted={onClose}
              onCreateRule={onCreateRule}
              onUpdateRule={onUpdateRule}
              onDeleteRule={onDeleteRule}
            />
          )}

          {tab === 'prefs' && (
            <ConfigPrefsSection
              isEn={isEn}
              memories={memories}
              audits={audits}
              stateSummary={stateSummary}
              onAssist={onAssist}
              onAfterRouted={onClose}
              onUpsertMemory={onUpsertMemory}
              onDeleteMemory={onDeleteMemory}
              onSelectSession={onSelectSession}
            />
          )}

          {tab === 'batching' && (
            <ConfigBatchingSection
              open={open}
              isEn={isEn}
              sessions={sessions}
              activeCoordinator={activeCoordinator}
              onUpdateCoordinator={onUpdateCoordinator}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
