import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { BriefingAssistBar } from './BriefingAssistBar.tsx';
import {
  buildEditRuleIntent,
  describeRuleSummary,
  getRuleCapabilityLabels,
  getRulesAssistPresets,
} from './briefing-assist-presets.ts';
import { InboxBatchingTab } from './InboxBatchingTab.tsx';
import { InboxRuleForm } from './InboxRuleForm.tsx';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorSummary,
  type BriefingDeviceInfo,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
} from './types.ts';

export interface InboxRulesModalProps {
  open: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  rules: readonly InboxFilterRule[];
  availableGroups: readonly BriefingAvailableGroup[];
  hasTopologyProvider?: boolean;
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  stateSummary: string;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onClose(): void;
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
  onUpdateRule(id: string, patch: InboxFilterRulePatch): Promise<void>;
  onDeleteRule(id: string): Promise<void>;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
}

export function InboxRulesModal({
  open,
  locale,
  theme,
  rules,
  availableGroups,
  hasTopologyProvider,
  sessions,
  devices,
  activeCoordinator,
  stateSummary,
  onAssist,
  onClose,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
  onUpdateCoordinator,
}: InboxRulesModalProps) {
  const isEn = locale === 'en';
  const [tab, setTab] = useState<'rules' | 'batching'>('rules');
  const [manualOpen, setManualOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<InboxFilterRule | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);
  const [ruleActionError, setRuleActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setManualOpen(false);
      setEditingRule(null);
      setRuleActionError(null);
    }
  }, [open]);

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
  const presets = useMemo(() => getRulesAssistPresets(isEn), [isEn]);
  const capabilityTags = useMemo(
    () => getRuleCapabilityLabels(isEn, Boolean(hasTopologyProvider), availableGroups),
    [isEn, hasTopologyProvider, availableGroups],
  );

  if (!open) return null;

  const enabledCount = rules.filter((r) => r.enabled).length;

  const handleAskAgentEditRule = async (rule: InboxFilterRule, summaryText: string) => {
    if (!onAssist) return;
    setActionBusyId(rule.id);
    setRuleActionError(null);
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
        onClose();
      }
    } catch (err) {
      setRuleActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setActionBusyId(null);
    }
  };

  return (
    <div
      className="pier-briefing-modal-backdrop"
      role="dialog"
      aria-modal="true"
      data-testid="briefing-rules-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="pier-briefing-modal is-wide">
        <header className="pier-briefing-modal-head">
          <h2>{pick(isEn, '会话消息路由规则与节流配置', 'Session Routing Rules & Batching')}</h2>
          <button
            type="button"
            className="pier-briefing-btn is-ghost"
            onClick={onClose}
            aria-label={pick(isEn, '关闭', 'Close')}
          >
            ✕
          </button>
        </header>

        <div className="pier-briefing-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'rules'}
            className={`pier-briefing-tab${tab === 'rules' ? ' is-active' : ''}`}
            data-testid="briefing-rules-tab-rules"
            onClick={() => setTab('rules')}
          >
            {pick(isEn, `路由规则 (${rules.length})`, `Routing Rules (${rules.length})`)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'batching'}
            className={`pier-briefing-tab${tab === 'batching' ? ' is-active' : ''}`}
            data-testid="briefing-rules-tab-batching"
            onClick={() => setTab('batching')}
          >
            {pick(isEn, '节流合批与边界', 'Debounce & Batching')}
          </button>
        </div>

        <div className="pier-briefing-modal-body">
          {tab === 'rules' ? (
            <>
              <BriefingAssistBar
                testId="briefing-rules-assist-bar"
                locale={locale}
                theme={theme}
                variant="compact"
                title={pick(
                  isEn,
                  '让 Agent 帮你配规则，无需手填长表单',
                  'Tell an agent how to route messages — no long form needed',
                )}
                statusSummary={pick(
                  isEn,
                  `当前共 ${rules.length} 条规则（${enabledCount} 条生效），按优先级从小到大首条命中生效。`,
                  `${rules.length} ${rules.length === 1 ? 'rule' : 'rules'} (${enabledCount} active), evaluated first-match-wins by priority.`,
                )}
                stateSummary={stateSummary}
                presets={presets}
                capabilityTags={capabilityTags}
                sessions={sessions}
                boundSessionId={activeCoordinator?.coordinatorSessionId}
                placeholder={pick(
                  isEn,
                  '例：把 /workspace/app 的 codex 会话交给发布主控分拣，忽略「心跳」消息…',
                  'e.g. Route codex sessions in /workspace/app to my release lead, mute "heartbeat"…',
                )}
                onAssist={onAssist}
                onAfterRouted={onClose}
              />

              {ruleActionError && (
                <p className="pier-briefing-form-error" role="alert">
                  {ruleActionError}
                </p>
              )}

              <section className="pier-briefing-section-block">
                <div className="pier-briefing-section-head">
                  <h3>
                    {pick(
                      isEn,
                      `当前已生效路由规则 (${rules.length})`,
                      `Current Routing Rules (${rules.length})`,
                    )}
                  </h3>
                </div>

                <div className="pier-briefing-memory-list" data-testid="briefing-rules-list">
                  {rules.length === 0 ? (
                    <p className="pier-briefing-empty-hint">
                      {pick(
                        isEn,
                        '暂无路由规则。直接点上方快捷场景让 Agent 帮你建立第一条规则。',
                        'No routing rules yet. Pick a preset above to let an agent create your first rule.',
                      )}
                    </p>
                  ) : (
                    rules.map((rule, idx) => {
                      const summaryText = describeRuleSummary(rule, {
                        isEn,
                        sessionTitleById,
                        groupTitleById,
                        deviceNameById,
                      });
                      return (
                        <article
                          key={rule.id}
                          className={`pier-briefing-memory-card pier-briefing-rule-card${rule.enabled ? '' : ' is-disabled'}`}
                          data-testid={`briefing-rule-item-${rule.id}`}
                        >
                          <div className="pier-briefing-memory-head">
                            <div className="pier-briefing-rule-title-row">
                              <span className="pier-briefing-order-badge">#{idx + 1}</span>
                              <strong>{rule.name}</strong>
                              <span className="pier-inbox-triage-pill">
                                {pick(isEn, `优先级 ${rule.priority}`, `P${rule.priority}`)}
                              </span>
                              <span
                                className={`pier-inbox-triage-pill${rule.enabled ? ' is-done' : ''}`}
                              >
                                {rule.enabled
                                  ? pick(isEn, '生效中', 'Active')
                                  : pick(isEn, '已停用', 'Disabled')}
                              </span>
                            </div>
                          </div>

                          <p className="pier-briefing-rule-summary">{summaryText}</p>

                          <div className="pier-briefing-rule-footer">
                            <div className="pier-briefing-memory-actions">
                              <button
                                type="button"
                                className="pier-briefing-btn is-sm is-ghost"
                                onClick={() =>
                                  void onUpdateRule(rule.id, { enabled: !rule.enabled })
                                }
                              >
                                {rule.enabled
                                  ? pick(isEn, '停用', 'Disable')
                                  : pick(isEn, '启用', 'Enable')}
                              </button>
                              {onAssist && (
                                <button
                                  type="button"
                                  className="pier-briefing-btn is-sm is-subtle"
                                  data-testid={`briefing-rule-ask-agent-${rule.id}`}
                                  disabled={actionBusyId === rule.id}
                                  onClick={() => void handleAskAgentEditRule(rule, summaryText)}
                                >
                                  {pick(isEn, '让 Agent 改这条', 'Edit via Agent')}
                                </button>
                              )}
                              <button
                                type="button"
                                className="pier-briefing-btn is-sm is-ghost"
                                data-testid={`briefing-rule-edit-${rule.id}`}
                                onClick={() => {
                                  setEditingRule(rule);
                                  setManualOpen(true);
                                }}
                              >
                                {pick(isEn, '手动改', 'Manual')}
                              </button>
                              <button
                                type="button"
                                className="pier-briefing-btn is-sm is-ghost"
                                data-testid={`briefing-rule-delete-${rule.id}`}
                                onClick={() => void onDeleteRule(rule.id)}
                              >
                                {pick(isEn, '删除', 'Delete')}
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })
                  )}
                </div>
              </section>

              <div className="pier-briefing-collapsible">
                <button
                  type="button"
                  className="pier-briefing-collapse-trigger"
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
                  <span>
                    {editingRule
                      ? pick(
                          isEn,
                          `高级：正在手动编辑「${editingRule.name}」`,
                          `Advanced: Editing "${editingRule.name}"`,
                        )
                      : pick(
                          isEn,
                          '高级：手动新建 / 精细编辑规则',
                          'Advanced: Manual rule create / fine edit',
                        )}
                  </span>
                  <span aria-hidden="true">{manualOpen ? '▴' : '▾'}</span>
                </button>

                {manualOpen && (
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
                )}
              </div>
            </>
          ) : (
            <InboxBatchingTab
              open={open}
              locale={locale}
              theme={theme}
              sessions={sessions}
              activeCoordinator={activeCoordinator}
              stateSummary={stateSummary}
              onAssist={onAssist}
              onAfterRouted={onClose}
              onUpdateCoordinator={onUpdateCoordinator}
            />
          )}
        </div>
      </div>
    </div>
  );
}
