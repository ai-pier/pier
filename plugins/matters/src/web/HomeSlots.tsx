import { useEffect, useMemo, useRef } from 'react';
import type { PierWebPluginHost, PierWebSlotContexts } from '@ai-pier/core/plugin';
import type { CreateMatterContext, MatterSessionRole, MatterWorkspaceSnapshot } from '../model.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function HomeAttentionSlot({
  workspace,
  host,
  context,
}: {
  workspace: MatterWorkspaceSnapshot;
  host: PierWebPluginHost;
  context: PierWebSlotContexts['home.attention'];
}) {
  const { isEn } = context;
  const urgent = useMemo(() => {
    const list = workspace.delegations.filter((d) => d.status === 'needs-human');
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return list;
  }, [workspace.delegations]);

  if (!urgent.length) return null;
  const uniqueMatterCount = new Set(urgent.map((d) => d.matterId)).size;
  const target = urgent[0];
  const label = isEn
    ? `${uniqueMatterCount} ${uniqueMatterCount === 1 ? 'matter' : 'matters'} waiting for your decision`
    : `有 ${uniqueMatterCount} 个事项等你拍板`;

  return (
    <button
      type="button"
      className="matter-home-attention"
      data-testid="matter-home-attention"
      title={target.escalation?.reason || target.goal}
      onClick={() => host.selectSession(target.childSessionId)}
    >
      <span className="matter-home-attention-dot" aria-hidden="true" />
      <span>{label}</span>
      <Icon name="chevronRight" size={13} />
    </button>
  );
}

