import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  COORDINATOR_COLDSTART_PREVIEW_EN,
  COORDINATOR_COLDSTART_PREVIEW_ZH,
} from '../cold-start.ts';
import { formatError } from './api.ts';
import { focusInputIfDesktop } from '../../../../packages/react/src/primitives/focus-guard.ts';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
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
  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    focusInputIfDesktop(titleInputRef.current);
  }, []);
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
    if (launchNow && (!agent || !cwd.trim())) {
      setError(
        isEn
          ? 'Starting a lead session requires a runtime and working directory.'
          : '同时启动主控需要选择运行时并填写工作目录。',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      const trimmedPrompt = prompt.trim();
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
            ...(trimmedPrompt
              ? { prompt: trimmedPrompt }
              : { launchCoordinator: true, locale: isEn ? 'en' : 'zh' }),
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
            ref={titleInputRef}
            type="text"
            required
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
            <PierSelect
              ariaLabel={isEn ? 'Parent matter (optional)' : '上级事项（可选）'}
              title={isEn ? 'Parent matter' : '选择上级事项'}
              locale={isEn ? 'en' : 'zh'}
              value={parentId}
              options={[
                { value: '', label: isEn ? 'None (top-level)' : '无（顶层事项）' },
                ...activeMatters.map((m) => ({
                  value: m.id,
                  label: m.title,
                })),
              ]}
              onChange={setParentId}
            />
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
              <PierSelect
                ariaLabel={isEn ? 'Runtime' : '运行时'}
                title={isEn ? 'Runtime' : '选择运行时'}
                testId="mn-bootstrap-agent"
                locale={isEn ? 'en' : 'zh'}
                value={agent}
                options={creatableRuntimes.map((rt) => ({
                  value: rt.id,
                  label: rt.label,
                }))}
                onChange={setAgent}
              />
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
            <div className="mn-field">
              <div className="mn-field-head">
                <label htmlFor="mn-bootstrap-prompt">
                  {isEn ? 'Opening instruction (optional)' : '首条指令（可选）'}
                </label>
                <button
                  type="button"
                  className="mn-template-btn"
                  data-testid="mn-bootstrap-fill-template"
                  onClick={() => {
                    setLaunchNow(true);
                    setPrompt(
                      isEn ? COORDINATOR_COLDSTART_PREVIEW_EN : COORDINATOR_COLDSTART_PREVIEW_ZH,
                    );
                    setError('');
                  }}
                >
                  {isEn ? '✨ Fill cold-start template' : '✨ 填入冷启动模板'}
                </button>
              </div>
              <textarea
                id="mn-bootstrap-prompt"
                rows={prompt.includes('\n') ? 6 : 3}
                data-testid="mn-bootstrap-prompt"
                value={prompt}
                placeholder={
                  isEn
                    ? 'Optional: describe a specific goal, or leave blank so the lead inspects workspace clues read-only first and confirms your preferences…'
                    : '可填写具体目标，也可留空——主控将先只读摸底目录与已有线索，再向你汇报并确认工作偏好…'
                }
                onChange={(e) => setPrompt(e.target.value)}
              />
              {!prompt.trim() && (
                <p className="mn-field-hint" data-testid="mn-bootstrap-coldstart-hint">
                  {isEn
                    ? 'Leave blank for automatic cold-start: read-only workspace & clue discovery first, then confirm your working preferences.'
                    : '留空将由主控自动冷启动：先只读摸底目录与线索，再向你确认工作偏好'}
                </p>
              )}
            </div>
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
