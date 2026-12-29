import { useEffect, useState, type FormEvent } from 'react';
import type { Session } from '@ai-pier/core';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingDeviceInfo,
  type InboxFilterRule,
  type InboxFilterRuleCreateInput,
  type InboxFilterRulePatch,
  type InboxRuleAction,
  type InboxSourceRole,
} from './types.ts';

export interface InboxRuleFormProps {
  isEn: boolean;
  editingRule: InboxFilterRule | null;
  availableGroups: readonly BriefingAvailableGroup[];
  showTopologyFields: boolean;
  sessions: readonly Session[];
  devices?: readonly BriefingDeviceInfo[];
  onCreateRule(input: InboxFilterRuleCreateInput): Promise<void>;
  onUpdateRule(id: string, patch: InboxFilterRulePatch): Promise<void>;
  onDone(): void;
}

function parseList(raw: string): string[] | undefined {
  const list = raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : undefined;
}

export function InboxRuleForm({
  isEn,
  editingRule,
  availableGroups,
  showTopologyFields,
  sessions,
  devices,
  onCreateRule,
  onUpdateRule,
  onDone,
}: InboxRuleFormProps) {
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

  useEffect(() => {
    setName(editingRule?.name ?? '');
    setPriority(String(editingRule?.priority ?? 50));
    setSourceRoles(editingRule?.sourceRoles ? [...editingRule.sourceRoles] : []);
    setAgentsInput(editingRule?.agents?.join(', ') ?? '');
    setDeviceIds(editingRule?.deviceIds ? [...editingRule.deviceIds] : []);
    setCwdPrefixesInput(editingRule?.cwdPrefixes?.join(', ') ?? '');
    setIncludeSessionIds(editingRule?.includeSessionIds ? [...editingRule.includeSessionIds] : []);
    setExcludeSessionIds(editingRule?.excludeSessionIds ? [...editingRule.excludeSessionIds] : []);
    setGroupIds(editingRule?.groupIds ? [...editingRule.groupIds] : []);
    setMatchKeywords(editingRule?.matchKeywords?.join(', ') ?? '');
    setIgnoreKeywords(editingRule?.ignoreKeywords?.join(', ') ?? '');
    setAction(editingRule?.action ?? 'triage');
    setTargetSessionId(editingRule?.targetSessionId ?? '');
    setError(null);
  }, [editingRule]);

  const activeSessions = sessions.filter((s) => !s.archived).slice(0, 12);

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

      if (editingRule) {
        await onUpdateRule(editingRule.id, {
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
      onDone();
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
    <form
      className="pier-briefing-form pier-briefing-manual-panel"
      data-testid="briefing-rule-manual-form"
      onSubmit={handleSaveRule}
    >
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
        <span className="pier-inbox-field-label">{pick(isEn, '② 处理方式', '2. Action')}</span>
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
            : editingRule
              ? pick(isEn, '更新规则', 'Update Rule')
              : pick(isEn, '添加规则', 'Add Rule')}
        </button>
        <button type="button" className="pier-briefing-btn is-ghost" onClick={onDone}>
          {pick(isEn, '收起', 'Collapse')}
        </button>
      </div>
    </form>
  );
}
