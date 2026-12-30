import { useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { buildEditRuleIntent, describeRuleSummary } from './briefing-assist-presets.ts';
import { BriefingMenu } from './BriefingMenu.tsx';
import { InboxRuleForm } from './InboxRuleForm.tsx';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingDeviceInfo,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
} from './types.ts';

export interface ConfigRulesSectionProps {
  isEn: boolean;
  rules: readonly InboxFilterRule[];
  availableGroups: readonly BriefingAvailableGroup[];
  hasTopologyProvider?: boolean;
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onAfterRouted(): void;
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
  onUpdateRule(id: string, patch: InboxFilterRulePatch): Promise<void>;
  onDeleteRule(id: string): Promise<void>;
}

export function ConfigRulesSection({
  isEn,
  rules,
  availableGroups,
  hasTopologyProvider,
  sessions,
  devices,
  stateSummary,
  onAssist,
  onAfterRouted,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
}: ConfigRulesSectionProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<InboxFilterRule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sessionTitleById = useMemo(
    () => new Map(sessions.map((s) => [s.id, s.customTitle?.trim() || s.title?.trim() || s.id])),
    [sessions],
  );
  const groupTitleById = useMemo(
    () => new Map(availableGroups.map((g) => [g.id, g.title])),
    [availableGroups],
  );
  const deviceNameById = useMemo(
    () => new Map((devices ?? []).map((d) => [d.id, d.name || d.id])),
    [devices],
  );

  const showTopologyFields = Boolean(hasTopologyProvider) || availableGroups.length > 0;

  const handleToggle = async (rule: InboxFilterRule) => {
    setBusyId(rule.id);
    setError(null);
    try {
      await onUpdateRule(rule.id, { enabled: !rule.enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (rule: InboxFilterRule) => {
    setOpenMenuId(null);
    setBusyId(rule.id);
    setError(null);
    try {
      await onDeleteRule(rule.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleAskAgentEdit = async (rule: InboxFilterRule, summaryText: string) => {
    if (!onAssist) return;
    setOpenMenuId(null);
    setBusyId(rule.id);
    setError(null);
    try {
      const result = await onAssist({
        capability: 'briefing.inbox',
        pluginId: 'briefing',
        targetScope: 'hub-local',
        skillHint: 'pier-briefing',
        title: pick(isEn, `修改路由规则：${rule.name}`, `Edit routing rule: ${rule.name}`),
        intent: buildEditRuleIntent(rule, isEn, summaryText),
        stateSummary,
        delivery: 'draft',
      });
      if (result?.outcome === 'routed' || result?.outcome === 'opened-new-session') {
        onAfterRouted();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="pier-drawer-section">
      {error && (
        <p className="pier-briefing-form-error" role="alert">
          {error}
        </p>
      )}

      <div className="pier-drawer-list" data-testid="briefing-rules-list">
        {rules.length === 0 ? (
          <p className="pier-drawer-empty">
            {pick(
              isEn,
              '暂无路由规则。可以直接在上方告诉 Agent 你想怎么筛选消息。',
              'No routing rules yet. Tell the agent above how to route messages.',
            )}
          </p>
        ) : (
          rules.map((rule) => {
            const summaryText = describeRuleSummary(rule, {
              isEn,
              sessionTitleById,
              groupTitleById,
              deviceNameById,
            });
            const subtitle = pick(
              isEn,
              `${summaryText} · 优先级 ${rule.priority}`,
              `${summaryText} · Priority ${rule.priority}`,
            );
            return (
              <div
                key={rule.id}
                className={`pier-drawer-row${rule.enabled ? '' : ' is-muted'}`}
                data-testid={`briefing-rule-item-${rule.id}`}
              >
                <div className="pier-drawer-row-copy">
                  <div className="pier-drawer-row-title">{rule.name}</div>
                  <div className="pier-drawer-row-desc">{subtitle}</div>
                </div>

                <div className="pier-drawer-row-controls">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={rule.enabled}
                    aria-label={pick(
                      isEn,
                      `${rule.enabled ? '停用' : '启用'} ${rule.name}`,
                      `${rule.enabled ? 'Disable' : 'Enable'} ${rule.name}`,
                    )}
                    className={`pier-briefing-switch${rule.enabled ? ' is-on' : ''}`}
                    data-testid={`briefing-rule-toggle-${rule.id}`}
                    disabled={busyId === rule.id}
                    onClick={() => void handleToggle(rule)}
                  >
                    <span className="pier-briefing-switch-thumb" aria-hidden="true" />
                  </button>

                  <div className="pier-briefing-menu-anchor">
                    <button
                      type="button"
                      className="pier-inbox-more-btn"
                      data-testid={`briefing-rule-more-${rule.id}`}
                      aria-label={pick(isEn, '规则操作', 'Rule actions')}
                      aria-expanded={openMenuId === rule.id}
                      aria-haspopup="menu"
                      disabled={busyId === rule.id}
                      onClick={() => setOpenMenuId((cur) => (cur === rule.id ? null : rule.id))}
                    >
                      ···
                    </button>

                    <BriefingMenu
                      open={openMenuId === rule.id}
                      onClose={() => setOpenMenuId(null)}
                      align="right"
                      testId={`briefing-rule-menu-${rule.id}`}
                    >
                      {onAssist && (
                        <button
                          type="button"
                          role="menuitem"
                          className="pier-briefing-popover-item"
                          data-testid={`briefing-rule-ask-agent-${rule.id}`}
                          onClick={() => void handleAskAgentEdit(rule, summaryText)}
                        >
                          <span>{pick(isEn, '让 Agent 改这条', 'Edit with Agent')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className="pier-briefing-popover-item"
                        data-testid={`briefing-rule-edit-${rule.id}`}
                        onClick={() => {
                          setOpenMenuId(null);
                          setEditingRule(rule);
                          setManualOpen(true);
                        }}
                      >
                        <span>{pick(isEn, '手动编辑', 'Edit Manually')}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="pier-briefing-popover-item is-danger"
                        data-testid={`briefing-rule-delete-${rule.id}`}
                        onClick={() => void handleDelete(rule)}
                      >
                        <span>{pick(isEn, '删除', 'Delete')}</span>
                      </button>
                    </BriefingMenu>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="pier-drawer-manual-wrap">
        <button
          type="button"
          className="pier-drawer-manual-link"
          data-testid="briefing-rules-manual-toggle"
          aria-expanded={manualOpen}
          onClick={() => {
            if (manualOpen) {
              setManualOpen(false);
              setEditingRule(null);
            } else {
              setEditingRule(null);
              setManualOpen(true);
            }
          }}
        >
          {manualOpen
            ? editingRule
              ? pick(isEn, `收起「${editingRule.name}」编辑`, `Close "${editingRule.name}"`)
              : pick(isEn, '收起手动表单', 'Hide manual form')
            : pick(isEn, '+ 手动添加规则', '+ Add rule manually')}
        </button>

        {manualOpen && (
          <div className="pier-drawer-manual-body">
            <InboxRuleForm
              isEn={isEn}
              editingRule={editingRule}
              availableGroups={availableGroups}
              showTopologyFields={showTopologyFields}
              sessions={sessions}
              devices={devices}
              onCreateRule={onCreateRule}
              onUpdateRule={onUpdateRule}
              onDone={() => {
                setEditingRule(null);
                setManualOpen(false);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
