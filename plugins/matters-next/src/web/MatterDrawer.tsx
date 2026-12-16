import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  formatError,
  type Creation,
  type MatterMemoryResponse,
  type MemoryEntry,
  type ProjectRoot,
} from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

function uniqueMemoryKey(raw: string, existingKeys: ReadonlySet<string>): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const base = cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : 'note';
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  const candidate = `${base}-${rand}`;
  if (!existingKeys.has(candidate)) return candidate;
  return `${base}-${Date.now().toString(36)}-${rand.slice(0, 4)}`;
}

export function MatterDrawer({ store, isEn }: { store: MattersWebStore; isEn: boolean }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const drawer = snap.drawer;

  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') store.closeDrawer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, store]);

  if (!drawer) return null;

  return (
    <div
      className="mn-drawer-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) store.closeDrawer();
      }}
    >
      <aside
        className="mn-drawer"
        role="dialog"
        aria-modal="true"
        data-testid="mn-drawer"
        aria-label={
          drawer.kind === 'create-matter'
            ? isEn
              ? 'New matter'
              : '新建事项'
            : isEn
              ? 'Matter details'
              : '事项详情'
        }
      >
        {drawer.kind === 'create-matter' ? (
          <CreateMatterPanel
            store={store}
            isEn={isEn}
            parentId={drawer.parentId}
            coordinatorSessionId={drawer.coordinatorSessionId}
          />
        ) : (
          <MatterDetailPanel
            store={store}
            isEn={isEn}
            matterId={drawer.matterId}
            initialTab={drawer.tab}
            defaultSupervisorId={drawer.defaultSupervisorId}
            sourceSessionId={drawer.sourceSessionId}
          />
        )}
      </aside>
    </div>
  );
}

