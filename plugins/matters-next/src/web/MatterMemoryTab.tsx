import { useEffect, useRef, useState } from 'react';
import { formatError, type MatterMemoryResponse, type MemoryEntry } from './api.ts';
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

export function MatterMemoryTab({
  store,
  matterId,
  isEn,
}: {
  store: MattersWebStore;
  matterId: string;
  isEn: boolean;
}) {
  const [memoryData, setMemoryData] = useState<MatterMemoryResponse | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memKey, setMemKey] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memBusy, setMemBusy] = useState(false);
  const [memError, setMemError] = useState('');
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    setMemoryLoading(true);
    setMemError('');
    void store.api
      .memory(matterId)
      .then((res) => {
        if (mountedRef.current && loadSeqRef.current === seq) setMemoryData(res);
      })
      .catch((err) => {
        if (mountedRef.current && loadSeqRef.current === seq) setMemError(formatError(err, isEn));
      })
      .finally(() => {
        if (mountedRef.current && loadSeqRef.current === seq) setMemoryLoading(false);
      });
  }, [matterId, store, isEn]);

  async function saveMemory(event: React.FormEvent) {
    event.preventDefault();
    const title = memTitle.trim();
    const content = memContent.trim();
    if (!title || !content || memBusy) return;
    const seq = ++loadSeqRef.current;
    const explicitKey = memKey.trim();
    setMemBusy(true);
    setMemError('');
    try {
      const latest = memoryData ?? (await store.api.memory(matterId));
      const existingKeys = new Set(latest.own.map((entry) => entry.key));
      const key = explicitKey || uniqueMemoryKey(title, existingKeys);
      await store.api.upsertMemory(matterId, key, { title, content });
      const refreshed = await store.api.memory(matterId);
      if (mountedRef.current && loadSeqRef.current === seq) {
        setMemoryData(refreshed);
        setMemoryLoading(false);
        setMemKey('');
        setMemTitle('');
        setMemContent('');
      }
    } catch (err) {
      if (mountedRef.current && loadSeqRef.current === seq) setMemError(formatError(err, isEn));
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) setMemBusy(false);
    }
  }

  async function removeMemory(entry: MemoryEntry) {
    if (memBusy) return;
    const seq = ++loadSeqRef.current;
    setMemBusy(true);
    setMemError('');
    try {
      await store.api.deleteMemory(matterId, entry.key);
      const refreshed = await store.api.memory(matterId);
      if (mountedRef.current && loadSeqRef.current === seq) {
        setMemoryData(refreshed);
        setMemoryLoading(false);
      }
    } catch (err) {
      if (mountedRef.current && loadSeqRef.current === seq) setMemError(formatError(err, isEn));
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) setMemBusy(false);
    }
  }

  return (
    <div className="mn-drawer-body">
      {memoryLoading && <p className="mn-muted">{isEn ? 'Loading memory…' : '正在读取记忆…'}</p>}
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
              <span className="mn-label">{isEn ? 'Inherited from parent' : '继承自上级事项'}</span>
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
            disabled={memBusy}
            value={memTitle}
            placeholder={isEn ? 'e.g. Architecture notes' : '例如：架构约定'}
            onChange={(e) => setMemTitle(e.target.value)}
          />
        </label>
        <label className="mn-field">
          <span>{isEn ? 'Key (optional)' : '标识 Key（可选）'}</span>
          <input
            type="text"
            disabled={memBusy}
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
            disabled={memBusy}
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
  );
}
