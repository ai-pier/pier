import { useCallback, useEffect, useMemo, useState } from 'react';
import { PierClient } from '@ai-pier/sdk';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import { MattersClient } from '../client.ts';
import {
  matterLimits,
  type DelegationStatus,
  type Matter,
  type MatterContextSnapshot,
  type MatterDefaultPermissionMode,
  type MatterDelegation,
  type MatterWorkspaceSnapshot,
} from '../model.ts';

export type PierMatterPanelLocale = 'zh' | 'en';
export type PierMatterPanelTab = 'delegations' | 'memory' | 'members';

export type PierMatterPanelClient = MattersClient | Pick<PierClient, 'requestJson'>;

export interface PierMatterPanelProps {
  /** Pre-configured `MattersClient` or `PierClient` (takes precedence over `hubOrigin` / `token`). */
  client?: PierMatterPanelClient;
  /** Hub base URL (used when `client` is omitted). */
  hubOrigin?: string;
  /** Bearer token (used when `client` is omitted). */
  token?: string;
  /** Optional custom fetch implementation (used when `client` is omitted). */
  fetch?: typeof fetch;
  /** Controlled active matter ID. */
  matterId?: string;
  /** Initial matter ID for uncontrolled usage. */
  defaultMatterId?: string;
  /** Optional active session ID to highlight related bindings and delegations. */
  sessionId?: string;
  /** Initial tab (`'delegations'`, `'memory'`, or `'members'`). */
  defaultTab?: PierMatterPanelTab;
  /** Show quick-create matter toggle button (default true). */
  showCreateButton?: boolean;
  /** UI language (default `'zh'`). */
  locale?: PierMatterPanelLocale;
  /** Fired when user switches to a matter. */
  onSelectMatter?: (matterId: string, matter?: Matter) => void;
  /** Fired when user clicks a member or delegation session link. */
  onSelectSession?: (sessionId: string) => void;
  /** Fired after creating a new matter. */
  onMatterCreated?: (matter: Matter) => void;
  /** Fired on API errors. */
  onError?: (error: Error) => void;
  className?: string;
}

function isMattersClient(value: PierMatterPanelClient): value is MattersClient {
  return (
    value instanceof MattersClient ||
    typeof (value as unknown as Partial<MattersClient>).mattersWorkspace === 'function'
  );
}

function formatErr(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message.trim() ? cause.message : fallback;
}

function delegationLabel(status: DelegationStatus, locale: PierMatterPanelLocale): string {
  const isEn = locale === 'en';
  switch (status) {
    case 'active':
      return isEn ? 'Active' : '执行中';
    case 'reviewing':
      return isEn ? 'Reviewing' : '待验收';
    case 'waiting-approval':
      return isEn ? 'Approval' : '待审批';
    case 'needs-human':
      return isEn ? 'Needs Human' : '待介入';
    case 'paused-by-human':
      return isEn ? 'Paused' : '人工接管';
    case 'completed':
      return isEn ? 'Completed' : '已完成';
    case 'cancelled':
      return isEn ? 'Cancelled' : '已取消';
  }
}

function delegationTone(status: DelegationStatus): 'success' | 'warning' | 'danger' | 'muted' {
  if (status === 'active') return 'success';
  if (status === 'needs-human' || status === 'waiting-approval' || status === 'reviewing') {
    return 'warning';
  }
  if (status === 'cancelled') return 'danger';
  return 'muted';
}

interface OrderedMatter {
  matter: Matter;
  depth: number;
}

function flattenMatterTree(matters: readonly Matter[]): OrderedMatter[] {
  const byParent = new Map<string, Matter[]>();
  const idSet = new Set(matters.map((m) => m.id));
  for (const m of matters) {
    const key = m.parentId && idSet.has(m.parentId) ? m.parentId : '';
    const bucket = byParent.get(key) ?? [];
    bucket.push(m);
    byParent.set(key, bucket);
  }
  const result: OrderedMatter[] = [];
  const visit = (parentId: string, depth: number) => {
    const children = byParent.get(parentId) ?? [];
    for (const child of children) {
      result.push({ matter: child, depth });
      visit(child.id, depth + 1);
    }
  };
  visit('', 0);
  return result;
}

