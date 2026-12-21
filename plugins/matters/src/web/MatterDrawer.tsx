import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agentName, type RuntimeSource, type Session } from '@ai-pier/core';
import {
  type BootstrapMatterResult,
  type DelegationStatus,
  matchesMatterMember,
  matterLimits,
  type MatterDefaultPermissionMode,
  type MatterMemberSummary,
  type MatterSessionWorkState,
  type UpdateMatterSessionIndexInput,
  type Matter,
  type MatterContextMode,
  type MatterSessionRole,
  type MatterWorkspaceSnapshot,
} from '../model.ts';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
} from '../cold-start.ts';
import type { MattersClient } from '../client.ts';
import { Icon } from './Icon.tsx';
import { MatterBootstrapSection } from './MatterBootstrapSection.tsx';
import { MatterHandoverModal } from './handover-modal.tsx';
import { mc, formatCopy } from './i18n.ts';
import {
  MemberBindActions,
  MemberDelegationGuide,
  coordinatorsOf,
  openDelegationForChild,
} from './member-delegation.tsx';
import { stripMarkdownInline } from './escalation-format.ts';
function problem(error: unknown) {
  return error instanceof Error ? error.message : '操作失败';
}

type DrawerTab = 'overview' | 'memory' | 'members';

const delegationLabels: Record<DelegationStatus, string> = {
  active: '执行中',
  reviewing: '待主控验收',
  'waiting-approval': '待审批',
  'needs-human': '待拍板',
  'paused-by-human': '人工接管',
  completed: '已完成',
  cancelled: '已取消',
};

const defaultPermissionLabels: Record<MatterDefaultPermissionMode | '', string> = {
  '': '跟随主控/运行时默认',
  'full-access': '完全访问',
  auto: '自动模式',
  ask: '请求批准',
  'read-only': '只读',
};

function MemberNote({
  member,
  pending,
  onSave,
  onCancel,
}: {
  member: MatterMemberSummary;
  pending: boolean;
  onSave: (input: UpdateMatterSessionIndexInput) => void;
  onCancel: () => void;
}) {
  const [initial] = useState(member);
  const [summary, setSummary] = useState(initial.summary ?? '');
  const [tags, setTags] = useState(initial.tags?.join(', ') ?? '');
  const [workState, setWorkState] = useState(initial.workState);
  const [confirmProgress, setConfirmProgress] = useState(false);
  const summaryChanged = summary !== (initial.summary ?? '') || confirmProgress;
  const tagsChanged = tags !== (initial.tags?.join(', ') ?? '');
  const stateChanged = workState !== initial.workState;
  return (
    <form
      className="matter-inline-form matter-member-note"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({
          ...(summaryChanged && { summary, indexedSessionUpdatedAt: initial.updatedAt }),
          ...(tagsChanged && {
            tags: tags
              .split(/[,，]/)
              .map((tag) => tag.trim())
              .filter(Boolean),
          }),
          ...(stateChanged && { workState }),
        });
      }}
    >
      <textarea
        aria-label="会话摘要"
        placeholder="简要记录目标、进展和下一步"
        rows={3}
        maxLength={matterLimits.sessionSummaryChars}
        value={summary}
        onChange={(e) => setSummary(e.target.value)}
      />
      {initial.indexStatus === 'stale' && summary === initial.summary && (
        <label>
          <input
            type="checkbox"
            checked={confirmProgress}
            onChange={(e) => setConfirmProgress(e.target.checked)}
          />{' '}
          已核对新进展，沿用原摘要
        </label>
      )}
      <div className="matter-inline-grid">
        <input
          aria-label="会话标签"
          placeholder="标签，用逗号分隔"
          value={tags}
          onChange={(e) => setTags(e.target.value)}
        />
        <select
          aria-label="工作状态"
          value={workState}
          onChange={(e) => setWorkState(e.target.value as MatterSessionWorkState)}
        >
          <option value="active">活跃</option>
          <option value="done">已完成</option>
          <option value="archived">已归档</option>
        </select>
      </div>
      <div className="matter-member-actions">
        <button
          className="btn"
          type="submit"
          disabled={pending || !(summaryChanged || stateChanged || tagsChanged)}
        >
          保存备注
        </button>
        <button className="quiet-link-btn" type="button" onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}

