import { useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import { InboxBatchingTab } from './InboxBatchingTab.tsx';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorPatch,
  type BriefingCoordinatorSummary,
  type BriefingDeviceInfo,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
  type InboxRuleAction,
  type InboxSourceRole,
} from './types.ts';

export interface InboxRulesModalProps {
  open: boolean;
  isEn: boolean;
  rules: readonly InboxFilterRule[];
  availableGroups: readonly BriefingAvailableGroup[];
  hasTopologyProvider?: boolean;
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  onClose(): void;
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
  onUpdateRule(id: string, patch: InboxFilterRulePatch): Promise<void>;
  onDeleteRule(id: string): Promise<void>;
  onUpdateCoordinator?(id: string, patch: BriefingCoordinatorPatch): Promise<void>;
}

function parseList(raw: string): string[] | undefined {
  const list = raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : undefined;
}

export function InboxRulesModal({
  open,
  isEn,
  rules,
  availableGroups,
  hasTopologyProvider,
  sessions,
  devices,
  activeCoordinator,
  onClose,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
  onUpdateCoordinator,
}: InboxRulesModalProps) {
  const [tab, setTab] = useState<'rules' | 'batching'>('rules');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [priority, setPriority] = useState('50');
  const [sourceRoles, setSourceRoles] = useState<InboxSourceRole[]>([]);
  const [agentsInput, setAgentsInput] = useState('');
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [cwdPrefixesInput, setCwdPrefixesInput] = useState('');
  const [includeSessionIds, setIncludeSessionIds] = useState<string[]>([]);
  const [excludeSessionIds, setExcludeSessionIds] = useState<string[]>([]);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [matchKeywords, setMatchKeywords] = useState('');
  const [ignoreKeywords, setIgnoreKeywords] = useState('');
  const [action, setAction] = useState<InboxRuleAction>('triage');
  const [targetSessionId, setTargetSessionId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const showTopologyFields = Boolean(hasTopologyProvider) || availableGroups.length > 0;
  const activeSessions = sessions.filter((s) => !s.archived).slice(0, 12);
  const sessionTitleById = new Map(sessions.map((s) => [s.id, s.title || s.id]));

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setPriority('50');
    setSourceRoles([]);
    setAgentsInput('');
    setDeviceIds([]);
    setCwdPrefixesInput('');
    setIncludeSessionIds([]);
    setExcludeSessionIds([]);
    setGroupIds([]);
    setMatchKeywords('');
    setIgnoreKeywords('');
    setAction('triage');
    setTargetSessionId('');
    setError(null);
  };

  const startEdit = (rule: InboxFilterRule) => {
    setEditingId(rule.id);
    setName(rule.name);
    setPriority(String(rule.priority));
    setSourceRoles(rule.sourceRoles ? [...rule.sourceRoles] : []);
    setAgentsInput(rule.agents?.join(', ') ?? '');
    setDeviceIds(rule.deviceIds ? [...rule.deviceIds] : []);
    setCwdPrefixesInput(rule.cwdPrefixes?.join(', ') ?? '');
    setIncludeSessionIds(rule.includeSessionIds ? [...rule.includeSessionIds] : []);
    setExcludeSessionIds(rule.excludeSessionIds ? [...rule.excludeSessionIds] : []);
    setGroupIds(rule.groupIds ? [...rule.groupIds] : []);
    setMatchKeywords(rule.matchKeywords?.join(', ') ?? '');
    setIgnoreKeywords(rule.ignoreKeywords?.join(', ') ?? '');
    setAction(rule.action);
    setTargetSessionId(rule.targetSessionId ?? '');
    setError(null);
  };

  const toggleItem = <T extends string>(list: T[], val: T, setList: (next: T[]) => void) => {
    setList(list.includes(val) ? list.filter((x) => x !== val) : [...list, val]);
  };

  const handleSaveRule = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const prio = Number.parseInt(priority, 10);
    if (!Number.isFinite(prio) || prio < 0) {
      setError(pick(isEn, '优先级须为非负整数。', 'Priority must be a non-negative integer.'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const agents = parseList(agentsInput);
      const cwdPrefixes = parseList(cwdPrefixesInput);
      const mKw = parseList(matchKeywords);
      const iKw = parseList(ignoreKeywords);
      const cleanTarget = targetSessionId.trim();

      if (editingId) {
        await onUpdateRule(editingId, {
          name: name.trim(),
          priority: prio,
          sourceRoles: sourceRoles.length > 0 ? sourceRoles : null,
          agents: agents ?? null,
          deviceIds: deviceIds.length > 0 ? deviceIds : null,
          cwdPrefixes: cwdPrefixes ?? null,
          includeSessionIds: includeSessionIds.length > 0 ? includeSessionIds : null,
          excludeSessionIds: excludeSessionIds.length > 0 ? excludeSessionIds : null,
          groupIds: groupIds.length > 0 ? groupIds : null,
          matchKeywords: mKw ?? null,
          ignoreKeywords: iKw ?? null,
          action,
          targetSessionId: cleanTarget || null,
        });
      } else {
        await onCreateRule({
          name: name.trim(),
          priority: prio,
          ...(sourceRoles.length > 0 && { sourceRoles }),
          ...(agents && { agents }),
          ...(deviceIds.length > 0 && { deviceIds }),
          ...(cwdPrefixes && { cwdPrefixes }),
          ...(includeSessionIds.length > 0 && { includeSessionIds }),
          ...(excludeSessionIds.length > 0 && { excludeSessionIds }),
          ...(groupIds.length > 0 && { groupIds }),
          ...(mKw && { matchKeywords: mKw }),
          ...(iKw && { ignoreKeywords: iKw }),
          action,
          ...(cleanTarget && { targetSessionId: cleanTarget }),
        });
      }
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const roleChoices: ReadonlyArray<readonly [InboxSourceRole, string]> = showTopologyFields
    ? [
        ['lead', pick(isEn, '主控会话 (lead)', 'Lead')],
        ['member', pick(isEn, '成员会话 (member)', 'Member')],
        ['standalone', pick(isEn, '独立会话', 'Standalone')],
        ['any_non_child', pick(isEn, '全部非子会话', 'All Non-Child')],
      ]
    : [
        ['standalone', pick(isEn, '普通会话', 'Normal Sessions')],
        ['any_non_child', pick(isEn, '全部会话', 'All Sessions')],
      ];

  const deviceChoices: Array<{ id: string; label: string }> = [
    { id: 'local', label: pick(isEn, '本机 (local)', 'Local') },
    ...(devices ?? []).map((d) => ({ id: d.id, label: d.name || d.id })),
  ];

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
              <form className="pier-briefing-form" onSubmit={handleSaveRule}>
                <div className="pier-briefing-form-row">
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-rule-name-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={pick(
                      isEn,
                      '规则名称（如 路由某项目目录到指定会话）',
                      'Rule name (e.g. Route project cwd to target session)',
                    )}
                  />
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    className="pier-briefing-input pier-inbox-num-input"
                    data-testid="briefing-rule-priority-input"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value)}
                    placeholder={pick(isEn, '优先级', 'Priority')}
                  />
                </div>

                <div className="pier-inbox-seg-group">
                  <span className="pier-inbox-field-label">
                    {pick(
                      isEn,
                      '① 来源会话角色（不选则自动：有拓扑收主控、无拓扑收普通会话）',
                      '1. Source Session Roles (empty = smart default)',
                    )}
                  </span>
                  <div className="pier-inbox-chip-picker">
                    {roleChoices.map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={`pier-inbox-pick-chip${sourceRoles.includes(val) ? ' is-selected' : ''}`}
                        data-testid={`briefing-rule-role-${val}`}
                        onClick={() => toggleItem(sourceRoles, val, setSourceRoles)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="pier-briefing-form-row">
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-rule-agents-input"
                    value={agentsInput}
                    onChange={(e) => setAgentsInput(e.target.value)}
                    placeholder={pick(
                      isEn,
                      '限定 Agent（如 codex, claude，可选）',
                      'Agents (e.g. codex, claude, optional)',
                    )}
                  />
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-rule-cwd-input"
                    value={cwdPrefixesInput}
                    onChange={(e) => setCwdPrefixesInput(e.target.value)}
                    placeholder={pick(
                      isEn,
                      '工作目录前缀（如 /workspace/app，逗号分隔）',
                      'CWD prefixes (e.g. /workspace/app)',
                    )}
                  />
                </div>

                {deviceChoices.length > 1 && (
                  <div className="pier-inbox-seg-group">
                    <span className="pier-inbox-field-label">
                      {pick(isEn, '限定设备（不选为全部）', 'Devices (empty = all)')}
                    </span>
                    <div className="pier-inbox-chip-picker">
                      {deviceChoices.map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          className={`pier-inbox-pick-chip${deviceIds.includes(d.id) ? ' is-selected' : ''}`}
                          onClick={() => toggleItem(deviceIds, d.id, setDeviceIds)}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {showTopologyFields && availableGroups.length > 0 && (
                  <div className="pier-inbox-seg-group" data-testid="briefing-rule-groups-section">
                    <span className="pier-inbox-field-label">
                      {pick(isEn, '可选拓扑分组（不选为全部）', 'Optional Topology Groups')}
                    </span>
                    <div className="pier-inbox-chip-picker">
                      {availableGroups.map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className={`pier-inbox-pick-chip${groupIds.includes(g.id) ? ' is-selected' : ''}`}
                          onClick={() => toggleItem(groupIds, g.id, setGroupIds)}
                        >
                          {g.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="pier-briefing-form-row">
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-rule-match-kw-input"
                    value={matchKeywords}
                    onChange={(e) => setMatchKeywords(e.target.value)}
                    placeholder={pick(
                      isEn,
                      '命中关键词（逗号分隔，可选）',
                      'Match keywords (comma-separated)',
                    )}
                  />
                  <input
                    type="text"
                    className="pier-briefing-input"
                    data-testid="briefing-rule-ignore-kw-input"
                    value={ignoreKeywords}
                    onChange={(e) => setIgnoreKeywords(e.target.value)}
                    placeholder={pick(
                      isEn,
                      '忽略关键词（零 Token 直接静音，逗号分隔）',
                      'Ignore keywords (0-token mute)',
                    )}
                  />
                </div>

                <div className="pier-inbox-seg-group">
                  <span className="pier-inbox-field-label">
                    {pick(isEn, '② 处理方式', '2. Action')}
                  </span>
                  <div className="pier-inbox-seg-row">
                    {(
                      [
                        ['triage', pick(isEn, '打包队列交给目标会话分拣', 'Queue for AI Triage')],
                        ['inbox_direct', pick(isEn, '直接入待处理', 'Direct to Action')],
                        ['filter_out', pick(isEn, '直接静音过滤 (0 Token)', 'Mute / Filter Out')],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={`pier-briefing-btn is-sm${action === val ? ' is-active-mode' : ''}`}
                        data-testid={`briefing-rule-action-${val}`}
                        onClick={() => setAction(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {action === 'triage' && (
                  <div className="pier-inbox-seg-group" data-testid="briefing-rule-target-section">
                    <span className="pier-inbox-field-label">
                      {pick(
                        isEn,
                        '③ 目标处理会话（默认交给总控会话，或直接指定任意已有会话）',
                        '3. Target Triage Session (default coordinator or override any session)',
                      )}
                    </span>
                    <div className="pier-inbox-chip-picker">
                      <button
                        type="button"
                        className={`pier-inbox-pick-chip${!targetSessionId ? ' is-selected' : ''}`}
                        data-testid="briefing-rule-target-default"
                        onClick={() => setTargetSessionId('')}
                      >
                        {pick(isEn, '默认分拣会话', 'Default Triage Session')}
                      </button>
                      {activeSessions.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className={`pier-inbox-pick-chip${targetSessionId === s.id ? ' is-selected' : ''}`}
                          data-testid={`briefing-rule-target-${s.id}`}
                          onClick={() => setTargetSessionId(s.id)}
                        >
                          {s.title || s.id}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {error && <p className="pier-briefing-form-error">{error}</p>}

                <div className="pier-inbox-form-actions">
                  <button
                    type="submit"
                    className="pier-briefing-btn is-primary"
                    data-testid="briefing-rule-save-btn"
                    disabled={saving || !name.trim()}
                  >
                    {saving
                      ? pick(isEn, '保存中…', 'Saving…')
                      : editingId
                        ? pick(isEn, '更新规则', 'Update Rule')
                        : pick(isEn, '添加规则', 'Add Rule')}
                  </button>
                  {editingId && (
                    <button
                      type="button"
                      className="pier-briefing-btn is-ghost"
                      onClick={resetForm}
                    >
                      {pick(isEn, '取消编辑', 'Cancel')}
                    </button>
                  )}
                </div>
              </form>

              <div className="pier-briefing-memory-list">
                {rules.map((rule) => {
                  const tags: string[] = [];
                  if (rule.sourceRoles?.length) tags.push(`roles=${rule.sourceRoles.join(',')}`);
                  if (rule.agents?.length) tags.push(`agents=${rule.agents.join(',')}`);
                  if (rule.cwdPrefixes?.length) tags.push(`cwd=${rule.cwdPrefixes.join(',')}`);
                  if (rule.matchKeywords?.length)
                    tags.push(`match=${rule.matchKeywords.join(',')}`);
                  if (rule.ignoreKeywords?.length)
                    tags.push(`ignore=${rule.ignoreKeywords.join(',')}`);
                  if (rule.targetSessionId) {
                    tags.push(
                      `→ ${sessionTitleById.get(rule.targetSessionId) ?? rule.targetSessionId}`,
                    );
                  }
                  return (
                    <div
                      key={rule.id}
                      className="pier-briefing-memory-card"
                      data-testid={`briefing-rule-item-${rule.id}`}
                    >
                      <div className="pier-briefing-memory-head">
                        <div>
                          <code>P{rule.priority}</code> <strong>{rule.name}</strong>{' '}
                          <span className="pier-inbox-triage-pill">{rule.action}</span>
                        </div>
                        <div className="pier-briefing-memory-actions">
                          <button
                            type="button"
                            className="pier-briefing-btn is-sm is-ghost"
                            onClick={() => void onUpdateRule(rule.id, { enabled: !rule.enabled })}
                          >
                            {rule.enabled
                              ? pick(isEn, '停用', 'Disable')
                              : pick(isEn, '启用', 'Enable')}
                          </button>
                          <button
                            type="button"
                            className="pier-briefing-btn is-sm is-ghost"
                            onClick={() => startEdit(rule)}
                          >
                            {pick(isEn, '编辑', 'Edit')}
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
                      <p>
                        {tags.length > 0
                          ? tags.join(' · ')
                          : pick(
                              isEn,
                              '默认智能匹配（有拓扑收主控、无拓扑收普通会话）',
                              'Smart default (leads with topology, normal sessions without)',
                            )}
                      </p>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <InboxBatchingTab
              open={open}
              isEn={isEn}
              activeCoordinator={activeCoordinator}
              onUpdateCoordinator={onUpdateCoordinator}
            />
          )}
        </div>
      </div>
    </div>
  );
}