export function PierMatterPanel({
  client: givenClient,
  hubOrigin,
  token,
  fetch: customFetch,
  matterId: controlledMatterId,
  defaultMatterId,
  sessionId,
  defaultTab = 'delegations',
  showCreateButton = true,
  locale = 'zh',
  onSelectMatter,
  onSelectSession,
  onMatterCreated,
  onError,
  className,
}: PierMatterPanelProps) {
  const isEn = locale === 'en';

  const mattersClient = useMemo(() => {
    if (givenClient) {
      return isMattersClient(givenClient) ? givenClient : new MattersClient(givenClient);
    }
    return new MattersClient(
      new PierClient({
        baseUrl: hubOrigin ?? '',
        token,
        fetch: customFetch,
      }),
    );
  }, [givenClient, hubOrigin, token, customFetch]);

  const [workspace, setWorkspace] = useState<MatterWorkspaceSnapshot | null>(null);
  const [uncontrolledId, setUncontrolledId] = useState(defaultMatterId ?? '');
  const [detail, setDetail] = useState<MatterContextSnapshot | null>(null);
  const [tab, setTab] = useState<PierMatterPanelTab>(defaultTab);

  const [loadingWorkspace, setLoadingWorkspace] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState('');

  // Quick-create matter state
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newParentId, setNewParentId] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newPerm, setNewPerm] = useState<MatterDefaultPermissionMode | ''>('');
  const [creating, setCreating] = useState(false);

  // Quick memory upsert state
  const [memoryFormOpen, setMemoryFormOpen] = useState(false);
  const [memKey, setMemKey] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [savingMemory, setSavingMemory] = useState(false);
  const [busyActionId, setBusyActionId] = useState('');

  const orderedMatters = useMemo(
    () => flattenMatterTree(workspace?.matters ?? []),
    [workspace?.matters],
  );

  const activeMatterId = useMemo(() => {
    if (controlledMatterId !== undefined) return controlledMatterId;
    if (uncontrolledId && workspace?.matters.some((m) => m.id === uncontrolledId)) {
      return uncontrolledId;
    }
    return orderedMatters[0]?.matter.id ?? '';
  }, [controlledMatterId, uncontrolledId, workspace?.matters, orderedMatters]);

  const selectMatter = useCallback(
    (nextId: string) => {
      if (controlledMatterId === undefined) setUncontrolledId(nextId);
      const target = workspace?.matters.find((m) => m.id === nextId);
      onSelectMatter?.(nextId, target);
    },
    [controlledMatterId, workspace?.matters, onSelectMatter],
  );

  const loadWorkspace = useCallback(
    async (silent = false) => {
      if (!silent) setLoadingWorkspace(true);
      setError('');
      try {
        const snapshot = await mattersClient.mattersWorkspace();
        setWorkspace(snapshot);
      } catch (cause) {
        const err = new Error(
          formatErr(cause, isEn ? 'Failed to load matters workspace' : '读取事项列表失败'),
        );
        setError(err.message);
        onError?.(err);
      } finally {
        if (!silent) setLoadingWorkspace(false);
      }
    },
    [mattersClient, isEn, onError],
  );

  const loadDetail = useCallback(
    async (targetId: string, silent = false) => {
      if (!targetId) {
        setDetail(null);
        return;
      }
      if (!silent) setLoadingDetail(true);
      setError('');
      try {
        const next = await mattersClient.getMatter(targetId, { sessionId });
        setDetail(next);
      } catch (cause) {
        const err = new Error(
          formatErr(cause, isEn ? 'Failed to load matter details' : '读取事项详情失败'),
        );
        setError(err.message);
        onError?.(err);
      } finally {
        if (!silent) setLoadingDetail(false);
      }
    },
    [mattersClient, sessionId, isEn, onError],
  );

  useEffect(() => {
    void loadWorkspace(false);
  }, [loadWorkspace]);

  useEffect(() => {
    if (!activeMatterId) {
      setDetail(null);
      return;
    }
    void loadDetail(activeMatterId, false);
  }, [activeMatterId, loadDetail]);

  const handleCreateMatter = async () => {
    if (!newTitle.trim() || creating) return;
    setCreating(true);
    setError('');
    try {
      const created = await mattersClient.createMatter({
        title: newTitle.trim(),
        parentId: newParentId || null,
        summary: newSummary.trim() || undefined,
        ...(newPerm && { policy: { defaultPermissionMode: newPerm } }),
      });
      setNewTitle('');
      setNewSummary('');
      setNewPerm('');
      setCreatingOpen(false);
      onMatterCreated?.(created);
      await loadWorkspace(true);
      if (controlledMatterId === undefined) setUncontrolledId(created.id);
      onSelectMatter?.(created.id, created);
      await loadDetail(created.id, true);
    } catch (cause) {
      const err = new Error(formatErr(cause, isEn ? 'Failed to create matter' : '创建事项失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setCreating(false);
    }
  };

  const handleUpsertMemory = async () => {
    if (!activeMatterId || !memKey.trim() || !memTitle.trim() || !memContent.trim() || savingMemory)
      return;
    setSavingMemory(true);
    setError('');
    try {
      await mattersClient.upsertMatterMemory(activeMatterId, {
        key: memKey.trim().toLowerCase(),
        title: memTitle.trim(),
        content: memContent.trim(),
        updatedBy: 'user',
      });
      setMemKey('');
      setMemTitle('');
      setMemContent('');
      setMemoryFormOpen(false);
      await Promise.all([loadWorkspace(true), loadDetail(activeMatterId, true)]);
    } catch (cause) {
      const err = new Error(formatErr(cause, isEn ? 'Failed to save memory' : '保存共享记忆失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setSavingMemory(false);
    }
  };

  const handleDeleteMemory = async (key: string) => {
    if (!activeMatterId || busyActionId) return;
    setBusyActionId(`mem:${key}`);
    setError('');
    try {
      await mattersClient.deleteMatterMemory(activeMatterId, key);
      await Promise.all([loadWorkspace(true), loadDetail(activeMatterId, true)]);
    } catch (cause) {
      const err = new Error(formatErr(cause, isEn ? 'Failed to delete memory' : '删除记忆失败'));
      setError(err.message);
      onError?.(err);
    } finally {
      setBusyActionId('');
    }
  };

  const handleUpdateDelegationStatus = async (
    delegation: MatterDelegation,
    status: DelegationStatus,
  ) => {
    if (busyActionId) return;
    setBusyActionId(`del:${delegation.id}`);
    setError('');
    try {
      await mattersClient.updateDelegation(delegation.id, { status });
      await Promise.all([
        loadWorkspace(true),
        activeMatterId ? loadDetail(activeMatterId, true) : Promise.resolve(),
      ]);
    } catch (cause) {
      const err = new Error(
        formatErr(cause, isEn ? 'Failed to update delegation' : '更新托管单状态失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusyActionId('');
    }
  };

  const delegations = detail?.delegations ?? [];
  const openDelegationsCount = delegations.filter(
    (d) => d.status !== 'completed' && d.status !== 'cancelled',
  ).length;
  const needsHumanCount = delegations.filter(
    (d) => d.status === 'needs-human' || d.status === 'waiting-approval',
  ).length;
  const inheritedMemoryCount =
    detail?.memory.ancestors.reduce((sum, group) => sum + group.entries.length, 0) ?? 0;
  const ownMemoryCount = detail?.memory.own.length ?? 0;
  const totalMemoryCount = inheritedMemoryCount + ownMemoryCount;
  const memberCount = detail?.members.length ?? 0;

  return (
    <section
      data-pier-ui=""
      data-pier-matter-panel=""
      className={className ? `pmp-root ${className}` : 'pmp-root'}
      aria-label={isEn ? 'Matters Workspace' : '事项工作台'}
    >
      <header className="pmp-head">
        <div className="pmp-head-left">
          <h3 className="pmp-title">{isEn ? 'Matters' : '事项协作'}</h3>
          <span className="pmp-badge">{workspace?.matters.length ?? 0}</span>
        </div>
        <div className="pmp-head-actions">
          {showCreateButton && (
            <button
              type="button"
              className={'pmp-btn' + (creatingOpen ? '' : ' is-primary')}
              data-testid="pier-matter-create-toggle"
              onClick={() => {
                setNewParentId(activeMatterId);
                setCreatingOpen((prev) => !prev);
              }}
            >
              {creatingOpen ? (isEn ? 'Cancel' : '取消新建') : isEn ? '+ New Matter' : '+ 新建事项'}
            </button>
          )}
          <button
            type="button"
            className="pmp-btn"
            disabled={loadingWorkspace || loadingDetail}
            data-testid="pier-matter-refresh"
            onClick={() => {
              void loadWorkspace(false);
              if (activeMatterId) void loadDetail(activeMatterId, false);
            }}
          >
            {loadingWorkspace || loadingDetail
              ? isEn
                ? 'Loading…'
                : '刷新中…'
              : isEn
                ? 'Refresh'
                : '刷新'}
          </button>
        </div>
      </header>

      {error && (
        <div className="pmp-alert is-danger" role="alert">
          {error}
        </div>
      )}

      {creatingOpen && (
        <form
          className="pmp-create-form"
          data-testid="pier-matter-create-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreateMatter();
          }}
        >
          <div className="pmp-form-grid">
            <label className="pmp-field">
              <span>{isEn ? 'Matter Title' : '事项标题'}</span>
              <input
                type="text"
                className="pmp-input"
                maxLength={matterLimits.titleChars}
                data-testid="pier-matter-title-input"
                placeholder={isEn ? 'e.g. Q3 Release & Verification' : '例如：核心能力联调与发布'}
                value={newTitle}
                disabled={creating}
                onChange={(e) => setNewTitle(e.target.value)}
              />
            </label>
            <label className="pmp-field">
              <span>{isEn ? 'Parent Matter (optional)' : '上级事项（可选）'}</span>
              <PierSelect
                className="pmp-select"
                ariaLabel={isEn ? 'Parent matter' : '上级事项'}
                title={isEn ? 'Parent matter' : '选择上级事项'}
                locale={locale}
                value={newParentId}
                disabled={creating}
                options={[
                  { value: '', label: isEn ? 'Top-level matter' : '作为顶级事项' },
                  ...orderedMatters.map(({ matter, depth }) => ({
                    value: matter.id,
                    label: `${'· '.repeat(depth)}${matter.title}`,
                  })),
                ]}
                onChange={setNewParentId}
              />
            </label>
          </div>
          <label className="pmp-field">
            <span>{isEn ? 'Summary (optional)' : '目标与背景摘要（可选）'}</span>
            <textarea
              className="pmp-textarea"
              rows={2}
              maxLength={matterLimits.summaryChars}
              data-testid="pier-matter-summary-input"
              placeholder={isEn ? 'Brief scope or objectives…' : '简述该事项的核心目标或边界…'}
              value={newSummary}
              disabled={creating}
              onChange={(e) => setNewSummary(e.target.value)}
            />
          </label>
          <div className="pmp-create-footer">
            <PierSelect
              className="pmp-select pmp-perm-select"
              ariaLabel={isEn ? 'Default permission policy' : '默认权限策略'}
              title={isEn ? 'Default permission policy' : '选择默认权限策略'}
              locale={locale}
              value={newPerm}
              disabled={creating}
              options={[
                {
                  value: '',
                  label: isEn ? 'Default permission: Follow runtime' : '默认权限：跟随主控/运行时',
                },
                { value: 'ask', label: isEn ? 'Ask approval' : '请求批准' },
                { value: 'auto', label: isEn ? 'Auto mode' : '自动模式' },
                { value: 'full-access', label: isEn ? 'Full access' : '完全访问' },
                { value: 'read-only', label: isEn ? 'Read only' : '只读' },
              ]}
              onChange={(next) => setNewPerm(next as MatterDefaultPermissionMode | '')}
            />
            <button
              type="submit"
              className="pmp-btn is-primary"
              data-testid="pier-matter-create-submit"
              disabled={creating || !newTitle.trim()}
            >
              {creating ? (isEn ? 'Creating…' : '创建中…') : isEn ? 'Create' : '确认创建'}
            </button>
          </div>
        </form>
      )}

      {loadingWorkspace && !workspace ? (
        <div className="pmp-empty">{isEn ? 'Loading matters…' : '正在加载事项数据…'}</div>
      ) : orderedMatters.length === 0 ? (
        <div className="pmp-empty" data-testid="pier-matter-empty">
          {isEn
            ? 'No matters yet. Click "+ New Matter" to organize sessions, shared memory, and delegations.'
            : '暂无事项，点击右上角「+ 新建事项」即可组织会话、共享记忆与递归托管单。'}
        </div>
      ) : (
        <>
          <div className="pmp-switcher">
            <label className="pmp-switcher-label" htmlFor="pmp-matter-select">
              {isEn ? 'Active Matter' : '切换事项'}
            </label>
            <PierSelect
              id="pmp-matter-select"
              className="pmp-select"
              ariaLabel={isEn ? 'Active Matter' : '切换事项'}
              title={isEn ? 'Active Matter' : '切换事项'}
              testId="pier-matter-select"
              locale={locale}
              value={activeMatterId}
              options={orderedMatters.map(({ matter, depth }) => ({
                value: matter.id,
                label: `${'— '.repeat(depth)}${matter.title}`,
              }))}
              onChange={selectMatter}
            />
          </div>

          {detail && (
            <div className="pmp-overview" data-testid="pier-matter-overview">
              {detail.ancestors.length > 0 && (
                <nav className="pmp-breadcrumbs" aria-label={isEn ? 'Ancestors' : '上级路径'}>
                  {detail.ancestors.map((anc) => (
                    <span key={anc.id} className="pmp-crumb-item">
                      <button
                        type="button"
                        className="pmp-link-btn"
                        onClick={() => selectMatter(anc.id)}
                      >
                        {anc.title}
                      </button>
                      <span aria-hidden="true">/</span>
                    </span>
                  ))}
                  <span className="pmp-crumb-current">{detail.matter.title}</span>
                </nav>
              )}

              <div className="pmp-overview-top">
                <strong>{detail.matter.title}</strong>
                <div className="pmp-stats">
                  <span className="pmp-pill">
                    {isEn ? `${memberCount} sessions` : `${memberCount} 会话`}
                  </span>
                  <span className="pmp-pill">
                    {isEn ? `${totalMemoryCount} memories` : `${totalMemoryCount} 记忆`}
                  </span>
                  <span className={'pmp-pill' + (needsHumanCount > 0 ? ' is-warning' : '')}>
                    {needsHumanCount > 0
                      ? isEn
                        ? `${needsHumanCount} needs human`
                        : `${needsHumanCount} 待介入`
                      : isEn
                        ? `${openDelegationsCount} active`
                        : `${openDelegationsCount} 托管中`}
                  </span>
                </div>
              </div>

              {detail.matter.summary && <p className="pmp-summary">{detail.matter.summary}</p>}

              {detail.children.length > 0 && (
                <div className="pmp-children">
                  {detail.children.map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      className="pmp-child-chip"
                      onClick={() => selectMatter(child.id)}
                    >
                      <span>{child.title}</span>
                      <small>{child.memberCount}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div
            className="pmp-tabs"
            role="tablist"
            aria-label={isEn ? 'Matter sections' : '事项视图'}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'delegations'}
              data-testid="pier-matter-tab-delegations"
              className={'pmp-tab' + (tab === 'delegations' ? ' is-active' : '')}
              onClick={() => setTab('delegations')}
            >
              {isEn ? `Delegations (${delegations.length})` : `托管单 (${delegations.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'memory'}
              data-testid="pier-matter-tab-memory"
              className={'pmp-tab' + (tab === 'memory' ? ' is-active' : '')}
              onClick={() => setTab('memory')}
            >
              {isEn ? `Memory (${totalMemoryCount})` : `共享记忆 (${totalMemoryCount})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'members'}
              data-testid="pier-matter-tab-members"
              className={'pmp-tab' + (tab === 'members' ? ' is-active' : '')}
              onClick={() => setTab('members')}
            >
              {isEn ? `Members (${memberCount})` : `成员 (${memberCount})`}
            </button>
          </div>

          {loadingDetail && !detail ? (
            <div className="pmp-empty">{isEn ? 'Loading details…' : '正在加载详情…'}</div>
          ) : tab === 'delegations' ? (
            <div className="pmp-pane" data-testid="pier-matter-delegations">
              {delegations.length === 0 ? (
                <div className="pmp-empty">
                  {isEn ? 'No delegations recorded for this matter.' : '当前事项暂无托管单。'}
                </div>
              ) : (
                <ul className="pmp-list" role="list">
                  {delegations.map((del) => {
                    const tone = delegationTone(del.status);
                    const isFocused =
                      sessionId !== undefined &&
                      (del.childSessionId === sessionId || del.supervisorSessionId === sessionId);
                    const isOpen = del.status !== 'completed' && del.status !== 'cancelled';
                    return (
                      <li
                        key={del.id}
                        className={'pmp-item' + (isFocused ? ' is-focused' : '')}
                        data-testid="pier-matter-delegation-item"
                      >
                        <div className="pmp-item-top">
                          <span className={`pmp-tag is-${tone}`}>
                            {delegationLabel(del.status, locale)}
                          </span>
                          <span className="pmp-pill">
                            {isEn ? 'Rounds ' : '轮次 '}
                            {del.autoRounds}/{del.maxAutoRounds}
                          </span>
                        </div>
                        <strong className="pmp-item-title">{del.goal}</strong>
                        {del.escalation && (
                          <div className="pmp-escalation" role="note">
                            <strong>
                              {isEn ? 'Escalation: ' : '升级原因：'}
                              {del.escalation.reason}
                            </strong>
                            {del.escalation.options && del.escalation.options.length > 0 && (
                              <div className="pmp-escalation-opts">
                                {del.escalation.options.map((opt) => (
                                  <span key={opt} className="pmp-pill">
                                    {opt}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                        {del.lastSummary && !del.escalation && (
                          <p className="pmp-item-desc">{del.lastSummary}</p>
                        )}
                        <div className="pmp-item-footer">
                          <button
                            type="button"
                            className="pmp-link-btn"
                            onClick={() => onSelectSession?.(del.childSessionId)}
                          >
                            {isEn ? 'Open child session →' : '打开子会话 →'}
                          </button>
                          <div className="pmp-item-actions">
                            {isOpen && (
                              <button
                                type="button"
                                className="pmp-btn"
                                disabled={busyActionId === `del:${del.id}`}
                                onClick={() => void handleUpdateDelegationStatus(del, 'completed')}
                              >
                                {isEn ? 'Complete' : '标记完成'}
                              </button>
                            )}
                            {del.status === 'needs-human' && (
                              <button
                                type="button"
                                className="pmp-btn"
                                disabled={busyActionId === `del:${del.id}`}
                                onClick={() => void handleUpdateDelegationStatus(del, 'active')}
                              >
                                {isEn ? 'Resume' : '恢复自动'}
                              </button>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : tab === 'memory' ? (
            <div className="pmp-pane" data-testid="pier-matter-memory">
              <div className="pmp-pane-bar">
                <span className="pmp-muted">
                  {isEn
                    ? `${ownMemoryCount} own · ${inheritedMemoryCount} inherited`
                    : `本级 ${ownMemoryCount} 条 · 继承 ${inheritedMemoryCount} 条`}
                </span>
                <button
                  type="button"
                  className="pmp-btn"
                  data-testid="pier-matter-memory-add-toggle"
                  onClick={() => setMemoryFormOpen((prev) => !prev)}
                >
                  {memoryFormOpen
                    ? isEn
                      ? 'Cancel'
                      : '取消'
                    : isEn
                      ? '+ Add Memory'
                      : '+ 写入记忆'}
                </button>
              </div>

              {memoryFormOpen && (
                <form
                  className="pmp-create-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleUpsertMemory();
                  }}
                >
                  <div className="pmp-form-grid">
                    <label className="pmp-field">
                      <span>{isEn ? 'Key (slug)' : '记忆 Key'}</span>
                      <input
                        type="text"
                        className="pmp-input"
                        data-testid="pier-matter-mem-key"
                        placeholder="e.g. architecture-decision"
                        value={memKey}
                        disabled={savingMemory}
                        onChange={(e) => setMemKey(e.target.value)}
                      />
                    </label>
                    <label className="pmp-field">
                      <span>{isEn ? 'Title' : '标题'}</span>
                      <input
                        type="text"
                        className="pmp-input"
                        data-testid="pier-matter-mem-title"
                        placeholder={isEn ? 'Short title' : '简短标题'}
                        value={memTitle}
                        disabled={savingMemory}
                        onChange={(e) => setMemTitle(e.target.value)}
                      />
                    </label>
                  </div>
                  <label className="pmp-field">
                    <span>{isEn ? 'Content' : '内容'}</span>
                    <textarea
                      className="pmp-textarea"
                      rows={3}
                      data-testid="pier-matter-mem-content"
                      placeholder={
                        isEn ? 'Decisions, constraints, or context…' : '记录约束、决策或背景…'
                      }
                      value={memContent}
                      disabled={savingMemory}
                      onChange={(e) => setMemContent(e.target.value)}
                    />
                  </label>
                  <div className="pmp-create-footer">
                    <button
                      type="submit"
                      className="pmp-btn is-primary"
                      data-testid="pier-matter-mem-submit"
                      disabled={
                        savingMemory || !memKey.trim() || !memTitle.trim() || !memContent.trim()
                      }
                    >
                      {savingMemory
                        ? isEn
                          ? 'Saving…'
                          : '保存中…'
                        : isEn
                          ? 'Save Memory'
                          : '保存记忆'}
                    </button>
                  </div>
                </form>
              )}

              {totalMemoryCount === 0 ? (
                <div className="pmp-empty">
                  {isEn ? 'No shared memory entries yet.' : '当前事项暂无共享记忆。'}
                </div>
              ) : (
                <div className="pmp-memory-groups">
                  {detail?.memory.own.map((entry) => (
                    <details key={entry.id} className="pmp-memory-card" open>
                      <summary>
                        <span className="pmp-memory-head">
                          <code>{entry.key}</code>
                          <strong>{entry.title}</strong>
                        </span>
                        <button
                          type="button"
                          className="pmp-link-btn is-danger"
                          disabled={busyActionId === `mem:${entry.key}`}
                          onClick={(e) => {
                            e.preventDefault();
                            void handleDeleteMemory(entry.key);
                          }}
                        >
                          {isEn ? 'Delete' : '删除'}
                        </button>
                      </summary>
                      <p className="pmp-memory-body">{entry.content}</p>
                    </details>
                  ))}

                  {detail?.memory.ancestors.map((group) =>
                    group.entries.map((entry) => (
                      <details key={entry.id} className="pmp-memory-card is-inherited">
                        <summary>
                          <span className="pmp-memory-head">
                            <span className="pmp-pill">
                              {isEn
                                ? `Inherited · ${group.matterTitle}`
                                : `继承 · ${group.matterTitle}`}
                            </span>
                            <code>{entry.key}</code>
                            <strong>{entry.title}</strong>
                          </span>
                        </summary>
                        <p className="pmp-memory-body">{entry.content}</p>
                      </details>
                    )),
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="pmp-pane" data-testid="pier-matter-members">
              {memberCount === 0 ? (
                <div className="pmp-empty">
                  {isEn ? 'No sessions bound to this matter yet.' : '当前事项暂无绑定会话。'}
                </div>
              ) : (
                <ul className="pmp-list" role="list">
                  {detail?.members.map((member) => {
                    const isFocused = sessionId === member.sessionId;
                    return (
                      <li
                        key={member.sessionId}
                        className={'pmp-item' + (isFocused ? ' is-focused' : '')}
                      >
                        <button
                          type="button"
                          className="pmp-member-btn"
                          onClick={() => onSelectSession?.(member.sessionId)}
                        >
                          <div className="pmp-item-top">
                            <strong>{member.title}</strong>
                            <span className="pmp-pill">
                              {member.role === 'coordinator'
                                ? isEn
                                  ? 'Coordinator'
                                  : '主控'
                                : isEn
                                  ? 'Member'
                                  : '成员'}
                            </span>
                            {member.agent && <span className="pmp-pill">{member.agent}</span>}
                          </div>
                          {member.summary && <p className="pmp-item-desc">{member.summary}</p>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