export function MatterDrawer({
  client,
  workspace,
  sessions,
  selectedSessionId,
  runtimes = [],
  isEn = false,
  matterId,
  createParentId,
  onClose,
  onSelectMatter,
  onPickSession,
  onCreateSessionInMatter,
  onBootstrapped,
}: {
  client: MattersClient;
  workspace: MatterWorkspaceSnapshot;
  sessions: readonly Session[];
  selectedSessionId?: string;
  runtimes?: readonly RuntimeSource[];
  isEn?: boolean;
  matterId: string;
  createParentId?: string | null;
  onClose(): void;
  onSelectMatter(matterId: string): void;
  onPickSession(sessionId: string): void;
  onCreateSessionInMatter(matterId: string, role: MatterSessionRole): void;
  onBootstrapped?(result: BootstrapMatterResult): void | Promise<void>;
}) {
  const cache = useQueryClient();
  const isCreateMode = matterId === '__create__';
  const [tab, setTab] = useState<DrawerTab>('overview');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [quickBindKey, setQuickBindKey] = useState('');
  const [bindAllBusy, setBindAllBusy] = useState(false);
  const [handoverModal, setHandoverModal] = useState<{ fromSessionId?: string } | null>(null);

  const currentSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0],
    [sessions, selectedSessionId],
  );
  const creatableRuntimes = useMemo(() => runtimes.filter((r) => r.canCreate), [runtimes]);
  const agentOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const rt of creatableRuntimes) {
      map.set(rt.id, rt.label || agentName(rt.id));
    }
    if (currentSession?.agent && !map.has(currentSession.agent)) {
      map.set(currentSession.agent, agentName(currentSession.agent, currentSession.agentLabel));
    }
    if (map.size === 0) {
      for (const s of sessions) {
        if (s.agent && !map.has(s.agent)) {
          map.set(s.agent, agentName(s.agent, s.agentLabel));
        }
      }
    }
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [creatableRuntimes, currentSession, sessions]);
  const defaultAgent = useMemo(() => {
    if (
      currentSession?.agent &&
      (creatableRuntimes.length === 0 ||
        creatableRuntimes.some((rt) => rt.id === currentSession.agent))
    ) {
      return currentSession.agent;
    }
    return agentOptions[0]?.id ?? '';
  }, [currentSession, creatableRuntimes, agentOptions]);
  const defaultCwd = useMemo(
    () => currentSession?.cwd || sessions.find((s) => s.cwd)?.cwd || '',
    [currentSession, sessions],
  );
  const recentCwds = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const s of sessions) {
      const dir = s.cwd?.trim();
      if (dir && !seen.has(dir)) {
        seen.add(dir);
        out.push(dir);
        if (out.length >= 8) break;
      }
    }
    return out;
  }, [sessions]);

  // Create form state
  const [newTitle, setNewTitle] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newParentId, setNewParentId] = useState<string>(createParentId ?? '');
  const [newMaxRounds, setNewMaxRounds] = useState(3);
  const [newAutoWake, setNewAutoWake] = useState(true);
  const [newPermissionMode, setNewPermissionMode] = useState<MatterDefaultPermissionMode | ''>('');
  const [launchCoordinator, setLaunchCoordinator] = useState(false);
  const [launchPrompt, setLaunchPrompt] = useState('');
  const [launchAgent, setLaunchAgent] = useState(defaultAgent);
  const [launchCwd, setLaunchCwd] = useState(defaultCwd);

  // Edit overview state
  const [editingMeta, setEditingMeta] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editParentId, setEditParentId] = useState('');
  const [editMaxRounds, setEditMaxRounds] = useState(3);
  const [editAutoWake, setEditAutoWake] = useState(true);
  const [editPermissionMode, setEditPermissionMode] = useState<MatterDefaultPermissionMode | ''>(
    '',
  );

  // Memory editor state
  const [memKey, setMemKey] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');

  // Add member & delegation state
  const [query, setQuery] = useState('');
  const [onlyActive, setOnlyActive] = useState(false);
  const [editingSession, setEditingSession] = useState('');
  const [addSessionId, setAddSessionId] = useState('');
  const [addRole, setAddRole] = useState<MatterSessionRole>('member');
  const [addMode, setAddMode] = useState<MatterContextMode>('organize');

  const [delSupervisorId, setDelSupervisorId] = useState('');
  const [delChildId, setDelChildId] = useState('');
  const [delGoal, setDelGoal] = useState('');
  const [delAcceptance, setDelAcceptance] = useState('');

  const detailQuery = useQuery({
    queryKey: ['matter-detail', matterId],
    queryFn: ({ signal }) => client.getMatter(matterId, { signal }),
    enabled: !isCreateMode && !!matterId,
  });

  const currentMatter =
    detailQuery.data?.matter ?? workspace.matters.find((m) => m.id === matterId);

  useEffect(() => {
    setNewParentId(createParentId ?? '');
  }, [createParentId]);

  useEffect(() => {
    if (!launchAgent && defaultAgent) setLaunchAgent(defaultAgent);
  }, [defaultAgent, launchAgent]);

  useEffect(() => {
    if (!launchCwd && defaultCwd) setLaunchCwd(defaultCwd);
  }, [defaultCwd, launchCwd]);

  useEffect(() => {
    setEditingMeta(false);
    setOnlyActive(false);
    setQuery('');
    setEditingSession('');
    setHandoverModal(null);
    setError('');
  }, [matterId]);

  useEffect(() => {
    if (!currentMatter) return;
    setEditTitle(currentMatter.title);
    setEditSummary(currentMatter.summary);
    setEditParentId(currentMatter.parentId ?? '');
    setEditMaxRounds(currentMatter.policy.defaultMaxAutoRounds);
    setEditAutoWake(currentMatter.policy.autoWakeSupervisors);
    setEditPermissionMode(currentMatter.policy.defaultPermissionMode ?? '');
  }, [currentMatter?.id, currentMatter?.updatedAt]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !handoverModal) onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, handoverModal]);

  const invalidate = () => {
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    if (!isCreateMode && matterId) {
      void cache.invalidateQueries({ queryKey: ['matter-detail', matterId] });
    }
  };

  const createMutation = useMutation({
    mutationFn: () => {
      const trimmedPrompt = launchPrompt.trim();
      const trimmedCwd = launchCwd.trim();
      const inheritedDeviceId =
        launchCoordinator &&
        currentSession?.device?.id &&
        launchAgent === currentSession.agent &&
        trimmedCwd === (currentSession.cwd ?? '')
          ? currentSession.device.id
          : undefined;
      return client.bootstrapMatter({
        title: newTitle.trim(),
        parentId: newParentId || null,
        summary: newSummary.trim() || undefined,
        policy: {
          defaultMaxAutoRounds: newMaxRounds,
          autoWakeSupervisors: newAutoWake,
          ...(newPermissionMode && { defaultPermissionMode: newPermissionMode }),
        },
        ...(launchCoordinator && {
          ...(trimmedPrompt
            ? { prompt: trimmedPrompt }
            : { launchCoordinator: true, locale: isEn ? 'en' : 'zh' }),
          ...(launchAgent && { agent: launchAgent }),
          cwd: trimmedCwd,
          ...(inheritedDeviceId && { deviceId: inheritedDeviceId }),
        }),
      });
    },
    onSuccess: async (result) => {
      setError('');
      setNewTitle('');
      setNewSummary('');
      setNewPermissionMode('');
      setLaunchCoordinator(false);
      setLaunchPrompt('');
      invalidate();
      if (result.coordinatorSessionId && onBootstrapped) {
        await onBootstrapped(result);
      } else {
        onSelectMatter(result.matter.id);
      }
    },
    onError: (err) => setError(problem(err)),
  });

  const updateMutation = useMutation({
    mutationFn: () =>
      client.updateMatter(matterId, {
        title: editTitle.trim(),
        summary: editSummary.trim(),
        parentId: editParentId || null,
        policy: {
          defaultMaxAutoRounds: editMaxRounds,
          autoWakeSupervisors: editAutoWake,
          defaultPermissionMode: editPermissionMode || null,
        },
      }),
    onSuccess: () => {
      setError('');
      setEditingMeta(false);
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const deleteMutation = useMutation({
    mutationFn: () => client.deleteMatter(matterId),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: (err) => setError(problem(err)),
  });

  const upsertMemoryMutation = useMutation({
    mutationFn: () =>
      client.upsertMatterMemory(matterId, {
        key: memKey.trim().toLowerCase(),
        title: memTitle.trim(),
        content: memContent.trim(),
        updatedBy: 'user',
      }),
    onSuccess: () => {
      setError('');
      setMemKey('');
      setMemTitle('');
      setMemContent('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const deleteMemoryMutation = useMutation({
    mutationFn: (key: string) => client.deleteMatterMemory(matterId, key),
    onSuccess: () => {
      setError('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const noteMutation = useMutation({
    mutationFn: ({
      sessionId,
      input,
    }: {
      sessionId: string;
      input: UpdateMatterSessionIndexInput;
    }) => client.updateMatterSessionIndex(sessionId, input),
    onSuccess: () => {
      setError('');
      setEditingSession('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });
  const roster = detailQuery.data?.rosterSummary;
  const visibleMembers =
    detailQuery.data?.members.filter((member) =>
      matchesMatterMember(member, { query, onlyActive }),
    ) ?? [];

  const assignMutation = useMutation({
    mutationFn: (input: {
      sessionId: string;
      role?: MatterSessionRole;
      contextMode?: MatterContextMode;
    }) => client.assignSessionMatter(matterId, input),
    onSuccess: () => {
      setError('');
      setAddSessionId('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const unassignMutation = useMutation({
    mutationFn: (sessionId: string) => client.unassignSessionMatter(sessionId),
    onSuccess: () => {
      setError('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const createDelegationMutation = useMutation({
    mutationFn: () =>
      client.createDelegation({
        matterId,
        supervisorSessionId: delSupervisorId,
        childSessionId: delChildId,
        goal: delGoal.trim(),
        ...(delAcceptance.trim() && { acceptanceCriteria: delAcceptance.trim() }),
      }),
    onSuccess: () => {
      setError('');
      setDelGoal('');
      setDelAcceptance('');
      setDelChildId('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const updateDelegationMutation = useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: Parameters<MattersClient['updateDelegation']>[1];
    }) => client.updateDelegation(id, patch),
    onSuccess: () => {
      setError('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const deleteDelegationMutation = useMutation({
    mutationFn: (id: string) => client.deleteDelegation(id),
    onSuccess: () => {
      setError('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  const activeMatters = useMemo(
    () => workspace.matters.filter((m) => m.status === 'active'),
    [workspace.matters],
  );
  const memberIds = useMemo(
    () => new Set((detailQuery.data?.members ?? []).map((m) => m.sessionId)),
    [detailQuery.data?.members],
  );
  const unassignedOrOther = useMemo(
    () => sessions.filter((s) => !memberIds.has(s.id)).slice(0, 80),
    [sessions, memberIds],
  );
  const matterTitlePath = (m: Matter) => {
    const byId = new Map(workspace.matters.map((x) => [x.id, x]));
    const parts = [m.title];
    let cur = m.parentId ? byId.get(m.parentId) : undefined;
    const seen = new Set([m.id]);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      parts.unshift(cur.title);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(' / ');
  };

  const detailMembers = detailQuery.data?.members ?? [];
  const detailDelegations = detailQuery.data?.delegations ?? [];
  const coordinators = useMemo(() => coordinatorsOf(detailMembers), [detailMembers]);
  const bindableMembers = useMemo(
    () =>
      detailMembers.filter(
        (m) =>
          m.role === 'member' &&
          m.workState !== 'archived' &&
          !openDelegationForChild(detailDelegations, m.sessionId),
      ),
    [detailMembers, detailDelegations],
  );

  async function quickBind(childSessionId: string, supervisorSessionId: string) {
    if (!supervisorSessionId || quickBindKey) return;
    const membersCopy = mc(isEn).members;
    setQuickBindKey(childSessionId);
    setError('');
    setNotice('');
    try {
      await client.createDelegation({
        matterId,
        supervisorSessionId,
        childSessionId,
        goal: membersCopy.defaultGoal,
      });
      setNotice(membersCopy.bound);
      invalidate();
    } catch (err) {
      setError(problem(err) || membersCopy.bindFailed);
    } finally {
      setQuickBindKey('');
    }
  }

  async function bindAll(supervisorSessionId: string) {
    if (!supervisorSessionId || bindAllBusy || bindableMembers.length === 0) return;
    const membersCopy = mc(isEn).members;
    setBindAllBusy(true);
    setError('');
    setNotice('');
    let failed = 0;
    for (const member of bindableMembers) {
      try {
        await client.createDelegation({
          matterId,
          supervisorSessionId,
          childSessionId: member.sessionId,
          goal: membersCopy.defaultGoal,
        });
      } catch {
        failed += 1;
      }
    }
    invalidate();
    setBindAllBusy(false);
    if (failed > 0) {
      setError(membersCopy.bindAllFailed);
    } else {
      setNotice(formatCopy(membersCopy.bindAllDone, { n: bindableMembers.length }));
    }
  }

  function goManualDelegation() {
    setTab('overview');
  }

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="slide-drawer matter-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={
          isCreateMode
            ? isEn
              ? 'New Matter'
              : '新建事项分组'
            : isEn
              ? 'Matter Workbench'
              : '事项工作台'
        }
        data-testid="matter-drawer"
      >
        <div className="slide-drawer-bar">
          <span className="matter-drawer-heading">
            <Icon name="layers" size={15} />
            <strong>
              {isCreateMode
                ? isEn
                  ? 'New Matter'
                  : '新建事项分组'
                : currentMatter?.title || (isEn ? 'Matter Details' : '事项详情')}
            </strong>
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label={isEn ? 'Close matter drawer' : '关闭事项面板'}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="matter-drawer-body">
          {error && (
            <p role="alert" className="problem" style={{ marginBottom: 12 }}>
              {error}
            </p>
          )}
          {notice && (
            <p
              role="status"
              className="matter-bind-notice"
              data-testid="matter-bind-notice"
              style={{ marginBottom: 12 }}
            >
              <Icon name="check" size={13} />
              {notice}
            </p>
          )}

          {isCreateMode ? (
            <form
              className="matter-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (
                  !newTitle.trim() ||
                  (launchCoordinator && !launchCwd.trim()) ||
                  createMutation.isPending
                ) {
                  return;
                }
                createMutation.mutate();
              }}
            >
              <label className="matter-field">
                <span>{isEn ? 'Matter Title' : '事项标题'}</span>
                <input
                  type="text"
                  required
                  maxLength={120}
                  data-testid="matter-create-title"
                  placeholder={
                    isEn ? 'e.g. Web Platform / Release v1.0' : '例如：AI Pier / 运行时扩展'
                  }
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  autoFocus
                />
              </label>
              <label className="matter-field">
                <span>
                  {isEn ? 'Parent Matter (Optional, Nested)' : '上级事项（可选，支持多级嵌套）'}
                </span>
                <select value={newParentId} onChange={(e) => setNewParentId(e.target.value)}>
                  <option value="">
                    {isEn
                      ? 'Root Matter (side-by-side with standalone)'
                      : '根级事项（与独立会话平级）'}
                  </option>
                  {activeMatters.map((m) => (
                    <option key={m.id} value={m.id}>
                      {matterTitlePath(m)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="matter-field">
                <span>{isEn ? 'Scope & Summary (Optional)' : '事项目标与说明（可选）'}</span>
                <textarea
                  rows={2}
                  maxLength={2000}
                  data-testid="matter-create-summary"
                  placeholder={
                    isEn
                      ? 'Describe scope, repository, or key objectives…'
                      : '描述事项范围、仓库或核心目标…'
                  }
                  value={newSummary}
                  onChange={(e) => setNewSummary(e.target.value)}
                />
              </label>

              <MatterBootstrapSection
                isEn={isEn}
                launchCoordinator={launchCoordinator}
                launchPrompt={launchPrompt}
                launchAgent={launchAgent}
                launchCwd={launchCwd}
                agentOptions={agentOptions}
                recentCwds={recentCwds}
                hasCurrentSession={Boolean(currentSession)}
                canQuickSubmit={Boolean(
                  newTitle.trim() &&
                  launchCoordinator &&
                  launchCwd.trim() &&
                  !createMutation.isPending,
                )}
                onToggleLaunch={setLaunchCoordinator}
                onPromptChange={(next) => {
                  setLaunchPrompt(next);
                  if (next.trim()) setLaunchCoordinator(true);
                }}
                onFillTemplate={() => {
                  setLaunchCoordinator(true);
                  setLaunchPrompt(
                    isEn ? COORDINATOR_COLDSTART_PREVIEW_EN : COORDINATOR_COLDSTART_PREVIEW_ZH,
                  );
                }}
                onAgentChange={setLaunchAgent}
                onCwdChange={setLaunchCwd}
                onQuickSubmit={() => createMutation.mutate()}
              />

              <label className="matter-field">
                <span>{isEn ? 'Default Permission' : '默认权限'}</span>
                <select
                  aria-label={isEn ? 'Default Permission' : '默认权限'}
                  value={newPermissionMode}
                  onChange={(e) =>
                    setNewPermissionMode(e.target.value as MatterDefaultPermissionMode | '')
                  }
                >
                  <option value="">
                    {isEn ? 'Follow coordinator / runtime default' : '跟随主控/运行时默认'}
                  </option>
                  <option value="full-access">{isEn ? 'Full access' : '完全访问'}</option>
                  <option value="auto">{isEn ? 'Auto' : '自动模式'}</option>
                  <option value="ask">{isEn ? 'Ask approval' : '请求批准'}</option>
                  <option value="read-only">{isEn ? 'Read only' : '只读'}</option>
                </select>
              </label>
              <div className="matter-policy-row">
                <label className="matter-field matter-field-inline">
                  <span>{isEn ? 'Auto-review rounds' : '子任务自动推进上限（轮）'}</span>
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={newMaxRounds}
                    onChange={(e) => setNewMaxRounds(Number(e.target.value))}
                  />
                </label>
                <label className="matter-checkbox">
                  <input
                    type="checkbox"
                    checked={newAutoWake}
                    onChange={(e) => setNewAutoWake(e.target.checked)}
                  />
                  <span>
                    {isEn
                      ? 'Auto-wake coordinator when children finish'
                      : '子会话完成后自动唤醒主控验收'}
                  </span>
                </label>
              </div>
              <div className="matter-form-actions">
                <button type="button" className="btn" onClick={onClose}>
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  data-testid="matter-create-submit"
                  disabled={
                    !newTitle.trim() ||
                    (launchCoordinator && !launchCwd.trim()) ||
                    createMutation.isPending
                  }
                >
                  {createMutation.isPending
                    ? launchCoordinator
                      ? isEn
                        ? 'Launching…'
                        : '创建并启动中…'
                      : isEn
                        ? 'Creating…'
                        : '创建中…'
                    : launchCoordinator
                      ? isEn
                        ? 'Create & Launch Lead'
                        : '创建并启动主控'
                      : isEn
                        ? 'Create Matter'
                        : '创建事项'}
                </button>
              </div>
            </form>
          ) : detailQuery.isPending && !detailQuery.data ? (
            <p className="empty">正在读取事项上下文…</p>
          ) : detailQuery.data ? (
            <>
              {detailQuery.data.ancestors.length > 0 && (
                <nav className="matter-breadcrumbs" aria-label="事项层级">
                  {detailQuery.data.ancestors.map((anc) => (
                    <span key={anc.id}>
                      <button
                        type="button"
                        className="quiet-link-btn"
                        onClick={() => onSelectMatter(anc.id)}
                      >
                        {anc.title}
                      </button>
                      <span aria-hidden="true"> / </span>
                    </span>
                  ))}
                  <strong>{detailQuery.data.matter.title}</strong>
                </nav>
              )}

              <div className="matter-quick-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onCreateSessionInMatter(matterId, 'coordinator')}
                >
                  <Icon name="plus" size={13} />
                  <span>新建主控会话</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => onCreateSessionInMatter(matterId, 'member')}
                >
                  <Icon name="plus" size={13} />
                  <span>新建子会话</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="matter-handover-open"
                  title={mc(isEn).handover.buttonTitle}
                  onClick={() => {
                    setError('');
                    setNotice('');
                    setHandoverModal({});
                  }}
                >
                  <Icon name="swap" size={13} />
                  <span>{mc(isEn).handover.button}</span>
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setNewParentId(matterId);
                    onSelectMatter('__create__');
                  }}
                >
                  <Icon name="folder" size={13} />
                  <span>新建子事项</span>
                </button>
              </div>

              <div className="matter-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'overview'}
                  className={'matter-tab' + (tab === 'overview' ? ' is-active' : '')}
                  onClick={() => setTab('overview')}
                >
                  概览与托管 ({detailQuery.data.delegations.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'memory'}
                  className={'matter-tab' + (tab === 'memory' ? ' is-active' : '')}
                  onClick={() => setTab('memory')}
                >
                  共享记忆 ({detailQuery.data.memory.own.length}
                  {detailQuery.data.memory.ancestors.length > 0
                    ? ` +${detailQuery.data.memory.ancestors.reduce((sum, g) => sum + g.entries.length, 0)} 继承`
                    : ''}
                  )
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'members'}
                  className={'matter-tab' + (tab === 'members' ? ' is-active' : '')}
                  onClick={() => setTab('members')}
                >
                  成员会话 ({detailQuery.data.members.length})
                </button>
              </div>

              {tab === 'overview' && (
                <div className="matter-panel">
                  <section className="matter-card">
                    <div className="matter-card-head">
                      <h3>事项配置</h3>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          className="quiet-link-btn"
                          onClick={() => setEditingMeta(!editingMeta)}
                        >
                          {editingMeta ? '取消编辑' : '编辑'}
                        </button>
                        <button
                          type="button"
                          className="quiet-link-btn is-danger"
                          onClick={() => {
                            if (
                              window.confirm(
                                `确定删除事项「${detailQuery.data.matter.title}」吗？子事项会自动上移，成员会话会恢复为普通独立会话，不会删除原生会话内容。`,
                              )
                            ) {
                              deleteMutation.mutate();
                            }
                          }}
                        >
                          删除事项
                        </button>
                      </div>
                    </div>
                    {editingMeta ? (
                      <form
                        className="matter-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!editTitle.trim() || updateMutation.isPending) return;
                          updateMutation.mutate();
                        }}
                      >
                        <label className="matter-field">
                          <span>标题</span>
                          <input
                            type="text"
                            required
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                          />
                        </label>
                        <label className="matter-field">
                          <span>上级事项</span>
                          <select
                            value={editParentId}
                            onChange={(e) => setEditParentId(e.target.value)}
                          >
                            <option value="">根级事项</option>
                            {activeMatters
                              .filter((m) => m.id !== matterId)
                              .map((m) => (
                                <option key={m.id} value={m.id}>
                                  {matterTitlePath(m)}
                                </option>
                              ))}
                          </select>
                        </label>
                        <label className="matter-field">
                          <span>说明</span>
                          <textarea
                            rows={2}
                            value={editSummary}
                            onChange={(e) => setEditSummary(e.target.value)}
                          />
                        </label>
                        <label className="matter-field">
                          <span>默认权限</span>
                          <select
                            aria-label="默认权限"
                            value={editPermissionMode}
                            onChange={(e) =>
                              setEditPermissionMode(
                                e.target.value as MatterDefaultPermissionMode | '',
                              )
                            }
                          >
                            <option value="">跟随主控/运行时默认</option>
                            <option value="full-access">完全访问</option>
                            <option value="auto">自动模式</option>
                            <option value="ask">请求批准</option>
                            <option value="read-only">只读</option>
                          </select>
                        </label>
                        <div className="matter-policy-row">
                          <label className="matter-field matter-field-inline">
                            <span>自动推进轮次上限</span>
                            <input
                              type="number"
                              min={0}
                              max={10}
                              value={editMaxRounds}
                              onChange={(e) => setEditMaxRounds(Number(e.target.value))}
                            />
                          </label>
                          <label className="matter-checkbox">
                            <input
                              type="checkbox"
                              checked={editAutoWake}
                              onChange={(e) => setEditAutoWake(e.target.checked)}
                            />
                            <span>自动唤醒主控验收</span>
                          </label>
                        </div>
                        <div className="matter-form-actions">
                          <button
                            type="submit"
                            className="btn btn-primary"
                            disabled={updateMutation.isPending}
                          >
                            保存修改
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="matter-meta-summary">
                        <p>{detailQuery.data.matter.summary || '暂无事项说明'}</p>
                        <div className="matter-meta-pills">
                          <span>
                            自动推进上限：{detailQuery.data.matter.policy.defaultMaxAutoRounds} 轮
                          </span>
                          <span>
                            自动回调唤醒：
                            {detailQuery.data.matter.policy.autoWakeSupervisors ? '开启' : '关闭'}
                          </span>
                          <span>
                            默认权限：
                            {
                              defaultPermissionLabels[
                                detailQuery.data.matter.policy.defaultPermissionMode ?? ''
                              ]
                            }
                          </span>
                        </div>
                      </div>
                    )}
                  </section>

                  {detailQuery.data.children.length > 0 && (
                    <section className="matter-card">
                      <div className="matter-card-head">
                        <h3>下级子事项 ({detailQuery.data.children.length})</h3>
                      </div>
                      <ul className="matter-sub-list">
                        {detailQuery.data.children.map((child) => (
                          <li key={child.id}>
                            <button
                              type="button"
                              className="matter-sub-row"
                              onClick={() => onSelectMatter(child.id)}
                            >
                              <Icon name="folder" size={14} />
                              <strong>{child.title}</strong>
                              <span className="matter-sub-counts">
                                {child.coordinatorCount} 主控 · {child.memberCount} 会话
                                {child.needsHumanCount > 0 && (
                                  <em className="matter-alert-pill">
                                    待介入 {child.needsHumanCount}
                                  </em>
                                )}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}

                  <section className="matter-card">
                    <div className="matter-card-head">
                      <h3>{mc(isEn).members.boardTitle}</h3>
                    </div>
                    {detailQuery.data.delegations.length === 0 ? (
                      <div className="matter-board-empty">
                        <p className="empty" style={{ padding: '4px 0' }}>
                          {mc(isEn).members.boardEmpty}
                        </p>
                        {detailMembers.length > 0 && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            data-testid="matter-board-go-members"
                            onClick={() => setTab('members')}
                          >
                            {mc(isEn).members.goBindMembers}
                          </button>
                        )}
                      </div>
                    ) : (
                      <ul className="matter-delegation-list">
                        {detailQuery.data.delegations.map((d) => {
                          const sup = sessionsById.get(d.supervisorSessionId);
                          const child = sessionsById.get(d.childSessionId);
                          return (
                            <li key={d.id} className={'matter-delegation-item is-' + d.status}>
                              <div className="matter-delegation-top">
                                <span className={'matter-status-pill is-' + d.status}>
                                  {delegationLabels[d.status]}
                                </span>
                                <span className="matter-rounds">
                                  自动 {d.autoRounds}/{d.maxAutoRounds} 轮
                                </span>
                                <div className="matter-delegation-ops">
                                  {d.status !== 'completed' && (
                                    <button
                                      type="button"
                                      className="quiet-link-btn"
                                      onClick={() =>
                                        updateDelegationMutation.mutate({
                                          id: d.id,
                                          patch: { status: 'completed', escalation: null },
                                        })
                                      }
                                    >
                                      标记完成
                                    </button>
                                  )}
                                  {(d.status === 'paused-by-human' ||
                                    d.status === 'needs-human') && (
                                    <button
                                      type="button"
                                      className="quiet-link-btn"
                                      onClick={() =>
                                        updateDelegationMutation.mutate({
                                          id: d.id,
                                          patch: {
                                            status: 'active',
                                            resetAutoRounds: true,
                                            escalation: null,
                                          },
                                        })
                                      }
                                    >
                                      恢复自动回调
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="quiet-link-btn is-danger"
                                    onClick={() => deleteDelegationMutation.mutate(d.id)}
                                  >
                                    移除
                                  </button>
                                </div>
                              </div>
                              <p className="matter-delegation-goal">{d.goal}</p>
                              <div className="matter-delegation-links">
                                <button
                                  type="button"
                                  className="quiet-link-btn"
                                  onClick={() => {
                                    onPickSession(d.supervisorSessionId);
                                    onClose();
                                  }}
                                >
                                  主控：{sup?.title || d.supervisorSessionId.slice(-12)}
                                </button>
                                <span aria-hidden="true">→</span>
                                <button
                                  type="button"
                                  className="quiet-link-btn"
                                  onClick={() => {
                                    onPickSession(d.childSessionId);
                                    onClose();
                                  }}
                                >
                                  子会话：{child?.title || d.childSessionId.slice(-12)}
                                </button>
                              </div>
                              {d.escalation && (
                                <div
                                  className={
                                    'matter-escalation-box' +
                                    (d.status === 'needs-human' ? '' : ' is-resolved')
                                  }
                                >
                                  <strong>
                                    {d.status === 'needs-human'
                                      ? `待人工拍板：${stripMarkdownInline(d.escalation.reason)}`
                                      : `历史升级记录：${stripMarkdownInline(d.escalation.reason)}`}
                                  </strong>
                                  {d.escalation.resolution && (
                                    <p className="matter-escalation-resolution">
                                      处理记录：{stripMarkdownInline(d.escalation.resolution)}
                                    </p>
                                  )}
                                  {d.status === 'needs-human' &&
                                    d.escalation.options &&
                                    d.escalation.options.length > 0 && (
                                      <ul>
                                        {d.escalation.options.map((opt, idx) => (
                                          <li key={idx}>{stripMarkdownInline(opt)}</li>
                                        ))}
                                      </ul>
                                    )}
                                </div>
                              )}
                              {d.lastSummary && (!d.escalation || d.status !== 'needs-human') && (
                                <p className="matter-delegation-summary">
                                  {stripMarkdownInline(d.lastSummary)}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    <form
                      className="matter-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (
                          !delSupervisorId ||
                          !delChildId ||
                          !delGoal.trim() ||
                          createDelegationMutation.isPending
                        )
                          return;
                        createDelegationMutation.mutate();
                      }}
                    >
                      <h4>{mc(isEn).members.manualTitle}</h4>
                      <div className="matter-inline-grid">
                        <select
                          value={delSupervisorId}
                          onChange={(e) => setDelSupervisorId(e.target.value)}
                          aria-label={isEn ? 'Supervisor session' : '主控会话'}
                          data-testid="matter-manual-supervisor"
                        >
                          <option value="">{isEn ? 'Select supervisor…' : '选择主控会话…'}</option>
                          {sessions.slice(0, 80).map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.title || s.nativeId}
                            </option>
                          ))}
                        </select>
                        <select
                          value={delChildId}
                          onChange={(e) => setDelChildId(e.target.value)}
                          aria-label={isEn ? 'Child session' : '被托管会话'}
                          data-testid="matter-manual-child"
                        >
                          <option value="">
                            {isEn ? 'Select child session…' : '选择被托管子会话…'}
                          </option>
                          {sessions
                            .filter((s) => s.id !== delSupervisorId)
                            .slice(0, 80)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.title || s.nativeId}
                              </option>
                            ))}
                        </select>
                      </div>
                      <input
                        type="text"
                        placeholder={
                          isEn
                            ? 'Goal (e.g. finish runtime tests and docs)'
                            : '任务目标（例：完成运行时测试与文档更新）'
                        }
                        value={delGoal}
                        onChange={(e) => setDelGoal(e.target.value)}
                        data-testid="matter-manual-goal"
                      />
                      <input
                        type="text"
                        placeholder={isEn ? 'Acceptance criteria (optional)' : '验收标准（可选）'}
                        value={delAcceptance}
                        onChange={(e) => setDelAcceptance(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn"
                        data-testid="matter-manual-submit"
                        disabled={
                          !delSupervisorId ||
                          !delChildId ||
                          !delGoal.trim() ||
                          createDelegationMutation.isPending
                        }
                      >
                        {isEn ? 'Create delegation' : '建立托管关系'}
                      </button>
                    </form>
                  </section>
                </div>
              )}

              {tab === 'memory' && (
                <div className="matter-panel">
                  {detailQuery.data.memory.ancestors.length > 0 && (
                    <section className="matter-card">
                      <div className="matter-card-head">
                        <h3>继承自上级事项（只读）</h3>
                      </div>
                      {detailQuery.data.memory.ancestors.map((group) => (
                        <div key={group.matterId} className="matter-inherited-group">
                          <div className="matter-inherited-label">
                            继承自{' '}
                            <button
                              type="button"
                              className="quiet-link-btn"
                              onClick={() => onSelectMatter(group.matterId)}
                            >
                              {group.matterTitle}
                            </button>
                          </div>
                          {group.entries.map((entry) => (
                            <article key={entry.id} className="matter-memory-item is-inherited">
                              <header>
                                <strong>{entry.title}</strong>
                                <code>{entry.key}</code>
                              </header>
                              <pre>{entry.content}</pre>
                            </article>
                          ))}
                        </div>
                      ))}
                    </section>
                  )}

                  <section className="matter-card">
                    <div className="matter-card-head">
                      <h3>本事项共享记忆（按需由 MCP 拉取，不污染普通会话）</h3>
                    </div>
                    {detailQuery.data.memory.own.length === 0 ? (
                      <p className="empty" style={{ padding: '12px 0' }}>
                        暂无本事项记忆。可手动录入项目约定，或由主控会话通过{' '}
                        <code>matter_memory_upsert</code> 沉淀。
                      </p>
                    ) : (
                      <div className="matter-memory-list">
                        {detailQuery.data.memory.own.map((entry) => (
                          <article key={entry.id} className="matter-memory-item">
                            <header>
                              <div>
                                <strong>{entry.title}</strong> <code>{entry.key}</code>
                              </div>
                              <div style={{ display: 'flex', gap: 8 }}>
                                <button
                                  type="button"
                                  className="quiet-link-btn"
                                  onClick={() => {
                                    setMemKey(entry.key);
                                    setMemTitle(entry.title);
                                    setMemContent(entry.content);
                                  }}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="quiet-link-btn is-danger"
                                  onClick={() => deleteMemoryMutation.mutate(entry.key)}
                                >
                                  删除
                                </button>
                              </div>
                            </header>
                            <pre>{entry.content}</pre>
                          </article>
                        ))}
                      </div>
                    )}

                    <form
                      className="matter-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (
                          !memKey.trim() ||
                          !memTitle.trim() ||
                          !memContent.trim() ||
                          upsertMemoryMutation.isPending
                        )
                          return;
                        upsertMemoryMutation.mutate();
                      }}
                    >
                      <h4>新增 / 更新记忆条目</h4>
                      <div className="matter-inline-grid">
                        <input
                          type="text"
                          placeholder="键名（如 architecture、decisions）"
                          value={memKey}
                          onChange={(e) => setMemKey(e.target.value)}
                        />
                        <input
                          type="text"
                          placeholder="标题（如 仓库与发包约定）"
                          value={memTitle}
                          onChange={(e) => setMemTitle(e.target.value)}
                        />
                      </div>
                      <textarea
                        rows={4}
                        placeholder="Markdown 正文（项目背景、已敲定结论、避坑红线…）"
                        value={memContent}
                        onChange={(e) => setMemContent(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn btn-primary"
                        disabled={
                          !memKey.trim() ||
                          !memTitle.trim() ||
                          !memContent.trim() ||
                          upsertMemoryMutation.isPending
                        }
                      >
                        {upsertMemoryMutation.isPending ? '保存中…' : '保存记忆'}
                      </button>
                    </form>
                  </section>
                </div>
              )}

              {tab === 'members' && (
                <div className="matter-panel">
                  <section className="matter-card">
                    <div className="matter-card-head">
                      <h3>
                        共 {roster?.total} / 活跃 {roster?.active} / 有新进展 {roster?.dirty}
                      </h3>
                    </div>
                    {detailMembers.length > 0 && detailDelegations.length === 0 && (
                      <MemberDelegationGuide
                        memberCount={detailMembers.length}
                        bindableCount={bindableMembers.length}
                        coordinators={coordinators}
                        busy={bindAllBusy}
                        isEn={isEn}
                        onBindAll={(supervisorId) => void bindAll(supervisorId)}
                        onGoManual={goManualDelegation}
                      />
                    )}
                    <div className="matter-roster-filter">
                      <input
                        type="search"
                        aria-label="搜索会话花名册"
                        placeholder="搜索标题、摘要、标签…"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                      />
                      <label>
                        <input
                          type="checkbox"
                          checked={onlyActive}
                          onChange={(e) => setOnlyActive(e.target.checked)}
                        />
                        只看活跃
                      </label>
                    </div>
                    {!visibleMembers.length ? (
                      <p className="empty" style={{ padding: '12px 0' }}>
                        {roster?.total ? '没有匹配的会话。' : '尚无会话归属此事项。'}
                      </p>
                    ) : (
                      <ul className="matter-member-list">
                        {visibleMembers.map((member) => (
                          <li key={member.sessionId} className="matter-member-item">
                            <button
                              type="button"
                              className="matter-member-title"
                              onClick={() => {
                                onPickSession(member.sessionId);
                                onClose();
                              }}
                            >
                              <strong>{member.title}</strong>
                              <span className="matter-member-badges">
                                <span className={'matter-index-status is-' + member.indexStatus}>
                                  {
                                    { fresh: '已索引', stale: '有新进展', unindexed: '未索引' }[
                                      member.indexStatus
                                    ]
                                  }
                                </span>
                                {member.workState !== 'active' && (
                                  <span>{member.workState === 'done' ? '已完成' : '已归档'}</span>
                                )}
                                <span
                                  className={
                                    'matter-role-pill' +
                                    (member.role === 'coordinator' ? ' is-coordinator' : '')
                                  }
                                >
                                  {member.role === 'coordinator' ? '主控' : '成员'}
                                </span>
                                <span className="matter-mode-pill">
                                  {member.contextMode === 'collaborate'
                                    ? member.roleIntroduced
                                      ? '参与协作 · 已告知'
                                      : '参与协作 · 下次续聊告知'
                                    : '仅归类'}
                                </span>
                              </span>
                            </button>
                            {member.summary && (
                              <p className="matter-roster-summary">{member.summary}</p>
                            )}
                            {member.tags?.length ? (
                              <div className="matter-member-badges">
                                {member.tags.map((tag) => (
                                  <span key={tag} className="matter-roster-tag">
                                    {tag}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                            {member.indexStatus === 'stale' && member.lastDigest && (
                              <p className="matter-roster-digest">{member.lastDigest}</p>
                            )}
                            <div className="matter-member-actions">
                              {member.role === 'member' && (
                                <MemberBindActions
                                  member={member}
                                  coordinators={coordinators}
                                  existing={openDelegationForChild(
                                    detailDelegations,
                                    member.sessionId,
                                  )}
                                  busy={quickBindKey === member.sessionId}
                                  isEn={isEn}
                                  onBind={(childId, supervisorId) =>
                                    void quickBind(childId, supervisorId)
                                  }
                                  onGoManual={goManualDelegation}
                                />
                              )}
                              <button
                                type="button"
                                className="quiet-link-btn"
                                aria-expanded={editingSession === member.sessionId}
                                onClick={() =>
                                  setEditingSession(
                                    editingSession === member.sessionId ? '' : member.sessionId,
                                  )
                                }
                              >
                                备注
                              </button>
                              {member.role === 'coordinator' && (
                                <button
                                  type="button"
                                  className="quiet-link-btn"
                                  data-testid="matter-member-handover"
                                  onClick={() => {
                                    setError('');
                                    setNotice('');
                                    setHandoverModal({ fromSessionId: member.sessionId });
                                  }}
                                >
                                  {mc(isEn).handover.button}
                                </button>
                              )}
                              <button
                                type="button"
                                className="quiet-link-btn"
                                onClick={() =>
                                  assignMutation.mutate({
                                    sessionId: member.sessionId,
                                    role: member.role === 'coordinator' ? 'member' : 'coordinator',
                                    contextMode:
                                      member.role === 'coordinator' ? 'organize' : 'collaborate',
                                  })
                                }
                              >
                                {member.role === 'coordinator' ? '改为成员' : '设为主控'}
                              </button>
                              {(member.role === 'member' || member.contextMode === 'organize') && (
                                <button
                                  type="button"
                                  className="quiet-link-btn"
                                  onClick={() =>
                                    assignMutation.mutate({
                                      sessionId: member.sessionId,
                                      role: member.role,
                                      contextMode:
                                        member.contextMode === 'collaborate'
                                          ? 'organize'
                                          : 'collaborate',
                                    })
                                  }
                                >
                                  {member.contextMode === 'collaborate' ? '切为仅归类' : '开启协作'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="quiet-link-btn is-danger"
                                onClick={() => unassignMutation.mutate(member.sessionId)}
                              >
                                移出
                              </button>
                            </div>
                            {editingSession === member.sessionId && (
                              <MemberNote
                                member={member}
                                onSave={(input) =>
                                  noteMutation.mutate({ sessionId: member.sessionId, input })
                                }
                                pending={noteMutation.isPending}
                                onCancel={() => setEditingSession('')}
                              />
                            )}
                          </li>
                        ))}
                      </ul>
                    )}

                    <form
                      className="matter-inline-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!addSessionId || assignMutation.isPending) return;
                        assignMutation.mutate({
                          sessionId: addSessionId,
                          role: addRole,
                          contextMode: addRole === 'coordinator' ? 'collaborate' : addMode,
                        });
                      }}
                    >
                      <h4>将已有会话归入此事项</h4>
                      <select
                        value={addSessionId}
                        onChange={(e) => setAddSessionId(e.target.value)}
                      >
                        <option value="">选择已有会话…</option>
                        {unassignedOrOther.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.title || s.nativeId}
                          </option>
                        ))}
                      </select>
                      <div className="matter-inline-grid">
                        <select
                          value={addRole}
                          onChange={(e) => setAddRole(e.target.value as MatterSessionRole)}
                        >
                          <option value="member">普通成员</option>
                          <option value="coordinator">主控会话（Leader）</option>
                        </select>
                        <select
                          disabled={addRole === 'coordinator'}
                          value={addRole === 'coordinator' ? 'collaborate' : addMode}
                          onChange={(e) => setAddMode(e.target.value as MatterContextMode)}
                        >
                          <option value="organize">仅归类（零注入）</option>
                          <option value="collaborate">参与协作（下次发消息自动告知角色）</option>
                        </select>
                      </div>
                      <button
                        type="submit"
                        className="btn"
                        disabled={!addSessionId || assignMutation.isPending}
                      >
                        归入事项
                      </button>
                    </form>
                  </section>
                </div>
              )}
            </>
          ) : (
            <p className="problem">未找到该事项。</p>
          )}
        </div>
      </div>
      {handoverModal && !isCreateMode && detailQuery.data && (
        <MatterHandoverModal
          matterId={matterId}
          matterTitle={detailQuery.data.matter.title}
          coordinators={coordinators}
          initialFromSessionId={handoverModal.fromSessionId}
          members={detailMembers}
          delegations={detailDelegations}
          sessions={sessions}
          workspace={workspace}
          client={client}
          isEn={isEn}
          onClose={() => setHandoverModal(null)}
          onCompleted={(result) => {
            const copy = mc(isEn).handover;
            const failedCount = result.notifications.filter((n) => n.status === 'failed').length;
            setHandoverModal(null);
            setError('');
            setNotice(
              result.alreadySoleCoordinator
                ? copy.doneAlreadySole
                : failedCount > 0
                  ? formatCopy(copy.doneNotifyPartial, {
                      n: result.transferredDelegations.length,
                      failed: failedCount,
                    })
                  : formatCopy(copy.done, { n: result.transferredDelegations.length }),
            );
            invalidate();
          }}
        />
      )}
    </div>
  );
}
