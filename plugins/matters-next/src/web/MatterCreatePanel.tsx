import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { formatError } from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

export function CreateMatterPanel({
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