export function HomeContextPillSlot({
  workspace,
  context,
}: {
  workspace: MatterWorkspaceSnapshot;
  context: PierWebSlotContexts['home.context-pills'];
}) {
  const {
    isEn,
    busy,
    pluginData,
    setPluginData,
    enableMcp,
    agent,
    deviceId,
    supportsPierMcp,
    standalone,
  } = context;

  const raw = isRecord(pluginData.matters) ? pluginData.matters : undefined;
  const explicitMatterId =
    typeof raw?.matterId === 'string' && raw.matterId.trim() ? raw.matterId.trim() : '';
  const explicitRole: MatterSessionRole = raw?.role === 'member' ? 'member' : 'coordinator';
  const explicitContextMode: 'organize' | 'collaborate' =
    raw?.contextMode === 'organize' ? 'organize' : 'collaborate';
  const rawMode = typeof raw?.mode === 'string' ? raw.mode : undefined;

  const exp = workspace.experimental;
  const canAutoGroup = Boolean(!deviceId && exp?.enabled && exp.autoGroupEnabled && Boolean(agent));

  const autoAppliedStandaloneRef = useRef(false);
  const userPickedScopeRef = useRef(false);
  const prevStandaloneRef = useRef(Boolean(standalone));

  // Respect explicit caller `standalone: true` requests (e.g. setup assist) so experimental
  // auto-grouping never hijacks them into `mode: 'auto'`; restore cleanly once cleared.
  useEffect(() => {
    const isStandalone = Boolean(standalone);
    if (isStandalone !== prevStandaloneRef.current) {
      prevStandaloneRef.current = isStandalone;
      userPickedScopeRef.current = false;
    }
    if (busy) return;
    if (isStandalone && !userPickedScopeRef.current) {
      if (explicitMatterId || rawMode !== 'standalone') {
        autoAppliedStandaloneRef.current = true;
        setPluginData({ mode: 'standalone' });
      }
      return;
    }
    if (!isStandalone && autoAppliedStandaloneRef.current) {
      autoAppliedStandaloneRef.current = false;
      if (!explicitMatterId && rawMode === 'standalone' && !userPickedScopeRef.current) {
        setPluginData(canAutoGroup ? { mode: 'auto' } : undefined);
        return;
      }
    }
    if (explicitMatterId || rawMode === 'standalone') return;
    if (canAutoGroup && rawMode !== 'auto') {
      setPluginData({ mode: 'auto' });
    } else if (!canAutoGroup && rawMode === 'auto') {
      setPluginData(undefined);
    }
  }, [busy, standalone, explicitMatterId, rawMode, canAutoGroup, setPluginData]);

  const activeMatters = useMemo(
    () => workspace.matters.filter((m) => m.status === 'active'),
    [workspace.matters],
  );
  const memberCountByMatter = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of workspace.bindings) {
      counts.set(b.matterId, (counts.get(b.matterId) ?? 0) + 1);
    }
    return counts;
  }, [workspace.bindings]);

  const selectedMatter = explicitMatterId
    ? activeMatters.find((m) => m.id === explicitMatterId)
    : undefined;
  const isAuto = !explicitMatterId && canAutoGroup && rawMode === 'auto';

  if (!canAutoGroup && activeMatters.length === 0) return null;

  const scopeValue = explicitMatterId ? explicitMatterId : isAuto ? '__auto__' : '';

  const scopeOptions = [
    ...(canAutoGroup
      ? [
          {
            value: '__auto__',
            label: isEn ? 'Pilot Mode (Experimental)' : '领航模式（实验）',
            description: supportsPierMcp
              ? isEn
                ? 'Coordinate tasks via Pier MCP with read-write access'
                : '通过 Pier MCP 统筹需求，默认开启协作读写权限'
              : isEn
                ? 'Coordinate tasks via the local Pier CLI'
                : '通过本机 Pier CLI 统筹需求',
            badge: supportsPierMcp ? 'MCP' : 'CLI',
            group: isEn ? 'Coordination' : '任务统筹',
          },
        ]
      : []),
    {
      value: '',
      label: isEn ? 'Standalone chat' : '独立会话',
      description: isEn
        ? 'Run independently without assigning to a matter'
        : '不归属具体事项，作为普通独立会话运行',
      group: isEn ? 'Default' : '默认模式',
    },
    ...activeMatters.map((m) => {
      const count = memberCountByMatter.get(m.id) ?? 0;
      return {
        value: m.id,
        label: m.title,
        description: m.summary || undefined,
        badge: count > 0 ? (isEn ? `${count} chats` : `${count} 会话`) : isEn ? 'Active' : '进行中',
        group: isEn ? 'Active matters' : '进行中的事项',
      };
    }),
  ];

  // Reflect both role and contextMode honestly: a member pre-filled with collaborate
  // (e.g. from MatterDrawer "New child session") injects collaboration context, whereas
  // an organize-only member files under the matter with zero prompt injection.
  const isCollaboratingMember = explicitRole === 'member' && explicitContextMode === 'collaborate';
  const membershipMode =
    explicitRole === 'coordinator' ? 'coordinator' : isCollaboratingMember ? 'member' : 'member';
  const membershipOptions = [
    {
      value: 'coordinator',
      label: isEn ? 'Lead (Coordinator)' : '主控会话',
      description: isEn
        ? 'Coordinate goals, dispatch child tasks and review deliverables'
        : '统筹目标、派发子任务并验收进展',
      badge: 'Lead',
    },
    {
      value: 'member',
      label: isCollaboratingMember
        ? isEn
          ? 'Member'
          : '协作成员'
        : isEn
          ? 'Filed only'
          : '仅归类',
      description: isCollaboratingMember
        ? isEn
          ? 'Collaborate in this matter with inherited shared memory'
          : '作为事项协作成员运行，按需拉取共享记忆'
        : isEn
          ? 'Group under this matter with zero prompt injection'
          : '仅放在事项下整理归档，不注入任何协作提示',
    },
    ...(isCollaboratingMember
      ? [
          {
            value: 'organize',
            label: isEn ? 'Filed only' : '仅归类',
            description: isEn
              ? 'Group under this matter with zero prompt injection'
              : '仅放在事项下整理归档，不注入任何协作提示',
          },
        ]
      : []),
  ];

  const envSummary = selectedMatter
    ? selectedMatter.title
    : isAuto
      ? isEn
        ? 'Pilot Mode'
        : '领航模式'
      : isEn
        ? 'Standalone'
        : '独立会话';
  const envTone = selectedMatter || isAuto ? 'bound' : 'standalone';

  const handleScopeChange = (next: string) => {
    userPickedScopeRef.current = true;
    autoAppliedStandaloneRef.current = false;
    if (next === '__auto__') {
      setPluginData({ mode: 'auto' });
      return;
    }
    if (next === '') {
      setPluginData(canAutoGroup ? { mode: 'standalone' } : undefined);
      return;
    }
    const payload: CreateMatterContext = {
      matterId: next,
      role: 'coordinator',
      contextMode: 'collaborate',
    };
    setPluginData(payload);
    enableMcp();
  };

  const handleMembershipChange = (next: string) => {
    if (!explicitMatterId) return;
    if (next === 'organize') {
      setPluginData({
        matterId: explicitMatterId,
        role: 'member',
        contextMode: 'organize',
      } satisfies CreateMatterContext);
    } else if (next === 'member') {
      setPluginData({
        matterId: explicitMatterId,
        role: 'member',
        contextMode: isCollaboratingMember ? 'collaborate' : 'organize',
      } satisfies CreateMatterContext);
      if (isCollaboratingMember) enableMcp();
    } else {
      setPluginData({
        matterId: explicitMatterId,
        role: 'coordinator',
        contextMode: 'collaborate',
      } satisfies CreateMatterContext);
      enableMcp();
    }
  };

  return (
    <div
      className="launch-matter-row"
      data-testid="new-session-matter-row"
      data-pier-env-summary={envSummary}
      data-pier-env-tone={envTone}
    >
      <div className="launch-matter-select">
        <PierSelect
          ariaLabel={isEn ? 'Matter scope' : '所属事项'}
          title={isEn ? 'Select linked matter' : '选择关联事项'}
          testId="new-session-matter-select"
          leading={<Icon name="layers" size={14} />}
          className="launch-matter-select-trigger"
          value={scopeValue}
          disabled={busy}
          options={scopeOptions}
          onChange={handleScopeChange}
        />
      </div>
      {selectedMatter && (
        <div className="launch-matter-select is-role">
          <PierSelect
            ariaLabel={isEn ? 'Matter role' : '事项角色'}
            title={isEn ? 'Select role in matter' : '选择事项角色'}
            testId="new-session-matter-role-select"
            className="launch-matter-select-trigger"
            value={membershipMode}
            disabled={busy}
            options={membershipOptions}
            onChange={handleMembershipChange}
          />
        </div>
      )}
      {isAuto && (
        <small className="launch-matter-hint" data-testid="new-session-auto-group-hint">
          {supportsPierMcp
            ? isEn
              ? 'MCP · Coordinate tasks here. Questions create no matter.'
              : '使用 Pier MCP · 在当前对话统筹需求，普通问答不建事项'
            : isEn
              ? 'CLI · Coordinate tasks here. Questions create no matter.'
              : '使用本机 CLI · 在当前对话统筹需求，普通问答不建事项'}
        </small>
      )}
      {selectedMatter && (membershipMode === 'coordinator' || isCollaboratingMember) && (
        <small className="launch-matter-hint">
          {isEn
            ? 'Collaborates using this matter’s inherited shared memory'
            : '仅此事项协作会话可按需拉取继承共享记忆'}
        </small>
      )}
    </div>
  );
}
