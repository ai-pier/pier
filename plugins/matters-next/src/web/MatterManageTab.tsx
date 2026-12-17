import { useEffect, useState } from 'react';
import { formatError, type Matter, type ProjectRoot } from './api.ts';
import { Icon } from './Icon.tsx';
import type { MattersWebStore } from './store.ts';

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

export function MatterManageTab({
  store,
  matter,
  isEn,
}: {
  store: MattersWebStore;
  matter: Matter;
  isEn: boolean;
}) {
  const [editTitle, setEditTitle] = useState(matter.title);
  const [editSummary, setEditSummary] = useState(matter.summary);
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState('');

  useEffect(() => {
    setEditTitle(matter.title);
    setEditSummary(matter.summary);
  }, [matter.id, matter.title, matter.summary]);

  async function saveMatterMeta(event: React.FormEvent) {
    event.preventDefault();
    if (!editTitle.trim() || manageBusy) return;
    setManageBusy(true);
    setManageError('');
    try {
      await store.api.updateMatter(matter.id, {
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
    if (manageBusy) return;
    setManageBusy(true);
    setManageError('');
    try {
      await store.api.updateMatter(matter.id, {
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
      await store.api.deleteMatter(matter.id);
      await store.refreshWorkspace();
      store.closeDrawer();
    } catch (err) {
      setManageError(formatError(err, isEn));
    } finally {
      setManageBusy(false);
    }
  }

  return (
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
          <textarea rows={3} value={editSummary} onChange={(e) => setEditSummary(e.target.value)} />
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

      <ProjectRoots key={matter.id} store={store} matterId={matter.id} isEn={isEn} />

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
  );
}