function CreateMatterPanel({
  store,
  isEn,
  parentId: initialParentId,
  coordinatorSessionId,
}: {
  store: MattersWebStore;
  isEn: boolean;
  parentId?: string;
  coordinatorSessionId?: string;
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const hostState = store.host.getState();
  const creatableRuntimes = useMemo(
    () => hostState.runtimes.filter((r) => r.canCreate),
    [hostState.runtimes],
  );
  const defaultCwd = useMemo(
    () => hostState.sessions.find((s) => !s.device && s.cwd)?.cwd ?? '',
    [hostState.sessions],
  );

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [parentId, setParentId] = useState(initialParentId ?? '');
  const [memoryContent, setMemoryContent] = useState('');
  const [launchNow, setLaunchNow] = useState(false);
  const [agent, setAgent] = useState(creatableRuntimes[0]?.id ?? '');
  const [cwd, setCwd] = useState(defaultCwd);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!agent && creatableRuntimes[0]?.id) setAgent(creatableRuntimes[0].id);
  }, [agent, creatableRuntimes]);

  const activeMatters = snap.matters.filter((m) => m.status === 'active');

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    if (launchNow && (!agent || !cwd.trim() || !prompt.trim())) {
      setError(
        isEn
          ? 'Starting a lead session requires runtime, directory, and opening instruction.'
          : '同时启动主控需要选择运行时、填写目录和首条指令。',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await store.api.bootstrap({
        title: title.trim(),
        ...(summary.trim() && { summary: summary.trim() }),
        ...(parentId && { parentId }),
        ...(coordinatorSessionId && { coordinatorSessionId }),
        ...(memoryContent.trim() && {
          initialMemory: { key: 'context', title: title.trim(), content: memoryContent.trim() },
        }),
        ...(launchNow &&
          !coordinatorSessionId && {
            agent,
            cwd: cwd.trim(),
            prompt: prompt.trim(),
          }),
      });
      await store.refreshWorkspace();
      if (res.coordinatorSessionId && launchNow) {
        store.host.refreshCatalog();
        store.closeDrawer();
        store.host.selectSession(res.coordinatorSessionId);
      } else if (coordinatorSessionId) {
        store.closeDrawer();
      } else {
        store.openMatterDetail(res.matter.id, 'new-session');
      }
    } catch (err) {
      setError(formatError(err, isEn));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="mn-drawer-head">
        <h2>{isEn ? 'New matter' : '新建事项'}</h2>
        <button
          type="button"
          className="mn-icon-btn"
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={() => store.closeDrawer()}
        >
          <Icon name="close" size={15} />
        </button>
      </header>
      <form className="mn-drawer-body" onSubmit={(e) => void handleSubmit(e)}>
        <label className="mn-field">
          <span>{isEn ? 'Matter title' : '事项名称'}</span>
          <input
            type="text"
            required
            autoFocus
            data-testid="mn-create-title"
            value={title}
            placeholder={isEn ? 'e.g. AI Pier' : '例如：AI Pier'}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="mn-field">
          <span>{isEn ? 'Summary (optional)' : '目标简介（可选）'}</span>
          <textarea
            rows={2}
            data-testid="mn-create-summary"
            value={summary}
            placeholder={isEn ? 'What this matter covers…' : '一句话说明这个事项关注的范围…'}
            onChange={(e) => setSummary(e.target.value)}
          />
        </label>

        {activeMatters.length > 0 && (
          <label className="mn-field">
            <span>{isEn ? 'Parent matter (optional)' : '上级事项（可选）'}</span>
            <select value={parentId} onChange={(e) => setParentId(e.target.value)}>
              <option value="">{isEn ? 'None (top-level)' : '无（顶层事项）'}</option>
              {activeMatters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="mn-field">
          <span>{isEn ? 'Initial shared memory (optional)' : '初始共享记忆（可选）'}</span>
          <textarea
            rows={2}
            value={memoryContent}
            placeholder={
              isEn
                ? 'Background, repo links, or decisions shared across sessions…'
                : '背景约定、仓库说明或关键决策，事项内对话可共享…'
            }
            onChange={(e) => setMemoryContent(e.target.value)}
          />
        </label>

        {!coordinatorSessionId && creatableRuntimes.length > 0 && (
          <label className="mn-checkbox-row">
            <input
              type="checkbox"
              data-testid="mn-bootstrap-launch-toggle"
              checked={launchNow}
              onChange={(e) => setLaunchNow(e.target.checked)}
            />
            <span>{isEn ? 'Also start a lead conversation now' : '同时启动一个新主控对话'}</span>
          </label>
        )}

        {launchNow && !coordinatorSessionId && (
          <div className="mn-subcard">
            <label className="mn-field">
              <span>{isEn ? 'Runtime' : '运行时'}</span>
              <select
                data-testid="mn-bootstrap-agent"
                value={agent}
                onChange={(e) => setAgent(e.target.value)}
              >
                {creatableRuntimes.map((rt) => (
                  <option key={rt.id} value={rt.id}>
                    {rt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="mn-field">
              <span>{isEn ? 'Working directory' : '工作目录'}</span>
              <input
                type="text"
                data-testid="mn-bootstrap-cwd"
                value={cwd}
                placeholder="/path/to/project"
                onChange={(e) => setCwd(e.target.value)}
              />
            </label>
            <label className="mn-field">
              <span>{isEn ? 'Opening instruction' : '首条指令'}</span>
              <textarea
                rows={3}
                data-testid="mn-bootstrap-prompt"
                value={prompt}
                placeholder={isEn ? 'Describe what to drive first…' : '输入主控要推进的首个目标…'}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>
          </div>
        )}

        {error && (
          <p className="mn-alert" role="alert">
            {error}
          </p>
        )}

        <div className="mn-drawer-actions">
          <button type="button" className="mn-btn" onClick={() => store.closeDrawer()}>
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="submit"
            className="mn-btn is-primary"
            data-testid="mn-create-submit"
            disabled={busy || !title.trim()}
          >
            {busy
              ? isEn
                ? 'Creating…'
                : '创建中…'
              : launchNow
                ? isEn
                  ? 'Create & start'
                  : '创建并启动'
                : isEn
                  ? 'Create matter'
                  : '创建事项'}
          </button>
        </div>
      </form>
    </>
  );
}

function ProjectRoots({
  store,
  matterId,
  isEn,
}: {
  store: MattersWebStore;
  matterId: string;
  isEn: boolean;
}) {
  const [roots, setRoots] = useState<ProjectRoot[]>([]);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  async function update(change?: { path: string } | { rootKey: string }) {
    setBusy(true);
    setError('');
    try {
      const data = await store.api.roots(matterId, change);
      setRoots(data.roots);
      if (change && 'path' in change) setPath('');
    } catch (err) {
      setError(formatError(err, isEn));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void update();
  }, [matterId]);

  return (
    <form
      className="mn-subcard"
      data-testid="mn-project-roots"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && path.trim()) void update({ path: path.trim() });
      }}
    >
      <span className="mn-label">{isEn ? 'Linked project directories' : '关联项目目录'}</span>
      {roots.map(({ rootKey, displayPath }) => (
        <div key={rootKey} className="mn-project-root">
          <Icon name="folder" size={14} />
          <code className="mn-mono">{displayPath}</code>
          <button
            type="button"
            className="mn-btn-sm"
            disabled={busy}
            onClick={() => void update({ rootKey })}
          >
            {isEn ? 'Remove' : '移除'}
          </button>
        </div>
      ))}
      <div className="mn-project-root">
        <label className="mn-field">
          <input
            type="text"
            aria-label={isEn ? 'Directory path' : '目录路径'}
            placeholder={isEn ? 'Absolute path on this device' : '输入本机绝对路径'}
            value={path}
            disabled={busy}
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        <button type="submit" className="mn-btn" disabled={busy || !path.trim()}>
          {isEn ? 'Add directory' : '添加目录'}
        </button>
      </div>
      {error && (
        <p className="mn-alert" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function MatterDetailPanel({
  store,
  isEn,
  matterId,
  initialTab,
  defaultSupervisorId,
  sourceSessionId,
}: {
  store: MattersWebStore;
  isEn: boolean;
  matterId: string;
  initialTab: 'new-session' | 'memory' | 'manage';
  defaultSupervisorId?: string;
  sourceSessionId?: string;
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const matter = snap.matters.find((m) => m.id === matterId);
  const sessionsById = useMemo(
    () => new Map(store.host.getState().sessions.map((s) => [s.id, s])),
    [store, snap.revision],
  );
  const coordinators = useMemo(
    () =>
      snap.bindings.filter(
        (b) =>
          b.matterId === matterId &&
          b.role === 'coordinator' &&
          b.contextMode === 'collaborate' &&
          b.workState === 'active',
      ),
    [snap.bindings, matterId],
  );

  const [tab, setTab] = useState<'new-session' | 'memory' | 'manage'>(initialTab);
  const [kind, setKind] = useState<'coordinator' | 'worker'>(() =>
    coordinators.length > 0 ? 'worker' : 'coordinator',
  );
  const [organizeOnly, setOrganizeOnly] = useState(false);
  const [supervisorId, setSupervisorId] = useState(() => {
    if (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)) {
      return defaultSupervisorId;
    }
    return coordinators[0]?.sessionId ?? '';
  });
  const [goal, setGoal] = useState('');
  const [acceptance, setAcceptance] = useState('');

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, matterId]);

  // Apply defaultSupervisorId only when opening/switching matter context, never overwriting manual user picks.
  useEffect(() => {
    if (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)) {
      setSupervisorId(defaultSupervisorId);
    } else {
      setSupervisorId((prev) =>
        coordinators.some((c) => c.sessionId === prev) ? prev : (coordinators[0]?.sessionId ?? ''),
      );
    }
  }, [matterId, defaultSupervisorId]);

  // Fall back only if the currently chosen supervisor is no longer an active coordinator.
  useEffect(() => {
    if (supervisorId && coordinators.some((c) => c.sessionId === supervisorId)) return;
    const fallback =
      (defaultSupervisorId && coordinators.some((c) => c.sessionId === defaultSupervisorId)
        ? defaultSupervisorId
        : coordinators[0]?.sessionId) ?? '';
    if (fallback !== supervisorId) setSupervisorId(fallback);
  }, [coordinators, defaultSupervisorId, supervisorId]);

  // Memory state
  const [memoryData, setMemoryData] = useState<MatterMemoryResponse | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memKey, setMemKey] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memBusy, setMemBusy] = useState(false);
  const [memError, setMemError] = useState('');

  useEffect(() => {
    if (tab !== 'memory') return;
    let alive = true;
    setMemoryLoading(true);
    setMemError('');
    void store.api
      .memory(matterId)
      .then((res) => {
        if (alive) setMemoryData(res);
      })
      .catch((err) => {
        if (alive) setMemError(formatError(err, isEn));
      })
      .finally(() => {
        if (alive) setMemoryLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, matterId, store, isEn]);

  // Manage state
  const [editTitle, setEditTitle] = useState(matter?.title ?? '');
  const [editSummary, setEditSummary] = useState(matter?.summary ?? '');
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState('');

  useEffect(() => {
    if (matter) {
      setEditTitle(matter.title);
      setEditSummary(matter.summary);
    }
  }, [matter?.id, matter?.title, matter?.summary]);

  if (!matter) {
    return (
      <>
        <header className="mn-drawer-head">
          <h2>{isEn ? 'Matter not found' : '事项不存在'}</h2>
          <button
            type="button"
            className="mn-icon-btn"
            aria-label={isEn ? 'Close' : '关闭'}
            onClick={() => store.closeDrawer()}
          >
            <Icon name="close" size={15} />
          </button>
        </header>
        <div className="mn-drawer-body">
          <p className="mn-muted">
            {isEn ? 'This matter may have been removed.' : '该事项可能已被删除。'}
          </p>
        </div>
      </>
    );
  }

  const canStartWorker = organizeOnly || Boolean(supervisorId);

  function startNewSession() {
    if (kind === 'coordinator') {
      const payload: Creation = {
        matterId,
        role: 'coordinator',
        contextMode: 'collaborate',
      };
      store.closeDrawer();
      store.host.openNewSession({
        pluginData: { 'matters-next': payload },
        enableMcp: true,
        ...(sourceSessionId && { sourceSessionId }),
      });
      return;
    }
    if (organizeOnly) {
      const payload: Creation = {
        matterId,
        role: 'member',
        contextMode: 'organize',
      };
      store.closeDrawer();
      store.host.openNewSession({
        pluginData: { 'matters-next': payload },
        enableMcp: false,
        ...(sourceSessionId && { sourceSessionId }),
      });
      return;
    }
    if (!supervisorId) return;
    const payload: Record<string, unknown> = {
      matterId,
      role: 'member',
      contextMode: 'collaborate',
      supervisorSessionId: supervisorId,
      ...(goal.trim() && { goal: goal.trim() }),
      ...(acceptance.trim() && { acceptanceCriteria: acceptance.trim() }),
    };
    store.closeDrawer();
    store.host.openNewSession({
      pluginData: { 'matters-next': payload },
      enableMcp: true,
      ...(sourceSessionId && { sourceSessionId }),
    });
  }

  async function saveMemory(event: React.FormEvent) {
    event.preventDefault();
    if (!memTitle.trim() || !memContent.trim() || memBusy) return;
    setMemBusy(true);
    setMemError('');
    try {
      const latest = memoryData ?? (await store.api.memory(matterId));
      const existingKeys = new Set(latest.own.map((entry) => entry.key));
      const key = memKey.trim() || uniqueMemoryKey(memTitle, existingKeys);
      await store.api.upsertMemory(matterId, key, {
        title: memTitle.trim(),
        content: memContent.trim(),
      });
      setMemKey('');
      setMemTitle('');
      setMemContent('');
      setMemoryData(await store.api.memory(matterId));
    } catch (err) {
      setMemError(formatError(err, isEn));
    } finally {
      setMemBusy(false);
    }
  }

  async function removeMemory(entry: MemoryEntry) {
    if (memBusy) return;
    setMemBusy(true);
    setMemError('');
    try {
      await store.api.deleteMemory(matterId, entry.key);
      setMemoryData(await store.api.memory(matterId));
    } catch (err) {
      setMemError(formatError(err, isEn));
    } finally {
      setMemBusy(false);
    }
  }

  async function saveMatterMeta(event: React.FormEvent) {
    event.preventDefault();
    if (!editTitle.trim() || manageBusy) return;
    setManageBusy(true);
    setManageError('');
    try {
      await store.api.updateMatter(matterId, {
        title: editTitle.trim(),
        summary: editSummary.trim(),
      });
      await store.refreshWorkspace();
    } catch (err) {
      setManageError(formatError(err, isEn));
    } finally {
      setManageBusy(false);
    }
  }

  async function toggleArchive() {
    if (manageBusy || !matter) return;
    setManageBusy(true);
    setManageError('');
    try {
      await store.api.updateMatter(matterId, {
        status: matter.status === 'active' ? 'archived' : 'active',
      });
      await store.refreshWorkspace();
    } catch (err) {
      setManageError(formatError(err, isEn));
    } finally {
      setManageBusy(false);
    }
  }

  async function removeMatter() {
    if (manageBusy) return;
    setManageBusy(true);
    setManageError('');
    try {
      await store.api.deleteMatter(matterId);
      await store.refreshWorkspace();
      store.closeDrawer();
    } catch (err) {
      setManageError(formatError(err, isEn));
    } finally {
      setManageBusy(false);
    }
  }

  return (
    <>
      <header className="mn-drawer-head">
        <div className="mn-drawer-title-copy">
          <Icon name="folder" size={15} />
          <h2>{matter.title}</h2>
          {matter.status === 'archived' && (
            <span className="mn-chip is-muted">{isEn ? 'Archived' : '已归档'}</span>
          )}
        </div>
        <button
          type="button"
          className="mn-icon-btn"
          aria-label={isEn ? 'Close' : '关闭'}
          onClick={() => store.closeDrawer()}
        >
          <Icon name="close" size={15} />
        </button>
      </header>

      <div className="mn-drawer-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'new-session'}
          onClick={() => setTab('new-session')}
        >
          {isEn ? 'New chat' : '新建对话'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'memory'}
          onClick={() => setTab('memory')}
        >
          {isEn ? 'Memory' : '共享记忆'}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'manage'}
          onClick={() => setTab('manage')}
        >
          {isEn ? 'Manage' : '管理'}
        </button>
      </div>

      {tab === 'new-session' && (
        <div className="mn-drawer-body" data-testid="mn-new-session-panel">
          <p className="mn-muted">
            {isEn
              ? `Choose how this conversation joins "${matter.title}".`
              : `选择这条新对话加入「${matter.title}」的方式：`}
          </p>

          <div className="mn-choice-grid" role="radiogroup" aria-label={isEn ? 'Mode' : '新建模式'}>
            <button
              type="button"
              role="radio"
              aria-checked={kind === 'coordinator'}
              className={'mn-choice-card' + (kind === 'coordinator' ? ' is-selected' : '')}
              data-testid="mn-choice-coordinator"
              onClick={() => setKind('coordinator')}
            >
              <strong>{isEn ? 'New lead' : '开新主控'}</strong>
              <small>
                {isEn
                  ? 'Start a parallel lead for an independent goal with shared memory.'
                  : '作为本事项的新并列主控开始独立需求，共享项目记忆并负责验收。'}
              </small>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={kind === 'worker'}
              className={'mn-choice-card' + (kind === 'worker' ? ' is-selected' : '')}
              data-testid="mn-choice-worker"
              onClick={() => setKind('worker')}
            >
              <strong>{isEn ? 'New execution chat' : '开干活对话'}</strong>
              <small>
                {isEn
                  ? 'Work directly and hand off results automatically to a lead for review.'
                  : '直接干活并在完成后自动交主控验收，或切为仅归类收纳。'}
              </small>
            </button>
          </div>

          {kind === 'worker' && (
            <div className="mn-subcard">
              <label className="mn-checkbox-row">
                <input
                  type="checkbox"
                  data-testid="mn-organize-only-toggle"
                  checked={organizeOnly}
                  onChange={(e) => setOrganizeOnly(e.target.checked)}
                />
                <span>{isEn ? 'File only (no delegation)' : '暂不托管（仅归类）'}</span>
              </label>

              {!organizeOnly && (
                <>
                  {coordinators.length > 0 ? (
                    <>
                      <label className="mn-field">
                        <span>{isEn ? 'Supervised by' : '交由哪位主控验收'}</span>
                        <select
                          data-testid="mn-supervisor-select"
                          value={supervisorId}
                          onChange={(e) => setSupervisorId(e.target.value)}
                        >
                          {coordinators.map((coord) => {
                            const session = sessionsById.get(coord.sessionId);
                            return (
                              <option key={coord.sessionId} value={coord.sessionId}>
                                {session?.title || coord.summary || coord.sessionId}
                              </option>
                            );
                          })}
                        </select>
                      </label>
                      <label className="mn-field">
                        <span>
                          {isEn ? 'Task goal (optional)' : '交付目标（可选，留空自动摘取首句）'}
                        </span>
                        <input
                          type="text"
                          data-testid="mn-worker-goal"
                          value={goal}
                          placeholder={
                            isEn
                              ? 'Leave blank to extract from first message'
                              : '留空则自动取对话框首句作为目标，且可随时编辑'
                          }
                          onChange={(e) => setGoal(e.target.value)}
                        />
                      </label>
                      <label className="mn-field">
                        <span>{isEn ? 'Acceptance notes (optional)' : '验收要点（可选）'}</span>
                        <input
                          type="text"
                          data-testid="mn-worker-acceptance"
                          value={acceptance}
                          placeholder={isEn ? 'Optional verification criteria' : '可选验证标准'}
                          onChange={(e) => setAcceptance(e.target.value)}
                        />
                      </label>
                    </>
                  ) : (
                    <p className="mn-muted" data-testid="mn-no-coordinator-hint">
                      {isEn
                        ? 'No active lead in this matter yet. Start a new lead first or check "File only".'
                        : '该事项暂无活跃主控，可先选「开新主控」或勾选「暂不托管（仅归类）」。'}
                    </p>
                  )}
                </>
              )}
            </div>
          )}

          <div className="mn-drawer-actions">
            <button type="button" className="mn-btn" onClick={() => store.closeDrawer()}>
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="mn-btn is-primary"
              data-testid="mn-start-session-btn"
              disabled={kind === 'worker' && !canStartWorker}
              onClick={startNewSession}
            >
              {isEn ? 'Continue in composer' : '进入对话框发起'}
            </button>
          </div>
        </div>
      )}

      {tab === 'memory' && (
        <div className="mn-drawer-body">
          {memoryLoading && (
            <p className="mn-muted">{isEn ? 'Loading memory…' : '正在读取记忆…'}</p>
          )}
          {memError && (
            <p className="mn-alert" role="alert">
              {memError}
            </p>
          )}
          {memoryData && (
            <>
              {memoryData.own.length > 0 ? (
                <ul className="mn-memory-list">
                  {memoryData.own.map((entry) => (
                    <li key={entry.key} className="mn-memory-card">
                      <div className="mn-memory-head">
                        <strong>{entry.title}</strong>
                        <span className="mn-mono">{entry.key}</span>
                        <button
                          type="button"
                          className="mn-icon-btn"
                          aria-label={isEn ? 'Delete memory' : '删除记忆'}
                          onClick={() => void removeMemory(entry)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                      <p>{entry.content}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mn-muted">{isEn ? 'No shared memory yet.' : '暂无共享记忆。'}</p>
              )}

              {memoryData.ancestors.some((a) => a.entries.length > 0) && (
                <div className="mn-subcard">
                  <span className="mn-label">
                    {isEn ? 'Inherited from parent' : '继承自上级事项'}
                  </span>
                  {memoryData.ancestors.map((anc) =>
                    anc.entries.map((entry) => (
                      <div key={anc.matterId + ':' + entry.key} className="mn-memory-inherited">
                        <strong>
                          {anc.matterTitle} · {entry.title}
                        </strong>
                        <p>{entry.content}</p>
                      </div>
                    )),
                  )}
                </div>
              )}
            </>
          )}

          <form className="mn-subcard" onSubmit={(e) => void saveMemory(e)}>
            <span className="mn-label">{isEn ? 'Add or update memory' : '新增或更新记忆'}</span>
            <label className="mn-field">
              <span>{isEn ? 'Title' : '标题'}</span>
              <input
                type="text"
                required
                value={memTitle}
                placeholder={isEn ? 'e.g. Architecture notes' : '例如：架构约定'}
                onChange={(e) => setMemTitle(e.target.value)}
              />
            </label>
            <label className="mn-field">
              <span>{isEn ? 'Key (optional)' : '标识 Key（可选）'}</span>
              <input
                type="text"
                value={memKey}
                placeholder="arch-notes"
                onChange={(e) => setMemKey(e.target.value)}
              />
            </label>
            <label className="mn-field">
              <span>{isEn ? 'Content' : '内容'}</span>
              <textarea
                rows={3}
                required
                value={memContent}
                placeholder={isEn ? 'Decisions, constraints, links…' : '关键结论、约束或参考信息…'}
                onChange={(e) => setMemContent(e.target.value)}
              />
            </label>
            <div className="mn-drawer-actions">
              <button
                type="submit"
                className="mn-btn is-primary"
                disabled={memBusy || !memTitle.trim() || !memContent.trim()}
              >
                {memBusy ? (isEn ? 'Saving…' : '保存中…') : isEn ? 'Save memory' : '保存记忆'}
              </button>
            </div>
          </form>
        </div>
      )}

      {tab === 'manage' && (
        <div className="mn-drawer-body">
          <form className="mn-subcard" onSubmit={(e) => void saveMatterMeta(e)}>
            <label className="mn-field">
              <span>{isEn ? 'Title' : '名称'}</span>
              <input
                type="text"
                required
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
              />
            </label>
            <label className="mn-field">
              <span>{isEn ? 'Summary' : '简介'}</span>
              <textarea
                rows={3}
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
              />
            </label>
            <div className="mn-drawer-actions">
              <button
                type="submit"
                className="mn-btn is-primary"
                disabled={manageBusy || !editTitle.trim()}
              >
                {isEn ? 'Save changes' : '保存修改'}
              </button>
            </div>
          </form>

          <ProjectRoots key={matterId} store={store} matterId={matterId} isEn={isEn} />

          {manageError && (
            <p className="mn-alert" role="alert">
              {manageError}
            </p>
          )}

          <div className="mn-drawer-actions is-between">
            <button
              type="button"
              className="mn-btn"
              disabled={manageBusy}
              onClick={() => void toggleArchive()}
            >
              <Icon name={matter.status === 'active' ? 'archive' : 'restore'} size={13} />
              <span>
                {matter.status === 'active'
                  ? isEn
                    ? 'Archive matter'
                    : '归档事项'
                  : isEn
                    ? 'Restore matter'
                    : '恢复事项'}
              </span>
            </button>
            <button
              type="button"
              className="mn-btn is-danger"
              disabled={manageBusy}
              onClick={() => void removeMatter()}
            >
              <Icon name="trash" size={13} />
              <span>{isEn ? 'Delete' : '删除事项'}</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
}
