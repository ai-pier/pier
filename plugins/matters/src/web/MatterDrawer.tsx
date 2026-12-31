import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RuntimeSource, Session } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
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
import type { MattersClient } from '../client.ts';
import { PierConfirmDialog } from '../../../../packages/react/src/primitives/PierConfirmDialog.tsx';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { Icon } from './Icon.tsx';
import { MatterCreateForm } from './MatterCreateForm.tsx';
import type { WorkspaceJsonRequester } from './MatterPermissionRecommendCallout.tsx';
import { MatterHandoverModal } from './handover-modal.tsx';
import { mc, formatCopy } from './i18n.ts';
import {
  MemberBindActions,
  MemberDelegationGuide,
  coordinatorsOf,
  openDelegationForChild,
} from './member-delegation.tsx';
import {
  DelegationStallBadge,
  DoneWhenChecklist,
  StallTimeoutSelect,
  parseMultilineDoneWhen,
} from './DoneWhenChecklist.tsx';
import { formatStallDuration } from '../stall-watchdog-model.ts';
import { buildMatterMemoryCompactPrompt, computeMatterMemoryBudget } from '../memory-budget.ts';
import { stripMarkdownInline } from './escalation-format.ts';
import { MemoryBudgetBar, buildMatterCompactTargets } from './MemoryBudgetBar.tsx';
import {
  formatMemberWorkStateBadge,
  getMemberNoteWorkStateOptions,
  normalizeMemberWorkState,
} from './member-work-state.ts';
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
  const [workState, setWorkState] = useState<MatterSessionWorkState>(() =>
    normalizeMemberWorkState(initial.role, initial.workState),
  );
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
        <PierSelect
          ariaLabel="工作状态"
          title="选择工作状态"
          value={workState}
          options={[...getMemberNoteWorkStateOptions(initial.role)]}
          onChange={(next) => setWorkState(next as MatterSessionWorkState)}
        />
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
  isAdmin = false,
  hostRequest,
  matterId,
  initialTab,
  createParentId,
  onClose,
  onSelectMatter,
  onPickSession,
  onPrefillSessionDraft,
  onCreateSessionInMatter,
  onBootstrapped,
  onAssist,
  onOpenImportGroups,
}: {
  client: MattersClient;
  workspace: MatterWorkspaceSnapshot;
  sessions: readonly Session[];
  selectedSessionId?: string;
  runtimes?: readonly RuntimeSource[];
  isEn?: boolean;
  isAdmin?: boolean;
  hostRequest?: WorkspaceJsonRequester;
  matterId: string;
  initialTab?: DrawerTab;
  createParentId?: string | null;
  onClose(): void;
  onSelectMatter(matterId: string): void;
  onPickSession(sessionId: string): void;
  onPrefillSessionDraft?(sessionId: string, text: string): Promise<void>;
  onCreateSessionInMatter(matterId: string, role: MatterSessionRole): void;
  onBootstrapped?(result: BootstrapMatterResult): void | Promise<void>;
  onAssist?: PierWebPluginHost['configureWithCoordinator'];
  onOpenImportGroups?(): void;
}) {
  const cache = useQueryClient();
  const isCreateMode = matterId === '__create__';
  const [tab, setTab] = useState<DrawerTab>(initialTab ?? 'overview');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [quickBindKey, setQuickBindKey] = useState('');
  const [bindAllBusy, setBindAllBusy] = useState(false);
  const [pendingCreateParentId, setPendingCreateParentId] = useState<string | null>(null);
  const [handoverModal, setHandoverModal] = useState<{ fromSessionId?: string } | null>(null);

  // Edit overview state
  const [editingMeta, setEditingMeta] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editParentId, setEditParentId] = useState('');
  const [editMaxRounds, setEditMaxRounds] = useState<number>(matterLimits.defaultMaxAutoRounds);
  const [editAutoWake, setEditAutoWake] = useState(true);
  const [editPermissionMode, setEditPermissionMode] = useState<MatterDefaultPermissionMode | ''>(
    '',
  );
  const [editStallTimeoutMs, setEditStallTimeoutMs] = useState<number>(0);

  // Memory editor state
  const [memKey, setMemKey] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [newRootPath, setNewRootPath] = useState('');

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
  const [delDoneWhenText, setDelDoneWhenText] = useState('');
  const [delStallTimeoutMs, setDelStallTimeoutMs] = useState<number | undefined>(undefined);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const detailQuery = useQuery({
    queryKey: ['matter-detail', matterId],
    queryFn: ({ signal }) => client.getMatter(matterId, { signal }),
    enabled: !isCreateMode && !!matterId,
  });

  const currentMatter =
    detailQuery.data?.matter ?? workspace.matters.find((m) => m.id === matterId);

  useEffect(() => {
    setEditingMeta(false);
    setOnlyActive(false);
    setQuery('');
    setEditingSession('');
    setHandoverModal(null);
    setConfirmDeleteOpen(false);
    setError('');
    if (matterId !== '__create__') setPendingCreateParentId(null);
  }, [matterId]);

  useEffect(() => {
    setPendingCreateParentId(null);
  }, [createParentId]);

  useEffect(() => {
    if (!currentMatter) return;
    setEditTitle(currentMatter.title);
    setEditSummary(currentMatter.summary);
    setEditParentId(currentMatter.parentId ?? '');
    setEditMaxRounds(currentMatter.policy.defaultMaxAutoRounds);
    setEditAutoWake(currentMatter.policy.autoWakeSupervisors);
    setEditPermissionMode(currentMatter.policy.defaultPermissionMode ?? '');
    setEditStallTimeoutMs(currentMatter.policy.defaultStallTimeoutMs ?? 0);
  }, [currentMatter?.id, currentMatter?.updatedAt]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        event.key === 'Escape' &&
        !handoverModal &&
        !confirmDeleteOpen &&
        !document.querySelector('[data-pier-floating-overlay]')
      )
        onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, handoverModal, confirmDeleteOpen]);

  const invalidate = () => {
    void cache.invalidateQueries({ queryKey: ['matters-workspace'] });
    if (!isCreateMode && matterId) {
      void cache.invalidateQueries({ queryKey: ['matter-detail', matterId] });
    }
  };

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
          defaultStallTimeoutMs: editStallTimeoutMs,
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

  const rootsQuery = useQuery({
    queryKey: ['matter-roots', matterId],
    queryFn: ({ signal }) => client.listProjectRoots(matterId, { signal }),
    enabled: !isCreateMode && Boolean(matterId),
    retry: false,
  });

  const addRootMutation = useMutation({
    mutationFn: () => client.addProjectRoot(matterId, newRootPath.trim()),
    onSuccess: () => {
      setError('');
      setNewRootPath('');
      void cache.invalidateQueries({ queryKey: ['matter-roots', matterId] });
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const removeRootMutation = useMutation({
    mutationFn: (rootKey: string) => client.removeProjectRoot(matterId, rootKey),
    onSuccess: () => {
      setError('');
      void cache.invalidateQueries({ queryKey: ['matter-roots', matterId] });
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const upsertMemoryMutation = useMutation({
    mutationFn: () => {
      const explicitKey = memKey.trim().toLowerCase();
      const payload = {
        title: memTitle.trim(),
        content: memContent.trim(),
        updatedBy: 'user',
      };
      return explicitKey
        ? client.upsertMatterMemory(matterId, { key: explicitKey, ...payload })
        : client.createMatterMemory(matterId, payload);
    },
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
    mutationFn: (sessionId: string) => client.unassignSessionMatter(sessionId, { matterId }),
    onSuccess: () => {
      setError('');
      invalidate();
    },
    onError: (err) => setError(problem(err)),
  });

  const createDelegationMutation = useMutation({
    mutationFn: () => {
      const doneWhen = parseMultilineDoneWhen(delDoneWhenText);
      return client.createDelegation({
        matterId,
        supervisorSessionId: delSupervisorId,
        childSessionId: delChildId,
        goal: delGoal.trim(),
        ...(delAcceptance.trim() && { acceptanceCriteria: delAcceptance.trim() }),
        ...(doneWhen.length > 0 && { doneWhen }),
        ...(delStallTimeoutMs !== undefined && { stallTimeoutMs: delStallTimeoutMs }),
      });
    },
    onSuccess: () => {
      setError('');
      setDelGoal('');
      setDelAcceptance('');
      setDelDoneWhenText('');
      setDelStallTimeoutMs(undefined);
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
  const matterCompactTargets = useMemo(
    () => buildMatterCompactTargets(coordinators, sessionsById),
    [coordinators, sessionsById],
  );
  const matterMemoryBudget = useMemo(
    () =>
      detailQuery.data
        ? (detailQuery.data.memory.budget ?? computeMatterMemoryBudget(detailQuery.data.memory))
        : undefined,
    [detailQuery.data],
  );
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

  const effectiveCreateParentId = pendingCreateParentId ?? createParentId ?? null;
  const hasPresetParent = Boolean(
    effectiveCreateParentId && workspace.matters.some((m) => m.id === effectiveCreateParentId),
  );
  const createHeading = hasPresetParent
    ? isEn
      ? 'New Sub-matter'
      : '新建子事项'
    : isEn
      ? 'New Matter'
      : '新建事项';

  return (
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={'slide-drawer matter-drawer' + (isCreateMode ? ' matter-drawer--create' : '')}
        role="dialog"
        aria-modal="true"
        aria-label={isCreateMode ? createHeading : isEn ? 'Matter Workbench' : '事项工作台'}
        data-testid="matter-drawer"
      >
        <div className="slide-drawer-bar">
          <span className="matter-drawer-heading">
            <Icon name="layers" size={15} />
            <strong>
              {isCreateMode
                ? createHeading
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

        {isCreateMode ? (
          <MatterCreateForm
            client={client}
            matters={workspace.matters}
            sessions={sessions}
            selectedSessionId={selectedSessionId}
            runtimes={runtimes}
            coordinatorAgent={
              workspace.experimental?.enabled
                ? workspace.experimental.dispatchProfiles.coordinator?.agent
                : undefined
            }
            isEn={isEn}
            isAdmin={isAdmin}
            hostRequest={hostRequest}
            createParentId={effectiveCreateParentId}
            error={error}
            onError={setError}
            onClose={onClose}
            onCreated={onSelectMatter}
            onBootstrapped={onBootstrapped}
            onAssist={onAssist}
            onOpenImportGroups={onOpenImportGroups}
            onInvalidate={invalidate}
          />
        ) : (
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

            {detailQuery.isPending && !detailQuery.data ? (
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
                      setPendingCreateParentId(matterId);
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
                            onClick={() => setConfirmDeleteOpen(true)}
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
                            <PierSelect
                              ariaLabel="上级事项"
                              title="选择上级事项"
                              value={editParentId}
                              options={[
                                { value: '', label: '根级事项' },
                                ...activeMatters
                                  .filter((m) => m.id !== matterId)
                                  .map((m) => ({ value: m.id, label: matterTitlePath(m) })),
                              ]}
                              onChange={setEditParentId}
                            />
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
                            <PierSelect
                              ariaLabel="默认权限"
                              title="选择默认权限"
                              value={editPermissionMode}
                              options={[
                                { value: '', label: '跟随主控/运行时默认' },
                                { value: 'full-access', label: '完全访问' },
                                { value: 'auto', label: '自动模式' },
                                { value: 'ask', label: '请求批准' },
                                { value: 'read-only', label: '只读' },
                              ]}
                              onChange={(next) =>
                                setEditPermissionMode(next as MatterDefaultPermissionMode | '')
                              }
                            />
                          </label>
                          <label className="matter-field">
                            <span>{isEn ? 'Stall watchdog timeout' : '无进展卡死巡检'}</span>
                            <StallTimeoutSelect
                              value={editStallTimeoutMs}
                              isEn={isEn}
                              testId="matter-edit-stall-timeout"
                              onChange={(next) => setEditStallTimeoutMs(next ?? 0)}
                            />
                          </label>
                          <div className="matter-policy-row">
                            <label className="matter-field matter-field-inline">
                              <span>自动推进轮次上限</span>
                              <input
                                type="number"
                                min={0}
                                max={matterLimits.maxAutoRounds}
                                value={editMaxRounds}
                                onChange={(e) => {
                                  const parsed = Number.parseInt(e.target.value, 10);
                                  setEditMaxRounds(
                                    Number.isNaN(parsed)
                                      ? 0
                                      : Math.min(matterLimits.maxAutoRounds, Math.max(0, parsed)),
                                  );
                                }}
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
                            {(detailQuery.data.matter.policy.defaultStallTimeoutMs ?? 0) > 0 && (
                              <span data-testid="matter-policy-stall-pill">
                                无进展巡检：
                                {formatStallDuration(
                                  detailQuery.data.matter.policy.defaultStallTimeoutMs!,
                                  isEn,
                                )}
                              </span>
                            )}
                          </div>
                          {rootsQuery.data && (
                            <div
                              className="matter-roots-section"
                              data-testid="matter-roots-section"
                            >
                              <strong>{isEn ? 'Bound project directories' : '关联仓库目录'}</strong>
                              <small style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                                {isEn
                                  ? 'Manually binding a repo makes this matter a parent project for auto-grouped requirements in that directory.'
                                  : '手动绑定仓库目录后，该目录下自动归组的新需求将自动挂为本事项的子事项并继承共享记忆。'}
                              </small>
                              {rootsQuery.data.length > 0 && (
                                <ul className="matter-roots-list">
                                  {rootsQuery.data.map((r) => (
                                    <li key={r.rootKey} className="matter-roots-item">
                                      <span className="matter-roots-path" title={r.displayPath}>
                                        {r.displayPath}
                                      </span>
                                      <button
                                        type="button"
                                        className="quiet-link-btn is-danger"
                                        disabled={removeRootMutation.isPending}
                                        onClick={() => removeRootMutation.mutate(r.rootKey)}
                                      >
                                        {isEn ? 'Remove' : '移除'}
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              <form
                                className="matter-roots-add"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  if (!newRootPath.trim() || addRootMutation.isPending) return;
                                  addRootMutation.mutate();
                                }}
                              >
                                <input
                                  type="text"
                                  data-testid="matter-root-path-input"
                                  placeholder={
                                    isEn
                                      ? 'Absolute path to repository or directory…'
                                      : '输入仓库或目录绝对路径…'
                                  }
                                  value={newRootPath}
                                  onChange={(e) => setNewRootPath(e.target.value)}
                                />
                                <button
                                  type="submit"
                                  className="btn"
                                  data-testid="matter-root-add-btn"
                                  disabled={!newRootPath.trim() || addRootMutation.isPending}
                                >
                                  {isEn ? 'Add' : '绑定'}
                                </button>
                              </form>
                            </div>
                          )}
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
                                  <DelegationStallBadge
                                    delegation={d}
                                    matter={detailQuery.data.matter}
                                    isEn={isEn}
                                  />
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
                                <DoneWhenChecklist
                                  delegationId={d.id}
                                  items={d.doneWhen}
                                  disabled={updateDelegationMutation.isPending}
                                  isEn={isEn}
                                  onUpdate={(id, itemUpdate) =>
                                    updateDelegationMutation.mutate({
                                      id,
                                      patch: { doneWhenUpdates: [itemUpdate] },
                                    })
                                  }
                                />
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
                          <PierSelect
                            value={delSupervisorId}
                            onChange={setDelSupervisorId}
                            locale={isEn ? 'en' : 'zh'}
                            ariaLabel={isEn ? 'Supervisor session' : '主控会话'}
                            title={isEn ? 'Supervisor session' : '选择主控会话'}
                            testId="matter-manual-supervisor"
                            options={[
                              {
                                value: '',
                                label: isEn ? 'Select supervisor…' : '选择主控会话…',
                              },
                              ...sessions.slice(0, 80).map((s) => ({
                                value: s.id,
                                label: s.title || s.nativeId,
                              })),
                            ]}
                          />
                          <PierSelect
                            value={delChildId}
                            onChange={setDelChildId}
                            locale={isEn ? 'en' : 'zh'}
                            ariaLabel={isEn ? 'Child session' : '被托管会话'}
                            title={isEn ? 'Child session' : '选择被托管子会话'}
                            testId="matter-manual-child"
                            options={[
                              {
                                value: '',
                                label: isEn ? 'Select child session…' : '选择被托管子会话…',
                              },
                              ...sessions
                                .filter((s) => s.id !== delSupervisorId)
                                .slice(0, 80)
                                .map((s) => ({
                                  value: s.id,
                                  label: s.title || s.nativeId,
                                })),
                            ]}
                          />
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
                        <textarea
                          rows={2}
                          placeholder={
                            isEn
                              ? 'Done-when checklist (optional, one item per line)'
                              : '验收清单 doneWhen（可选，每行一条）'
                          }
                          value={delDoneWhenText}
                          onChange={(e) => setDelDoneWhenText(e.target.value)}
                          data-testid="matter-manual-done-when"
                        />
                        <StallTimeoutSelect
                          value={delStallTimeoutMs}
                          allowInherit
                          matterDefaultMs={
                            detailQuery.data.matter.policy.defaultStallTimeoutMs ?? 0
                          }
                          isEn={isEn}
                          testId="matter-manual-stall-timeout"
                          onChange={setDelStallTimeoutMs}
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
                    {matterMemoryBudget && (
                      <MemoryBudgetBar
                        scope="matter"
                        budget={matterMemoryBudget}
                        ownCount={detailQuery.data.memory.own.length}
                        inheritedCount={detailQuery.data.memory.ancestors.reduce(
                          (sum, g) => sum + g.entries.length,
                          0,
                        )}
                        isEn={isEn}
                        promptText={buildMatterMemoryCompactPrompt({
                          matterId: detailQuery.data.matter.id,
                          matterTitle: detailQuery.data.matter.title,
                          budget: matterMemoryBudget,
                          ownCount: detailQuery.data.memory.own.length,
                          inheritedCount: detailQuery.data.memory.ancestors.reduce(
                            (sum, g) => sum + g.entries.length,
                            0,
                          ),
                          locale: isEn ? 'en' : 'zh',
                        })}
                        targets={matterCompactTargets}
                        selectionMode="confirm-multi"
                        defaultTargetId={
                          selectedSessionId &&
                          matterCompactTargets.some((t) => t.sessionId === selectedSessionId)
                            ? selectedSessionId
                            : matterCompactTargets[0]?.sessionId
                        }
                        onPrefillDraft={async (sessionId, text) => {
                          if (!onPrefillSessionDraft) {
                            throw new Error(
                              isEn ? 'Draft prefill is unavailable.' : '当前环境暂不支持预填草稿。',
                            );
                          }
                          await onPrefillSessionDraft(sessionId, text);
                        }}
                        onCreateCoordinator={() => onCreateSessionInMatter(matterId, 'coordinator')}
                      />
                    )}
                    {(detailQuery.data.memory.global?.length ?? 0) > 0 && (
                      <section className="matter-card" data-testid="matter-drawer-global-memory">
                        <div className="matter-card-head">
                          <h3>
                            {isEn
                              ? 'Workspace Global Shared Memory (Read-only)'
                              : '工作区全局公共记忆（只读，跨所有事项生效）'}
                          </h3>
                        </div>
                        {(detailQuery.data.memory.global ?? []).map((entry) => {
                          const overridden = detailQuery.data.memory.own.some(
                            (own) => own.key === entry.key,
                          );
                          return (
                            <article key={entry.id} className="matter-memory-item is-inherited">
                              <header className="matter-memory-head">
                                <div className="matter-memory-title">
                                  <strong>{entry.title}</strong>{' '}
                                  <code className="matter-memory-key">{entry.key}</code>{' '}
                                  <span className="matter-dir-pill">
                                    {entry.audience === 'collaborators'
                                      ? isEn
                                        ? 'All collaborators'
                                        : '全部协作会话'
                                      : isEn
                                        ? 'Coordinators'
                                        : '仅主控'}
                                  </span>
                                  {overridden && (
                                    <span className="matter-dir-pill is-off">
                                      {isEn ? 'Overridden locally' : '本事项已局部覆写'}
                                    </span>
                                  )}
                                </div>
                              </header>
                              <pre className="matter-memory-content">{entry.content}</pre>
                            </article>
                          );
                        })}
                      </section>
                    )}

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
                                <header className="matter-memory-head">
                                  <div className="matter-memory-title">
                                    <strong>{entry.title}</strong>{' '}
                                    <code className="matter-memory-key">{entry.key}</code>
                                  </div>
                                </header>
                                <pre className="matter-memory-content">{entry.content}</pre>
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
                              <header className="matter-memory-head">
                                <div className="matter-memory-title">
                                  <strong>{entry.title}</strong>{' '}
                                  <code className="matter-memory-key">{entry.key}</code>
                                </div>
                                <div className="matter-memory-ops">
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
                              <pre className="matter-memory-content">{entry.content}</pre>
                            </article>
                          ))}
                        </div>
                      )}

                      <form
                        className="matter-inline-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (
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
                            placeholder="键名（可选，留空按标题自动生成）"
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
                            !memTitle.trim() || !memContent.trim() || upsertMemoryMutation.isPending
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
                                  {(() => {
                                    const badge = formatMemberWorkStateBadge(
                                      member.role,
                                      member.workState,
                                    );
                                    return badge ? <span>{badge}</span> : null;
                                  })()}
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
                                      role:
                                        member.role === 'coordinator' ? 'member' : 'coordinator',
                                      contextMode:
                                        member.role === 'coordinator' ? 'organize' : 'collaborate',
                                    })
                                  }
                                >
                                  {member.role === 'coordinator' ? '改为成员' : '设为主控'}
                                </button>
                                {(member.role === 'member' ||
                                  member.contextMode === 'organize') && (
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
                                    {member.contextMode === 'collaborate'
                                      ? '切为仅归类'
                                      : '开启协作'}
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
                        <PierSelect
                          ariaLabel="选择已有会话"
                          title="选择要归入的会话"
                          value={addSessionId}
                          options={[
                            { value: '', label: '选择已有会话…' },
                            ...unassignedOrOther.map((s) => ({
                              value: s.id,
                              label: s.title || s.nativeId,
                            })),
                          ]}
                          onChange={setAddSessionId}
                        />
                        <div className="matter-inline-grid">
                          <PierSelect
                            ariaLabel="会话角色"
                            title="选择会话角色"
                            value={addRole}
                            options={[
                              { value: 'member', label: '普通成员' },
                              { value: 'coordinator', label: '主控会话（Leader）' },
                            ]}
                            onChange={(next) => setAddRole(next as MatterSessionRole)}
                          />
                          <PierSelect
                            ariaLabel="上下文模式"
                            title="选择上下文模式"
                            disabled={addRole === 'coordinator'}
                            value={addRole === 'coordinator' ? 'collaborate' : addMode}
                            options={[
                              { value: 'organize', label: '仅归类（零注入）' },
                              { value: 'collaborate', label: '参与协作（下次发消息自动告知角色）' },
                            ]}
                            onChange={(next) => setAddMode(next as MatterContextMode)}
                          />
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
        )}
      </div>
      {!isCreateMode && detailQuery.data && (
        <PierConfirmDialog
          open={confirmDeleteOpen}
          title={`删除事项「${detailQuery.data.matter.title}」？`}
          description="子事项会自动上移，成员会话会恢复为普通独立会话，不会删除原生会话内容。"
          confirmLabel="确认删除"
          cancelLabel="取消"
          tone="danger"
          busy={deleteMutation.isPending}
          testId="matter-delete-confirm-dialog"
          onCancel={() => setConfirmDeleteOpen(false)}
          onConfirm={() => {
            setConfirmDeleteOpen(false);
            deleteMutation.mutate();
          }}
        />
      )}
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
